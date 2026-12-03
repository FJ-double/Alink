import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { access, lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { TextDecoder } from "node:util";

export type PatchOperation = "add" | "update" | "delete" | "move";

export interface AppliedPatchFile {
  path: string;
  previousPath?: string;
  operation: PatchOperation;
}

export interface ApplyPatchResult {
  files: AppliedPatchFile[];
  additions: number;
  removals: number;
}

interface HunkLine {
  kind: "context" | "add" | "remove";
  text: string;
}

interface UpdateHunk {
  lines: HunkLine[];
  changeContext?: string;
  endOfFile?: boolean;
}

type PatchAction =
  | { kind: "add"; path: string; content: string }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string; moveTo?: string; hunks: UpdateHunk[] };

interface TextFile {
  content: string;
  mode?: number;
}

type StagedTextFile = TextFile | null;
type FileIdentity = Pick<Stats, "dev" | "ino">;
type FileIdentityReader = (path: string) => Promise<FileIdentity>;

function patchError(message: string): Error {
  return new Error(`Invalid patch: ${message}`);
}

export function parsePatch(patch: string): PatchAction[] {
  const lines = patchLines(patch);
  if (lines.shift()?.trim() !== "*** Begin Patch") {
    throw patchError("missing *** Begin Patch marker");
  }
  if (lines.pop()?.trim() !== "*** End Patch") {
    throw patchError("missing *** End Patch marker");
  }

  const actions: PatchAction[] = [];
  let index = 0;

  while (index < lines.length) {
    const header = lines[index++].trim();
    if (header === "") continue;

    if (header.startsWith("*** Environment ID: ")) {
      if (!header.slice("*** Environment ID: ".length).trim()) {
        throw patchError("environment id cannot be empty");
      }
      continue;
    }

    if (header.startsWith("*** Add File: ")) {
      const path = header.slice("*** Add File: ".length);
      const content: string[] = [];
      while (index < lines.length && !isTopLevelHeader(lines[index])) {
        const line = lines[index++];
        if (!line.startsWith("+")) {
          throw patchError(`added file line must start with +: ${line}`);
        }
        content.push(line.slice(1));
      }
      if (content.length === 0) throw patchError(`add file for ${path} has no content`);
      actions.push({
        kind: "add",
        path,
        content: `${content.join("\n")}\n`,
      });
      continue;
    }

    if (header.startsWith("*** Delete File: ")) {
      actions.push({ kind: "delete", path: header.slice("*** Delete File: ".length) });
      continue;
    }

    if (header.startsWith("*** Update File: ")) {
      const path = header.slice("*** Update File: ".length);
      let moveTo: string | undefined;
      const hunks: UpdateHunk[] = [];

      if (lines[index]?.trim().startsWith("*** Move to: ")) {
        moveTo = lines[index++].trim().slice("*** Move to: ".length);
      }

      let current: UpdateHunk | undefined;
      const finishCurrent = (): void => {
        if (!current) return;
        if (current.lines.length === 0) throw patchError(`empty update hunk for ${path}`);
        hunks.push(current);
        current = undefined;
      };

      while (index < lines.length) {
        const line = lines[index];
        const trimmed = line.trim();
        if (!current && trimmed === "") {
          index++;
          continue;
        }
        if (trimmed === "*** End of File") {
          if (!current) throw patchError(`end-of-file marker without update hunk for ${path}`);
          current.endOfFile = true;
          index++;
          continue;
        }

        if ((!current || !line.startsWith(" ")) && isTopLevelHeader(line)) break;

        if (trimmed.startsWith("@@") && !line.startsWith(" ")) {
          finishCurrent();
          const changeContext = trimmed.slice(2).trim();
          current = { lines: [], changeContext: changeContext || undefined };
          index++;
          continue;
        }

        current ??= { lines: [] };
        index++;
        if (line.startsWith(" ")) current.lines.push({ kind: "context", text: line.slice(1) });
        else if (line.startsWith("+")) current.lines.push({ kind: "add", text: line.slice(1) });
        else if (line.startsWith("-")) current.lines.push({ kind: "remove", text: line.slice(1) });
        else if (line === "\\ No newline at end of file") continue;
        else throw patchError(`hunk line must start with space, +, or -: ${line}`);
      }
      finishCurrent();

      if (hunks.length === 0 && !moveTo) {
        throw patchError(`update for ${path} has no hunks or move destination`);
      }
      actions.push({ kind: "update", path, moveTo, hunks });
      continue;
    }

    throw patchError(`unknown action header: ${header}`);
  }

  if (actions.length === 0) throw patchError("contains no file actions");
  return actions;
}

function patchLines(patch: string): string[] {
  let lines = patch.replace(/\r\n/g, "\n").trim().split("\n");
  const first = lines[0]?.trim();
  const last = lines.at(-1)?.trim();
  if (
    (first === "<<EOF" || first === "<<'EOF'" || first === '<<"EOF"') &&
    last?.endsWith("EOF") &&
    lines.length >= 4
  ) {
    lines = lines.slice(1, -1);
  }
  return lines;
}

