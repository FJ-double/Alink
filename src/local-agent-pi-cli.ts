import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { AgentProviderCancelledError, captureAgentProviderResult } from "./local-agent-errors.js";
import { resolveExecutableCommand } from "./local-agent-command.js";
import { terminateProcessTree } from "./process-platform.js";
import type { LocalAgentDriver, LocalAgentRuntime, LocalAgentRuntimeContext, LocalAgentRunInput } from "./local-agent-runtime.js";
import type { TokenCounts } from "./agent-usage.js";

const spawn = createRequire(import.meta.url)("cross-spawn") as typeof import("node:child_process").spawn;
const object = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export function piCliArgs(input: LocalAgentRunInput, dir: string, id: string, existing?: string) {
  if (input.model?.startsWith("-")) throw new Error("Invalid Pi model.");
  if (input.effort && !["off","minimal","low","medium","high","xhigh","max"].includes(input.effort)) throw new Error("Unsupported Pi thinking level.");
  const tools = input.writeMode === "read_only" ? "read,grep,find,ls" :
    input.writeMode === "full_access" ? "read,grep,find,ls,edit,write,bash,powershell" : "read,grep,find,ls,edit,write";
  return ["--mode", "rpc", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates",
    "--no-themes", "--no-context-files", "--no-approve", "--offline", "--tools", tools, "--session-dir", dir,
    ...(existing ? ["--session", existing] : ["--session-id", id]),
    ...(input.model ? ["--model", input.model] : []),
    ...(input.effort ? ["--thinking", input.effort] : [])];
}
export function piSessionUsage(value: unknown, id: string): TokenCounts | undefined {
  const data = object(value), tokens = object(data?.tokens);
  if (data?.sessionId !== id || !tokens) return undefined;
  const {input,output,cacheRead,cacheWrite,total} = tokens;
  if (![input,output,cacheRead,cacheWrite,total].every(n=>Number.isSafeInteger(n) && (n as number)>=0)) return undefined;
  const i=(input as number)+(cacheRead as number)+(cacheWrite as number);
  if (!Number.isSafeInteger(i) || !Number.isSafeInteger(i+(output as number)) || i+(output as number)!==total || total===0) return undefined;
  return {inputTokens:i,outputTokens:output as number,cachedInputTokens:cacheRead as number,
    cacheWriteInputTokens:cacheWrite as number,totalTokens:total as number};
}

