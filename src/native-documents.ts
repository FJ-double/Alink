import { open, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isUtf8 } from "node:buffer";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type ExcelJS from "exceljs";
import type PizZip from "pizzip";
import { documentCompletion as completion, documentReply, encodeDocumentResult, fitsDocumentResult, pageDocumentText, pageDocumentTextView } from "./native-document-replies.js";
import { buildDocumentTextIndex, buildJoinedDocumentTextIndex, findDocumentTextCaseInsensitive, sliceDocumentText, sliceJoinedDocumentText,
  type IndexedDocumentText, type JoinedDocumentTextIndex } from "./native-document-text.js";
import { DocumentArrayReplyBudget } from "./native-document-budget.js";
import { DocumentSnapshotCache, documentSnapshotBytes, type DocumentSnapshotCacheOptions } from "./native-document-snapshots.js";

export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
const FILE_READ_CHUNK_BYTES = 256 * 1024;
const MAX_EXPANDED_DOCX_BYTES = 40 * 1024 * 1024;
const MAX_XML_CHARS = 10_000_000;
const MAX_BATCH_BYTES = 2 * 1024 * 1024;
export type DocumentAction = "inspect" | "search" | "cell_set" | "cells_set" | "text_replace" | "pdf_append_blank";
export interface DocumentCellEdit {
  sheet?: string;
  cell: string;
  value: string | number | boolean;
  expected?: string;
}
export interface DocumentInput {
  action: DocumentAction;
  path: string;
  sheet?: string;
  cell?: string;
  value?: string | number | boolean;
  expected?: string;
  edits?: DocumentCellEdit[];
  expected_sha256?: string;
  find?: string;
  replacement?: string;
  paged?: boolean;
  range?: string;
  cursor?: string;
  page_start?: number;
  page_end?: number;
}
export interface DocumentPrepareMetrics {
  hash_ms: number;
  parse_ms: number;
  serialize_ms: number;
  cache_hit: boolean;
  cache_bytes: number;
  cache_entries: number;
  cache_hits: number;
  cache_misses: number;
}
type PreparedBody = { kind: "read"; result: string }
  | { kind: "write"; output: Uint8Array; sourceHash: string; response: Record<string, unknown> };
