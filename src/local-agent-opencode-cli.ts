import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, realpath } from "node:fs/promises";
import { request, type IncomingMessage, type OutgoingHttpHeaders } from "node:http";
import { join, resolve } from "node:path";
import { AgentProviderCancelledError, AgentProviderExecutionError, AgentProviderProtocolError, captureAgentProviderResult } from "./local-agent-errors.js";
import { resolveExecutableCommand } from "./local-agent-command.js";
import { terminateProcessTree } from "./process-platform.js";
import { canonicalPathIdentity } from "./roots.js";
import type { LocalAgentDriver, LocalAgentRuntime, LocalAgentRuntimeContext, LocalAgentWriteMode } from "./local-agent-runtime.js";
import type { TokenCounts } from "./agent-usage.js";
const spawn = createRequire(import.meta.url)("cross-spawn") as typeof import("node:child_process").spawn;
const obj = (v:unknown) => v && typeof v==="object"&&!Array.isArray(v)?v as Record<string,unknown>:undefined;
const sessionPattern = /^ses_[A-Za-z0-9_-]{1,120}$/;
const agentName = "alink_managed";

const openCodeError = { provider: "opencode", operation: "run", retryable: false } as const;
const executionError = (message: string) => new AgentProviderExecutionError({ ...openCodeError, code: "PROVIDER_EXECUTION_ERROR", message });
const protocolError = (message: string) => new AgentProviderProtocolError({ ...openCodeError, code: "PROVIDER_PROTOCOL_ERROR", message });
const cancelled = () => new AgentProviderCancelledError({ ...openCodeError, code: "PROVIDER_CANCELLED", message: "OpenCode turn aborted." });

async function readJson(response: IncomingMessage, stage: string): Promise<unknown> {
  response.setEncoding("utf8");
  let body = "";
  try { for await (const chunk of response) body += chunk; }
  catch { throw executionError(`The local OpenCode ${stage} response was interrupted.`); }
  try { return JSON.parse(body); }
  catch { throw protocolError(`The local OpenCode ${stage} response contained invalid JSON.`); }
}

