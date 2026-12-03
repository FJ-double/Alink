import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { broker, fakeCloud, secret, hash, ENROLL_MS, HEARTBEAT_MS } from "./mock-broker.mjs";

let t = Date.UTC(2026, 11, 3);
const now = () => t;
const journal = { devices: new Map(), enrollments: new Map(), indexes: new Map(),
  invitedAccounts: new Set(["owner-a", "owner-b", "owner-c"]) };
const provider = fakeCloud();
let b = broker(journal, provider, now);
const assertions = [];
const named = (name, test) => { test(); assertions.push(name); };
const fresh = () => { const proof=secret(), input={ operation: randomBytes(16).toString("hex"), proofHash:hash(proof).toString("hex") }; return {...b.begin(input),proof,input}; };
const issued = (d, lease) => { provider.local.set(d.id, { generation: lease.generation, expiry: lease.expiresAt, running: true }); };
const a = fresh();
named("enrollment is redacted and has no cloud-side effects before approval", () => {
  assert.deepEqual(b.begin(a.input), {id:a.id, comparisonCode:a.comparisonCode, expiresAt:a.expiresAt, mode:"mock"});
  assert.throws(() => b.begin({...a.input,proofHash:hash(secret()).toString("hex")}), /binding changed/);
  assert.equal(b.claim(a.id,a.proof).state, "invitation_needed");
  assert.equal(provider.tunnels.size,0);
});
named("only invited owner can approve and signed-in browser gets redacted status", () => {
  assert.throws(() => b.approveBrowser("uninvited",a.comparisonCode), /invitation required/);
  assert.deepEqual(b.approveBrowser("owner-a",a.comparisonCode),{mode:"mock",state:"provisioning",verified:false});
  assert.throws(() => b.approveBrowser("owner-b",a.comparisonCode), /already consumed/);
  assert.throws(() => b.ownerStatus(a.id,"owner-b"), /ownership required/);
  b.reconcile();
  assert.equal(provider.tunnels.size,0, "browser-only approval must not provision");
});
named("device proof is necessary to provision or retrieve a lease", () => {
  assert.throws(() => b.claim(a.id,secret()), /authentication failed/);
  assert.equal(provider.tunnels.size,0);
});
named("ambiguous tunnel creation does not duplicate resources across broker restart", () => {
  provider.fault.value = "tunnel-write";
  assert.equal(b.claim(a.id,a.proof).state,"provisioning");
  assert.equal(provider.tunnels.size,1);
  assert.equal(provider.dns.size,0);
  b = broker(journal,provider,now); // same durable-state abstraction and fake provider
});
let la;
named("ambiguous DNS creation is idempotent and lease is private only to the authorized device", () => {
  provider.fault.value = "dns-write";
  assert.equal(b.claim(a.id,a.proof).state,"provisioning");
  assert.equal(provider.dns.size,1);
  la = b.claim(a.id,a.proof).privateLease;
  assert.ok(la.publicHost.endsWith(".invalid") && la.token.startsWith("MOCK_ONLY_"));
  assert.equal(la.gateway,"local-mcp-gateway");
  assert.deepEqual(b.claim(a.id,a.proof).privateLease,la); // lost response before ack
  assert.ok(!("privateLease" in b.ownerStatus(a.id,"owner-a")));
  assert.ok(!("publicMcpUrl" in b.status(a.id,a.proof)));
  assert.equal(provider.tunnels.size,1);assert.equal(provider.dns.size,1);
});
named("readiness requires connector, expected OAuth resource, and no remote management route", () => {
  assert.throws(() => b.acknowledge(a.id,a.proof,la.generation), /no owned connector/);
  issued(a,la);
  const original = provider.reply;
  provider.reply = function(d,p,n) { return p === "/mcp" ? {status:200} : original.call(this,d,p,n); };
  assert.equal(b.acknowledge(a.id,a.proof,la.generation).verified,false);
  assert.equal(b.status(a.id,a.proof).publicMcpUrl,undefined);
  provider.reply = original;
  const s = b.heartbeat(a.id,a.proof,la.generation);
  assert.equal(s.state,"online");
  assert.equal(s.verified,true);
  assert.ok(s.publicMcpUrl.startsWith("https://") && s.publicMcpUrl.endsWith(".invalid/mcp"));
  assert.equal(provider.reply(journal.devices.get(a.id),"/api/settings",now()).status,404);
  assert.equal(provider.reply(journal.devices.get(a.id),"/mcp",now()).status,401);
  assert.ok(!("privateLease" in b.claim(a.id,a.proof))); // no redisclosure after ack
  assert.throws(() => b.acknowledge(a.id,a.proof,la.generation), /stale/);
});
named("missed heartbeat marks offline without reallocating stable address", () => {
  const url = b.status(a.id,a.proof).publicMcpUrl;
  t += HEARTBEAT_MS+1;
  assert.equal(b.status(a.id,a.proof).state,"offline");
  assert.equal(b.status(a.id,a.proof).publicMcpUrl,url);
  assert.equal(provider.tunnels.size,1);
  assert.equal(b.heartbeat(a.id,a.proof,la.generation).state,"online");
});
const second=fresh();
named("distinct owner and device have independent namespace and credential", () => {
  b.approveBrowser("owner-b",second.comparisonCode);
  const l = b.claim(second.id,second.proof).privateLease;
  assert.notEqual(l.publicHost,la.publicHost);
  assert.notEqual(l.token,la.token);
  issued(second,l);
  assert.equal(b.acknowledge(second.id,second.proof,l.generation).state,"online");
});
named("local revoke stops first, closes edge, retries provider cleanup without touching another device", () => {
  assert.throws(() => b.disableViaOwner(a.id,"owner-b"), /ownership required/);
  provider.fault.value = "disconnect";
  const s=b.disableLocal(a.id,a.proof);
  assert.equal(s.state,"revoked");
  assert.equal(s.cleanupPending,true);
  assert.deepEqual(provider.log.slice(-2),[["stop-local",a.id],["disable-ingress",a.id]]);
  assert.ok(!provider.dns.has(la.publicHost));
  assert.ok(!("privateLease" in b.claim(a.id,a.proof)));
  assert.throws(() => b.heartbeat(a.id,a.proof,la.generation), /stale/);
  b.reconcile();
  assert.equal(b.status(a.id,a.proof).cleanupPending,false);
  assert.ok(!provider.tunnels.has(a.id));
  assert.equal(b.status(second.id,second.proof).state,"online");
});
const foreign=fresh();
named("foreign DNS collision is never overwritten or removed", () => {
  b.approveBrowser("owner-c",foreign.comparisonCode);
  const host=journal.devices.get(foreign.id).host;
  provider.dns.set(host,{owner:"pre-existing-foreign",endpoint:"unchanged"});
  assert.equal(b.claim(foreign.id,foreign.proof).state,"provisioning");
  assert.equal(provider.dns.get(host).endpoint,"unchanged");
  b.disableViaOwner(foreign.id,"owner-c");
  assert.equal(provider.dns.get(host).owner,"pre-existing-foreign");
  assert.ok(!provider.tunnels.has(foreign.id));
});
const expired=fresh();
named("abandoned enrollment expires and allocated device leases become unavailable on expiry", () => {
  t+=ENROLL_MS+1;
  b.reconcile();
  assert.throws(() => b.approveBrowser("owner-c",expired.comparisonCode), /expired/);
  assert.ok(!provider.tunnels.has(expired.id));
  assert.equal(b.status(second.id,second.proof).state,"offline");
});

