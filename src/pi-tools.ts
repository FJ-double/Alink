import { createReadStream } from "node:fs";
import { mkdir, open, writeFile } from "node:fs/promises";
import { dirname, extname, resolve } from "node:path";
import { isUtf8 } from "node:buffer";

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type ToolResponse = { content: Content[]; isError?: boolean };
interface Context { cwd: string }

const pageBudget = 40 * 1024;
const imageLimit = 10 * 1024 * 1024;
const imageTypes: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
const text = (value: string): ToolResponse => ({ content: [{ type: "text", text: value }] });

async function attempt(operation: () => Promise<ToolResponse>): Promise<ToolResponse> {
  try { return await operation(); }
  catch (error) {
    return { ...text(error instanceof Error ? error.message : String(error)), isError: true };
  }
}

async function readTextPage(path: string, offset: number, end: number): Promise<ToolResponse> {
  // Keep enough lookahead to finish any UTF-8 sequence at the reply limit.
  const page = Buffer.allocUnsafe(pageBudget + 4);
  let captured = 0, lines = 1, binaryProbe = 8192;
  const file = await open(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(256 * 1024);
    for (;;) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length);
      if (!bytesRead) break;
      const chunk = buffer.subarray(0, bytesRead);
        if (binaryProbe > 0) {
          if (chunk.subarray(0, binaryProbe).includes(0)) throw new Error("Binary file: use document_tool for XLSX/DOCX/PDF.");
          binaryProbe -= chunk.length;
        }
        let start = lines >= offset ? 0 : -1;
        let stop = lines < end ? chunk.length : 0;
        for (let newline = chunk.indexOf(10); newline !== -1; newline = chunk.indexOf(10, newline + 1)) {
          lines++;
          if (lines === offset) start = newline + 1;
          if (lines === end) stop = newline;
        }
        const size = Math.min(stop - start, page.length - captured);
        if (start >= 0 && size > 0) {
          chunk.copy(page, captured, start, start + size);
          captured += size;
        }
    }
  } finally { await file.close(); }
  if (offset > lines) return text("");
  const selected: string[] = [];
  let size = 0, next = offset;
  for (const line of page.toString("utf8", 0, captured).split("\n")) {
    const length = Buffer.byteLength(line) + 1;
    if (size + length > pageBudget) {
      if (selected.length) break;
      const bytes = Buffer.from(line);
      let boundary = Math.min(bytes.length, pageBudget);
      while (boundary && !isUtf8(bytes.subarray(0, boundary))) boundary--;
      return text(bytes.subarray(0, boundary).toString("utf8") +
        `\n[Line ${next} is truncated. Use workspace_context capture with line_offset to read the remaining text.]`);
    }
    selected.push(line);
    size += length;
    next++;
  }
  return text(selected.join("\n") + (next <= lines
    ? `\n[Showing lines ${offset}-${next - 1} of ${lines}. Continue with offset=${next}.]` : ""));
}

export function readFileTool(input: { path: string; offset?: number; limit?: number }, context: Context): Promise<ToolResponse> {
  return attempt(async () => {
    const path = resolve(context.cwd, input.path);
    const mime = imageTypes[extname(path).toLowerCase()];
    if (mime) {
      const chunks: Buffer[] = [];
      for await (const chunk of createReadStream(path, { end: imageLimit })) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      if (bytes.length > imageLimit) throw new Error("Image exceeds 10 MiB.");
      return { content: [{ type: "image", data: bytes.toString("base64"), mimeType: mime }] };
    }
    const offset = input.offset ?? 1;
    if (!Number.isInteger(offset) || offset < 1) throw new Error("offset must be a positive line number.");
    return readTextPage(path, offset, offset + (input.limit ?? 2000));
  });
}

export function writeFileTool(input: { path: string; content: string }, context: Context): Promise<ToolResponse> {
  return attempt(async () => {
    const path = resolve(context.cwd, input.path);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, input.content);
    return text(`Wrote ${Buffer.byteLength(input.content)} bytes to ${input.path}`);
  });
}
