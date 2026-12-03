import { isMarkedAsUntransferable, parentPort } from "node:worker_threads";
import { NativeDocumentProcessor, type DocumentInput } from "./native-documents.js";

if (!parentPort) throw new Error("Document worker must run in a worker thread.");
const port = parentPort;
const processor = new NativeDocumentProcessor();
let busy = false;

port.on("message", async (message: { id: number; path: string; input: DocumentInput; bytes: Uint8Array }) => {
  if (busy) { port.postMessage({ id: message.id, ok: false, error: { message: "Document worker is busy." } }); return; }
  busy = true;
  try {
    const bytes = Buffer.from(message.bytes.buffer, message.bytes.byteOffset, message.bytes.byteLength);
    const prepared = await processor.prepare(message.path, message.input, bytes);
    if (prepared.kind === "write") {
      const { output } = prepared;
      const { buffer, byteOffset, byteLength } = output;
      if (buffer instanceof ArrayBuffer && byteOffset === 0 && byteLength === buffer.byteLength && !isMarkedAsUntransferable(buffer)) {
        port.postMessage({ id: message.id, ok: true, prepared }, [buffer]);
      } else {
        const copy = Uint8Array.from(output);
        port.postMessage({ id: message.id, ok: true, prepared: { ...prepared, output: copy } }, [copy.buffer]);
      }
    } else port.postMessage({ id: message.id, ok: true, prepared });
  } catch (error) {
    port.postMessage({ id: message.id, ok: false, error: { message: error instanceof Error ? error.message : "Document preparation failed." } });
  } finally { busy = false; }
});

port.once("close", () => { void processor.close(); });
