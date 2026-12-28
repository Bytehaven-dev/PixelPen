import { getLocale } from "./i18n";
import { onWorkerMessageError } from "./workerEvents";
import { lintDocument } from "./lint";
import type { FileLintFindings, LintRules } from "./lint";
import { getMaterialMaps, referencedCelIds } from "./types";
import type { PixelDocument, Pixels } from "./types";

export type LintRequest = { doc: PixelDocument; rules: LintRules; path: string; synced: boolean };
export type LintReply = { result: FileLintFindings } | { error: string };

function needsWorker(doc: PixelDocument, rules: LintRules) {
  if (!rules.enforcePaletteOnly && !rules.maxAtlasMemoryKb) return false;
  const threshold = 1024 * 1024;
  if (doc.width * doc.height * doc.frames.length >= threshold) return true;
  let bytes = 0;
  for (const store of [doc.celStore, doc.tilemapStore, doc.tilePixelStore]) {
    if (store) for (const pixels of store.values()) {
      bytes += pixels.byteLength;
      if (bytes >= threshold * 4) return true;
    }
  }
  return false;
}

/** Only transfer owned views. A small cel may share the entire decoded PXP1
 * buffer, which must stay attached to the editor and its history. */
async function lintSnapshot(doc: PixelDocument, signal?: AbortSignal) {
  const transfer: ArrayBuffer[] = [];
  let pending = 0;
  async function copy<T extends Pixels | Uint32Array<ArrayBuffer>>(store?: Map<string, T>, ids: Iterable<string> | undefined = store?.keys()) {
    const next = new Map<string, T>();
    if (store && ids) for (const id of ids) {
      const source = store.get(id);
      if (!source) continue;
      const owned = source.slice() as T;
      next.set(id, owned);
      transfer.push(owned.buffer);
      pending += owned.byteLength;
      if (pending >= 4 * 1024 * 1024) {
        pending = 0;
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        signal?.throwIfAborted();
      }
    }
    return next;
  }
  const snapshot = {
    ...doc, materialMaps: getMaterialMaps(doc),
    layers: doc.layers.map(layer => layer.refImage ? { ...layer, refImage: undefined } : layer),
    customBrushes: undefined,
    celStore: await copy(doc.celStore, referencedCelIds(doc)),
    tilemapStore: await copy(doc.tilemapStore),
    tilePixelStore: await copy(doc.tilePixelStore),
  };
  return { snapshot, transfer };
}

export async function runDocumentLint(
  doc: PixelDocument, rules: LintRules, path: string, synced: boolean, signal?: AbortSignal,
): Promise<FileLintFindings> {
  signal?.throwIfAborted();
  if (typeof Worker === "undefined" || !needsWorker(doc, rules)) return lintDocument(doc, rules, path, synced);
  const { snapshot, transfer } = await lintSnapshot(doc, signal);
  signal?.throwIfAborted();
  let worker: Worker;
  try { worker = new Worker(new URL("./lint.worker.ts", import.meta.url), { type: "module" }); }
  catch { return lintDocument(doc, rules, path, synced); }
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await new Promise<FileLintFindings>((resolve, reject) => {
      abort = () => reject(signal?.reason);
      const fail = () => reject(new Error(getLocale() === "en-US"
        ? "Project check failed. Please retry." : "工程检查失败，请重试。"));
      timeout = setTimeout(fail, 60_000);
      signal?.addEventListener("abort", abort, { once: true });
      worker.onerror = event => { event.preventDefault(); fail(); };
      onWorkerMessageError(worker, fail);
      worker.onmessage = ({ data }: MessageEvent<LintReply>) => {
        if ("error" in data) reject(new Error(data.error));
        else resolve(data.result);
      };
      worker.postMessage({ doc: snapshot, rules, path, synced } satisfies LintRequest, transfer);
    });
  } finally {
    clearTimeout(timeout);
    if (abort) signal?.removeEventListener("abort", abort);
    worker.terminate();
  }
}
