import assert from "node:assert/strict";
import { cp, mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const [original, compiled, target] = process.argv.slice(2, 5).map(path => resolve(path));
const patchSource = process.argv[5];
const [documentBuild, documentSource, oauthBuild, oauthSource, adminBuild, adminSource,
  serviceBuild, serviceSource] = process.argv.slice(6);
assert.match(patchSource, /^[0-9a-f]{40}$/);
if (documentBuild) assert.match(documentSource, /^[0-9a-f]{40}$/);
if (oauthBuild) assert.match(oauthSource, /^[0-9a-f]{40}$/);
if (adminBuild) assert.match(adminSource, /^[0-9a-f]{40}$/);
if (serviceBuild) assert.match(serviceSource, /^[0-9a-f]{40}$/);
await mkdir(target);
for (const entry of await readdir(original)) {
  if (entry !== "node_modules") {
    await cp(join(original, entry), join(target, entry), { recursive: true });
  }
}
for (const name of ["local-agent-client", "local-agent-daemon", "local-agent-daemon-main"]) {
  await cp(join(compiled, name + ".js"), join(target, "dist", name + ".js"));
}
if (documentBuild) {
  for (const name of ["alink-server", "native-document-jobs"]) {
    await cp(join(documentBuild, name + ".js"), join(target, "dist", name + ".js"));
  }
}
if (oauthBuild) {
  for (const name of ["alink-server", "alink-oauth"]) {
    await cp(join(oauthBuild, name + ".js"), join(target, "dist", name + ".js"));
  }
}
if (adminBuild) {
  for (const name of ["alink-admin", "alink-home", "user-config"]) {
    await cp(join(adminBuild, name + ".js"), join(target, "dist", name + ".js"));
  }
}
if (serviceBuild) {
  for (const name of ["alink-admin", "alink-service", "alink-lifecycle-lock"]) {
    await cp(join(serviceBuild, name + ".js"), join(target, "dist", name + ".js"));
  }
}
await symlink(join(original, "node_modules"), join(target, "node_modules"),
  process.platform === "win32" ? "junction" : "dir");
const infoPath = join(target, "build-info.json");
const info = JSON.parse(await readFile(infoPath, "utf8"));
info.embeddedAgentSource = patchSource;
if (documentBuild) info.documentRecoverySource = documentSource;
if (oauthBuild) info.oauthSource = oauthSource;
if (adminBuild) info.adminSource = adminSource;
if (serviceBuild) info.adminStartupSource = serviceSource;
await writeFile(infoPath, JSON.stringify(info, null, 2) + "\n");
