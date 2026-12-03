import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { resolve, join } from "node:path";
import { spawnSync, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { writeAlinkLicenseInventory } from "./alink-license-inventory.mjs";
import { bundleAlinkCloudflared } from "./alink-cloudflared-assets.mjs";

const root = resolve(import.meta.dirname, "..");
if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Build on Windows x64.");
execFileSync(process.execPath, [join(root,"scripts/build-alink.mjs")], { cwd: root, stdio: "inherit" });
const output = process.env.ALINK_BUILD_GO_HOST ? join(root, "releases", "hybrid") : join(root, "releases");
const stage = join(output, "alink-package");
const bundle = join(output, "alink-windows-x64"), app = join(bundle, "app");
await rm(bundle, { recursive: true, force: true });
await mkdir(app, { recursive: true });
for (const name of ["bin","dist","package.json","pnpm-lock.yaml","pnpm-workspace.yaml","patches","LICENSE","NOTICE","THIRD_PARTY_NOTICES.md","licenses","README.md","build-info.json"])
  await cp(join(stage,name),join(app,name),{recursive:true});
const install = spawnSync("pnpm.cmd",["install","--prod","--offline","--frozen-lockfile","--config.node-linker=hoisted"],{cwd:app,shell:true,stdio:"inherit"});
if (install.error || install.status !== 0) throw install.error ?? new Error("Offline dependency install failed.");
// Build-time pnpm bookkeeping can contain absolute machine paths; the offline runtime does not use it.
for (const file of [".modules.yaml", ".pnpm-workspace-state-v1.json"]) await rm(join(app,"node_modules",file),{force:true});
async function inspect(dir) {
  for (const item of await readdir(dir,{withFileTypes:true})) {
    const path=join(dir,item.name);
    if (item.isSymbolicLink()) throw new Error("Non-portable dependency link: "+path);
    if(item.isDirectory()) await inspect(path);
  }
}
await inspect(join(app,"node_modules"));
console.log("Alink dependency license inventory: "+JSON.stringify(await writeAlinkLicenseInventory(app)));
const require=createRequire(join(app,"package.json"));
const Database=require("better-sqlite3");
const db=new Database(":memory:"); db.close();
require("koffi");
await mkdir(join(bundle,"runtime"));
await cp(process.execPath,join(bundle,"runtime","node.exe"));
await cp(join(root,"scripts","node-licenses","node-v"+process.versions.node+"-LICENSE"),join(bundle,"runtime","LICENSE"));
for(const name of ["alink-install-windows.ps1","alink-uninstall-windows.ps1","alink-windows-path.ps1","alink-windows-uninstall-guard.mjs"]) await cp(join(root,"scripts",name),join(bundle,name));
await cp(join(root,"scripts","alink-installed-cli.ps1"),join(bundle,"alink.ps1"));
await cp(join(root,"docs","ALINK-WINDOWS.md"),join(bundle,"INSTALL.md"));
// Build the thin launcher into the same offline package; the standard Setup
// executable embeds that exact final ZIP as a PE resource, so future code
// signing will cover both code and payload without a trailing archive overlay.
const setupSupported = !process.env.ALINK_BUILD_GO_HOST;
const cloudflared = setupSupported ? await bundleAlinkCloudflared(join(bundle, "runtime")) : undefined;
function compileWindowsWrapper(destination, payload) {
  const compiler = join(process.env.WINDIR ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  execFileSync(compiler, [
    "/nologo", "/target:winexe", "/platform:x64", "/optimize+", "/warnaserror+",
    "/reference:System.dll,System.Core.dll,System.Windows.Forms.dll,System.Drawing.dll,System.IO.Compression.dll",
    "/win32manifest:" + join(root, "scripts", "alink-windows-setup.manifest"),
    "/out:" + destination,
    ...(payload ? ["/resource:" + payload + ",Alink.OfflinePayload.zip"] : []),
    join(root, "scripts", "alink-setup-windows.cs"),
  ], { cwd: root, stdio: "inherit", windowsHide: true });
}
if (setupSupported) compileWindowsWrapper(join(bundle, "Alink.exe"));
const zip=join(output,"alink-windows-x64-offline.zip");
await rm(zip,{force:true});
execFileSync("tar.exe",["-a","-cf",zip,"alink-windows-x64"],{cwd:output,stdio:"inherit"});
const hash=createHash("sha256");
for await(const chunk of createReadStream(zip)) hash.update(chunk);
const sha256=hash.digest("hex");
const info={...JSON.parse(await readFile(join(app,"build-info.json"),"utf8")),artifact:"alink-windows-x64-offline.zip",bytes:(await stat(zip)).size,sha256,node:process.versions.node,...(cloudflared && {cloudflared})};
await writeFile(zip+".json",JSON.stringify(info,null,2)+"\n");
console.log(JSON.stringify(info));

if (setupSupported) {
  const setup = join(output, "AlinkSetup.exe");
  const staged = join(output, ".AlinkSetup-building.exe");
  await rm(staged, { force: true });
  try {
    compileWindowsWrapper(staged, zip);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(staged)) hash.update(chunk);
    const setupInfo = { ...info, artifact: "AlinkSetup.exe", bytes: (await stat(staged)).size,
      sha256: hash.digest("hex"), payloadSha256: info.sha256, signature: "unsigned" };
    await rm(setup, { force: true });
    await rename(staged, setup);
    await writeFile(setup + ".json", JSON.stringify(setupInfo, null, 2) + "\n");
    console.log(JSON.stringify(setupInfo));
  } finally {
    await rm(staged, { force: true });
  }
}
