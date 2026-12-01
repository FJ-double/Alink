import { randomUUID } from "node:crypto";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { resourceUrlFromServerUrl } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import type { Response } from "express";
import type { ServerConfig } from "./config.js";
import { WorkLedger } from "./work-ledger.js";
import { ProcessSessionManager } from "./process-sessions.js";
import { NativeDocumentExecutor } from "./native-document-executor.js";
import { NativeDocumentJobs } from "./native-document-jobs.js";
import { SingleUserOAuthProvider } from "./oauth-provider.js";
import { StaticTokenStore } from "./static-token-store.js";
import { createMcpTokenVerifier, restrictMcpTools, staticTokenAllowedTools } from "./static-token-auth.js";
import { compileMcpRegistrationSurface, createModernMcpServerAdapter } from "./mcp-modern-server.js";
import { ConflictingToolAliasError, normalizeCachedToolCall } from "./mcp-cached-arguments.js";
import { traceMcpRequest } from "./mcp-request-diagnostics.js";
import { recordMcpBoundaryError, type ServerDiagnostics } from "./server-diagnostics.js";
import { logEvent, requestPath, requestIp } from "./logger.js";
import { registerLiteTools, liteInstructions } from "./tool-surfaces/lite.js";
import { registerLiteAgentTool } from "./tool-surfaces/lite-agent.js";
import { registerNativeDocumentTools } from "./tool-surfaces/native-documents.js";
import { registerSystemProcessTool } from "./tool-surfaces/terminal-sessions.js";
import { ToolActivityTracker, withTrackedToolHandlers } from "./tool-activity.js";
import { DEVSPACE_VERSION } from "./version.js";
import { hasAlinkWork } from "./alink-lifecycle-lock.js";

function rpcError(res: Response, status: number, code: number, message: string) {
  res.status(status).json({ jsonrpc: "2.0", error: { code, message }, id: null });
}

