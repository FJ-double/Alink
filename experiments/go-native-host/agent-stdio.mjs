import { existsSync, lstatSync, readFileSync } from "node:fs";
import { createRequire, enableCompileCache } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";

// The caller owns this pipe and supplies the already-authenticated client identity.
const pack = resolve(process.argv[2]);
const inline = process.argv[3] === "--inline";
const mutationsOnly = process.argv[3] === "--mutation";
const commandsOnly = process.argv[3] === "--commands";
const documentsOnly = process.argv[3] === "--documents";
const oauthOnly = process.argv[3] === "--oauth";
const adminOnly = process.argv[3] === "--admin";
const toolWorker = mutationsOnly || commandsOnly || documentsOnly || oauthOnly || adminOnly;
if (!inline && !toolWorker && process.argv[3] !== "--mcp") throw new Error("Alink worker mode is required");
if (documentsOnly || oauthOnly || adminOnly) console.log = console.error;
if (!toolWorker && !process.env.NODE_COMPILE_CACHE) {
  const cache = join(pack, ".agent-compile-cache");
  try {
    if (lstatSync(cache, { throwIfNoEntry: false })?.isDirectory()) enableCompileCache(cache);
  } catch { /* The Agent can start without the optional cache. */ }
}
const mutationBundle = "alink-mutation-worker";
// Bundled document startup reduced cold admission time on Windows.
const bundledModules = (mutationsOnly || (documentsOnly && process.platform === "win32")) &&
  existsSync(join(pack, "dist", mutationBundle + ".js"))
  ? new Set(["alink-home", "mcp-modern-server", ...(mutationsOnly ? ["execution-coordinator", "tool-surfaces/lite"] : [])])
  : undefined;
const load = name => import(pathToFileURL(join(pack, "dist", (bundledModules?.has(name) ? mutationBundle : name) + ".js")));
const [{ loadAlinkConfigSnapshot }, agentTool, bridge, localAgent, lifecycle, agentConfig] = await Promise.all([
  load("alink-home"), toolWorker ? undefined : load("tool-surfaces/lite-agent"),
  load("mcp-modern-server"),
  toolWorker ? undefined : load("local-agent-client"),
  toolWorker ? undefined : load("local-agent-daemon-lifecycle"),
  inline ? load("local-agent-config") : undefined,
]);
const require = createRequire(join(pack, "package.json"));
// Older prepared packages can still run through the experimental Agent entry.
const stdio = await bridge.loadStdioWorkerRuntime?.();
const { object, string, enum: enumeration, unknown } = stdio?.zod ?? require("zod/v4");
const { StdioServerTransport } = stdio ?? await import(pathToFileURL(require.resolve("@modelcontextprotocol/server/stdio")));
const configPath = join(process.env.ALINK_HOME, "config.jsonc");
const agentName = "agent_task";
let config, agents, coordinator, agentRegistration;
async function initialize(snapshot) {
  config = loadAlinkConfigSnapshot(process.env, snapshot.toString("utf8")).config;
  config.liteAgentAdmission = () => {
    if (!snapshot.equals(readFileSync(configPath))) throw new Error("Alink settings are pending; restart the service to apply them");
  };
  if (mutationsOnly || !toolWorker) {
    coordinator = new (await load("execution-coordinator")).ExecutionCoordinator(config.stateDir);
    process.once("exit", () => coordinator.close());
  }
  agents = inline ? inlineAgentClient() : undefined;
  agentTool?.registerLiteAgentTool({
    server: { registerTool(name, definition, handler) {
      if (name !== agentName) throw new Error("Unexpected Agent registration");
      agentRegistration = { handler, input: object(definition.inputSchema) };
    } },
    config,
    processSessions: { executionCoordinator: coordinator },
  }, agents);
}
function clientAuth(clientId, tool = agentName) {
  if (typeof clientId !== "string" || !clientId) throw new Error("Invalid trusted tool identity");
  if (config.liteAllowedTools && !config.liteAllowedTools.includes(tool)) throw new Error(`${tool} is disabled`);
  return { clientId };
}