function isTopLevelHeader(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed.startsWith("*** Add File: ") ||
    trimmed.startsWith("*** Delete File: ") ||
    trimmed.startsWith("*** Update File: ") ||
    trimmed.startsWith("*** Environment ID: ")
  );
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function resolveConfinedPath(root: string, input: string): Promise<string> {
  if (!input || input.includes("\0") || isAbsolute(input)) {
    throw patchError(`path must be relative to the workspace: ${input}`);
  }

  const rootPath = await realpath(root);
  const target = resolve(rootPath, input);
  if (!isInside(rootPath, target)) {
    throw patchError(`path escapes the workspace: ${input}`);
  }

  let existing = target;
  while (true) {
    try {
      const resolved = await realpath(existing);
      if (!isInside(rootPath, resolved)) {
        throw patchError(`path resolves outside the workspace: ${input}`);
      }
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw error;
      const parent = dirname(existing);
      if (parent === existing) throw error;
      existing = parent;
    }
  }

  return target;
}

function splitFile(content: string): { lines: string[]; eol: string; finalNewline: boolean } {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const normalized = content.replace(/\r\n/g, "\n");
  const finalNewline = normalized.endsWith("\n");
  const lines = normalized.split("\n");
  if (finalNewline) lines.pop();
  return { lines, eol, finalNewline };
}

function findSequence(haystack: string[], needle: string[], from: number, endOfFile = false): number {
  if (needle.length === 0) return from;

  const matchAt = (index: number, normalize: (value: string) => string): boolean =>
    needle.every((line, offset) => normalize(haystack[index + offset] ?? "") === normalize(line));

  for (const normalize of [
    (value: string) => value,
    (value: string) => value.trimEnd(),
    (value: string) => value.trim(),
  ]) {
    const start = endOfFile ? haystack.length - needle.length : from;
    const end = haystack.length - needle.length;
    for (let index = start; index <= end; index += 1) {
      if (index >= from && matchAt(index, normalize)) return index;
    }
  }

  return -1;
}