export type DocumentPreparedResult = PreparedBody & { metrics: DocumentPrepareMetrics };
export { documentReply };
const sha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");
export function isDocumentEdit(action: DocumentAction): boolean {
  return action === "cell_set" || action === "cells_set" || action === "text_replace" || action === "pdf_append_blank";
}
/** Bound queued/worker input before cloning it; raw string units are a cheap lower bound on JSON UTF-8 bytes. */
export function validateDocumentInputSize(input: DocumentInput): void {
  const { edits, ...metadata } = input;
  const scalarUnits = (value: object, label: string): number => {
    let units = 0;
    for (const [key, child] of Object.entries(value)) {
      if (child !== undefined && child !== null && !["string", "number", "boolean"].includes(typeof child))
        throw new Error(`${label} must contain only scalar fields.`);
      units += key.length + (typeof child === "string" ? child.length : 0);
      if (units > MAX_BATCH_BYTES) throw new Error(`${label} exceeds the 2 MiB input limit.`);
    }
    return units;
  };
  scalarUnits(metadata, "Document metadata");
  if (Buffer.byteLength(JSON.stringify(metadata)) > MAX_BATCH_BYTES) throw new Error("Document metadata exceeds the 2 MiB input limit.");
  if (edits === undefined) return;
  if (!Array.isArray(edits) || edits.length < 1 || edits.length > 1000) throw new Error("edits must contain 1–1000 cell edits.");
  let units = 0;
  for (const edit of edits) {
    if (!edit || typeof edit !== "object" || Array.isArray(edit)) throw new Error("Every edit requires scalar cell fields.");
    units += scalarUnits(edit, "Cell edits");
    if (units > MAX_BATCH_BYTES) throw new Error("Cell edits exceed the 2 MiB input limit.");
  }
  if (Buffer.byteLength(JSON.stringify(edits)) > MAX_BATCH_BYTES) throw new Error("Cell edits exceed the 2 MiB input limit.");
}
function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}
function unescapeXml(value: string): string {
  return value.replace(/&(#x[\da-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (match, entity: string) => {
    if (entity.startsWith("#")) {
      const hex = entity.startsWith("#x"), point = parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      // Leave malformed references literal for the tolerant preview. A changed part still undergoes strict XML validation.
      if (point > 0x10ffff) return match;
      const text = String.fromCodePoint(point);
      return INVALID_WORD_XML_CHARACTER.test(text) ? match : text;
    }
    return ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" } as Record<string, string>)[entity] ?? match;
  });
}
function requireNonempty(value: string | undefined, label: string): string {
  if (!value || value.length > 2_000) throw new Error(`${label} must be 1–2000 characters.`);
  return value;
}
export async function loadDocumentSource(path: string, signal?: AbortSignal): Promise<Buffer<ArrayBuffer>> {
  signal?.throwIfAborted();
  const file = await open(path, "r");
  try {
    signal?.throwIfAborted();
    const stats = await file.stat();
    if (!stats.isFile() || stats.size > MAX_DOCUMENT_BYTES) throw new Error("Document must be a regular file <= 20 MiB.");
    // A private, zero-filled buffer can be transferred to the read worker.
    // Leave room to detect growth and cap reads even when the file changes.
    let bytes = Buffer.alloc(stats.size + 1);
    let total = 0;
    while (total <= MAX_DOCUMENT_BYTES) {
      signal?.throwIfAborted();
      if (total === bytes.length) {
        const grown = Buffer.alloc(Math.min(MAX_DOCUMENT_BYTES + 1, Math.max(FILE_READ_CHUNK_BYTES, bytes.length * 2)));
        bytes.copy(grown);
        bytes = grown;
      }
      const { bytesRead } = await file.read(bytes, total, Math.min(FILE_READ_CHUNK_BYTES, bytes.length - total), null);
      if (!bytesRead) break;
      total += bytesRead;
    }
    signal?.throwIfAborted();
    if (total > MAX_DOCUMENT_BYTES || (await file.stat()).size > MAX_DOCUMENT_BYTES)
      throw new Error("Document must be a regular file <= 20 MiB.");
    return bytes.subarray(0, total);
  } finally { await file.close(); }
}
async function documentSourceMatches(path: string, source: Buffer): Promise<boolean> {
  const file = await open(path, "r");
  try {
    const stats = await file.stat();
    if (!stats.isFile() || stats.size > MAX_DOCUMENT_BYTES) throw new Error("Document must be a regular file <= 20 MiB.");
    if (stats.size !== source.length) return false;
    const chunk = Buffer.alloc(Math.min(FILE_READ_CHUNK_BYTES, source.length + 1));
    let offset = 0;
    for (;;) {
      const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      const end = offset + bytesRead;
      if (!chunk.subarray(0, bytesRead).equals(source.subarray(offset, end))) return false;
      offset = end;
    }
    const size = (await file.stat()).size;
    if (size > MAX_DOCUMENT_BYTES) throw new Error("Document must be a regular file <= 20 MiB.");
    return offset === source.length && size === source.length;
  } finally { await file.close(); }
}
async function safeReplace(path: string, bytes: Buffer, source: Buffer): Promise<string> {
  if (bytes.length > MAX_DOCUMENT_BYTES) throw new Error("Modified document exceeds the 20 MiB limit.");
  const tag = randomUUID();
  const temp = join(dirname(path), `.${basename(path)}.${tag}.tmp`);
  const backup = join(dirname(path), `${basename(path)}.${tag}.bak`);
  let backupCreated = false;
  try {
    await writeFile(temp, bytes, { flag: "wx" });
    // Back up the parsed source, rather than a potentially newer external version.
    await writeFile(backup, source, { flag: "wx" });
    backupCreated = true;
    if (!(await documentSourceMatches(path, source))) throw new Error("Document changed since read; no write performed.");
    // Portable last-check/rename, not an OS atomic compare-and-swap against external writers.
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    if (backupCreated) await rm(backup, { force: true }).catch(() => undefined);
    throw error;
  }
  return backup;
}
function workbookText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value) ?? "";
}
interface Position { offset?: number; index?: number; row?: number; column?: number; page?: number }
interface Cursor { v: 1; sha256: string; query: string; position: Position }
function cursorScope(path: string, input: DocumentInput): string {
  return sha256(JSON.stringify([resolve(path), input.action, input.sheet ?? null, input.range?.toUpperCase() ?? null,
    input.find ?? null, input.page_start ?? null, input.page_end ?? null]));
}
function readCursor(input: DocumentInput, sourceHash: string, scope: string): Position {
  if (!input.cursor) return {};
  if (input.cursor.length > 2_000) throw new Error("Invalid document cursor.");
  let cursor: Cursor;
  try { cursor = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")) as Cursor; }
  catch { throw new Error("Invalid document cursor."); }
  if (!cursor || cursor.v !== 1 || cursor.query !== scope || !cursor.position || typeof cursor.position !== "object"
    || Array.isArray(cursor.position)) throw new Error("Document cursor does not match this path/action/selection.");
  if (cursor.sha256 !== sourceHash) throw new Error("Document cursor is stale; inspect the current document again.");
  for (const [key, value] of Object.entries(cursor.position)) {
    if (!["offset", "index", "row", "column", "page"].includes(key) || !Number.isSafeInteger(value) || value < 0)
      throw new Error("Invalid document cursor position.");
  }
  const keys = extname(input.path).toLowerCase() === ".xlsx" ? ["index", "row", "column", "offset"]
    : extname(input.path).toLowerCase() === ".pdf" ? ["page", "offset"] : input.action === "inspect" ? ["offset"] : ["index"];
  if (Object.keys(cursor.position).length !== keys.length || keys.some(key => !(key in cursor.position)))
    throw new Error("Invalid document cursor position.");
  return cursor.position;
}
function makeCursor(sourceHash: string, scope: string, position: Position): string {
  return Buffer.from(JSON.stringify({ v: 1, sha256: sourceHash, query: scope, position } satisfies Cursor)).toString("base64url");
}
interface Selection { firstRow: number; lastRow: number; firstColumn: number; lastColumn: number }
function address(value: string): { row: number; column: number; address: string } {
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/i.exec(value);
  if (!match) throw new Error("Valid A1 cell address required (A1:XFD1048576).");
  const column = [...match[1].toUpperCase()].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
  const row = Number(match[2]);
  if (column > 16384 || row > 1048576) throw new Error("Cell address exceeds XLSX bounds (XFD1048576).");
  return { row, column, address: `${match[1].toUpperCase()}${row}` };
}
function selection(range: string | undefined, sheet: Pick<ExcelJS.Worksheet, "rowCount" | "columnCount">): Selection {
  if (!range) return { firstRow: 1, lastRow: sheet.rowCount, firstColumn: 1, lastColumn: Math.min(16384, sheet.columnCount) };
  const pair = range.split(":");
  if (pair.length > 2) throw new Error("range must be an A1 cell or A1:B20 rectangle.");
  const start = address(pair[0]); const end = address(pair[1] ?? pair[0]);
  if (start.row > end.row || start.column > end.column) throw new Error("range end must follow its start.");
  return { firstRow: start.row, lastRow: Math.min(end.row, sheet.rowCount), firstColumn: start.column, lastColumn: end.column };
}
function validateEditValue(edit: DocumentCellEdit): void {
  if (typeof edit.value !== "string" && typeof edit.value !== "number" && typeof edit.value !== "boolean") throw new Error("Cell value must be a string, finite number or boolean.");
  if (typeof edit.value === "number" && !Number.isFinite(edit.value)) throw new Error("Cell value must be finite.");
  if (typeof edit.value === "string" && edit.value.length > 32767) throw new Error("Cell strings must be <= 32767 UTF-16 characters.");
  if (typeof edit.value === "string" && /[\uD800-\uDFFF]/u.test(edit.value)) throw new Error("Cell strings must contain well-formed Unicode; no write performed.");
  if (edit.expected !== undefined && (typeof edit.expected !== "string" || edit.expected.length > 131072)) throw new Error("Cell expected must be a string <= 131072 characters.");
}
/** Project supplementary Unicode text with its sheet/cell/property identity, ignoring unrelated model normalization. */
function nonBmpProjection(workbook: ExcelJS.Workbook): string | null {
  const hash = createHash("sha256"); let entries = 0;
  const add = (identity: string[], value: unknown): void => {
    if (typeof value === "string") {
      if (/[\u{10000}-\u{10FFFF}]/u.test(value)) { hash.update(JSON.stringify([identity, value])); entries++; }
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => add([...identity, String(index)], item));
    } else if (value && typeof value === "object") {
      for (const key of Object.keys(value).sort()) add([...identity, key], (value as Record<string, unknown>)[key]);
    }
  };
  workbook.worksheets.forEach((sheet, index) => {
    add([String(index), "sheet_name"], sheet.name);
    sheet.eachRow(row => row.eachCell(cell => add([String(index), sheet.name, cell.address], cell.value)));
  });
  return entries ? hash.digest("hex") : null;
}
function invalidExcelXml(name: string, detail: string): Error {
  return new Error(`Invalid XLSX XML encoding in ${JSON.stringify(name.slice(0, 256))}: ${detail}; no write performed.`);
}

