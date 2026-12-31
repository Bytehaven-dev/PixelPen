import { recordDiagnostic } from "./diagnostics";
import { AppError, toAppError, type Result } from "./errors";
import { getLocale } from "./i18n";
import { onWorkerMessageError } from "./workerEvents";
import type { FileLintFindings, LintRules } from "./lint";
import { getMaterialMaps, referencedCelIds } from "./types";
import type { PixelDocument, Pixels } from "./types";

export type LintRequest = { doc: PixelDocument; rules: LintRules; path: string; synced: boolean };
export type LintReply = { result: FileLintFindings } | { error: string; code?: string };

function needsWorker(doc: PixelDocument, rules: LintRules) {
  if (!rules.enforcePaletteOnly && !rules.maxAtlasMemoryKb
    && rules.maxUniqueColors === undefined && rules.maxIsolatedPixels === undefined) return false;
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
export async function copyInspectionSnapshot(doc: PixelDocument, signal?: AbortSignal) {
  const transfer: ArrayBuffer[] = [];
  let pending = 0;
  async function copy<T extends Pixels | Uint32Array<ArrayBuffer>>(store?: Map<string, T>, ids: Iterable<string> | undefined = store?.keys()) {
    const next = new Map<string, T>();
    if (store && ids) for (const id of ids) {
      if (signal?.aborted) return undefined;
      const source = store.get(id);
      if (!source) continue;
      const owned = source.slice() as T;
      next.set(id, owned);
      transfer.push(owned.buffer);
      pending += owned.byteLength;
      if (pending >= 4 * 1024 * 1024) {
        pending = 0;
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        if (signal?.aborted) return undefined;
      }
    }
    return next;
  }
  const celStore = await copy(doc.celStore, referencedCelIds(doc));
  if (!celStore || signal?.aborted) return;
  const tilemapStore = await copy(doc.tilemapStore);
  if (!tilemapStore || signal?.aborted) return;
  const tilePixelStore = await copy(doc.tilePixelStore);
  if (!tilePixelStore || signal?.aborted) return;
  const snapshot = {
    ...doc, materialMaps: getMaterialMaps(doc),
    layers: doc.layers.map(layer => layer.refImage ? { ...layer, refImage: undefined } : layer),
    // Keep brush IDs for shared-cel protection. Brush-only pixels are not copied.
    celStore, tilemapStore, tilePixelStore,
  };
  return { snapshot, transfer };
}

export async function tryRunDocumentLint(
  doc: PixelDocument, rules: LintRules, path: string, synced: boolean, signal?: AbortSignal,
): Promise<Result<FileLintFindings>> {
  const cancelled = () => ({ ok: false, error: new AppError("CANCELLED",
    getLocale() === "en-US" ? "Check cancelled." : "已取消检查。", { cause: signal?.reason }) } as const);
  const failed = (cause: unknown) => {
    const english = getLocale() === "en-US";
    if (toAppError(cause).code === "CORRUPT_PROJECT") {
      return { ok: false, error: new AppError("CORRUPT_PROJECT", english
        ? "Invalid project data. Open a recovery copy or the last saved version."
        : "工程数据无效，请打开恢复副本或最近存档。", { cause }) } as const;
    }
    return { ok: false, error: new AppError("INTERNAL", english
      ? "Project check failed. Please retry." : "工程检查失败，请重试。", { cause }) } as const;
  };
  const local = async (): Promise<Result<FileLintFindings>> => {
    const { lintDocument } = await import("./lint");
    return { ok: true, value: lintDocument(doc, rules, path, synced) };
  };
  if (signal?.aborted) return cancelled();
  let worker: Worker;
  let copied;
  try {
    if (typeof Worker === "undefined" || !needsWorker(doc, rules)) return await local();
    copied = await copyInspectionSnapshot(doc, signal);
    if (!copied || signal?.aborted) return cancelled();
    try { worker = new Worker(new URL("./lint.worker.ts", import.meta.url), { type: "module" }); }
    catch (error) { recordDiagnostic("lint.workerSpawn", error, null); return signal?.aborted ? cancelled() : await local(); }
  } catch (cause) { return signal?.aborted ? cancelled() : failed(cause); }
  const { snapshot, transfer } = copied;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  let stopListening: (() => void) | undefined;
  try {
    const result = await new Promise<Result<FileLintFindings>>(resolve => {
      abort = () => resolve(cancelled());
      if (signal?.aborted) return abort();
      timeout = setTimeout(() => resolve({ ok: false, error: new AppError("TIMEOUT", getLocale() === "en-US"
        ? "Project check timed out. Retry with fewer rules." : "工程检查超时，请减少检查项后重试。") }), 60_000);
      signal?.addEventListener("abort", abort, { once: true });
      worker.onerror = event => { event.preventDefault(); resolve(failed(event.error)); };
      stopListening = onWorkerMessageError(worker, () => resolve(failed("messageerror")));
      worker.onmessage = ({ data }: MessageEvent<LintReply>) => {
        if (!data || typeof data !== "object" || "error" in data || !Array.isArray(data.result?.violations)
          || typeof data.result.path !== "string" || typeof data.result.truncated !== "boolean") {
          resolve(failed(data));
          return;
        }
        resolve({ ok: true, value: data.result });
      };
      try { worker.postMessage({ doc: snapshot, rules, path, synced } satisfies LintRequest, transfer); }
      catch (cause) { resolve(failed(cause)); }
    });
    return signal?.aborted ? cancelled() : result;
  } finally {
    clearTimeout(timeout);
    if (abort) signal?.removeEventListener("abort", abort);
    stopListening?.();
    worker.terminate();
  }
}

/** Preserve the former rejecting API for external consumers. */
export async function runDocumentLint(...args: Parameters<typeof tryRunDocumentLint>): Promise<FileLintFindings> {
  const result = await tryRunDocumentLint(...args);
  if (result.ok) return result.value;
  if (result.error.kind === "cancelled") args[4]?.throwIfAborted();
  throw result.error;
}