function applyHunks(path: string, content: string, hunks: UpdateHunk[]): string {
  const file = splitFile(content);
  const lines = [...file.lines];
  let cursor = 0;

  for (const hunk of hunks) {
    if (hunk.changeContext) {
      const contextIndex = findSequence(lines, [hunk.changeContext], cursor);
      if (contextIndex < 0) {
        throw patchError(`could not find hunk context in ${path}: ${hunk.changeContext}`);
      }
      cursor = contextIndex + 1;
    }

    const oldLines = hunk.lines
      .filter((line) => line.kind !== "add")
      .map((line) => line.text);
    const newLines = hunk.lines
      .filter((line) => line.kind !== "remove")
      .map((line) => line.text);
    const index = hunk.endOfFile && oldLines.length === 0
      ? lines.length
      : findSequence(lines, oldLines, cursor, hunk.endOfFile);

    if (index < 0) {
      const preview = oldLines.slice(0, 3).join("\n");
      throw patchError(`could not find hunk context in ${path}: ${preview}`);
    }

    lines.splice(index, oldLines.length, ...newLines);
    cursor = index + newLines.length;
  }

  const normalized = `${lines.join("\n")}\n`;
  return file.eol === "\r\n" ? normalized.replace(/\n/g, "\r\n") : normalized;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function replaceFile(
  temporary: string,
  destination: string,
  destinationExists: boolean,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (platform !== "win32" || !destinationExists) {
    await rename(temporary, destination);
    return;
  }

  const backup = `${temporary}.original`;
  await rename(destination, backup);
  try {
    await rename(temporary, destination);
  } catch (error) {
    await rename(backup, destination);
    throw error;
  }
  await rm(backup, { force: true });
}

export async function isSamePatchFile(
  source: string,
  destination: string,
  readIdentity: FileIdentityReader = lstat,
): Promise<boolean> {
  if (source === destination) return true;
  if (source.toLowerCase() !== destination.toLowerCase()) return false;

  try {
    const [sourceIdentity, destinationIdentity] = await Promise.all([
      readIdentity(source),
      readIdentity(destination),
    ]);
    return sourceIdentity.dev === destinationIdentity.dev && sourceIdentity.ino === destinationIdentity.ino;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

export async function applyPatch(root: string, actions: readonly PatchAction[]): Promise<ApplyPatchResult> {
  const results: AppliedPatchFile[] = [];
  const stats = { additions: 0, removals: 0 };
  const staged = new Map<string, StagedTextFile>();

  const readStagedOptional = async (absolute: string, displayPath: string): Promise<StagedTextFile> => {
    if (staged.has(absolute)) return staged.get(absolute) ?? null;
    const file = await readOptionalTextFile(absolute, displayPath);
    staged.set(absolute, file);
    return file;
  };

  const readStagedRequired = async (absolute: string, displayPath: string): Promise<TextFile> => {
    const file = await readStagedOptional(absolute, displayPath);
    if (!file) throw patchError(`file does not exist: ${displayPath}`);
    return file;
  };

  for (const action of actions) {
    if (action.kind === "add") {
      const absolute = await resolveConfinedPath(root, action.path);
      const original = await readStagedOptional(absolute, action.path);
      staged.set(absolute, { content: action.content, mode: original?.mode });
      await addPatchStats(stats, original?.content ?? "", action.content);
      results.push({ path: action.path, operation: original ? "update" : "add" });
      continue;
    }

    const absolute = await resolveConfinedPath(root, action.path);
    const file = await readStagedRequired(absolute, action.path);

    if (action.kind === "delete") {
      staged.set(absolute, null);
      await addPatchStats(stats, file.content, "");
      results.push({ path: action.path, operation: "delete" });
      continue;
    }

    const updated = applyHunks(action.path, file.content, action.hunks);
    await addPatchStats(stats, file.content, updated);
    if (action.moveTo) {
      const destination = await resolveConfinedPath(root, action.moveTo);
      const samePatchFile = await isSamePatchFile(absolute, destination);
      if (!samePatchFile) await readStagedOptional(destination, action.moveTo);
      if (samePatchFile) staged.delete(absolute);
      staged.set(destination, { content: updated, mode: file.mode });
      if (!samePatchFile) staged.set(absolute, null);
      results.push({ path: action.moveTo, previousPath: action.path, operation: "move" });
    } else {
      staged.set(absolute, { content: updated, mode: file.mode });
      results.push({ path: action.path, operation: "update" });
    }
  }

  await assertNoStagedAliases(root, staged);

  for (const [absolute, file] of staged) {
    if (file) await writeTextFile(absolute, file.content, file.mode);
  }

  for (const [absolute, file] of staged) {
    if (!file) await rm(absolute, { force: true });
  }

  return { files: results, ...stats };
}

/**
 * Staged entries are keyed by literal path, and all writes run before all
 * deletes. Two keys naming the same file (case-insensitive filesystem, or a
 * symlinked directory alias) would let a later delete remove a file this
 * patch just wrote while still reporting success, so reject them up front.
 */
async function assertNoStagedAliases(
  root: string,
  staged: Map<string, StagedTextFile>,
): Promise<void> {
  const seen = new Map<string, { absolute: string; deleted: boolean }>();
  for (const [absolute, file] of staged) {
    const keys = [`name:${absolute.toLowerCase()}`];
    try {
      const identity = await stat(absolute);
      if (identity.ino) keys.push(`inode:${identity.dev}:${identity.ino}`);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
    for (const key of keys) {
      const previous = seen.get(key);
      if (previous && previous.absolute !== absolute && !(previous.deleted && !file)) {
        throw patchError(`patch touches the same file through two paths: ${relative(root, previous.absolute)} and ${relative(root, absolute)}`);
      }
      seen.set(key, { absolute, deleted: !file });
    }
  }
}

async function readOptionalTextFile(absolute: string, displayPath: string): Promise<TextFile | null> {
  if (!(await fileExists(absolute))) return null;
  const metadata = await stat(absolute);
  if (!metadata.isFile()) throw patchError(`path is not a regular file: ${displayPath}`);
  return { content: await readUtf8Text(absolute, displayPath), mode: metadata.mode };
}

async function readUtf8Text(absolute: string, displayPath: string): Promise<string> {
  const bytes = await readFile(absolute);
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw patchError(`file is not valid UTF-8 text: ${displayPath}`);
  }
  if (content.includes("\0")) throw patchError(`file appears to be binary: ${displayPath}`);
  return content;
}

async function writeTextFile(destination: string, content: string, mode?: number): Promise<void> {
  await mkdir(dirname(destination), { recursive: true });
  const temporary = `${destination}.devspace-patch-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(temporary, content, mode === undefined ? undefined : { mode });
    await replaceFile(temporary, destination, await fileExists(destination));
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function addPatchStats(stats: Pick<ApplyPatchResult, "additions" | "removals">, before: string, after: string): Promise<void> {
  if (before === after) return;
  if (!before || !after) {
    const field = before ? "removals" : "additions";
    stats[field] += countChangedLines(before || after, before ? "--" : "++");
    return;
  }
  const { diffLines } = await import("diff");
  for (const change of diffLines(before, after)) {
    if (change.added) stats.additions += countChangedLines(change.value, "++");
    if (change.removed) stats.removals += countChangedLines(change.value, "--");
  }
}

function countChangedLines(text: string, headerPrefix: string): number {
  let count = 0;
  for (let start = 0; start < text.length;) {
    // Preserve the existing receipt counts, which excluded diff header prefixes.
    if (!text.startsWith(headerPrefix, start)) count++;
    const newline = text.indexOf("\n", start);
    if (newline < 0) break;
    start = newline + 1;
  }
  return count;
}