/** Decode once, as JSZip inflates the part. Keep code units across chunk boundaries. */
async function decodeExcelXml(source: Readable, name: string): Promise<string> {
  let prefix: Buffer | undefined, decoder: TextDecoder | undefined;
  const text: string[] = [];
  try {
    // pipeline adapts JSZip's legacy Node stream and aborts it on a decoder error.
    await pipeline(source, async chunks => {
      for await (const bytes of chunks as AsyncIterable<Buffer>) {
        if (!bytes.length) continue;
        let chunk = bytes;
        if (!decoder) {
          if (prefix) chunk = Buffer.concat([prefix, chunk]);
          if (chunk.length < 2) { prefix = chunk; continue; }
          const bom = chunk.readUInt16BE(0);
          const encoding = bom === 0xfffe ? "utf-16le" : bom === 0xfeff ? "utf-16be" : "utf-8";
          decoder = new TextDecoder(encoding, { fatal: true });
        }
        text.push(decoder.decode(chunk, { stream: true }));
      }
      if (decoder) text.push(decoder.decode());
      else if (prefix) text.push(new TextDecoder("utf-8", { fatal: true }).decode(prefix));
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ERR_ENCODING_INVALID_ENCODED_DATA") throw error;
    throw invalidExcelXml(name, `${decoder?.encoding ?? "utf-8"} contains malformed bytes`);
  }
  const xml = text.join("");
  const declaration = xml.match(/^<\?xml(?=[ \t\r\n])[^?]*\?>/)?.[0];
  const declared = declaration?.match(/\bencoding\s*=\s*(["'])([^"']+)\1/i);
  const isUtf16 = decoder?.encoding.startsWith("utf-16") ?? false;
  if (declared && declared[2].toLowerCase() !== (isUtf16 ? "utf-16" : "utf-8"))
    throw invalidExcelXml(name, "unsupported declaration or mismatch with byte order mark");
  // Themes are retained as XML strings and emitted as UTF-8. Align their declaration.
  if (isUtf16 && declared && declaration) {
    const normalized = declaration.replace(declared[0], 'encoding="UTF-8"');
    return normalized + xml.slice(declaration.length);
  }
  return xml;
}

async function loadWorkbook(workbook: ExcelJS.Workbook, bytes: Uint8Array, strictEdit = false): Promise<ExcelJS.Workbook> {
  // The pinned loader calls the hook on ZIP XML bytes before any tolerant conversion.
  let decoded = false;
  const options: (Partial<ExcelJS.XlsxReadOptions> & {
    alinkDecodeXmlEntry(source: Readable, name: string): Promise<string>;
  }) | undefined = strictEdit ? {
    alinkDecodeXmlEntry: async (source: Readable, name: string) => {
      decoded = true;
      return decodeExcelXml(source, name);
    },
  } : undefined;
  await workbook.xlsx.load(bytes as unknown as ArrayBuffer, options);
  if (strictEdit && !decoded) throw new Error("XLSX write protection could not verify source XML; no write performed.");
  return workbook;
}
async function prepareExcelEdit(input: DocumentInput, bytes: Buffer, sourceHash: string, metrics: DocumentPrepareMetrics): Promise<PreparedBody> {
  if (input.action === "pdf_append_blank") throw new Error("pdf_append_blank applies only to PDF.");
  if (input.action === "text_replace") throw new Error("Use cell_set or cells_set to edit XLSX; bulk text_replace is unsupported.");
  const parseStart = performance.now();
  const { default: ExcelJS } = await import("exceljs");
  const workbook = await loadWorkbook(new ExcelJS.Workbook(), bytes, true);
  metrics.parse_ms += performance.now() - parseStart;
  const worksheet = input.sheet ? workbook.getWorksheet(input.sheet) : workbook.worksheets[0];
  if (!worksheet) throw new Error("Worksheet not found.");
  if (input.action === "cell_set" || input.action === "cells_set") {
    const edits = input.action === "cell_set" ? [{ sheet: input.sheet, cell: input.cell ?? "", value: input.value!, expected: input.expected }] : input.edits;
    if (!Array.isArray(edits) || edits.length < 1 || edits.length > 1000) throw new Error("edits must contain 1–1000 cell edits.");
    const targets = new Set<string>();
    const checked = edits.map(edit => {
      if (!edit || typeof edit !== "object" || typeof edit.cell !== "string") throw new Error("Every edit requires a cell address and value.");
      validateEditValue(edit);
      const sheet = edit.sheet ? workbook.getWorksheet(edit.sheet) : worksheet;
      if (!sheet) throw new Error("Worksheet not found.");
      const target = address(edit.cell);
      const key = `${sheet.id}:${target.address}`;
      if (targets.has(key)) throw new Error("Duplicate cell target in edits; no write performed.");
      targets.add(key);
      const cell = sheet.findCell(target.row, target.column);
      const oldValue = workbookText(cell?.value);
      if (edit.expected !== undefined && oldValue !== edit.expected) throw new Error("Cell changed since last read; no write performed.");
      return { sheet, target, oldValue, edit };
    });
    // All values, addresses, duplicate targets and expectations pass before any mutation.
    for (const item of checked) item.sheet.getCell(item.target.address).value = item.edit.value;
    const unicodeProjection = nonBmpProjection(workbook);
    const serializeStart = performance.now();
    const encoded = await workbook.xlsx.writeBuffer();
    const output = Buffer.isBuffer(encoded) ? encoded : Buffer.from(encoded);
    metrics.serialize_ms += performance.now() - serializeStart;
    if (output.length > MAX_DOCUMENT_BYTES) throw new Error("Modified document exceeds the 20 MiB limit.");
    if (unicodeProjection) {
      // ExcelJS/JSZip can split a surrogate pair while serializing long XML strings.
      // Verify only documents at risk; ordinary BMP workbooks retain one parse/save.
      const verifyStart = performance.now();
      const verified = await loadWorkbook(new ExcelJS.Workbook(), output, true);
      metrics.parse_ms += performance.now() - verifyStart;
      if (nonBmpProjection(verified) !== unicodeProjection)
        throw new Error("XLSX Unicode integrity check failed after serialization; no write performed.");
    }
    if (input.action === "cell_set") {
      const item = checked[0];
      return { kind: "write", output, sourceHash, response: { updated: item.target.address, sheet: item.sheet.name, oldValue: item.oldValue, value: item.edit.value } };
    }
    return { kind: "write", output, sourceHash, response: { updated_count: checked.length } };
  }
  throw new Error("Unsupported XLSX edit action.");
}
interface ExcelCellSnapshot { readonly address: string; readonly json: string; readonly text: string }
interface ExcelRowSnapshot { readonly cellCount: number; readonly cells: Readonly<Record<number, ExcelCellSnapshot>> }
interface ExcelLazyRow { readonly cellCount: number; readonly getCell: (column: number) => ExcelCellSnapshot | undefined; readonly getValues: () => unknown[] }
type ExcelRowView = ExcelRowSnapshot | ExcelLazyRow;
interface ExcelSheetSnapshot {
  readonly name: string; readonly rowCount: number; readonly columnCount: number;
  readonly rows: Readonly<Record<number, ExcelRowSnapshot>>; readonly rowNumbers?: readonly number[];
}
interface ExcelReadSnapshot { readonly format: "xlsx"; readonly sheets: readonly ExcelSheetSnapshot[] }
interface ExcelLazySheet { readonly name: string; readonly rowCount: number; readonly columnCount: number; readonly getRow: (row: number) => ExcelLazyRow | undefined }
interface ExcelTransientView { readonly format: "xlsx-transient"; readonly sheets: readonly ExcelLazySheet[] }
type ExcelReadView = ExcelReadSnapshot | ExcelTransientView;
function firstExcelRowAtOrAfter(rows: readonly number[], first: number): number {
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (rows[mid] < first) lo = mid + 1; else hi = mid;
  }
  return lo;
}
function excelRow(sheet: ExcelSheetSnapshot | ExcelLazySheet, row: number): ExcelRowView | undefined {
  return "rows" in sheet ? sheet.rows[row] : sheet.getRow(row);
}
function excelCell(row: ExcelRowView, column: number): ExcelCellSnapshot | undefined {
  return "cells" in row ? row.cells[column] : row.getCell(column);
}
async function extractExcelView(bytes: Buffer, budget: number): Promise<ExcelReadView> {
  const { default: ExcelJS } = await import("exceljs");
  const workbook = await loadWorkbook(new ExcelJS.Workbook(), bytes);
  const transient = (): ExcelTransientView => ({ format: "xlsx-transient", sheets: workbook.worksheets.map(sheet => ({
    name: sheet.name, rowCount: sheet.rowCount, columnCount: sheet.columnCount,
    getRow: rowNumber => {
      const row = sheet.findRow(rowNumber); if (!row?.hasValues) return undefined;
      return { cellCount: row.cellCount, getValues: () => row.values as unknown[], getCell: column => {
        const cell = row.findCell(column); return !cell || cell.type === ExcelJS.ValueType.Null ? undefined
          : { address: cell.address, json: JSON.stringify(cell.value), text: workbookText(cell.value) };
      } };
    },
  })) });
  if (!budget) return transient();
  const exceeded = {};
  // Every cached cell needs at least 246 accounted bytes, even with an empty/minimal scalar.
  // This proves large dense projections cannot fit before allocating their strings/records.
  let minimumBytes = 0;
  try {
    for (const sheet of workbook.worksheets) sheet.eachRow(row => {
      minimumBytes += row.actualCellCount * 246;
      if (minimumBytes > budget) throw exceeded;
    });
  } catch (error) { if (error === exceeded) return transient(); throw error; }
  let accounted = documentSnapshotBytes({ format: "xlsx", sheets: [] });
  const sheets: ExcelSheetSnapshot[] = [];
  const sparseCandidates: { sheetIndex: number; populated: number }[] = [];
  try {
    workbook.worksheets.forEach((sheet, sheetIndex) => {
      const rows: Record<number, ExcelRowSnapshot> = {};
      const projection = { name: sheet.name, rowCount: sheet.rowCount, columnCount: sheet.columnCount, rows };
      let populated = 0;
      accounted += 24 + String(sheetIndex).length * 2 + documentSnapshotBytes(projection);
      if (accounted > budget) throw exceeded;
      sheet.eachRow((row, rowNumber) => {
        const cells: Record<number, ExcelCellSnapshot> = {};
        const projectedRow = { cellCount: row.cellCount, cells };
        accounted += 24 + String(rowNumber).length * 2 + documentSnapshotBytes(projectedRow);
        if (accounted > budget) throw exceeded;
        row.eachCell((cell, column) => {
          if (typeof cell.value === "string" && accounted + cell.value.length * 4 > budget) throw exceeded;
          const projected = { address: cell.address, json: JSON.stringify(cell.value), text: workbookText(cell.value) };
          accounted += 24 + String(column).length * 2 + documentSnapshotBytes(projected);
          if (accounted > budget) throw exceeded;
          cells[column] = projected;
        });
        rows[rowNumber] = projectedRow;
        populated++;
      });
      if (populated && sheet.rowCount >= 1024 && populated * 4 < sheet.rowCount) sparseCandidates.push({ sheetIndex, populated });
      sheets.push(projection);
    });
  } catch (error) { if (error === exceeded) return transient(); throw error; }
  // Prefer a cacheable projection over an index: add optional indexes only after
  // every sheet fits. Bound allocation conservatively by the largest key length,
  // then account the actual retained array as part of the immutable snapshot.
  for (const { sheetIndex, populated } of sparseCandidates) {
    const keyCost = 24 + "rowNumbers".length * 2;
    const maxIndexBytes = 32 + populated * (32 + String(populated - 1).length * 2);
    if (accounted + keyCost + maxIndexBytes > budget) continue;
    const sheet = sheets[sheetIndex];
    // XLSX row numbers are integer object keys; enumeration is ascending.
    const rowNumbers = Object.keys(sheet.rows).map(Number);
    accounted += keyCost + documentSnapshotBytes(rowNumbers);
    sheets[sheetIndex] = { ...sheet, rowNumbers };
  }
  return { format: "xlsx", sheets };
}
function excelRowValues(row: ExcelRowView): unknown[] {
  if ("getValues" in row) return row.getValues();
  const values: unknown[] = [];
  for (const [column, cell] of Object.entries(row.cells)) values[Number(column)] = JSON.parse(cell.json);
  return values;
}
function readExcelSnapshot(workbook: ExcelReadView, input: DocumentInput, sourceHash: string, scope: string, position: Position, encode: typeof encodeDocumentResult): string {
  const worksheet = input.sheet ? workbook.sheets.find(sheet => sheet.name === input.sheet) : workbook.sheets[0];
  if (!worksheet) throw new Error("Worksheet not found.");
  const sheets = input.action === "search" && !input.sheet ? workbook.sheets : [worksheet];
  const firstSelection = selection(input.range, sheets[0]);
  const base = input.action === "inspect"
    ? { source_sha256: sourceHash, sheets: workbook.sheets.map(s => s.name), activeSheet: worksheet.name, rowCount: worksheet.rowCount }
    : { source_sha256: sourceHash, query: requireNonempty(input.find, "find") };
  const nextCursor = (index: number, row: number, column: number, offset = 0) => makeCursor(sourceHash, scope, { index, row, column, offset });
  // Preserve the original small-result row.values shape. Continuations opt into explicit cell records.
  if (input.action === "inspect" && !input.paged && !input.range && !input.cursor) {
    const budget = new DocumentArrayReplyBudget<{ row: number; cells: unknown[] }>({ ...base, format: "rows" }, "rows");
    const sparse = "rows" in worksheet ? worksheet.rowNumbers : undefined;
    for (let i = 0, n = 1; n <= worksheet.rowCount; n++) {
      if (sparse) {
        if (i === sparse.length) break;
        n = sparse[i++];
      }
      const row = excelRow(worksheet, n);
      if (!row) continue;
      const candidate = { row: n, cells: excelRowValues(row) };
      const following = n < worksheet.rowCount ? nextCursor(0, n + 1, 1) : null;
      if (!budget.tryAppend(candidate, following)) return encode(budget.result(nextCursor(0, n, 1)));
      if (budget.length >= 40) return encode(budget.result(following));
    }
    return encode(budget.result(null));
  }
  let index = position.index ?? 0;
  let rowNumber = position.row ?? firstSelection.firstRow;
  let column = position.column ?? firstSelection.firstColumn;
  let offset = position.offset ?? 0;
  if (index >= sheets.length || rowNumber < 1 || column < 1 || column > 16385 || rowNumber > 1048577) throw new Error("Invalid XLSX cursor position.");
  const initialBounds = selection(input.range, sheets[index]);
  if (rowNumber < initialBounds.firstRow || rowNumber > Math.max(initialBounds.firstRow, initialBounds.lastRow + 1)
    || column < initialBounds.firstColumn || column > Math.max(initialBounds.firstColumn, initialBounds.lastColumn + 1)
    || (offset > 0 && (rowNumber > initialBounds.lastRow || column > initialBounds.lastColumn)))
    throw new Error("XLSX cursor position is outside the selected range.");
  const key = input.action === "search" ? "matches" : "cells";
  const outputBase = input.action === "inspect" ? { ...base, format: "cells", range: input.range ?? null } : base;
  const budget = new DocumentArrayReplyBudget<Record<string, unknown>>(outputBase, key);
  const find = input.action === "search" ? input.find!.toLowerCase() : undefined;
  for (; index < sheets.length; index++) {
    const sheet = sheets[index]; const bounds = selection(input.range, sheet);
    // A short positional probe is cheaper than an index seek. Fragment
    // continuations must validate their exact row, not skip to another one.
    const sparse = !offset && bounds.lastRow - rowNumber >= 31 && "rows" in sheet ? sheet.rowNumbers : undefined;
    for (let i = sparse ? firstExcelRowAtOrAfter(sparse, rowNumber) : 0; rowNumber <= bounds.lastRow; rowNumber++, column = bounds.firstColumn) {
      if (sparse) {
        if (i === sparse.length || sparse[i] > bounds.lastRow) break;
        if (sparse[i] !== rowNumber) column = bounds.firstColumn;
        rowNumber = sparse[i++];
      }
      const row = excelRow(sheet, rowNumber);
      if (!row) { if (offset) throw new Error("Invalid XLSX fragment cursor."); continue; }
      for (; column <= Math.min(bounds.lastColumn, row.cellCount); column++) {
        const cell = excelCell(row, column);
        if (!cell) { if (offset) throw new Error("Invalid XLSX fragment cursor."); continue; }
        const value = input.action === "search" ? cell.text : JSON.parse(cell.json);
        if (find && !cell.text.toLowerCase().includes(find)) { if (offset) throw new Error("Invalid XLSX fragment cursor."); continue; }
        const identity = { sheet: sheet.name, cell: cell.address };
        const following = nextCursor(index, rowNumber, column + 1);
        if (offset || !budget.tryAppend({ ...identity, value }, following)) {
          if (budget.length && !offset) return encode(budget.result(nextCursor(index, rowNumber, column)));
          const encoded = input.action === "search" ? JSON.stringify(cell.text) : cell.json;
          const fragment = pageDocumentText(encoded, offset, (text, end, total) => {
            const more = end < total ? nextCursor(index, rowNumber, column, end) : following;
            return budget.result(more, { ...identity, value_encoding: "json", value_fragment: text,
              value_offset: offset, value_end: end, value_codepoints: total, value_complete: end === total });
          });
          // A fragment page always terminates here, allowing exact reconstruction by cell/address.
          return encode(fragment);
        }
        offset = 0;
        if (budget.length >= (input.action === "search" ? 60 : 200)) return encode(budget.result(following));
      }
    }
    rowNumber = index + 1 < sheets.length ? selection(input.range, sheets[index + 1]).firstRow : 1;
    column = index + 1 < sheets.length ? selection(input.range, sheets[index + 1]).firstColumn : 1;
  }
  return encode(budget.result(null));
}
function docxParts(zip: PizZip): string[] {
  return Object.keys(zip.files).filter(name => name === "word/document.xml" || /^word\/(header|footer)\d+\.xml$/.test(name));
}
const WORD_TEXT_RUN = /(<w:t(?:\s[^>]*)?>)([\s\S]*?)(<\/w:t>)/g;
function checkedDocxPartNames(zip: PizZip): string[] {
  let expandedBytes = 0;
  // Check ZIP metadata before inflating XML; callers also bound decoded parts.
  for (const [name, file] of Object.entries(zip.files)) {
    if (!name.endsWith(".xml")) continue;
    const size = (file as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize;
    if (size !== undefined) expandedBytes += size;
    if (expandedBytes > MAX_EXPANDED_DOCX_BYTES) throw new Error("Expanded DOCX XML exceeds 40 MiB.");
  }
  const parts = docxParts(zip);
  if (!parts.includes("word/document.xml")) throw new Error("Invalid DOCX: missing word/document.xml.");
  return parts;
}
function countDocxXmlBytes(xml: string, previous: number): number {
  const actual = previous + Buffer.byteLength(xml);
  if (xml.length > MAX_XML_CHARS || actual > MAX_EXPANDED_DOCX_BYTES) throw new Error("Expanded DOCX XML is too large.");
  return actual;
}
function checkedDocxParts(zip: PizZip): Map<string, string> {
  const result = new Map<string, string>(); let actualBytes = 0;
  for (const part of checkedDocxPartNames(zip)) {
    const xml = decodeWordXml(zip.file(part)!.asNodeBuffer());
    actualBytes = countDocxXmlBytes(xml, actualBytes);
    result.set(part, xml);
  }
  return result;
}
// XML 1.0 character ranges exclude lone surrogates but allow supplementary pairs.
const INVALID_WORD_XML_CHARACTER = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/u;
function wordXmlEncoding(bytes: Buffer): "utf-8" | "utf-16le" | "utf-16be" {
  const bom = bytes.length > 1 ? bytes.readUInt16BE(0) : 0;
  return bom === 0xfffe ? "utf-16le" : bom === 0xfeff ? "utf-16be" : "utf-8";
}
function decodeWordXml(bytes: Buffer, encoding = wordXmlEncoding(bytes)): string {
  // Keep the original BOM in the text so edits can round-trip the exact encoding marker.
  return new TextDecoder(encoding, { ignoreBOM: true }).decode(bytes);
}
function checkDocxXml(xml: string, part: string, Parser: typeof import("saxes").SaxesParser): void {
  const fail = () => { throw new Error(`Invalid DOCX XML in ${part}; no write performed.`); };
  const parser = new Parser({ xmlns: true, defaultXMLVersion: "1.0", forceXMLVersion: true });
  parser.on("error", fail);
  parser.on("doctype", fail);
  parser.write(xml).close();
}
function checkDocxXmlSource(bytes: Buffer, xml: string, encoding: ReturnType<typeof wordXmlEncoding>, part: string): void {
  const invalid = () => new Error(`Invalid DOCX XML encoding in ${part}; no write performed.`);
  if (encoding === "utf-8") {
    if (!isUtf8(bytes)) throw invalid();
  } else {
    try { new TextDecoder(encoding, { fatal: true }).decode(bytes); }
    catch { throw invalid(); }
  }
  const declaration = xml.match(/^\uFEFF?<\?xml(?=[ \t\r\n])[^?]*\?>/)?.[0];
  const name = declaration?.match(/\bencoding\s*=\s*(["'])([^"']+)\1/i)?.[2]?.toLowerCase();
  if (name && name !== (encoding === "utf-8" ? "utf-8" : "utf-16")) throw invalid();
}
function encodeWordXml(xml: string, encoding: ReturnType<typeof wordXmlEncoding>): Buffer {
  const bytes = Buffer.from(xml, encoding === "utf-8" ? "utf8" : "utf16le");
  return encoding === "utf-16be" ? bytes.swap16() : bytes;
}
interface WordReadSnapshot {
  readonly format: "docx";
  readonly parts: readonly (IndexedDocumentText & { readonly name: string })[];
  readonly textIndex: JoinedDocumentTextIndex;
}
async function extractWordSnapshot(bytes: Buffer): Promise<WordReadSnapshot> {
  const { default: PizZip } = await import("pizzip");
  const zip = new PizZip(bytes); const parts = checkedDocxParts(zip);
  const extracted = Array.from(parts, ([name, xml]) => {
    const text = Array.from(xml.matchAll(WORD_TEXT_RUN), match => unescapeXml(match[2])).join("");
    return { name, text, index: buildDocumentTextIndex(text) };
  });
  return { format: "docx", parts: extracted, textIndex: buildJoinedDocumentTextIndex(extracted) };
}
function readWordSnapshot(snapshot: WordReadSnapshot, input: DocumentInput, sourceHash: string, scope: string, position: Position, encode: typeof encodeDocumentResult): string {
  if (input.action === "inspect") {
    const parts = snapshot.parts.map(part => part.name);
    const offset = position.offset ?? 0;
    return encode(pageDocumentTextView({ codepoints: snapshot.textIndex.codepoints,
      slice: (start, end) => sliceJoinedDocumentText(snapshot.parts, snapshot.textIndex, start, end) }, offset, (page, end, total) => ({ source_sha256: sourceHash, parts, text: page,
      text_start: offset, text_end: end, text_codepoints: total, ...completion(end < total ? makeCursor(sourceHash, scope, { offset: end }) : null) })));
  }
  const find = requireNonempty(input.find, "find");
  if (input.action === "search") {
    const budget = new DocumentArrayReplyBudget<string>({ source_sha256: sourceHash, query: find }, "parts");
    const start = position.index ?? 0;
    const { parts } = snapshot;
    if (start > parts.length) throw new Error("Invalid DOCX cursor position.");
    for (let i = start; i < parts.length; i++) {
      const part = parts[i];
      if (!part.text.includes(find)) continue;
      const following = i + 1 < parts.length ? makeCursor(sourceHash, scope, { index: i + 1 }) : null;
      if (!budget.tryAppend(part.name, following)) {
        if (!budget.length) throw new Error("Document metadata exceeds the response limit.");
        return encode(budget.result(makeCursor(sourceHash, scope, { index: i })));
      }
      if (budget.length >= 60) return encode(budget.result(following));
    }
    return encode(budget.result(null));
  }
  throw new Error("Unsupported DOCX read action.");
}
async function prepareWordEdit(input: DocumentInput, bytes: Buffer, sourceHash: string, metrics: DocumentPrepareMetrics): Promise<PreparedBody> {
  if (input.action !== "text_replace") throw new Error(input.action === "pdf_append_blank" ? "pdf_append_blank applies only to PDF." : "cell_set/cells_set apply only to XLSX.");
  const find = requireNonempty(input.find, "find");
  const { replacement } = input;
  if (replacement === undefined || replacement.length > 2_000) throw new Error("replacement is required, <= 2000 characters.");
  if (INVALID_WORD_XML_CHARACTER.test(replacement)) throw new Error("DOCX replacement contains a character not permitted in XML 1.0; no write performed.");
  const parseStart = performance.now();
  const [{ default: PizZip }, { SaxesParser }] = await Promise.all([import("pizzip"), import("saxes")]);
  const zip = new PizZip(bytes), pending = new Map<string, Buffer>();
  let count = 0, actualBytes = 0;
  for (const part of checkedDocxPartNames(zip)) {
    const raw = zip.file(part)!.asNodeBuffer(), encoding = wordXmlEncoding(raw);
    // A tolerant preview selects parts to change; unmodified entries retain their exact original bytes.
    const xml = decodeWordXml(raw, encoding);
    actualBytes = countDocxXmlBytes(xml, actualBytes);
    const changed = xml.replace(WORD_TEXT_RUN, (_all, start: string, value: string, end: string) => {
      const decoded = unescapeXml(value);
      if (!decoded.includes(find)) return start + value + end;
      count += decoded.split(find).length - 1;
      const next = decoded.replaceAll(find, () => replacement);
      return next === decoded ? start + value + end : start + escapeXml(next).replaceAll("\r", "&#13;") + end;
    });
    if (changed === xml) continue;
    checkDocxXmlSource(raw, xml, encoding, part);
    checkDocxXml(xml, part, SaxesParser);
    checkDocxXml(changed, part, SaxesParser);
    pending.set(part, encodeWordXml(changed, encoding));
  }
  metrics.parse_ms += performance.now() - parseStart;
  if (count === 0) throw new Error("Text not found in an individual DOCX text run. Split-run replacements are not applied.");
  const serializeStart = performance.now();
  for (const [part, raw] of pending) zip.file(part, raw);
  const output = zip.generate({ type: "nodebuffer", compression: "DEFLATE" });
  metrics.serialize_ms += performance.now() - serializeStart;
  return { kind: "write", output, sourceHash, response: { replacements: count, warning: "Edits preserve XML outside matching text runs; verify layout in Word." } };
}
async function preparePDFEdit(input: DocumentInput, bytes: Buffer, sourceHash: string, metrics: DocumentPrepareMetrics): Promise<PreparedBody> {
  if (input.action !== "pdf_append_blank") throw new Error("PDF in-place editing is not supported; use a PDF-specific page workflow.");
  const parseStart = performance.now();
  const { PDFDocument } = await import("pdf-lib");
  const pdf = await PDFDocument.load(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)); pdf.addPage();
  metrics.parse_ms += performance.now() - parseStart;
  const serializeStart = performance.now(); const output = await pdf.save();
  metrics.serialize_ms += performance.now() - serializeStart;
  return { kind: "write", output, sourceHash, response: { pages: pdf.getPageCount() } };
}
async function readPDFPages(input: DocumentInput, sourceHash: string, scope: string, position: Position,
  pages: number, getPageText: (page: number) => Promise<IndexedDocumentText>, encode: typeof encodeDocumentResult): Promise<string> {
    const start = input.page_start ?? 1, end = input.page_end ?? pages;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end > pages) throw new Error("PDF page range must be within the document's 1-based pages.");
    const pageNumber = position.page ?? start;
    if (pageNumber < start || pageNumber > end) throw new Error("Invalid PDF cursor page.");
    const find = input.action === "search" ? requireNonempty(input.find, "find") : undefined;
    for (let n = pageNumber; n <= end; n++) {
      const { text, index } = await getPageText(n);
      const offset = n === pageNumber ? position.offset ?? 0 : 0;
      if (find) {
        if (offset > index.codepoints) throw new Error("Invalid PDF cursor offset.");
        const match = findDocumentTextCaseInsensitive(text, index, offset, find); if (!match) continue;
        const matchStart = match.start, after = match.end;
        const excerpt = sliceDocumentText(text, index, Math.max(0, matchStart - 120), Math.min(index.codepoints, after + 300));
        const next = after < index.codepoints ? makeCursor(sourceHash, scope, { page: n, offset: after })
          : n < end ? makeCursor(sourceHash, scope, { page: n + 1, offset: 0 }) : null;
        return encode({ source_sha256: sourceHash, pages: pages, page: n, found: true, excerpt, match_start: matchStart, match_end: after,
          ...completion(next) });
      }
      return encode(pageDocumentText(text, offset, (page, finish, total) => ({ source_sha256: sourceHash, pages: pages,
        page: n, page_start: start, page_end: end, text: page, text_start: offset, text_end: finish, text_codepoints: total,
        ...completion(finish < total ? makeCursor(sourceHash, scope, { page: n, offset: finish })
          : n < end ? makeCursor(sourceHash, scope, { page: n + 1, offset: 0 }) : null) }), index));
    }
    return encode({ source_sha256: sourceHash, pages: pages, found: false, excerpt: "", ...completion(null) });
}
type PDFProxy = Awaited<ReturnType<(typeof import("unpdf"))["getDocumentProxy"]>>;
export class NativeDocumentProcessor {
  private readonly snapshots: DocumentSnapshotCache;
  private closed = false;
  constructor(options: DocumentSnapshotCacheOptions = {}) { this.snapshots = new DocumentSnapshotCache(options); }
  private cached<T>(key: string, metrics: DocumentPrepareMetrics): T | undefined {
    const value = this.snapshots.get<T>(key);
    if (value === undefined) metrics.cache_misses++; else metrics.cache_hits++;
    return value as T | undefined;
  }
  private retain<T>(key: string, value: T): void { if (!this.closed) this.snapshots.set(key, value); }
  private async snapshot<T>(key: string, metrics: DocumentPrepareMetrics, extract: () => Promise<T>): Promise<T> {
    const cached = this.cached<T>(key, metrics); if (cached !== undefined) return cached;
    const started = performance.now(); const value = await extract(); metrics.parse_ms += performance.now() - started;
    this.retain(key, value); return value;
  }
  private async excelView(key: string, metrics: DocumentPrepareMetrics, bytes: Buffer): Promise<ExcelReadView> {
    const cached = this.snapshots.get<ExcelReadSnapshot | { format: "xlsx-bypass" }>(key);
    if (cached?.format === "xlsx") { metrics.cache_hits++; return cached; }
    metrics.cache_misses++;
    const started = performance.now();
    const view = await extractExcelView(bytes, cached?.format === "xlsx-bypass" ? 0 : this.snapshots.maxEntryDataBytes(key));
    metrics.parse_ms += performance.now() - started;
    // Bypass hints are tiny immutable data, bounded by the same count/byte/TTL policy.
    this.retain(key, view.format === "xlsx" ? view : { format: "xlsx-bypass" });
    return view;
  }
  /** The caller grants exclusive use of these bytes until preparation settles. */
  async prepare(path: string, input: DocumentInput, bytes: Buffer): Promise<DocumentPreparedResult> {
    if (this.closed) throw new Error("Native document processor is closed.");
    validateDocumentInputSize(input);
    const ext = extname(path).toLowerCase(); input = { ...input, path };
    if (![".xlsx", ".docx", ".pdf"].includes(ext)) throw new Error("Supported document extensions: .xlsx, .docx, .pdf.");
    if (bytes.length > MAX_DOCUMENT_BYTES) throw new Error("Document must be a regular file <= 20 MiB.");
    if (input.expected_sha256 !== undefined && !/^[a-f\d]{64}$/i.test(input.expected_sha256)) throw new Error("expected_sha256 must be a 64-character SHA-256 hex digest.");
    const edit = isDocumentEdit(input.action);
    if (edit && input.cursor) throw new Error("Read cursors cannot be used for document edits.");
    if (ext !== ".xlsx" && (input.range !== undefined || input.paged !== undefined)) throw new Error("range/paged apply only to XLSX.");
    if (ext !== ".pdf" && (input.page_start !== undefined || input.page_end !== undefined)) throw new Error("page_start/page_end apply only to PDF.");
    const metrics: DocumentPrepareMetrics = { hash_ms: 0, parse_ms: 0, serialize_ms: 0, cache_hit: false,
      cache_bytes: 0, cache_entries: 0, cache_hits: 0, cache_misses: 0 };
    const hashStart = performance.now(); const sourceHash = sha256(bytes);
    metrics.hash_ms = performance.now() - hashStart;
    if (input.expected_sha256 && input.expected_sha256.toLowerCase() !== sourceHash) throw new Error("Document SHA-256 changed; no write performed.");
    const scope = cursorScope(path, input); const position = readCursor(input, sourceHash, scope);
    let prepared: PreparedBody;
    if (edit) {
      // A cached readonly projection is never suitable as an editable workbook/ZIP/PDF.
      prepared = ext === ".xlsx" ? await prepareExcelEdit(input, bytes, sourceHash, metrics)
        : ext === ".docx" ? await prepareWordEdit(input, bytes, sourceHash, metrics) : await preparePDFEdit(input, bytes, sourceHash, metrics);
      if (prepared.kind === "write" && prepared.output.byteLength > MAX_DOCUMENT_BYTES) throw new Error("Modified document exceeds the 20 MiB limit.");
    } else {
      const encode: typeof encodeDocumentResult = value => {
        const started = performance.now(); const result = encodeDocumentResult(value); metrics.serialize_ms += performance.now() - started; return result;
      };
      let result: string;
      if (ext === ".xlsx") result = readExcelSnapshot(await this.excelView("xlsx:" + sourceHash, metrics, bytes), input, sourceHash, scope, position, encode);
      else if (ext === ".docx") result = readWordSnapshot(await this.snapshot<WordReadSnapshot>("docx:" + sourceHash, metrics,
        () => extractWordSnapshot(bytes)), input, sourceHash, scope, position, encode);
      else {
        let pdf: PDFProxy | undefined;
        const ensurePDF = async (): Promise<PDFProxy> => {
          if (!pdf) {
            const started = performance.now(); const { getDocumentProxy } = await import("unpdf");
            pdf = await getDocumentProxy(new Uint8Array(bytes)); metrics.parse_ms += performance.now() - started;
          }
          return pdf;
        };
        try {
          const metadataKey = "pdf:" + sourceHash + ":meta";
          let metadata = this.cached<{ pages: number }>(metadataKey, metrics);
          if (!metadata) { metadata = { pages: (await ensurePDF()).numPages }; this.retain(metadataKey, metadata); }
          result = await readPDFPages(input, sourceHash, scope, position, metadata.pages, async page => {
            const key = "pdf:" + sourceHash + ":page:" + page; const cached = this.cached<IndexedDocumentText>(key, metrics);
            if (cached) return cached;
            const document = await ensurePDF(); const started = performance.now(); const content = await (await document.getPage(page)).getTextContent();
            const text = content.items.map(item => "str" in item ? item.str + (item.hasEOL ? "\n" : "") : "").join("");
            const indexed = { text, index: buildDocumentTextIndex(text) };
            metrics.parse_ms += performance.now() - started; this.retain(key, indexed); return indexed;
          }, encode);
        } finally { if (pdf) await pdf.loadingTask.destroy(); }
      }
      prepared = { kind: "read", result };
      metrics.cache_hit = metrics.cache_hits > 0 && metrics.cache_misses === 0;
    }
    const stats = this.snapshots.stats(); metrics.cache_bytes = stats.bytes; metrics.cache_entries = stats.entries;
    return { ...prepared, metrics };
  }
  close(): void { this.closed = true; this.snapshots.clear(); }
}
/** Host-only write boundary. Preparation may run in a worker; finalization never uses a parser/cache. */
export async function finalizeDocumentOperation(path: string, prepared: Extract<DocumentPreparedResult, { kind: "write" }>,
  source: Buffer): Promise<string> {
  if (source.length > MAX_DOCUMENT_BYTES || sha256(source) !== prepared.sourceHash) throw new Error("Prepared document does not match its source bytes; no write performed.");
  const { buffer, byteOffset, byteLength } = prepared.output;
  if (byteLength > MAX_DOCUMENT_BYTES) throw new Error("Modified document exceeds the 20 MiB limit.");
  const output = buffer instanceof ArrayBuffer ? Buffer.from(buffer, byteOffset, byteLength) : Buffer.from(prepared.output);
  const currentHash = sha256(output);
  const response = (backup: string): string => {
    const full: Record<string, unknown> = { ...prepared.response, source_sha256: prepared.sourceHash, current_sha256: currentHash, backup };
    if (fitsDocumentResult(full)) return encodeDocumentResult(full);
    if (typeof full.updated === "string" && typeof full.sheet === "string") return encodeDocumentResult({ updated: full.updated, sheet: full.sheet,
      values_included: false, source_sha256: prepared.sourceHash, current_sha256: currentHash, backup });
    return encodeDocumentResult(full);
  };
  // Validate the exact-length backup path before a write, so oversized response metadata cannot fail after replacement.
  response(join(dirname(path), basename(path) + ".00000000-0000-0000-0000-000000000000.bak"));
  const backup = await safeReplace(path, output, source); return response(backup);
}