/** Standalone Alink transport: no project registry, console, worktree or UI assets. */
export function createAlinkServer(config: ServerConfig, options: { diagnostics?: Pick<ServerDiagnostics,"record"> } = {}) {
  if (config.toolMode !== "lite") throw new Error("Alink requires Lite configuration.");
  const app = createMcpExpressApp({ host: config.host,
    ...(config.allowedHosts.includes("*") ? {} : { allowedHosts: config.allowedHosts }) });
  const mcpUrl = new URL("/mcp", config.publicBaseUrl);
  const resourceServerUrl = resourceUrlFromServerUrl(mcpUrl);
  const oauthProvider = new SingleUserOAuthProvider(config.oauth, mcpUrl, config.stateDir);
  const staticTokenStore = config.staticTokens?.enabled ? new StaticTokenStore(config.stateDir) : undefined;
  const bearerAuth = requireBearerAuth({
    verifier: createMcpTokenVerifier(oauthProvider, staticTokenStore, resourceServerUrl, config.oauth.scopes[0] ?? "alink"),
    requiredScopes: [config.oauth.scopes[0] ?? "alink"],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceServerUrl),
  });
  const managedWindowsCommands = process.platform === "win32" && process.arch === "x64" &&
    process.env.TASKQUAY_EXPERIMENTAL_MANAGED_WINDOWS_COMMANDS !== "0";
  const processSessions = new ProcessSessionManager({ stateDir: config.stateDir, managedWindowsCommands,
    posixCommandRecovery: process.platform === "darwin" || process.platform === "linux",
    posixAgentRecovery: process.platform === "darwin",
    allowLegacySessionId: managedWindowsCommands, diagnostics: (event, fields, level) => options.diagnostics
      ? options.diagnostics.record(event, fields, level) : logEvent(config.logging, level, event, fields) });
  const tracker = new ToolActivityTracker();
  const documents = new NativeDocumentExecutor();
  const jobs = new NativeDocumentJobs({
    stateDir: config.stateDir,
    ...(process.platform === "darwin" ? { workspaceClaims: {
      acquire: (root, id, write) => processSessions.acquireDocumentClaim(root, id, write),
      recover: ids => processSessions.recoverDocumentClaims(ids),
    } } : {}),
  });
  const bind = compileMcpRegistrationSurface(target => {
    const tracked = withTrackedToolHandlers(target, tracker.track);
    const server = config.liteAllowedTools === undefined ? tracked : restrictMcpTools(tracked, config.liteAllowedTools);
    const context = { server, config, processSessions };
    registerLiteTools(context);
    registerLiteAgentTool(context);
    registerNativeDocumentTools(context, documents, jobs);
    registerSystemProcessTool(server);
  });
  const logError = (error: Error) => recordMcpBoundaryError("mcp_handler_error", error, config.logging, options.diagnostics);
  const handler = createMcpHandler(async ({ authInfo }) => {
    const adapter = createModernMcpServerAdapter({ name: "alink", title: "Alink", version: DEVSPACE_VERSION,
      description: "Direct tools for authorized local directories." }, { instructions: liteInstructions() });
    const allowed = staticTokenAllowedTools(authInfo);
    bind(allowed === undefined ? adapter.registrationTarget : restrictMcpTools(adapter.registrationTarget, allowed));
    return adapter.server;
  }, { legacy: "stateless", onerror: logError });
  const nodeHandler = toNodeHandler(handler, { onerror: logError });
  if (config.logging.trustProxy) app.set("trust proxy", true);
  app.use((req,res,next) => {
    const requestId = randomUUID();
    const started = performance.now();
    res.locals.requestId = requestId;
    res.on("finish", () => {
      if (config.logging.requests) logEvent(config.logging,"info","http_request",{
        requestId, method:req.method, path:requestPath(req), status:res.statusCode,
        durationMs:Math.round(performance.now()-started), ip:requestIp(req,config.logging.trustProxy),
      });
    });
    next();
  });
  app.use(mcpAuthRouter({ provider: oauthProvider, issuerUrl:new URL(config.publicBaseUrl),
    baseUrl:new URL(config.publicBaseUrl), resourceServerUrl, scopesSupported:config.oauth.scopes, resourceName:"Alink" }));
  app.get("/healthz", (_req,res) => { res.json({ ok:true, name:"alink" }); });
  app.all("/mcp", async (req,res) => {
    const requestId = res.locals.requestId as string;
    if (config.logging.requests) traceMcpRequest(req,res,requestId,(event,fields,level="info") =>
      options.diagnostics ? options.diagnostics.record(event,fields,level) : logEvent(config.logging,level,event,fields));
    await new Promise<void>((resolve,reject) => bearerAuth(req,res,(error?:unknown)=>error?reject(error):resolve()));
    if (res.headersSent) return;
    if (!req.auth?.resource || !oauthProvider.isResourceAllowed(req.auth.resource)) {
      rpcError(res,401,-32001,"Unauthorized"); return;
    }
    try {
      const body = normalizeCachedToolCall(req.body);
      const call = body as { method?:string; params?:{name?:unknown} } | null;
      const allowed = staticTokenAllowedTools(req.auth);
      if (call?.method === "tools/call" && typeof call.params?.name === "string" &&
        ((allowed !== undefined && !allowed.includes(call.params.name)) ||
          (config.liteAllowedTools !== undefined && !config.liteAllowedTools.includes(call.params.name)))) {
        logEvent(config.logging,"warn","static_token_tool_denied",{requestId,tokenId:req.auth?.extra?.staticTokenId,tool:call.params.name});
        rpcError(res,403,-32003,"Tool is not allowed for this token"); return;
      }
      await nodeHandler(req,res,body);
    } catch(error) {
      if(error instanceof ConflictingToolAliasError) {
        if(!res.headersSent) rpcError(res,400,-32602,error.message);
        return;
      }
      recordMcpBoundaryError("mcp_request_error",error,config.logging,options.diagnostics,requestId);
      if(!res.headersSent) rpcError(res,500,-32603,"Internal server error");
    }
  });
  let closing: Promise<void> | undefined;
  return {app,config,pauseIfIdle:()=>{
    if(!tracker.pauseIfIdle()) return false;
    try {
      const ledger=new WorkLedger(config.stateDir);
      try {
        const busy=processSessions.hasActiveSessions || jobs.diagnostics().active>0 || hasAlinkWork(ledger.db);
        if(!busy) return true;
      } finally {ledger.close();}
    } catch {/* unproven idle state */}
    tracker.resume(); return false;
  },resumeAdmission:()=>tracker.resume(),close:()=>closing??=(async()=>{
    try {await handler.close();} catch(error) {logError(error instanceof Error?error:new Error("MCP close failed"));}
    await tracker.waitForIdle();
    await jobs.close(); await documents.close();
    processSessions.shutdown(); oauthProvider.close(); staticTokenStore?.close();
  })()};
}
