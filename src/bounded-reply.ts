import { buildDocumentTextIndex, documentTextOffset, jsonStringPrefix } from "./native-document-text.js";

export function jsonReply<T extends Record<string, unknown>>(value: T, compact = false) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], ...(compact ? {} : { structuredContent: value }) };
}

/** Offset/count are Unicode code points, never UTF-16 half-surrogates. */
export function textPage(text: string, offset = 0, budget = 12 * 1024) {
  const index = buildDocumentTextIndex(text);
  const totalCodePoints = index.codepoints;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > totalCodePoints) throw new Error("Invalid response offset.");
  const start = documentTextOffset(text, index, offset);
  const { end, points } = jsonStringPrefix(text, start, budget - 2);
  const next = offset + points;
  return { text: text.slice(start, end), offset, nextOffset: next < totalCodePoints ? next : null, totalCodePoints };
}