const server=createServer((req,res)=>{
  // Local integration smoke only; this isn't the production auth adapter.
  const [,id] = req.url.match(/^\/mock\/devices\/([a-f0-9]{32})\/status$/)??[];
  if(req.method!=="GET" || !id) {res.writeHead(404).end();return;}
  try {
    const proof=(req.headers.authorization??"").replace(/^Bearer /,"");
    const s=b.status(id,proof);
    res.writeHead(200,{"Content-Type":"application/json","Cache-Control":"no-store"}).end(JSON.stringify(s));
  } catch {res.writeHead(401).end();}
});
let http="not run";
try {
  await new Promise((yes,no)=>server.once("error",no).listen(0,"127.0.0.1",yes));
  const base="http://127.0.0.1:"+server.address().port;
  const unauthorized=await fetch(base+"/mock/devices/"+second.id+"/status");
  assert.equal(unauthorized.status,401);
  const ok=await fetch(base+"/mock/devices/"+second.id+"/status",{headers:{Authorization:"Bearer "+second.proof}});
  assert.equal(ok.status,200);
  const status=await ok.json();
  assert.ok(!("privateLease" in status) && status.mode==="mock");
  assert.equal((await fetch(base+"/api/settings")).status,404);
  http="loopback only: redacted authorized status, unauthorized 401, no admin route";
} catch(e) {
  if(!["EPERM","EACCES","ENETUNREACH","EADDRNOTAVAIL"].includes(e.code)) throw e;
  http="loopback blocked by executor";
} finally {
  if(server.listening){server.closeAllConnections();await new Promise(yes=>server.close(yes));}
}
console.log(JSON.stringify({tests:assertions.length,assertions,http,provider:"in-memory only, no real credentials, DNS, network or public routes"}));
