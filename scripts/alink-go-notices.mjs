import { execFileSync } from "node:child_process";
import { mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

const noticeName = /^(?:licen[cs]e|copying|copyright|notice|unlicense|patents)(?:$|[._-])/i;
const escapeCache = value => value.replace(/[A-Z]/g, char => "!" + char.toLowerCase());

async function collectNotices(root, directory, files, inLicenseDirectory = false) {
  for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
    const at = directory ? directory + "/" + entry.name : entry.name;
    if (entry.isDirectory() && entry.name !== "testdata" && !entry.name.startsWith(".")) {
      await collectNotices(root, at, files, inLicenseDirectory || /^licenses$/i.test(entry.name));
    } else if (entry.isFile() && (inLicenseDirectory || noticeName.test(entry.name)) && !entry.name.endsWith(".go")) {
      files.push(at);
    }
  }
}

export async function readAlinkGoNotices(command, build) {
  const env = { ...process.env, GOPROXY: "off", GOTOOLCHAIN: "local" };
  const { GOVERSION, GOROOT, GOMODCACHE } = JSON.parse(execFileSync(command,
    ["env", "-json", "GOVERSION", "GOROOT", "GOMODCACHE"], { env, encoding: "utf8", windowsHide: true }));
  if (GOVERSION !== build.GoVersion) throw new Error("Use the Go host's toolchain when collecting its notices.");
  const cache = await realpath(GOMODCACHE);
  const files = new Map();
  async function add(root, prefix, names) {
    for (const name of names.sort()) files.set(prefix + "/" + name, await readFile(join(root, name)));
    return names.map(name => prefix + "/" + name);
  }
  const standardLibrary = ["LICENSE", "PATENTS"];
  await collectNotices(GOROOT, "src/vendor", standardLibrary);
  const toolchain = await add(GOROOT, "toolchain", standardLibrary);
  const modules = [];
  for (const { Path: original, Version: originalVersion, Replace } of build.Deps ?? []) {
    const { Path: name, Version: version } = Replace ?? { Path: original, Version: originalVersion };
    if (typeof name !== "string" || !name.split("/").every(part => /^[A-Za-z0-9._~-]+$/.test(part) && part !== "." && part !== "..") ||
      typeof version !== "string" || !/^v[A-Za-z0-9.+-]+$/.test(version)) {
      throw new Error("Cannot resolve Go dependency notices from the local module cache.");
    }
    const key = escapeCache(name) + "@" + escapeCache(version);
    const directory = await realpath(join(cache, key)).catch(cause => {
      throw new Error("The local Go module cache is missing " + name + "@" + version + ".", { cause });
    });
    const child = relative(cache, directory);
    if (!child || isAbsolute(child) || child === ".." || child.startsWith(".." + sep)) {
      throw new Error("Go dependency notices must come from the local module cache.");
    }
    const notices = [];
    await collectNotices(directory, "", notices);
    if (!notices.length) throw new Error("No cached license or notice for " + name + "@" + version + ".");
    modules.push({ name, version, files: await add(directory, "modules/" + key, notices),
      ...(Replace && { replaces: { name: original, version: originalVersion } }) });
  }
  return { index: { goVersion: GOVERSION, toolchain, modules }, files };
}

export async function writeAlinkGoNotices(directory, { index, files }) {
  for (const [name, content] of files) {
    const path = join(directory, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  await writeFile(join(directory, "inventory.json"), JSON.stringify(index, null, 2) + "\n");
}