async function privateHTTP(mount, options = {}) {
  const { default: express } = await import(pathToFileURL(require.resolve("express")));
  const key = randomBytes(32).toString("base64url");
  const secret = Buffer.from(key);
  const app = express();
  app.use((req, res, next) => {
    const supplied = Buffer.from(req.get("x-alink-oauth-bridge") ?? "");
    if (supplied.length !== secret.length || !timingSafeEqual(supplied, secret)) {
      res.sendStatus(403);
      return;
    }
    next();
  });
  const dispose = await mount(app, express);
  const listener = createServer(options, app).listen(0, "127.0.0.1");
  try {
    await once(listener, "listening");
    return { port: listener.address().port, key, close: async () => {
      try { await new Promise((done, failed) => listener.close(error => error ? failed(error) : done())); }
      finally { dispose(); }
    } };
  } catch (error) {
    dispose();
    throw error;
  }
}

async function oauthWorker() {
  const { createAlinkOAuth } = await load("alink-oauth");
  return privateHTTP((app, express) => {
    const { provider, bearerAuth, router } = createAlinkOAuth(config);
    app.use(express.json());
    app.post("/alink-internal/verify", bearerAuth, (req, res) => {
      if (!req.auth?.resource || !provider.isResourceAllowed(req.auth.resource)) { res.sendStatus(401); return; }
      res.json({ client_id: req.auth.clientId });
    });
    app.use(router);
    return () => provider.close();
  });
}

async function adminWorker() {
  const { createAlinkAdmin } = await load("alink-admin");
  return privateHTTP(app => {
    const admin = createAlinkAdmin(config, undefined, undefined,
      req => JSON.parse(Buffer.from(req.get("x-alink-admin-runtime"), "base64").toString("utf8")));
    app.use(admin.app);
    return admin.close;
  }, { maxHeaderSize: 1024 * 1024 });
}

async function loadMutationTools() {
  const { registerLiteTools } = await load("tool-surfaces/lite");
  const Database = require("better-sqlite3");
  const prefix = "alink-node-mutation-v1:";
  const owner = prefix + coordinator.managedOwnerId;
  let lease, activeMutations = 0;
  async function mutate(workspaceRoot, operation) {
    if (!lease) {
      const opened = new Database(join(config.stateDir, "alink-bridge-mutation.sqlite"), { timeout: 0 });
      try {
        opened.exec("BEGIN IMMEDIATE");
        coordinator.withManagedState(db => db.prepare(`delete from execution_claims
          where owner_id glob ? and kind='mutation' and access_mode='write' and execution_id is null`).run(prefix + "*"));
        lease = opened;
      } catch (error) {
        opened.close();
        throw error;
      }
    }
    activeMutations++;
    let claimId;
    try {
      // Publish the ordinary Node claim and its recoverable ownership together.
      claimId = coordinator.withManagedState(db => {
        const claim = coordinator.acquire({ workspaceRoot, kind: "mutation" });
        const tagged = db.prepare("update execution_claims set owner_id=? where id=? and owner_id=?")
          .run(owner, claim.id, coordinator.managedOwnerId);
        if (tagged.changes !== 1) throw new Error("Could not record the mutation lease owner");
        return claim.id;
      });
      return await operation();
    } finally {
      try {
        if (claimId) coordinator.withManagedState(db =>
          db.prepare("delete from execution_claims where id=? and owner_id=?").run(claimId, owner));
      } finally {
        if (--activeMutations === 0) {
          lease.close();
          lease = undefined;
        }
      }
    }
  }
  return registerWorkerTools(["write", "apply_patch"], { executionCoordinator: coordinator, mutate }, registerLiteTools);
}

function registerWorkerTools(names, processSessions, registerLiteTools) {
  const handlers = new Map();
  registerLiteTools({
    server: { registerTool(tool, definition, run) {
      if (names.includes(tool)) {
        const inputSchema = object(definition.inputSchema);
        handlers.set(tool, async (input, extra) => run(await inputSchema.parseAsync(input), extra));
      }
    } },
    config,
    processSessions,
  });
  return handlers;
}

const commandNames = ["exec_command", "write_stdin", "terminal_sessions", "recover_tasks", "system_processes"];