function assistantError(value: unknown) {
  const error = obj(value);
  if (error?.name === "MessageAbortedError") return cancelled();
  if (error?.name === "ProviderAuthError") return executionError("OpenCode's model provider could not authenticate the request.");
  if (error?.name === "APIError") {
    const data = obj(error.data);
    const status = data?.statusCode;
    if (status === 401 || status === 403) return executionError("OpenCode's model provider could not authenticate the request.");
    if (status === 429) return executionError("OpenCode's model provider reported a rate or quota limit (HTTP 429).");
    if (status === 408 || status === 504 || obj(data?.metadata)?.code === "HeaderTimeoutError") {
      return executionError("OpenCode's model provider timed out.");
    }
    if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599) {
      return executionError(`OpenCode's model provider rejected the request (HTTP ${status}).`);
    }
    return executionError("OpenCode's model provider request failed.");
  }
  return executionError("OpenCode assistant reported an error.");
}
export function connectedOpenCodeModel(requested: string | undefined, config: unknown, catalog: unknown) {
  const model=requested??obj(config)?.model;
  if(typeof model!=="string"||!model.includes("/")||model.startsWith("/")||model.endsWith("/"))
    throw executionError("OpenCode requires an explicit provider/model or a configured default model.");
  const slash=model.indexOf("/"),providerID=model.slice(0,slash),modelID=model.slice(slash+1);
  const info=obj(catalog);
  if(!Array.isArray(info?.connected)||!info.connected.includes(providerID))
    throw executionError("OpenCode selected provider is not connected. Check provider configuration and authentication.");
  const provider=Array.isArray(info?.all)?info.all.map(obj).find(p=>p?.id===providerID):undefined;
  if(!Object.hasOwn(obj(provider?.models)??{},modelID))
    throw executionError("OpenCode selected model is missing from the connected provider's model catalog. Choose a listed model or add it in OpenCode configuration.");
  return {providerID,modelID};
}
export function opencodePermissions(mode:LocalAgentWriteMode = "allowed") {
  return {"*":"deny",read:"allow",glob:"allow",grep:"allow",list:"allow",
    edit:mode==="read_only"?"deny":"allow",bash:mode==="full_access"?"allow":"deny",
    task:"deny",external_directory:mode==="full_access"?"allow":"deny",webfetch:"deny",websearch:"deny"};
}
export function verifyOpencodePermissions(value:unknown,mode:LocalAgentWriteMode,toolOutput?:string) {
  if(!Array.isArray(value))throw Error("OpenCode permission list unavailable.");
  const agent=value.find(a=>obj(a)?.name===agentName);
  const rules=obj(agent)?.permission;
  if(!Array.isArray(rules))throw Error("OpenCode managed agent unavailable.");
  const entries=rules.map(obj);
  const lastDefault=entries.map(r=>r?.permission==="*"&&r.pattern==="*"&&r.action==="deny").lastIndexOf(true);
  if(lastDefault<0)throw Error("OpenCode default-deny policy missing.");
  const expected=opencodePermissions(mode) as Record<string,string>;
  for(const [name,action] of Object.entries(expected)){
    const last=entries.filter(r=>(r?.permission===name||r?.permission==="*")&&r.pattern==="*").at(-1);
    if(last?.action!==action)throw Error("OpenCode effective permission mismatch: "+name);
  }
  for(const rule of entries.slice(lastDefault+1)){
    if(rule?.action==="allow" && expected[String(rule.permission)]!=="allow" &&
      !(rule.permission==="external_directory" && typeof rule.pattern==="string" && toolOutput!==undefined &&
        rule.pattern.endsWith("*") && canonicalPathIdentity(resolve(rule.pattern.slice(0,-1)))===canonicalPathIdentity(resolve(toolOutput))))
      throw Error("Unexpected OpenCode permission grant.");
  }
}
export function opencodeSessionUsage(messages:unknown,sessionId:string):TokenCounts|undefined {
  if(!Array.isArray(messages))return undefined;
  const total:TokenCounts={inputTokens:0,outputTokens:0,totalTokens:0,cachedInputTokens:0,cacheWriteInputTokens:0,reasoningOutputTokens:0};
  const seen=new Set<string>();
  for(const entry of messages){
    const info=obj(obj(entry)?.info);
    if(info?.role!=="assistant")continue;
    if(info.sessionID!==sessionId||typeof info.id!=="string"||seen.has(info.id))return undefined;
    seen.add(info.id);
    const tokens=obj(info.tokens),cache=obj(tokens?.cache);
    if(!tokens||!cache)return undefined;
    const values=[tokens.input,tokens.output,tokens.reasoning,cache.read,cache.write];
    if(!values.every(n=>Number.isSafeInteger(n)&&(n as number)>=0))return undefined;
    const [i,o,r,cr,cw]=values as number[];
    const input=i!+cr!+cw!,output=o!+r!;
    if(tokens.total!==undefined&&tokens.total!==input+output)return undefined;
    total.inputTokens+=input;total.outputTokens+=output;total.totalTokens+=input+output;
    total.cachedInputTokens!+=cr!;total.cacheWriteInputTokens!+=cw!;total.reasoningOutputTokens!+=r!;
  }
  return total.totalTokens>0&&Object.values(total).every(Number.isSafeInteger)?total:undefined;
}

