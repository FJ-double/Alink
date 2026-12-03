import { createCloudLinkDemo, PUBLIC_READ_ACTIONS, SAMPLE_FOLDERS } from "./model.mjs";

const model = createCloudLinkDemo();
const address = "https://device-8p4m.alink-demo.invalid/mcp";
const actions = { list_directory: "列出内容", read: "读取文件", search: "搜索文本" };
const connectorText = { unsupported: "不支持", idle: "未启动", starting: "正在启动", running: "模拟运行中", stopping: "正在停止", failed: "启动失败" };
const endpointText = { unconfigured: "未配置", invitation_needed: "等待邀请", provisioning: "模拟地址已分配，待检查",
  online: "模拟检查通过，不代表公网可用", offline: "未验证或离线", revoked: "已撤销" };
const $ = id => document.getElementById(id);
const el = (tag, text) => { const item = document.createElement(tag); if (text !== undefined) item.textContent = text; return item; };
const say = message => { $("feedback").textContent = message; };
let remote, shownRequest;

function render() {
  const state = model.status(), point = state.endpoint;
  $("connector-status").textContent = connectorText[point.connector];
  $("endpoint-status").textContent = endpointText[point.state];
  $("endpoint-url").value = point.publicMcpUrl ?? "";
  $("copy-url").disabled = !point.verified;
  $("connector").disabled = point.state === "unconfigured" || point.connector === "running";
  $("probe").disabled = point.connector !== "running";
  $("offline").disabled = point.connector !== "running";
  $("request").disabled = !point.verified || state.requests.length > 0;
  const request = state.requests[0];
  if (remote && !state.requests.some(item => item.id === remote.id)) remote = undefined;
  $("remote-detail").hidden = !remote;
  $("remote-code").textContent = remote?.verificationCode ?? "";
  $("request-panel").hidden = !request;
  $("waiting").hidden = !!request;
  $("approve").disabled = !point.verified;
  if (shownRequest !== request?.id) {
    shownRequest = request?.id;
    $("verification").value = "";
    $("scopes").replaceChildren();
    if (request) {
      $("client-name").textContent = request.client;
      $("requested").textContent = "请求权限：「" + request.actions.map(action => actions[action]).join("、") + "」";
      for (const folder of SAMPLE_FOLDERS) {
        const fields = el("fieldset"); fields.append(el("legend", folder.label), el("p", folder.detail));
        for (const action of request.actions) {
          const check = el("input"); check.type = "checkbox"; check.name = folder.id; check.value = action;
          const label = el("label"); label.append(check, document.createTextNode(actions[action])); fields.append(label);
        }
        $("scopes").append(fields);
      }
    }
  }
  $("grants").replaceChildren();
  if (!state.grants.length) $("grants").append(el("p", "没有已批准的权限。"));
  for (const item of state.grants) {
    const card = el("article"); card.className = "grant";
    const summary = item.status === "revoked" ? "权限已撤销" : point.verified ? "已批准（未连接真实客户端）" : "已批准，演示端点离线";
    card.append(el("strong", item.client + " · " + summary));
    for (const scope of item.scopes) card.append(el("p", scope.label + "：" + scope.actions.map(action => actions[action]).join("、")));
    if (item.lastSimulatedCall) card.append(el("p", "最近模拟：" + actions[item.lastSimulatedCall.action] + " · 未访问真实文件"));
    if (item.status !== "revoked") {
      const controls = el("div"); controls.className = "row controls";
      const check = el("button", "模拟调用选中的权限"); check.disabled = !point.verified;
      check.onclick = () => {
        const first = item.scopes[0];
        const result = model.tryFixtureCall({ id: item.id, folderId: first.folderId, action: first.actions[0] });
        say(result.allowed ? result.result : "模拟调用被拒绝。"); render();
      };
      const revoke = el("button", "撤销该客户端权限");
      revoke.onclick = () => { if (confirm("撤销该客户端的所有演示目录权限？")) { model.revoke(item.id); say("演示权限已撤销。"); render(); } };
      controls.append(check, revoke); card.append(controls);
    }
    $("grants").append(card);
  }
}

$("allocate").onclick = () => {
  model.observeBroker({ mode: "mock", state: "provisioning", verified: false, publicMcpUrl: address });
  say("模拟地址已分配。连接器和端点尚未验证。"); render();
};
$("connector").onclick = () => { model.observeConnector("running"); say("连接器模拟运行中。还没有通过端点检查。"); render(); };
$("probe").onclick = () => {
  model.observeBroker({ mode: "mock", state: "online", verified: true, publicMcpUrl: address, lastHeartbeat: new Date().toISOString() });
  say("演示端点检查通过。这个地址不可用于真实客户端。"); render();
};
$("offline").onclick = () => { model.observeConnector("idle"); say("连接器已模拟离线，暂停演示调用。"); render(); };
$("copy-url").onclick = async () => {
  const { publicMcpUrl } = model.status().endpoint;
  if (!publicMcpUrl) return;
  try { await navigator.clipboard.writeText(publicMcpUrl); say("已复制不可用的演示地址。"); }
  catch { $("endpoint-url").select(); say("请选择复制。此地址只用于演示。"); }
};
$("request").onclick = () => {
  try { remote = model.request({ clientId: "fixture-client", actions: [...PUBLIC_READ_ACTIONS] }); say("已创建待确认请求。请在本机卡片输入短期配对码。"); render(); }
  catch (error) { say(error.message); render(); }
};
$("approve").onclick = () => {
  if (!shownRequest) return;
  const scopes = SAMPLE_FOLDERS.map(folder => ({ folderId: folder.id,
    actions: Array.from($("scopes").querySelectorAll("input:checked"), check => [check.name, check.value])
      .filter(([name]) => name === folder.id).map(([, value]) => value) })).filter(scope => scope.actions.length);
  try {
    model.approve({ id: shownRequest, verificationCode: $("verification").value, scopes });
    say("只批准了选中的演示目录和读取类操作。没有接入真实云端客户端。"); render();
  } catch (error) { say(error.message); render(); }
};
$("deny").onclick = () => { if (shownRequest) model.dismiss(shownRequest); say("已拒绝请求，未授予任何权限。"); render(); };
// Age broker heartbeats and pending requests without resetting an in-progress owner selection.
setInterval(() => {
  const state = model.status();
  if ((shownRequest && !state.requests.some(item => item.id === shownRequest)) ||
    (!!$("endpoint-url").value !== state.endpoint.verified)) render();
}, 1000);
render();
