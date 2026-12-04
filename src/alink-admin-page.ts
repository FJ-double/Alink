export const ALINK_ADMIN_HTML = String.raw`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Alink · 本地管理</title>
<style>
:root{color-scheme:dark;font-family:system-ui,sans-serif;background:#111318;color:#e5e7eb;font-size:14px}*{box-sizing:border-box}
body{margin:0}header{position:sticky;top:0;background:#151820;border-bottom:1px solid #303640;padding:18px 28px;display:flex;align-items:center;gap:18px;z-index:1}header strong{font-size:23px;letter-spacing:-1px}header span{color:#a8b0be}main{max-width:1000px;margin:auto;padding:24px}section{border:1px solid #303640;border-radius:12px;background:#1a1e26;padding:20px;margin-bottom:18px}h1,h2{margin:0 0 14px}h2{font-size:17px}p{color:#a8b0be;line-height:1.6}label{display:block;margin:10px 0 5px}input,select,button{font:inherit;border:1px solid #414958;border-radius:7px;padding:9px 11px;background:#11151c;color:inherit}input:not([type=checkbox]),select{width:100%;min-width:0}input[type=checkbox]{accent-color:#8ab4ff}button{cursor:pointer;background:#252e3d}button.primary{background:#8ab4ff;color:#101827;border-color:#8ab4ff;font-weight:600}button:disabled{opacity:.5;cursor:wait}button:hover:not(:disabled){border-color:#8ab4ff}textarea{width:100%;min-height:108px;background:#11151c;color:inherit;border:1px solid #414958;border-radius:7px;padding:10px;font:inherit}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px}.row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.row label{margin:0}.provider{border-top:1px solid #303640;padding:14px 0}.muted{color:#a8b0be}.good{color:#8ed4a5}.warn{color:#f3c575}#message{white-space:pre-wrap;margin:10px 0;color:#f3c575}#auth{max-width:480px;margin:40px auto}nav{display:flex;flex-wrap:wrap;gap:14px;margin-bottom:18px}a{color:#8ab4ff}code{overflow-wrap:anywhere}pre{white-space:pre-wrap;overflow-wrap:anywhere}#tokenResult{padding:12px;background:#11151c}#savebar{position:sticky;bottom:0;background:#151820;border:1px solid #303640;border-radius:10px;padding:12px;display:flex;align-items:center;gap:12px} [hidden]{display:none!important}
.runtimeFacts{margin:14px 0 0}.runtimeFacts dt{color:#a8b0be}.runtimeFacts dd{margin:4px 0 0;overflow-wrap:anywhere}
html{scroll-padding-block-start:var(--alink-header-offset,72px)}
</style></head><body>
<header><strong>Alink</strong><span>本地 MCP 与 Agent 管理</span><span id="connection" style="margin-left:auto">未登录</span></header>
<main><section id="auth"><h1>本地管理员登录</h1><p>从 Alink 应用打开会自动完成本机配对。也可以手动输入本地 Owner Token；不要在这里使用远程 MCP Token。</p><label for="owner">Owner Token</label><input id="owner" type="password" autocomplete="current-password"><p><button id="login" class="primary">连接管理面板</button></p><div id="loginError" class="warn" role="alert"></div></section>
<div id="panel" hidden>
<section id="setupWizard" hidden aria-labelledby="setupHeading">
  <h1 id="setupHeading">用只读模式开始</h1>
  <p>先试一个示例，或者指定一个已经存在的本机小文件夹。只有所选目录可读，不开放 Agent、终端、写入和删除。</p>
  <div class="row" id="setupChoices"><button id="setupSample" class="primary">创建并试读示例</button><button id="setupChoose">选择现有目录</button><button id="setupSkip">跳过，进入高级设置</button></div>
  <div id="setupDirectoryForm" hidden><label for="setupDirectory">测试目录的绝对路径</label><input id="setupDirectory" type="text" maxlength="4096" placeholder="例如 C:\AlinkTests 或 /Users/你/Documents/AlinkTests"><p>请填写实际目录路径，不要选择整个主目录、磁盘或系统目录。</p><button id="setupSaveDirectory">保存只读目录</button></div>
  <div id="setupFeedback" role="status"></div><pre id="setupPreview" hidden></pre>
  <div class="row"><button id="setupApply" class="primary" hidden>安全应用只读设置</button><button id="setupDone" hidden>查看管理面板</button></div>
  <p>此向导只设置本机只读权限。<a id="setupCloudLink" href="#cloudOnboarding">了解如何连接云端模型</a></p>
</section>
<nav><a href="#overview">概览</a><a href="#rootsSection">访问区域</a><a href="#toolsSection">工具</a><a href="#agentSection">Agent</a><a href="#connectionSection">连接</a><a href="#runtimeSection">运行记录</a><button id="logout">退出</button></nav>
<section id="overview"><h2>当前运行状态</h2><div class="grid"><div><div class="muted">MCP 地址</div><code id="activeUrl"></code></div><div><div class="muted">已生效授权</div><span id="activeCount"></span></div></div><dl class="grid runtimeFacts">
  <div><dt>版本</dt><dd id="installedVersion"></dd></div>
  <div><dt>平台</dt><dd id="runtimePlatform"></dd></div>
  <div><dt>MCP 本地监听</dt><dd><code id="mcpListener"></code></dd></div>
  <div><dt>管理端监听</dt><dd><code id="adminListener"></code></dd></div>
  <div><dt>MCP 已运行</dt><dd id="serviceUptime"></dd></div>
</dl>
<p id="macRecovery" class="warn" hidden>macOS 只跟踪命令的原进程组，后代可能脱离。终止证据不足时会保留锁，可用 <code>recover_tasks</code> 查看。</p>
<p id="pendingState" class="warn"></p><p id="pendingDirectoryResume" class="warn" hidden>已保存的目录尚未全部列入当前已生效的目录清单。请先核对<a href="#rootsSection">访问区域</a>，再决定是否应用。</p><div id="serviceControls" hidden class="row"><span id="serviceState"></span><button id="serviceStart">启动服务</button><button id="serviceStop">停止服务</button><button id="serviceRestart" class="primary">安全重启并应用设置</button></div><p>目录可单独立即应用。其他设置（如 Agent、工具与连接）保存后仍需安全重启；Token 撤销立即生效。存在活动任务或未确认的资源占用时，服务将拒绝停止或重启。</p></section>
<section id="rootsSection"><h2>访问区域</h2><p>每个目录独立授权；最具体的子目录规则优先。Shell 与 Agent 并非操作系统沙箱，启用后以本地用户权限执行。</p><div id="roots"></div><div class="row"><button id="addRoot">添加目录</button><button id="applyRoots" class="primary" hidden>保存并立即应用目录</button></div><p id="rootApplyNote" class="muted" hidden>只应用目录权限，不重启服务。新加入的目录默认只读；已在运行的任务不会自动扩大权限。</p><div id="rootApplyResult" role="status"></div></section>
<section id="toolsSection"><h2>工具权限</h2><p>关闭工具后，重启将同时从发现列表及调用入口禁用该工具。</p><div id="tools" class="grid"></div></section>
<section id="agentSection"><h2>Agent 配置</h2><div class="row"><label><input type="checkbox" id="agentsEnabled"> 启用 Agent 调用</label></div><label for="maxAgents">最大并发 Agent 数</label><input id="maxAgents" type="number" min="1" max="16"><div id="providers"></div><p>自动检测仅代表可执行文件存在，不代表模型鉴权成功。API 密钥与环境变量保留在本地配置中，不在此页面返回。</p></section>
<section id="cloudOnboarding" aria-labelledby="cloudHeading"><h2 id="cloudHeading">连接云端模型</h2><dl><dt>本机目录授权</dt><dd>查看<a href="#overview">已生效授权</a>，或在<a href="#rootsSection">访问区域</a>管理目录。</dd><dt>Alink 托管连接</dt><dd>此版本尚不支持购买激活或自动创建隧道。</dd><dt>公网可达性</dt><dd id="cloudReachability">本机管理页未验证公网可达性。本机地址不能直接供网页 ChatGPT 使用。</dd></dl><p>已有自己的连接配置？可查看<a href="#connectionSection">高级连接与 Token</a>。填写公开地址不等于已连接。</p></section>
<section id="connectionSection"><h2>连接与 Token</h2><label for="publicUrl">公开基础 URL（可留空）</label><input id="publicUrl" type="url" placeholder="https://example.com"><label><input type="checkbox" id="staticEnabled"> 启用静态 Bearer Token（重启生效）</label><div class="row"><button id="copyUrl">复制当前 MCP 地址</button></div><hr style="border:0;border-top:1px solid #303640;margin:20px 0"><h2>创建访问 Token</h2><label for="tokenName">名称</label><input id="tokenName" placeholder="ChatGPT"><p>Token 权限为当前已保存工具权限与下方选择的交集。创建后只显示一次，请妥善保存。</p><div id="tokenTools" class="grid"></div><p><button id="issue">创建 Token</button></p><pre id="tokenResult" hidden></pre><div id="tokenList"></div></section>
<section id="runtimeSection"><h2>运行记录</h2><p id="runtimeStatus"></p><button id="refreshRuntime">刷新运行状态</button><h3>Agent 会话与用量</h3><p class="muted">当前提供方会话的已观测累计 Token，不是账单或本轮用量。未知不显示为零。</p><div id="agentRows"></div><h3>最近工具执行</h3><div id="operationRows"></div></section>
<div id="message" role="status"></div><div id="savebar"><button id="save" class="primary">保存设置</button><button id="reload">重新加载</button><span class="muted">其他设置保存不自动重启</span></div>
</div></main>
<script>
// A launcher grant is transient and never sent in the HTTP URL. Remove it before any requests.
const initialPair = /^#pair=([A-Za-z0-9_-]{43})$/.exec(location.hash)?.[1];
if(location.hash.startsWith('#pair='))history.replaceState(history.state,'',location.pathname+location.search);
const stickyHeader=document.querySelector('header');
const measureHeader=()=>document.documentElement.style.setProperty('--alink-header-offset',Math.ceil(stickyHeader.getBoundingClientRect().height+8)+'px');
measureHeader(); new ResizeObserver(measureHeader).observe(stickyHeader);
let credential='', settings, paired=false, setupDismissed=false, setupSaved=false;
const el=id=>document.getElementById(id);
const node=(tag,text)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;return n};
const checkbox=(container,text,value,checked)=>{const label=node('label'), input=node('input');input.type='checkbox';input.value=value;input.checked=checked;label.append(input,document.createTextNode(' '+text));container.append(label);return input};
const field=(container,label,value,type='text')=>{const l=node('label',label),i=node('input');i.type=type;i.value=value||'';l.append(i);container.append(l);return i};
async function api(path,method='GET',body){const response=await fetch('/api'+path,{method,cache:'no-store',headers:{Authorization:'Bearer '+credential,'Content-Type':'application/json','X-Alink-Local-UI':'1'},body:body===undefined?undefined:JSON.stringify(body)});if(response.status===204)return;const data=await response.json();if(!response.ok){if(response.status===401&&paired&&!el('panel').hidden){resetLogin();el('loginError').textContent='本机登录已过期，请重新打开 Alink。'}throw Object.assign(Error(data.error||'请求失败'),{code:data.code,review:data.review})}return data}
function resetLogin(){credential='';paired=false;settings=undefined;el('rootApplyResult').textContent='';setupDismissed=false;setupSaved=false;el('panel').hidden=true;el('auth').hidden=false;el('connection').textContent='未登录';el('tokenResult').textContent='';el('tokenResult').hidden=true;el('setupPreview').textContent='';el('setupFeedback').textContent='';el('setupDirectory').value='';el('setupDirectoryForm').hidden=true;el('setupChoices').hidden=false;el('setupApply').hidden=true;el('setupDone').hidden=true;el('setupPreview').hidden=true}
async function showPanel(){await refresh();el('owner').value='';el('auth').hidden=true;el('panel').hidden=false;el('connection').textContent='本地管理已连接';el('loginError').textContent=''}
function show(text){el('message').textContent=text}
function selected(id){return Array.from(el(id).querySelectorAll('input:checked'),x=>x.value)}
const permissions=[['read','读取'],['write','写入'],['delete','删除'],['shell','终端'],['agent','Agent']];
function addRoot(rule={path:'',read:true}){const box=node('div');box.className='provider';const path=field(box,'绝对目录路径',rule.path);path.dataset.rootPath='true';const row=node('div');row.className='row';for(const [key,label] of permissions)checkbox(row,label,key,!!rule[key]);const remove=node('button','移除');remove.onclick=()=>box.remove();row.append(remove);box.append(row);el('roots').append(box)}
function rootRules(){return Array.from(el('roots').children,box=>{const rule={path:box.querySelector('[data-root-path]').value.trim()};for(const c of box.querySelectorAll('input[type=checkbox]'))rule[c.value]=c.checked;return rule}).filter(rule=>rule.path)}
el('addRoot').onclick=()=>addRoot();
async function reviewedApi(path,method,body){
  try{return await api(path,method,body)}catch(e){
    if(e.code!=='ROOT_ACCESS_REVIEW_REQUIRED')throw e;
    const names=e.review.tokenNames.map(name=>JSON.stringify(name)).join('、');
    const oauth=e.review.oauthClients?'\n已经授权或稍后获授权的 OAuth 客户端，也会按原有工具权限访问这些目录。':'';
    const message='应用后会扩大 MCP 客户端的目录访问范围，不会增加工具权限。'+(names?'\n受影响的现有 Token：'+names:'')+oauth+'\n请确认以下目录：\n'+e.review.paths.join('\n');
    if(!confirm(message))throw Error('未保存目录更改。');
    return api(path,method,{...body,accessReview:e.review.id});
  }
}
el('applyRoots').onclick=async()=>{
  el('applyRoots').disabled=true;el('rootApplyResult').textContent='';
  try{
    const change={revision:settings.revision,activeRootsRevision:settings.activeRootsRevision,rules:rootRules()};
    const result=await reviewedApi('/roots','PUT',change);
    settings={...settings,revision:result.revision,activeRootsRevision:result.activeRootsRevision,restartRequired:result.restartRequired,roots:result.roots,rootRules:result.rules,active:{...settings.active,roots:result.applied?result.roots:settings.active.roots}};
    renderRoots();renderPending();el('rootApplyResult').textContent=result.applied?'目录已立即生效。下一次工具调用将使用新权限，无需重启。':'目录已保存，MCP 服务启动后才会生效。';
  }catch(e){el('rootApplyResult').textContent=e.message}finally{el('applyRoots').disabled=!settings||settings.service.state==='changing'}
};
function renderRoots(){el('activeCount').textContent=settings.active.roots.length+' 个目录 · '+settings.active.allowedTools.length+' 个工具';el('roots').replaceChildren();for(const rule of settings.rootRules)addRoot(rule);el('applyRoots').hidden=!settings.hotRootsSupported;el('rootApplyNote').hidden=!settings.hotRootsSupported;el('applyRoots').disabled=settings.service.state==='changing';el('applyRoots').textContent=settings.activeRootsRevision?'保存并立即应用目录':'保存目录（下次启动时生效）'}
function render(){el('activeUrl').textContent=settings.active.mcpUrl;renderRoots();el('agentsEnabled').checked=settings.agentsEnabled;el('maxAgents').value=settings.maxConcurrentAgents;el('publicUrl').value=settings.publicBaseUrl||'';el('staticEnabled').checked=settings.staticTokensEnabled;
for(const id of ['tools','tokenTools']){el(id).replaceChildren();for(const tool of settings.tools)checkbox(el(id),tool,tool,settings.allowedTools.includes(tool))}
el('providers').replaceChildren();for(const p of settings.providers){const box=node('div');box.className='provider';box.dataset.id=p.id;const availability=settings.availability.find(a=>a.name===p.id);const title=node('div',p.id.toUpperCase()+' · '+(availability?.available?'已检测到':'未检测到'));title.className='muted';box.append(title);if(availability?.executable){const path=node('p','CLI：');path.append(node('code',availability.executable));box.append(path)}const enabled=checkbox(box,'启用',p.id,p.enabled);enabled.dataset.field='enabled';const grid=node('div');grid.className='grid';box.append(grid);field(grid,'默认模型',p.model).dataset.field='model';field(grid,'推理强度',p.effort).dataset.field='effort';if(!['opencode','pi'].includes(p.id))field(grid,'CLI 路径（留空自动检测）',p.command).dataset.field='command';const l=node('label','权限上限'),sel=node('select');sel.dataset.field='writeMode';for(const [v,t] of [['','默认'],['read_only','只读'],['allowed','允许编辑'],['full_access','完整本地权限']]){const option=node('option',t);option.value=v;sel.append(option)}sel.value=p.writeMode||'';l.append(sel);grid.append(l);el('providers').append(box)}
for(const box of el('providers').children){const p=settings.providers.find(p=>p.id===box.dataset.id);const details=node('details');details.append(node('summary','环境变量（仅显示变量名称）'));const entries=node('div');details.append(entries);const addEnv=(name='',existing=false)=>{const row=node('div');row.className='row';row.dataset.env='true';const k=node('input');k.placeholder='VARIABLE_NAME';k.value=name;k.dataset.envName='true';k.readOnly=existing;const v=node('input');v.type='password';v.placeholder=existing?'留空保持原值':'新值';v.autocomplete='off';v.dataset.envValue='true';const remove=node('button','移除');remove.onclick=()=>{if(existing){row.dataset.remove='true';v.disabled=true;remove.textContent='保存后移除';remove.disabled=true}else row.remove()};row.append(k,v,remove);entries.append(row)};for(const name of p.envKeys||[])addEnv(name,true);const add=node('button','添加变量');add.onclick=()=>addEnv();details.append(add);box.append(details)}
el('tokenList').replaceChildren();for(const token of settings.tokens){const row=node('div');row.className='row';row.style.padding='8px 0';row.append(node('span',token.name+' · '+(token.revokedAt?'已撤销':'有效')+' · '+token.allowedTools.length+' 个工具'));if(!token.revokedAt){const b=node('button','撤销');b.onclick=async()=>{if(!confirm('撤销该 Token？现有连接将无法继续调用。'))return;try{await api('/tokens/'+encodeURIComponent(token.id),'DELETE');await refresh();show('Token 已撤销。')}catch(e){show(e.message)}};row.append(b)}el('tokenList').append(row)}}
async function refreshRuntime(){const data=await api('/runtime');renderSystem(data.system);el('runtimeStatus').textContent=data.available?'资源占用记录 '+data.claims+' · 排队 '+data.waiting:'暂无运行数据';el('agentRows').replaceChildren();el('operationRows').replaceChildren();for(const a of data.agents||[]){el('agentRows').append(node('p',a.provider+' · '+(a.model||'默认模型')+' · '+a.status+' · '+(a.observed_thread_tokens===null?'用量未知':a.observed_thread_tokens.toLocaleString()+' Tokens')+' · '+a.updated_at))}for(const o of data.operations||[]){el('operationRows').append(node('p',o.kind+' · '+o.status+' · '+o.created_at))}}
function renderSystem(system){
  const listen=address=>{
    if(!address)return '未记录';
    const host=address.host.includes(':')?'['+address.host+']':address.host;
    return host+':'+address.port;
  };
  el('installedVersion').textContent=system.version;
  const platform={darwin:'macOS',win32:'Windows'}[system.platform]||system.platform;
  el('runtimePlatform').textContent=platform+' '+system.arch;
  el('mcpListener').textContent=listen(system.mcpListener);
  el('adminListener').textContent=listen(system.adminListener);
  const elapsed=system.uptimeSeconds;
  el('serviceUptime').textContent=elapsed===null?'—':Math.floor(elapsed/60)+' 分 '+elapsed%60+' 秒';
  el('macRecovery').hidden=system.platform!=='darwin';
}
function renderPending(){el('pendingState').textContent=settings.restartRequired?'有已保存的设置尚未应用；等待服务启动或安全重启。':'当前运行配置已应用。';const missingSavedRoot=paired&&!setupSaved&&settings.hotRootsSupported&&settings.service.state==='running'&&settings.restartRequired&&settings.rootRules.some(rule=>!settings.active.roots.includes(rule.path));el('pendingDirectoryResume').hidden=!missingSavedRoot;}
async function refresh(){settings=await api('/settings');el('setupWizard').hidden=setupDismissed||(!setupSaved&&!settings.setupAvailable);render();renderSystem(settings.system);renderPending();el('serviceControls').hidden=!settings.service.controllable;el('serviceState').textContent=({running:'运行中',stopped:'已停止',changing:'正在切换'})[settings.service.state];el('serviceStart').disabled=settings.service.state!=='stopped';el('serviceStop').disabled=settings.service.state!=='running';el('serviceRestart').disabled=settings.service.state!=='running';try{await refreshRuntime()}catch(e){el('runtimeStatus').textContent=e.message}}
async function serviceChange(action){if(action!=='start'&&!confirm('确认停止或重启 MCP 服务？活跃任务将阻止操作。'))return;for(const id of ['serviceStart','serviceStop','serviceRestart'])el(id).disabled=true;try{await api('/service','POST',{action});await refresh();show('服务操作已完成。')}catch(e){try{await refresh()}catch{}show(e.message)}}
el('serviceStart').onclick=()=>serviceChange('start');
el('serviceStop').onclick=()=>serviceChange('stop');
el('serviceRestart').onclick=()=>serviceChange('restart');
el('refreshRuntime').onclick=async()=>{try{await refreshRuntime()}catch(e){show(e.message)}};
el('login').onclick=async()=>{credential=el('owner').value;try{await showPanel()}catch(e){resetLogin();el('loginError').textContent=e.message}};
el('logout').onclick=()=>{if(paired)void api('/local-ui/logout','POST',{}).catch(()=>{});resetLogin()};
el('setupChoose').onclick=()=>{el('setupDirectoryForm').hidden=false;el('setupDirectory').focus()};
el('setupSkip').onclick=el('setupDone').onclick=()=>{setupDismissed=true;el('setupWizard').hidden=true;el('overview').scrollIntoView()};
async function saveSetup(directory){for(const id of ['setupSample','setupSaveDirectory','setupSkip','setupChoose'])el(id).disabled=true;try{if(directory!==undefined&&!directory)throw Error('请输入已存在目录的绝对路径。');const result=await reviewedApi('/setup','POST',{revision:settings.revision,...(directory===undefined?{}:{directory})});setupSaved=true;el('setupChoices').hidden=true;el('setupDirectoryForm').hidden=true;el('setupFeedback').textContent='已保存只读目录：'+result.root+'。安全应用后，MCP 才会按新设置运行。';if(result.sample){el('setupPreview').textContent=result.sample.path+'\n\n'+result.sample.text;el('setupPreview').hidden=false}el('setupApply').hidden=false;el('setupDone').hidden=false;await refresh()}catch(e){el('setupFeedback').textContent=e.message}finally{for(const id of ['setupSample','setupSaveDirectory','setupSkip','setupChoose'])el(id).disabled=false}}
el('setupSample').onclick=()=>saveSetup();
el('setupSaveDirectory').onclick=()=>saveSetup(el('setupDirectory').value.trim());
el('setupApply').onclick=async()=>{el('setupApply').disabled=true;try{await api('/service','POST',{action:settings.service.state==='stopped'?'start':'restart'});await refresh();el('setupFeedback').textContent='只读配置已应用。本机 MCP 地址：'+settings.active.mcpUrl;el('setupApply').hidden=true}catch(e){el('setupFeedback').textContent=e.message}finally{el('setupApply').disabled=false}};
async function pairFromLauncher(grant){el('login').disabled=true;el('loginError').textContent='正在进行本机配对…';try{const result=await api('/local-ui/exchange','POST',{grant});credential=result.session;paired=true;await showPanel()}catch{resetLogin();el('loginError').textContent='本机配对未完成。请重新打开 Alink，或手动使用本地 Owner Token。'}finally{el('login').disabled=false}}
if(initialPair)void pairFromLauncher(initialPair);
el('save').onclick=async()=>{el('save').disabled=true;try{const providers=Array.from(el('providers').children,box=>{const p={id:box.dataset.id,envSet:Object.create(null),envRemove:[]};for(const i of box.querySelectorAll('[data-field]')){if(i.type==='checkbox')p[i.dataset.field]=i.checked;else if(i.value.trim())p[i.dataset.field]=i.value.trim()}for(const row of box.querySelectorAll('[data-env]')){const k=row.querySelector('[data-env-name]'),v=row.querySelector('[data-env-value]');if(!k.value.trim())continue;if(row.dataset.remove==='true')p.envRemove.push(k.value.trim());else if(v.value||!k.readOnly)p.envSet[k.value.trim()]=v.value}return p});const rules=settings.hotRootsSupported?settings.rootRules:rootRules();await reviewedApi('/settings','PUT',{revision:settings.revision,roots:rules.map(r=>r.path),rootRules:rules,allowedTools:selected('tools'),agentsEnabled:el('agentsEnabled').checked,providers,staticTokensEnabled:el('staticEnabled').checked,publicBaseUrl:el('publicUrl').value.trim()||null,maxConcurrentAgents:Number(el('maxAgents').value)});await refresh();show('其他设置已保存。请在任务结束后安全重启。目录权限请单独立即应用。')}catch(e){show(e.message)}finally{el('save').disabled=false}};
el('reload').onclick=async()=>{try{await refresh();show('已重新加载。')}catch(e){show(e.message)}};
el('copyUrl').onclick=async()=>{try{await navigator.clipboard.writeText(settings.active.mcpUrl);show('地址已复制。')}catch(e){show('请手动复制概览中的地址。')}};
el('issue').onclick=async()=>{try{const created=await api('/tokens','POST',{name:el('tokenName').value,allowedTools:selected('tokenTools')});el('tokenResult').textContent=created.token;el('tokenResult').hidden=false;await refresh();show('Token 已创建。仅此处显示明文。')}catch(e){show(e.message)}};
</script></body></html>`;

