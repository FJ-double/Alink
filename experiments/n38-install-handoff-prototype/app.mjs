const get = id => document.getElementById(id);
const radios = [...get("modes").querySelectorAll("input")];
const seed = () => ({ mode:"bought", bound:false, tunnel:"not_checked", mcp:"not_tested", granted:false, host:null });
let state = seed();
function report(message, error = false) {
  get("message").textContent = message;
  get("message").dataset.tone = error ? "error" : "info";
}
function clearInputs() { get("code").value = ""; get("hostname").value = ""; get("credential").value = ""; }
function render() {
  for (const radio of radios) {
    radio.checked = radio.value === state.mode;
    radio.disabled = state.bound;
  }
  get("bought-form").hidden = state.mode !== "bought";
  get("byo-form").hidden = state.mode !== "byo";
  for (const id of ["code","activate","hostname","credential","save-byo"]) get(id).disabled = state.bound;
  const online = state.tunnel === "online";
  const passed = state.mcp === "passed";
  get("device-state").textContent = state.bound ? "设备已绑定" : "未绑定";
  get("tunnel-state").textContent = online ? "隧道在线" : state.tunnel === "offline" ? "已掉线" : "未上线";
  get("mcp-state").textContent = passed ? "MCP 可达" : state.mcp === "failed" ? "检查失败" : "未验证";
  get("stage-device").dataset.good = state.bound;
  get("stage-tunnel").dataset.good = online;
  get("stage-mcp").dataset.good = passed;
  get("grant").disabled = !state.bound;
  get("grant").textContent = state.granted ? "撤销文件夹授权" : "确认授权此文件夹";
  get("access-note").textContent = state.granted ? "已授权：仅可读取工作资料。你可以随时撤销。" :
    state.bound ? "尚未授权。请核对范围后再确认。" : "先绑定本机，再确认要开放的目录。";
  const shareable = state.bound && state.granted && online && passed;
  get("endpoint").hidden = !shareable;
  get("mcp-address").textContent = shareable ? "https://" + state.host + "/mcp" : "";
  get("simulate-online").disabled = !state.bound || online;
  get("simulate-offline").disabled = !online;
  get("simulate-probe").disabled = !online || !state.granted || passed;
  get("simulate-probe-fail").disabled = !online || !state.granted || state.mcp === "failed";
}
for (const radio of radios) radio.addEventListener("change", () => {
  if (state.bound || !radio.checked) return;
  state.mode = radio.value;
  clearInputs();
  report("");
  render();
});
function bind(host) {
  state.bound = true;
  state.host = host;
  report("设备已绑定；这不代表隧道已经连通。");
  render();
}
get("bought-form").addEventListener("submit", event => {
  event.preventDefault();
  if (state.bound || state.mode !== "bought") return;
  const accepted = get("code").value.trim().toUpperCase() === "ALINK-DEMO-7K2Q";
  clearInputs();
  if (!accepted) { report("演示激活码无效。请使用下方示例。", true); return; }
  bind("d-0000000000000000000000000000a038.connect.alink.invalid");
});
get("byo-form").addEventListener("submit", event => {
  event.preventDefault();
  if (state.bound || state.mode !== "byo") return;
  const host = get("hostname").value.trim().toLowerCase();
  const accepted = get("credential").value === "DEMO-OWN-TUNNEL";
  get("credential").value = "";
  if (!accepted || !/^(?:[a-z0-9](?:[a-z0-9-]{0,60}[a-z0-9])?\.)+invalid$/.test(host)) {
    report("只接受 .invalid 演示主机名和页面标注的演示凭据。", true);
    return;
  }
  clearInputs();
  bind(host);
});
get("grant").addEventListener("click", () => {
  if (!state.bound) return;
  state.granted = !state.granted;
  state.mcp = "not_tested";
  report(state.granted ? "已确认只读范围；还需验证 MCP 可达性。" : "授权已撤销；演示地址已隐藏。");
  render();
});
get("simulate-online").addEventListener("click", () => {
  if (!state.bound) return;
  state.tunnel = "online";
  state.mcp = "not_tested";
  report("隧道已上线；还需单独验证 MCP。");
  render();
});
get("simulate-offline").addEventListener("click", () => {
  if (state.tunnel !== "online") return;
  state.tunnel = "offline";
  state.mcp = "not_tested";
  report("隧道已掉线；演示地址已隐藏。", true);
  render();
});
for (const [id, result] of [["simulate-probe","passed"],["simulate-probe-fail","failed"]])
  get(id).addEventListener("click", () => {
    if (state.tunnel !== "online" || !state.granted) return;
    state.mcp = result;
    report(result === "passed" ? "MCP 演示检查通过，仅开放已选的只读目录。" : "MCP 检查未通过，暂不提供地址。", result === "failed");
    render();
  });
get("reset").addEventListener("click", () => {
  state = seed();
  clearInputs();
  report("");
  render();
});
render();