async function commandWorker() {
  const [{ ProcessSessionManager }, { registerLiteTools }, { registerSystemProcessTool }] =
    await Promise.all([load("process-sessions"), load("tool-surfaces/lite"), load("tool-surfaces/terminal-sessions")]);
  const managedWindowsCommands = process.platform === "win32" && process.arch === "x64" &&
    process.env.TASKQUAY_EXPERIMENTAL_MANAGED_WINDOWS_COMMANDS !== "0";
  const manager = new ProcessSessionManager({
    stateDir: config.stateDir, managedWindowsCommands,
    // This worker has no console. Avoid creating one for each Job bootstrap.
    hideWindowsCommandRunner: true,
    posixCommandRecovery: process.platform === "darwin" || process.platform === "linux",
    posixAgentRecovery: process.platform === "darwin", allowLegacySessionId: managedWindowsCommands,
  });
  const scopes = new Set();
  const handlers = registerWorkerTools(commandNames, {
    executionCoordinator: manager.executionCoordinator,
    start(input) {
      scopes.add(input.workspaceId);
      return manager.start(input);
    },
    write: manager.write.bind(manager),
    listOwnedSessions: manager.listOwnedSessions.bind(manager),
    terminate: manager.terminate.bind(manager),
    recoverTasks: manager.recoverTasks.bind(manager),
  }, context => { registerLiteTools(context); registerSystemProcessTool(context.server); });
  return {
    handlers,
    idle() {
      // The original manager also retains completed receipts for later polls.
      for (const scope of scopes) {
        if (manager.listOwnedSessions(scope).length === 0) scopes.delete(scope);
      }
      return !manager.hasActiveSessions && scopes.size === 0;
    },
    close: () => manager.shutdown(),
  };
}

async function documentWorker() {
  const [{ ProcessSessionManager }, { createAlinkDocumentJobs }, { NativeDocumentExecutor }, { registerNativeDocumentTools }] =
    await Promise.all(["process-sessions", "native-document-jobs", "native-document-executor",
      "tool-surfaces/native-documents"].map(load));
  const sessions = new ProcessSessionManager({ stateDir: config.stateDir });
  const jobs = createAlinkDocumentJobs(config.stateDir, sessions);
  const executor = new NativeDocumentExecutor();
  async function close() {
    try { await jobs.close(); }
    finally {
      try { await executor.close(); }
      finally { sessions.shutdown(); }
    }
  }
  try {
    await jobs.waitUntilReady();
    const handlers = registerWorkerTools(["document_tool"], sessions,
      context => registerNativeDocumentTools(context, executor, jobs));
    return { handlers, idle: () => jobs.diagnostics().active === 0, close };
  } catch (error) {
    await close();
    throw error;
  }
}

function inlineAgentClient() {
  const { lockPath } = lifecycle.localAgentDaemonPaths(config.stateDir);
  let daemon;
  return new localAgent.LocalAgentClient({
    configDir: config.configDir,
    stateDir: config.stateDir,
    configRevision: agentConfig.localAgentProviderConfigRevision(config.subagents),
    embeddedLookup(revision, id, scope, omitResponse) {
      return daemon?.getEmbedded(revision, id, scope, omitResponse);
    },
    spawnDaemon() {
      // An older process may be publishing or recovering the existing lock.
      // Let the ordinary daemon startup arbitrate that path independently.
      if (existsSync(lockPath)) {
        localAgent.spawnLocalAgentDaemon(config.configDir);
        return;
      }
      const started = load("local-agent-daemon-main").then(module => { daemon = module.embeddedAgentDaemon; });
      void started.catch(error => { console.error(error.message); });
      return started;
    },
  });
}