export class OpencodeCliDriver implements LocalAgentDriver {
  readonly provider="opencode" as const;
  readonly reportsWorkLifecycle=true;
  constructor(private readonly env:NodeJS.ProcessEnv,private readonly stateDir:string){}
  runtimeKey(context:LocalAgentRuntimeContext){return "opencode:cli:"+context.agentId+":"+(context.writeMode??"allowed");}
  createRuntime(context:LocalAgentRuntimeContext){
    return captureAgentProviderResult({provider:this.provider,operation:"create_runtime",run:async():Promise<LocalAgentRuntime>=>{
      const command=resolveExecutableCommand(this.env.OPENCODE_COMMAND??"opencode",this.env);
      if(!command)throw Error("OpenCode CLI is not installed.");
      const dir=join(this.stateDir,"opencode-sessions",createHash("sha256").update(context.agentId).digest("hex"));
      await mkdir(dir,{recursive:true});
      const workspaceRoot=await realpath(context.workspaceRoot);
      let alive=true, active:ReturnType<typeof spawn>|undefined;
      const terminate=()=>{if(active&&active.exitCode===null&&active.signalCode===null)terminateProcessTree(active,"SIGTERM",false);};
      return {provider:this.provider,isAlive:()=>alive,releaseSession:async()=>undefined,
        close:async()=>{alive=false;terminate();},
        run:(input,callbacks)=>captureAgentProviderResult({provider:this.provider,operation:"run",run:async()=>{
          let requested=false;
          try{
            if(!alive||active)throw Error("OpenCode runtime occupied.");
            if(input.providerSessionId&&!sessionPattern.test(input.providerSessionId))throw Error("Invalid OpenCode session ID.");
            const mode=input.writeMode??"allowed",permission=opencodePermissions(mode);
            const password=randomBytes(32).toString("base64url");
            const config={permission,agent:{[agentName]:{mode:"primary",permission}},mcp:{},plugin:[]};
            const env={...this.env,OPENCODE_SERVER_USERNAME:"opencode",OPENCODE_SERVER_PASSWORD:password,
              OPENCODE_CONFIG_CONTENT:JSON.stringify(config),OPENCODE_DISABLE_AUTOUPDATE:"true",
              OPENCODE_DISABLE_LSP_DOWNLOAD:"true",OPENCODE_DISABLE_CLAUDE_CODE:"true",OPENCODE_DISABLE_EXTERNAL_SKILLS:"true",
              XDG_DATA_HOME:join(dir,"data"),XDG_CACHE_HOME:join(dir,"cache"),XDG_STATE_HOME:join(dir,"state")};
            const child=spawn(command,["serve","--pure","--hostname=127.0.0.1","--port=0"],
              {cwd:workspaceRoot,env,windowsHide:true,stdio:["ignore","pipe","pipe"]});
            active=child;child.stderr!.resume();
            const exited=new Promise<void>(resolve=>child.once("close",()=>resolve()));
            let buffer="";
            try{
              const port=await new Promise<number>((resolve,reject)=>{
                const timer=setTimeout(()=>reject(Error("OpenCode server startup timeout.")),20000);
                child.once("error",()=>{clearTimeout(timer);reject(Error("OpenCode CLI failed to start."));});
                child.once("close",()=>{clearTimeout(timer);reject(Error("OpenCode server exited."));});
                child.stdout!.on("data",(chunk:Buffer)=>{
                  buffer=(buffer+chunk.toString()).slice(-8192);
                  const match=buffer.match(/http:\/\/127\.0\.0\.1:(\d{1,5})(?=\s)/);
                  const port=Number(match?.[1]);
                  if(port>0&&port<=65535){clearTimeout(timer);resolve(port);}
                });
              });
              // OpenCode owns an OS-assigned loopback port. Use a direct
              // connection without browser port filtering, redirects or proxies.
              const send = (stage: string, path: string, method: string, timeout: number, headers?: OutgoingHttpHeaders, body?: string) =>
                new Promise<IncomingMessage>((resolve, reject) => {
                  const signal = AbortSignal.timeout(timeout);
                  const req = request({ hostname: "127.0.0.1", port, path, method, headers,
                    agent: false, signal }, resolve);
                  req.once("error", () => reject(executionError(signal.aborted
                    ? `The local OpenCode ${stage} request timed out.` : `The local OpenCode ${stage} connection failed.`)));
                  req.end(body);
                });
              const headers={Authorization:"Basic "+Buffer.from("opencode:"+password).toString("base64"),"Content-Type":"application/json"};
              const q="?directory="+encodeURIComponent(workspaceRoot);
              const api=async(stage:string,path:string,method="GET",body?:unknown,timeout=15000)=>{
                const response=await send(stage,path+q,method,timeout,headers,body===undefined?undefined:JSON.stringify(body));
                const status=response.statusCode??0;
                if(status<200||status>=300) {
                  response.destroy();
                  throw executionError(`The local OpenCode ${stage} API returned HTTP ${status}.`);
                }
                return readJson(response, stage);
              };
              if(obj(await api("health check","/global/health"))?.healthy!==true)throw Error("OpenCode health check failed.");
              const unauthenticated=await send("authentication check","/global/health","GET",5000);
              unauthenticated.destroy();
              if(unauthenticated.statusCode!==401)throw Error("OpenCode server authentication not enforced.");
              verifyOpencodePermissions(await api("permission check","/agent"),mode,join(dir,"data","opencode","tool-output"));
              const model=connectedOpenCodeModel(input.model,await api("configuration","/config"),await api("provider catalog","/provider"));
              const session=obj(input.providerSessionId?await api("session lookup","/session/"+input.providerSessionId):await api("session creation","/session","POST",{title:"Alink managed session"}));
              const id=session?.id;
              const sessionDirectory = typeof session?.directory === "string" ? await realpath(session.directory).catch(() => undefined) : undefined;
              if(typeof id!=="string"||!sessionPattern.test(id)||(input.providerSessionId&&id!==input.providerSessionId)||
                !sessionDirectory||canonicalPathIdentity(sessionDirectory)!==canonicalPathIdentity(workspaceRoot))throw protocolError("OpenCode session identity mismatch.");
              await callbacks?.onSessionId?.(id);
              const turnId=randomUUID();
              await callbacks?.onRequest?.();requested=true;await callbacks?.onTurnStarted?.(turnId);
              let finished=false, aborted=false;
              const prompt=api("message","/session/"+id+"/message","POST",{agent:agentName,parts:[{type:"text",text:input.prompt}],
                ...(input.profileInstructions?{system:input.profileInstructions}:{}),model,...(input.effort?{variant:input.effort}:{})},3600000)
                .finally(()=>{finished=true;});
              void prompt.catch(()=>undefined);
              await callbacks?.onControlReady?.({
                providerThreadId:id,providerTurnId:turnId,isAlive:()=>!finished,
                steer:async()=>{throw Error("OpenCode active steering is not supported by Alink.");},
                interrupt:async()=>{
                  const states=obj(await api("turn status","/session/status"));
                  const status=obj(states?.[id])?.type;
                  if(finished||!["busy","retry"].includes(String(status)))throw Error("OpenCode turn is not confirmed active.");
                  if(await api("cancellation","/session/"+id+"/abort","POST")!==true)throw Error("OpenCode abort was not acknowledged.");
                  aborted=true;
                },
              });
              const result=obj(await prompt);
              const info=obj(result?.info);
              if(info?.sessionID!==id||info.role!=="assistant")throw Error("OpenCode response identity mismatch.");
              callbacks?.onProviderFinished?.();
              const history=await api("session history","/session/"+id+"/message").catch(()=>undefined);
              const usage=Array.isArray(history)&&history.some(entry=>obj(obj(entry)?.info)?.id===info.id)
                ? opencodeSessionUsage(history,id) : undefined;
              if(usage)callbacks?.onUsage?.({threadId:id,turnId,total:usage,newThread:!input.providerSessionId});
              if(aborted)throw cancelled();
              if(info.error)throw assistantError(info.error);
              const response=Array.isArray(result?.parts)?result.parts.flatMap(part=>{const p=obj(part);return p?.type==="text"&&typeof p.text==="string"?[p.text]:[]}).join(""):"";
              if(!response.trim())throw Error("OpenCode returned no assistant text.");
              return {provider:this.provider,providerSessionId:id,finalResponse:response,items:[{type:"message",text:response}]};
            }finally{
              terminate();await exited;
            }
          }catch(error){if(!requested)callbacks?.onNotRequested?.();throw error;}
          finally{active=undefined;}
        }})};
    }});
  }
}
