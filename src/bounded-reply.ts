import { buildDocumentTextIndex, documentTextOffset } from "./native-document-text.js";

export function jsonReply<T extends Record<string, unknown>>(value: T, compact = false) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], ...(compact ? {} : { structuredContent: value }) };
}

/** Offset/count are Unicode code points, never UTF-16 half-surrogates. */
export function textPage(text: string, offset = 0, budget = 12 * 1024) {
  const index = buildDocumentTextIndex(text);
  const totalCodePoints = index.codepoints;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > totalCodePoints) throw new Error("Invalid response offset.");
  const start = documentTextOffset(text, index, offset);
  const prefix = (count: number) => text.slice(start, documentTextOffset(text, index, offset + count));
  let low = 0, high = Math.min(totalCodePoints - offset, budget);
  while (low < high) {
    const n = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(JSON.stringify(prefix(n))) <= budget) low = n;
    else high = n - 1;
  }
  return { text: prefix(low), offset, nextOffset: offset + low < totalCodePoints ? offset + low : null, totalCodePoints };
}