/** A single invocation owns one RPC child. No SDK, no global latest-session selection. */
export class PiCliDriver implements LocalAgentDriver {
  readonly provider = "pi" as const;
  readonly reportsWorkLifecycle = true;
  constructor(private readonly env: NodeJS.ProcessEnv, private readonly stateDir: string) {}
  runtimeKey(context: LocalAgentRuntimeContext) { return "pi:cli:"+context.agentId; }
  createRuntime(context: LocalAgentRuntimeContext) {
    return captureAgentProviderResult({provider:this.provider,operation:"create_runtime",run:async():Promise<LocalAgentRuntime>=>{
      const command=resolveExecutableCommand(this.env.PI_COMMAND ?? "pi",this.env);
      if (!command) throw new Error("Pi CLI is not installed. Set PI_COMMAND to the installed executable.");
      const dir=join(this.stateDir,"pi-sessions",createHash("sha256").update(context.agentId).digest("hex"));
      await mkdir(dir,{recursive:true});
      let alive=true;
      let active: ReturnType<typeof spawn> | undefined;
      const terminate=()=>{if(active && active.exitCode===null && active.signalCode===null) terminateProcessTree(active,"SIGTERM",false);};
      return {
        provider:this.provider,isAlive:()=>alive,releaseSession:async()=>undefined,
        close:async()=>{alive=false;terminate();},
        run:(input,callbacks)=>captureAgentProviderResult({provider:this.provider,operation:"run",run:async()=>{
          let requested=false;
          const id=input.providerSessionId ?? randomUUID();
          let child: ReturnType<typeof spawn> | undefined;
          try {
            if(!alive || active || !uuid.test(id)) throw new Error("Invalid or occupied Pi session.");
            const matches=(await readdir(dir)).filter(name=>name.endsWith("_"+id+".jsonl"));
            if (input.providerSessionId && matches.length!==1) throw new Error("Pi continuation session is missing or ambiguous.");
            if (!input.providerSessionId && matches.length) throw new Error("Pi session identity collision.");
            child=spawn(command,piCliArgs(input,dir,id,matches[0]?join(dir,matches[0]):undefined),
              {cwd:context.workspaceRoot,env:this.env,windowsHide:true,stdio:["pipe","pipe","pipe"]});
            active=child;
            const pending=new Map<string,{resolve:(v:unknown)=>void;reject:(e:Error)=>void}>();
            let stopped=false, settled=false, aborted=false, lastMessage:Record<string,unknown>|undefined;
            const fragments: string[] = [];
            let bufferedLength = 0;
            let settleResolve!:()=>void, settleReject!:(e:Error)=>void;
            const completion=new Promise<void>((resolve,reject)=>{settleResolve=resolve;settleReject=reject;});
            void completion.catch(()=>undefined);
            let exitResolve!:()=>void;
            const exited=new Promise<void>(resolve=>{exitResolve=resolve;});
            const fail=(message:string)=>{
              if(stopped)return; stopped=true;
              fragments.length = 0;
              const error=new Error(message);
              for(const p of pending.values())p.reject(error);
              pending.clear(); settleReject(error);
            };
            child.once("error",()=>fail("Pi CLI failed to start."));
            child.once("close",()=>{exitResolve();fail("Pi CLI exited before the RPC operation completed.");});
            child.stdin!.on("error",()=>fail("Pi RPC input closed."));
            child.stderr!.resume();
            child.stdout!.setEncoding("utf8");
            child.stdout!.on("data",(chunk:string)=>{
              if(stopped)return;
              const parts = chunk.split("\n");
              for (const [index, part] of parts.entries()) {
                const complete = index + 1 < parts.length;
                bufferedLength += part.length;
                if (bufferedLength + Number(complete) > 8_000_000) {
                  fail("Pi RPC record exceeds limit.");
                  terminate();
                  return;
                }
                if (part) fragments.push(part);
                if (!complete) break;
                const line = fragments.join("").trim();
                fragments.length = 0;
                bufferedLength = 0;
                if(!line)continue;
                let event:Record<string,unknown>|undefined;
                try{event=object(JSON.parse(line));}catch{fail("Invalid Pi RPC record.");return;}
                if(!event)continue;
                if(event.type==="response" && typeof event.id==="string"){
                  const p=pending.get(event.id);if(!p)continue;pending.delete(event.id);
                  if(event.success===true)p.resolve(event.data);else p.reject(new Error("Pi RPC command rejected."));
                }else if(event.type==="message_end" && requested && object(event.message)?.role==="assistant"){
                  lastMessage=object(event.message);
                }else if(event.type==="agent_settled" && requested){
                  settled=true;
                  aborted=event.aborted===true;settleResolve();
                }
              }
            });
            const rpc=(type:string, fields:Record<string,unknown>={})=>new Promise<unknown>((resolve,reject)=>{
              if(stopped){reject(new Error("Pi RPC unavailable."));return;}
              const requestId=randomUUID();const timer=setTimeout(()=>{pending.delete(requestId);reject(new Error("Pi RPC command timed out."));},15000);
              pending.set(requestId,{resolve:v=>{clearTimeout(timer);resolve(v);},reject:e=>{clearTimeout(timer);reject(e);}});
              child!.stdin!.write(JSON.stringify({id:requestId,type,...fields})+"\n");
            });
            try {
              const state=object(await rpc("get_state"));
              if(state?.sessionId!==id || state.isStreaming!==false)throw new Error("Pi did not confirm the requested idle session.");
              await callbacks?.onSessionId?.(id);
              const turnId=randomUUID();
              await callbacks?.onRequest?.(); requested=true;
              await callbacks?.onTurnStarted?.(turnId);
              await rpc("prompt",{message:input.profileInstructions?input.profileInstructions+"\n\n"+input.prompt:input.prompt});
              if(!settled && !stopped) await callbacks?.onControlReady?.({
                providerThreadId:id,providerTurnId:turnId,
                isAlive:()=>!settled&&!stopped,
                steer:async()=>{throw Error("Pi active steering is not supported by Alink.");},
                interrupt:async()=>{
                  if(settled||stopped)throw Error("Pi turn is no longer active.");
                  await rpc("abort");
                },
              });
              let timeout:ReturnType<typeof setTimeout>|undefined;
              try{await Promise.race([completion,new Promise<never>((_,reject)=>{timeout=setTimeout(()=>reject(new Error("Pi turn timed out.")),3600000);})]);}
              finally{if(timeout)clearTimeout(timeout);}
              if(!settled)throw new Error("Pi did not report a settled turn.");
              callbacks?.onProviderFinished?.();
              const usage=piSessionUsage(await rpc("get_session_stats").catch(()=>undefined),id);
              if(usage)callbacks?.onUsage?.({threadId:id,turnId,total:usage,newThread:!input.providerSessionId});
              if (aborted || lastMessage?.stopReason === "aborted") throw new AgentProviderCancelledError({
                code: "PROVIDER_CANCELLED", provider: "pi", operation: "run", retryable: false, message: "Pi turn aborted.",
              });
              const response=Array.isArray(lastMessage?.content)?lastMessage.content.flatMap(part=>{
                const p=object(part);return p?.type==="text" && typeof p.text==="string"?[p.text]:[];
              }).join("\n"):"";
              if(!response || lastMessage?.stopReason==="error")throw new Error("Pi completed without a successful assistant response.");
              return {provider:this.provider,providerSessionId:id,finalResponse:response};
            } finally {
              child.stdin!.end();
              let timer:ReturnType<typeof setTimeout>|undefined;
              try{await Promise.race([exited,new Promise<void>(resolve=>{timer=setTimeout(resolve,3000);})]);}
              finally{if(timer)clearTimeout(timer);}
              if(child.exitCode===null&&child.signalCode===null){terminate();await exited;}
            }
          }catch(error){if(!requested)callbacks?.onNotRequested?.();throw error;}
          finally{active=undefined;}
        }})
      };
    }});
  }
}