const { server, registrationTarget } = bridge.createModernMcpServerAdapter({ name: "alink-agent-bridge", version: "1" });
let bound = false;
let active = 0;
let mutationTools;
let httpWorker;
function requireBound() {
  if (!bound) throw new Error("Alink worker has no host configuration");
}
registrationTarget.registerTool("alink_bridge_bind", { inputSchema: { snapshot: string() } }, async input => {
  if (bound) throw new Error("Alink worker configuration is already bound");
  await initialize(Buffer.from(input.snapshot, "base64"));
  bound = true;
  if (oauthOnly || adminOnly) {
    const { port, key } = await (httpWorker = adminOnly ? adminWorker() : oauthWorker());
    return { content: [], structuredContent: { port, key } };
  }
  return { content: [{ type: "text", text: "ready" }] };
});
if (!toolWorker) registrationTarget.registerTool(agentName, { inputSchema: { arguments: unknown() } }, async (input, extra) => {
  requireBound();
  const authInfo = clientAuth(extra._meta?.["alink.internal/clientId"]);
  active++;
  try { return await agentRegistration.handler(await agentRegistration.input.parseAsync(input.arguments), { ...extra, authInfo }); }
  finally { active--; }
});
if (mutationsOnly) registrationTarget.registerTool("alink_bridge_mutation", {
  inputSchema: { name: enumeration(["write", "apply_patch"]), arguments: unknown() },
}, async (input, extra) => {
  requireBound();
  const authInfo = clientAuth(extra._meta?.["alink.internal/clientId"], input.name);
  active++;
  try {
    const tools = await (mutationTools ??= loadMutationTools());
    requireBound();
    return await tools.get(input.name)(input.arguments, { ...extra, authInfo });
  } finally {
    active--;
  }
});
let commands;
let closing = false;
const workerCalls = new Set();
async function trackWorkerCall(call) {
  workerCalls.add(call);
  try { return await call; }
  finally { workerCalls.delete(call); }
}
function workerAuth(input, extra) {
  if (closing) throw new Error("Alink tool worker is stopping");
  requireBound();
  return clientAuth(extra._meta?.["alink.internal/clientId"], input.name);
}
if (commandsOnly) {
  registrationTarget.registerTool("alink_bridge_command", {
    inputSchema: { name: enumeration(commandNames), arguments: unknown() },
  }, async (input, extra) => {
    const authInfo = workerAuth(input, extra);
    return trackWorkerCall((async () => {
      const worker = await (commands ??= commandWorker());
      requireBound();
      return worker.handlers.get(input.name)(input.arguments, { ...extra, authInfo });
    })());
  });
  registrationTarget.registerTool("alink_bridge_commands_idle", { inputSchema: {} }, async () => {
    // This is a lifecycle check. It must still work after a config edit.
    return { content: [], structuredContent: {
      idle: workerCalls.size === 0 && (!commands || (await commands).idle()),
    } };
  });
}
let documents, documentsClosing;
async function openDocuments() {
  await documentsClosing;
  return documents ??= documentWorker().catch(error => { documents = undefined; throw error; });
}
async function closeDocuments() {
  if (!documents) return documentsClosing;
  documentsClosing = documents.then(worker => worker.close());
  documents = undefined;
  try { await documentsClosing; }
  finally { documentsClosing = undefined; }
}
if (documentsOnly) {
  registrationTarget.registerTool("alink_bridge_document", {
    inputSchema: { name: enumeration(["document_tool"]), arguments: unknown() },
  }, async (input, extra) => {
    const authInfo = workerAuth(input, extra);
    return trackWorkerCall((async () => {
      const worker = await openDocuments();
      requireBound();
      return worker.handlers.get(input.name)(input.arguments, { ...extra, authInfo });
    })());
  });
  registrationTarget.registerTool("alink_bridge_recover_documents", { inputSchema: {} }, async () => {
    requireBound();
    await openDocuments();
    return { content: [] };
  });
  registrationTarget.registerTool("alink_bridge_documents_close_idle", { inputSchema: {} }, async () => {
    const idle = workerCalls.size === 0 && (!documents || (await documents).idle());
    if (idle) await closeDocuments();
    return { content: [], structuredContent: { idle } };
  });
}
if (!toolWorker) {
  registrationTarget.registerTool("alink_bridge_stop_idle", { inputSchema: {} }, async () => {
    requireBound();
    if (active > 0) throw new Error("Agent requests are active");
    const { lockPath } = lifecycle.localAgentDaemonPaths(config.stateDir);
    if (existsSync(lockPath)) {
      const control = agents ?? localAgent.createLocalAgentClient(config);
      const stopped = await control.stop(true);
      if (stopped.isErr()) throw new Error(stopped.error.message);
    }
    return { content: [{ type: "text", text: "stopped" }] };
  });
}
const closed = new Promise(done => process.stdin.once("end", done));
await server.connect(new StdioServerTransport());
await closed;
closing = true;
await Promise.allSettled(workerCalls);
if (commands) {
  // A disconnect can arrive while Windows is still arming its native Job.
  try { (await commands).close(); } catch (error) { console.error(error.message); }
}
if (documentsOnly) await closeDocuments().catch(error => console.error(error.message));
if (httpWorker) {
  try { await (await httpWorker).close(); } catch (error) { console.error(error.message); }
}
await server.close();