// Private fixture rendering; ALINK_ADMIN_HTML remains byte-for-byte unchanged.
export function renderSyntheticDeviceBindingFixturePage(): string {
  const substitutions: readonly (readonly [string, string])[] = [
    ["<div id=\"panel\" hidden>\n", "<div id=\"panel\" hidden>\n<section id=\"syntheticBindingFixture\" hidden aria-labelledby=\"syntheticBindingHeading\">\n  <h2 id=\"syntheticBindingHeading\">测试设备绑定</h2>\n  <p>仅用于本机隔离测试，不购买服务、不创建隧道，也不验证公网连接。</p>\n  <form id=\"syntheticBindingForm\" autocomplete=\"off\">\n    <label for=\"syntheticBindingCode\">本次测试绑定码</label>\n    <input id=\"syntheticBindingCode\" type=\"password\" maxlength=\"27\" autocomplete=\"off\" spellcheck=\"false\" required>\n    <button id=\"syntheticBindingSubmit\" type=\"submit\">提交测试绑定</button>\n  </form>\n  <p id=\"syntheticBindingStatus\" role=\"status\">重新打开页面不会显示之前的测试绑定结果。</p>\n</section>\n"],
    ["function resetLogin(){credential=''", "function resetLogin(){resetSyntheticBindingFixture();credential=''"],
    ["el('panel').hidden=false;el('connection')", "el('panel').hidden=false;el('syntheticBindingFixture').hidden=!paired;el('connection')"],
    ["</script></body></html>", "let syntheticBindingRevision=0;\nconst syntheticBindingInitial='重新打开页面不会显示之前的测试绑定结果。';\nfunction resetSyntheticBindingFixture(){\n  syntheticBindingRevision++;\n  el('syntheticBindingFixture').hidden=true;\n  el('syntheticBindingCode').value='';\n  el('syntheticBindingSubmit').disabled=false;\n  el('syntheticBindingStatus').textContent=syntheticBindingInitial;\n}\nel('syntheticBindingForm').addEventListener('submit',async event=>{\n  event.preventDefault();\n  const form=el('syntheticBindingFixture'),input=el('syntheticBindingCode'),button=el('syntheticBindingSubmit'),status=el('syntheticBindingStatus');\n  if(!paired||form.hidden||button.disabled)return;\n  const fixtureCode=input.value;\n  input.value='';\n  if(!fixtureCode||fixtureCode.length>27){status.textContent='请输入本次测试绑定码。';return;}\n  const revision=++syntheticBindingRevision;\n  const current=()=>revision===syntheticBindingRevision&&paired&&!form.hidden;\n  const unavailable='测试绑定暂不可用。未验证公网连接。';\n  status.textContent='正在提交本机测试绑定…';\n  button.disabled=true;\n  try {\n    const response=await fetch('/api/experiments/synthetic-device-binding',{method:'POST',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(2500),\n      headers:{Authorization:'Bearer '+credential,'Content-Type':'application/json','X-Alink-Local-UI':'1'},body:JSON.stringify({fixtureCode})});\n    if(!current())return;\n    if(response.status===401||response.status===403){resetLogin();el('loginError').textContent='请重新打开 Alink 进行本机配对。';return;}\n    const result=response.status===200||response.status===409?await response.json():null;\n    if(!current())return;\n    status.textContent=response.status===200&&result?.state==='synthetic-bound'?'测试设备已绑定。未创建隧道，未验证公网连接。':\n      response.status===409&&result?.state==='synthetic-rejected'?'测试绑定码未被接受。未验证公网连接。':unavailable;\n  }catch{if(current())status.textContent=unavailable;}\n  finally{if(current())button.disabled=false;}\n});\n</script></body></html>"],
  ];
  return substitutions.reduce((html, [anchor, replacement]) => {
    if (html.split(anchor).length !== 2) throw new Error("Synthetic fixture rendering unavailable");
    return html.replace(anchor, () => replacement);
  }, ALINK_ADMIN_HTML);
}
