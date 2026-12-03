// Isolated demonstration only. No credentials, filesystem, or network calls.
const PAIR_TTL_MS = 2 * 60_000;
const HEARTBEAT_MAX_AGE_MS = 2 * 60_000;
const MAX_ATTEMPTS = 3;
const BROKER_STATES = new Set(["unconfigured", "invitation_needed", "provisioning", "online", "offline", "revoked"]);
const CONNECTOR_STATES = new Set(["unsupported", "idle", "starting", "running", "stopping", "failed"]);
export const PUBLIC_READ_ACTIONS = Object.freeze(["list_directory", "read", "search"]);
export const SAMPLE_FOLDERS = Object.freeze([
  Object.freeze({ id: "sample-project", label: "示例项目", detail: "合成目录，没有真实文件访问" }),
  Object.freeze({ id: "sample-notes", label: "示例笔记", detail: "单独选择，不自动包含其他文件夹" }),
]);
const folderNames = new Map(SAMPLE_FOLDERS.map(({ id, label }) => [id, label]));
const clients = new Map([["fixture-client", "演示 MCP 客户端"]]);
const code = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), byte => "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"[byte & 31]).join("");
const copy = value => structuredClone(value);

function reservedEndpoint(value) {
  if (typeof value !== "string") return undefined;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || !parsed.hostname.endsWith(".invalid") || parsed.port || parsed.username || parsed.password ||
      parsed.search || parsed.hash || parsed.pathname !== "/mcp") return undefined;
    return parsed.toString();
  } catch { return undefined; }
}

export function createCloudLinkDemo({ now = Date.now, nextId = () => crypto.randomUUID(), nextCode = code } = {}) {
  let broker = { mode: "mock", state: "unconfigured", verified: false };
  let connector = "idle", lastPublicUrl;
  const pending = new Map(), approved = new Map();
  const failure = message => { throw new Error(message); };
  function endpoint() {
    const heartbeat = typeof broker.lastHeartbeat === "string" ? Date.parse(broker.lastHeartbeat) : NaN;
    const healthy = heartbeat <= now() && now() - heartbeat <= HEARTBEAT_MAX_AGE_MS;
    const ready = connector === "running" && broker.state === "online" && broker.verified && healthy && broker.publicMcpUrl;
    return { state: broker.state === "online" && !ready ? "offline" : broker.state, connector,
      mode: "mock", verified: !!ready, publicMcpUrl: ready || undefined };
  }
  function expire() { for (const [id, item] of pending) if (item.expiresAt <= now()) pending.delete(id); }
  return {
    observeBroker(status) {
      if (status.mode !== "mock" || !BROKER_STATES.has(status.state)) failure("仅接受演示 Broker 状态。");
      const address = reservedEndpoint(status.publicMcpUrl);
      if (["unconfigured", "revoked"].includes(status.state) || (address && lastPublicUrl && address !== lastPublicUrl)) {
        pending.clear();
        for (const item of approved.values()) if (item.status === "approved") {
          item.status = "revoked";
          item.revokedAt = now();
        }
      }
      if (address) lastPublicUrl = address;
      broker = { mode: "mock", state: status.state, verified: status.verified === true,
        publicMcpUrl: address, lastHeartbeat: typeof status.lastHeartbeat === "string" ? status.lastHeartbeat : undefined };
    },
    observeConnector(state) {
      if (!CONNECTOR_STATES.has(state)) failure("连接器状态无效。");
      connector = state;
    },
    status() { expire(); return { endpoint: endpoint(),
      requests: [...pending.values()].map(({ id, client, expiresAt, actions }) => copy({ id, client, expiresAt, actions })),
      grants: [...approved.values()].map(copy), }; },
    request({ clientId, actions }) {
      expire();
      if (!endpoint().verified) failure("先完成演示端点验证。仅启动连接器还不够。");
      if (!clients.has(clientId)) failure("此演示不接受未登记客户端。");
      if (!Array.isArray(actions) || !actions.length || actions.some(action => !PUBLIC_READ_ACTIONS.includes(action))) {
        failure("此演示只接受列目录、读取和搜索请求。");
      }
      if (pending.size >= 8) failure("待确认请求过多，请先处理或等待过期。");
      const id = nextId();
      const item = { id, client: clients.get(clientId), actions: [...new Set(actions)], expiresAt: now() + PAIR_TTL_MS,
        verificationCode: nextCode(), attempts: 0, endpoint: endpoint().publicMcpUrl };
      if (pending.has(id) || approved.has(id)) failure("重复请求标识。");
      pending.set(id, item);
      // This is the remote simulator's view. Local status never includes its code.
      return copy({ id, client: item.client, verificationCode: item.verificationCode, expiresAt: item.expiresAt });
    },
    approve({ id, verificationCode, scopes }) {
      expire();
      const item = pending.get(id);
      if (!item) failure("请求已过期、取消或用过。");
      const active = endpoint();
      if (!active.verified || item.endpoint !== active.publicMcpUrl) failure("端点已不可用或已改变，请重新发起请求。");
      if (typeof verificationCode !== "string" || verificationCode.trim().toUpperCase() !== item.verificationCode) {
        if (++item.attempts >= MAX_ATTEMPTS) pending.delete(id);
        failure("配对码不匹配。请与发起请求的客户端核对。");
      }
      if (!Array.isArray(scopes) || !scopes.length) failure("至少选择一个文件夹和一项访问权限。");
      const seen = new Set();
      const grants = scopes.map(scope => {
        if (!folderNames.has(scope.folderId) || seen.has(scope.folderId) || !Array.isArray(scope.actions) || !scope.actions.length ||
          scope.actions.some(action => !item.actions.includes(action))) failure("权限超出客户端请求或文件夹选择无效。");
        seen.add(scope.folderId);
        return { folderId: scope.folderId, label: folderNames.get(scope.folderId), actions: [...new Set(scope.actions)] };
      });
      const grant = { id, client: item.client, endpoint: item.endpoint, scopes: grants, status: "approved", approvedAt: now() };
      pending.delete(id);
      approved.set(id, grant);
      return copy(grant);
    },
    dismiss(id) { return pending.delete(id); },
    revoke(id) {
      const item = approved.get(id);
      if (!item || item.status === "revoked") return false;
      item.status = "revoked";
      item.revokedAt = now();
      return true;
    },
    tryFixtureCall({ id, folderId, action }) {
      const item = approved.get(id), current = endpoint();
      if (!current.verified || !item || item.status !== "approved" || item.endpoint !== current.publicMcpUrl ||
        !item.scopes.some(scope => scope.folderId === folderId && scope.actions.includes(action))) return { allowed: false, simulated: true };
      item.lastSimulatedCall = { folderId, action, at: now() };
      return { allowed: true, simulated: true, result: "模拟权限校验通过。未读取真实文件，也没有云端请求。" };
    },
  };
}
