import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { isAlinkPackageNotice } from "./alink-license-inventory.mjs";

const workerName = "alink-mutation-worker.js";
const exports = `
  export { loadAlinkConfigSnapshot } from "./alink-home.js";
  export { createModernMcpServerAdapter, loadStdioWorkerRuntime } from "./mcp-modern-server.js";
  export { ExecutionCoordinator } from "./execution-coordinator.js";
  export { registerLiteTools } from "./tool-surfaces/lite.js";
`;

function installedPackage(input) {
  for (let folder = dirname(input); folder !== dirname(folder); folder = dirname(folder)) {
    const parent = dirname(folder);
    if (basename(parent) === "node_modules" ||
      (basename(parent).startsWith("@") && basename(dirname(parent)) === "node_modules")) return folder;
  }
}

export async function writeAlinkMutationWorker(root, dist, noticesDir) {
  const require = createRequire(join(root, "package.json"));
  const { build, version } = require("esbuild");
  const result = await build({
    stdin: { contents: exports, resolveDir: dist }, absWorkingDir: root, bundle: true, minify: true,
    platform: "node", target: "node24", format: "esm", write: false, metafile: true,
    // Keep native addons and the SDK's prebundled AJV runtime in their upstream packages.
    external: ["jsonc-parser", "better-sqlite3", "koffi", "@modelcontextprotocol/server/_shims"],
    banner: { js: 'import { createRequire as makeBundleRequire } from "node:module"; const require = makeBundleRequire(import.meta.url);' },
  });
  const roots = new Set();
  const vendored = new Set();
  for (const input of Object.keys(result.metafile.inputs)) {
    const source = resolve(root, input);
    const dependency = installedPackage(source);
    if (!dependency) continue;
    roots.add(dependency);
    for (const match of (await readFile(source, "utf8")).matchAll(/\.pnpm\/([^/]+)\/node_modules\//g)) vendored.add(match[1]);
  }
  // The pinned SDK distribution inlines this dependency. Express in the same
  // lockfile retains the original package and its notice text at that version.
  for (const name of vendored) {
    if (name !== "content-type@1.0.5") throw new Error(`No Alink mutation worker notice source for ${name}.`);
    const fromExpress = createRequire(require.resolve("express/package.json"));
    const manifest = fromExpress.resolve("content-type/package.json");
    if (JSON.parse(await readFile(manifest, "utf8")).version !== "1.0.5") throw new Error("Missing content-type@1.0.5 notice source.");
    roots.add(dirname(manifest));
  }

  const packages = new Map();
  for (const directory of roots) {
    const { name, version, license } = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
    const key = `${name}@${version}`;
    if (packages.has(key)) continue;
    const files = (await readdir(directory, { withFileTypes: true }))
      .filter(item => item.isFile() && isAlinkPackageNotice(item.name)).map(item => item.name).sort();
    if (!files.length) throw new Error(`No shipped license or notice for ${key}.`);
    const notices = [];
    const target = join(noticesDir, key);
    await mkdir(target, { recursive: true });
    for (const file of files) {
      await writeFile(join(target, file), await readFile(join(directory, file)));
      notices.push(`${key}/${file}`);
    }
    packages.set(key, { name, version, license, notices });
  }
  const index = [...packages.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, info]) => info);
  await writeFile(join(noticesDir, "inventory.json"), JSON.stringify({ worker: workerName, esbuild: version, packages: index }, null, 2) + "\n");
  await writeFile(join(dist, workerName), result.outputFiles[0].contents);
}
