import type { CelId, PixelDocument, Pixels, ProjectManifest, Rect } from "./types";
import type { Result } from "./errors";
import { projectError } from "./projectErrors";

export const MAX_HISTORY_STEPS = 200;
export const MAX_HISTORY_PIXEL_BYTES = 96 * 1024 * 1024;
export const MAX_HISTORY_SNAPSHOTS = 3;

export type CelPatchCommand =
  | {
    kind: "celPatch";
    celId: CelId;
    rect: Rect;
    before: Pixels;
    after: Pixels;
    xorRle?: undefined;
  }
  | {
    kind: "celPatch";
    celId: CelId;
    rect: Rect;
    xorRle: Uint32Array<ArrayBuffer>;
    before?: undefined;
    after?: undefined;
  };

/** Include both sides of each changed field and each added, removed or replaced Cel. */
export type DocPatch = Partial<Omit<ProjectManifest, "format" | "version">> & {
  celStore?: ReadonlyMap<CelId, Pixels | undefined>;
  tilemapStore?: ReadonlyMap<CelId, Uint32Array<ArrayBuffer> | undefined>;
  tilePixelStore?: ReadonlyMap<CelId, Pixels | undefined>;
};
export type DocPatchCommand = {
  kind: "docPatch";
  before: DocPatch;
  after: DocPatch;
  /** Compact self-inverse XOR-RLE deltas for same-dimension replaced cels. */
  celDeltas?: ReadonlyMap<CelId, Uint32Array<ArrayBuffer>>;
};
export type HistoryCommand = CelPatchCommand | DocPatchCommand;
export type HistoryResult = { doc: PixelDocument; history: HistoryStack };
export type HistoryEntryInfo = { label?: string; timestamp?: number };
export type HistoryEntry = HistoryEntryInfo & { commands: readonly HistoryCommand[] };

export type HistorySnapshot = HistoryEntryInfo & { frameIndex?: number; width: number; height: number; pixels: Pixels };
export type HistorySnapshotSlot = 0 | 1 | 2;
export type HistorySnapshotSlots = readonly [HistorySnapshot | null, HistorySnapshot | null, HistorySnapshot | null];

export function createHistorySnapshotSlots(): HistorySnapshotSlots {
  return [null, null, null];
}

/** Save a visual RGBA snapshot, or clear a slot with null. */
export function setHistorySnapshot(
  slots: HistorySnapshotSlots, slot: HistorySnapshotSlot, snapshot: HistorySnapshot | null,
): HistorySnapshotSlots {
  if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_HISTORY_SNAPSHOTS) {
    throw projectError("INVALID_INPUT", "历史快照槽位无效。", "Invalid history snapshot slot.");
  }
  if (snapshot) {
    const { width, height, pixels } = snapshot;
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1
      || pixels?.length !== width * height * 4) {
      throw projectError("INTERNAL", "历史快照像素尺寸无效。", "Invalid history snapshot dimensions.");
    }
  }
  const next: [HistorySnapshot | null, HistorySnapshot | null, HistorySnapshot | null] = [...slots];
  next[slot] = snapshot && { ...snapshot, timestamp: snapshot.timestamp ?? Date.now(), pixels: snapshot.pixels.slice() };
  return next;
}

function checkRect(rect: Rect, width: number, height: number) {
  const { x, y, w, h } = rect;
  if (![x, y, w, h].every(Number.isInteger) || x < 0 || y < 0 || w <= 0 || h <= 0
    || x + w > width || y + h > height) {
    throw projectError("INTERNAL", "历史记录中的像素改动区域超出画布。", "A pixel edit in the history extends beyond the canvas.");
  }
}

function asWords(pixels: Pixels): Uint32Array | null {
  if ((pixels.byteOffset & 3) !== 0 || (pixels.byteLength & 3) !== 0) return null;
  return new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.byteLength >>> 2);
}

function readWord(pixels: Pixels, pixelIndex: number): number {
  const o = pixelIndex * 4;
  return (pixels[o] | (pixels[o + 1] << 8) | (pixels[o + 2] << 16) | (pixels[o + 3] << 24)) >>> 0;
}

function xorWordBytes(pixels: Pixels, pixelIndex: number, diff: number): void {
  const o = pixelIndex * 4;
  pixels[o] ^= diff & 255;
  pixels[o + 1] ^= (diff >>> 8) & 255;
  pixels[o + 2] ^= (diff >>> 16) & 255;
  pixels[o + 3] ^= (diff >>> 24) & 255;
}

/** Encode changed 32-bit RGBA words in rect as self-inverse runs: [localOffset, runLen, xor0, ...]. */
function encodeRectXorRle(before: Pixels, after: Pixels, width: number, rect: Rect): Uint32Array<ArrayBuffer> | null {
  const bWords = asWords(before);
  const aWords = asWords(after);
  const { x: rx, y: ry, w, h } = rect;
  const out: number[] = [];
  for (let y = 0; y < h; y++) {
    const rowBase = (ry + y) * width + rx;
    const localRow = y * w;
    let x = 0;
    while (x < w) {
      const idx = rowBase + x;
      const diff = bWords && aWords
        ? (bWords[idx] ^ aWords[idx]) >>> 0
        : (readWord(before, idx) ^ readWord(after, idx)) >>> 0;
      if (diff === 0) { x++; continue; }
      const runStart = x;
      const headerAt = out.length;
      out.push(localRow + runStart, 0, diff);
      x++;
      while (x < w) {
        const nextIdx = rowBase + x;
        const nextDiff = bWords && aWords
          ? (bWords[nextIdx] ^ aWords[nextIdx]) >>> 0
          : (readWord(before, nextIdx) ^ readWord(after, nextIdx)) >>> 0;
        if (nextDiff === 0) break;
        out.push(nextDiff);
        x++;
      }
      out[headerAt + 1] = x - runStart;
    }
  }
  if (!out.length) return null;
  const packed = new Uint32Array(new ArrayBuffer(out.length * 4));
  packed.set(out);
  return packed;
}

function encodeBufferXorRle(before: Pixels, after: Pixels): Uint32Array<ArrayBuffer> | null {
  const totalPixels = before.byteLength >>> 2;
  const bWords = asWords(before);
  const aWords = asWords(after);
  const out: number[] = [];
  let i = 0;
  while (i < totalPixels) {
    const diff = bWords && aWords
      ? (bWords[i] ^ aWords[i]) >>> 0
      : (readWord(before, i) ^ readWord(after, i)) >>> 0;
    if (diff === 0) { i++; continue; }
    const start = i;
    const headerAt = out.length;
    out.push(start, 0, diff);
    i++;
    while (i < totalPixels) {
      const nextDiff = bWords && aWords
        ? (bWords[i] ^ aWords[i]) >>> 0
        : (readWord(before, i) ^ readWord(after, i)) >>> 0;
      if (nextDiff === 0) break;
      out.push(nextDiff);
      i++;
    }
    out[headerAt + 1] = i - start;
  }
  if (!out.length) return null;
  const packed = new Uint32Array(new ArrayBuffer(out.length * 4));
  packed.set(out);
  return packed;
}

function applyRectXorRleInPlace(pixels: Pixels, width: number, rect: Rect, xorRle: Uint32Array): void {
  const total = rect.w * rect.h;
  const words = asWords(pixels);
  const { x: rx, y: ry, w } = rect;
  let cursor = 0;
  while (cursor < xorRle.length) {
    if (cursor + 2 > xorRle.length) {
      throw projectError("INTERNAL", "历史记录的像素增量数据损坏。", "History pixel delta is truncated.");
    }
    const localStart = xorRle[cursor];
    const len = xorRle[cursor + 1];
    cursor += 2;
    if (len === 0 || localStart + len > total || cursor + len > xorRle.length) {
      throw projectError("INTERNAL", "历史记录的像素增量越界。", "History pixel delta extends out of bounds.");
    }
    let local = localStart;
    for (let k = 0; k < len; k++, local++) {
      const ly = Math.floor(local / w);
      const lx = local - ly * w;
      const idx = (ry + ly) * width + rx + lx;
      const diff = xorRle[cursor + k];
      if (words) words[idx] = (words[idx] ^ diff) >>> 0;
      else xorWordBytes(pixels, idx, diff);
    }
    cursor += len;
  }
}

function applyBufferXorRleInPlace(pixels: Pixels, xorRle: Uint32Array): void {
  const total = pixels.byteLength >>> 2;
  const words = asWords(pixels);
  let cursor = 0;
  while (cursor < xorRle.length) {
    if (cursor + 2 > xorRle.length) {
      throw projectError("INTERNAL", "历史记录的像素增量数据损坏。", "History pixel delta is truncated.");
    }
    const start = xorRle[cursor];
    const len = xorRle[cursor + 1];
    cursor += 2;
    if (len === 0 || start + len > total || cursor + len > xorRle.length) {
      throw projectError("INTERNAL", "历史记录的像素增量越界。", "History pixel delta extends out of bounds.");
    }
    if (words) {
      for (let k = 0; k < len; k++) words[start + k] = (words[start + k] ^ xorRle[cursor + k]) >>> 0;
    } else {
      for (let k = 0; k < len; k++) xorWordBytes(pixels, start + k, xorRle[cursor + k]);
    }
    cursor += len;
  }
}

const SMALL_PATCH_PIXELS = 64;

function readRect(pixels: Pixels, width: number, rect: Rect): Pixels {
  const rowBytes = rect.w * 4;
  const result = new Uint8ClampedArray(rowBytes * rect.h);
  for (let y = 0; y < rect.h; y++) {
    const offset = ((rect.y + y) * width + rect.x) * 4;
    result.set(pixels.subarray(offset, offset + rowBytes), y * rowBytes);
  }
  return result;
}

/** Capture the changed rectangle from two full-size buffers (compact XOR-RLE for larger regions). */
export function captureCelPatch(
  doc: Pick<PixelDocument, "width" | "height">, celId: CelId, rect: Rect, before: Pixels, after: Pixels,
): CelPatchCommand | null {
  const { width, height } = doc;
  checkRect(rect, width, height);
  if (before.length !== width * height * 4 || after.length !== before.length) {
    throw projectError("INTERNAL", "像素改动尺寸与画布不一致。", "Pixel edit dimensions do not match the canvas.");
  }
  if (rect.w * rect.h <= SMALL_PATCH_PIXELS) {
    const previous = readRect(before, width, rect);
    const next = readRect(after, width, rect);
    return previous.every((value, index) => value === next[index])
      ? null
      : { kind: "celPatch", celId, rect: { ...rect }, before: previous, after: next };
  }
  const xorRle = encodeRectXorRle(before, after, width, rect);
  return xorRle ? { kind: "celPatch", celId, rect: { ...rect }, xorRle } : null;
}

export function documentDiff(before: PixelDocument, after: PixelDocument): DocPatchCommand | null {
  const diff: DocPatchCommand = { kind: "docPatch", before: {}, after: {} };
  function include<K extends keyof DocPatch & keyof ProjectManifest>(key: K) {
    if (before[key] !== after[key]) { diff.before[key] = before[key]; diff.after[key] = after[key]; }
  }
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)] as (keyof PixelDocument)[])) {
    if (key !== "celStore" && key !== "tilemapStore" && key !== "tilePixelStore" && key !== "format" && key !== "version") include(key);
  }
  // The user can navigate between undo and redo. Record each structural edit's
  // cursor on both sides, even when the index did not change during the edit.
  for (const key of ["frames", "layers"] as const) {
    const a = before[key], b = after[key];
    if (a === b || (a.length === b.length && a.every((item, i) => item.id === b[i].id))) continue;
    const cursor = key === "frames" ? "activeFrame" : "activeLayer";
    diff.before[cursor] = before[cursor];
    diff.after[cursor] = after[cursor];
  }
  if (before.celStore !== after.celStore) {
    const detachView = (pixels: Pixels | undefined) =>
      pixels && pixels.buffer.byteLength > pixels.byteLength * 2 ? pixels.slice() : pixels;
    const removed = new Map<CelId, Pixels | undefined>();
    const added = new Map<CelId, Pixels | undefined>();
    const deltas = new Map<CelId, Uint32Array<ArrayBuffer>>();
    for (const id of new Set([...before.celStore.keys(), ...after.celStore.keys()])) {
      const from = before.celStore.get(id), to = after.celStore.get(id);
      if (from === to) continue;
      if (from && to && from.byteLength === to.byteLength && (from.byteLength & 3) === 0 && from.byteLength > 0) {
        const delta = encodeBufferXorRle(from, to);
        if (delta) deltas.set(id, delta);
      } else {
        // Detach subviews of large PXP1 packets before retaining them in undo history.
        removed.set(id, detachView(from));
        added.set(id, detachView(to));
      }
    }
    if (removed.size) { diff.before.celStore = removed; diff.after.celStore = added; }
    if (deltas.size) diff.celDeltas = deltas;
  }
  function storeChanges<T>(previous: ReadonlyMap<string, T> | undefined, next: ReadonlyMap<string, T> | undefined) {
    if (previous === next) return null;
    const removed = new Map<string, T | undefined>(), added = new Map<string, T | undefined>();
    for (const id of new Set([...(previous?.keys() ?? []), ...(next?.keys() ?? [])])) {
      const from = previous?.get(id), to = next?.get(id);
      if (from !== to) { removed.set(id, from); added.set(id, to); }
    }
    return removed.size ? [removed, added] as const : null;
  }
  const maps = storeChanges(before.tilemapStore, after.tilemapStore);
  if (maps) [diff.before.tilemapStore, diff.after.tilemapStore] = maps;
  const tiles = storeChanges(before.tilePixelStore, after.tilePixelStore);
  if (tiles) [diff.before.tilePixelStore, diff.after.tilePixelStore] = tiles;
  return Object.keys(diff.after).length || diff.celDeltas?.size ? diff : null;
}

type WorkingBuffers = { celStore: Map<CelId, Pixels>; owned: Set<CelId> };

function ensureOwnedCel(doc: PixelDocument, celId: CelId, working?: WorkingBuffers): { celStore: Map<CelId, Pixels>; pixels: Pixels } {
  const store = working?.celStore ?? doc.celStore;
  const source = store.get(celId);
  if (!source) {
    throw projectError("CORRUPT_PROJECT", "历史记录所需的像素数据缺失或尺寸不符。", "Pixel data needed for this history step is missing or incorrectly sized.");
  }
  if (working) {
    if (working.owned.has(celId)) return { celStore: working.celStore, pixels: source };
    const copy = source.slice();
    working.celStore.set(celId, copy);
    working.owned.add(celId);
    return { celStore: working.celStore, pixels: copy };
  }
  const celStore = new Map(doc.celStore);
  const copy = source.slice();
  celStore.set(celId, copy);
  return { celStore, pixels: copy };
}

function applyCommandWith(
  doc: PixelDocument, command: HistoryCommand, side: "before" | "after", working?: WorkingBuffers,
): PixelDocument {
  if (command.kind === "docPatch") {
    const { celStore: celChanges, tilemapStore, tilePixelStore, ...fields } = command[side];
    const next = { ...doc, ...fields };
    // Sparse commands (e.g. tools constructing patches directly) can omit the
    // cursor. Follow the selected object when possible, otherwise its neighbour.
    if (fields.frames && fields.activeFrame === undefined) {
      next.activeFrame = retainedIndex(doc.frames, next.frames, doc.activeFrame);
    }
    if (fields.layers && fields.activeLayer === undefined) {
      next.activeLayer = retainedIndex(doc.layers, next.layers, doc.activeLayer);
    }
    if (celChanges?.size) {
      if (working) {
        for (const [id, value] of celChanges) {
          if (value === undefined) working.celStore.delete(id);
          else working.celStore.set(id, value);
          working.owned.delete(id);
        }
        next.celStore = working.celStore;
      } else {
        next.celStore = applyStorePatch(doc.celStore, celChanges);
      }
    }
    if (command.celDeltas?.size) {
      const targetStore = working ? working.celStore : new Map(next.celStore);
      for (const [celId, delta] of command.celDeltas) {
        const current = targetStore.get(celId);
        if (!current || (current.byteLength & 3) !== 0) {
          throw projectError("CORRUPT_PROJECT", "历史记录所需的像素数据缺失或尺寸不符。", "Pixel data needed for this history step is missing or incorrectly sized.");
        }
        let pixels = current;
        if (working) {
          if (!working.owned.has(celId)) {
            pixels = current.slice();
            working.celStore.set(celId, pixels);
            working.owned.add(celId);
          }
        } else {
          pixels = current.slice();
          targetStore.set(celId, pixels);
        }
        applyBufferXorRleInPlace(pixels, delta);
      }
      next.celStore = targetStore;
    }
    if (tilemapStore?.size) next.tilemapStore = applyStorePatch(doc.tilemapStore, tilemapStore);
    if (tilePixelStore?.size) next.tilePixelStore = applyStorePatch(doc.tilePixelStore, tilePixelStore);
    return next;
  }

  const { rect, celId } = command;
  const { width, height } = doc;
  checkRect(rect, width, height);
  const store = working?.celStore ?? doc.celStore;
  const source = store.get(celId);
  const rowBytes = rect.w * 4;
  if (!source || source.length !== width * height * 4) {
    throw projectError("CORRUPT_PROJECT", "历史记录所需的像素数据缺失或尺寸不符。", "Pixel data needed for this history step is missing or incorrectly sized.");
  }
  if (command.before !== undefined || command.after !== undefined) {
    const patch = command[side];
    if (patch?.length !== rowBytes * rect.h) {
      throw projectError("INTERNAL", "历史记录的像素尺寸与改动区域不符。", "History pixels do not match the edited region.");
    }
    const { celStore, pixels } = ensureOwnedCel(doc, celId, working);
    for (let y = 0; y < rect.h; y++) {
      const offset = ((rect.y + y) * width + rect.x) * 4;
      pixels.set(patch.subarray(y * rowBytes, (y + 1) * rowBytes), offset);
    }
    return working ? doc : { ...doc, celStore };
  }
  if (!command.xorRle) {
    throw projectError("INTERNAL", "历史记录的像素尺寸与改动区域不符。", "History pixels do not match the edited region.");
  }
  const { celStore, pixels } = ensureOwnedCel(doc, celId, working);
  applyRectXorRleInPlace(pixels, width, rect, command.xorRle);
  return working ? doc : { ...doc, celStore };
}

/** Treat document objects, pixel buffers and recorded patch values as immutable. */
export function applyCommand(
  doc: PixelDocument, command: HistoryCommand, side: "before" | "after",
): PixelDocument {
  return applyCommandWith(doc, command, side);
}

function retainedIndex(before: readonly { id: string }[], after: readonly { id: string }[], index: number) {
  const id = before[index]?.id;
  if (after[index]?.id === id && id !== undefined) return index;
  const found = after.findIndex(item => item.id === id);
  return found >= 0 ? found : Math.max(0, Math.min(index, after.length - 1));
}

function applyStorePatch<T>(store: ReadonlyMap<CelId, T> | undefined, changes: ReadonlyMap<CelId, T | undefined>): Map<CelId, T> {
  const result = new Map(store);
  for (const [id, value] of changes) {
    if (value === undefined) result.delete(id);
    else result.set(id, value);
  }
  return result;
}

function composePatches(first: DocPatch, second: DocPatch): DocPatch {
  return {
    ...first, ...second,
    celStore: mergeStorePatches(first.celStore, second.celStore),
    tilemapStore: mergeStorePatches(first.tilemapStore, second.tilemapStore),
    tilePixelStore: mergeStorePatches(first.tilePixelStore, second.tilePixelStore),
  };
}

function mergeStorePatches<T>(first?: ReadonlyMap<CelId, T>, second?: ReadonlyMap<CelId, T>): ReadonlyMap<CelId, T> | undefined {
  return first && second ? new Map([...first, ...second]) : second ?? first;
}

function mergeXorRlePatches(
  celId: CelId, aRect: Rect, aXor: Uint32Array, bRect: Rect, bXor: Uint32Array,
): CelPatchCommand | undefined {
  const x = Math.min(aRect.x, bRect.x);
  const y = Math.min(aRect.y, bRect.y);
  const w = Math.max(aRect.x + aRect.w, bRect.x + bRect.w) - x;
  const h = Math.max(aRect.y + aRect.h, bRect.y + bRect.h) - y;
  const area = w * h;
  // Dense merge in a temporary union grid for normal-sized regions, avoiding Map overhead.
  if (area > 1024 * 1024) return undefined;
  const merged = new Uint32Array(area);
  const scatter = (rect: Rect, rle: Uint32Array) => {
    let cursor = 0;
    while (cursor < rle.length) {
      const localStart = rle[cursor], len = rle[cursor + 1];
      cursor += 2;
      for (let k = 0; k < len; k++) {
        const local = localStart + k;
        const ly = Math.floor(local / rect.w);
        const lx = local - ly * rect.w;
        const ux = rect.x - x + lx;
        const uy = rect.y - y + ly;
        const idx = uy * w + ux;
        merged[idx] = (merged[idx] ^ rle[cursor + k]) >>> 0;
      }
      cursor += len;
    }
  };
  scatter(aRect, aXor);
  scatter(bRect, bXor);
  const out: number[] = [];
  let i = 0;
  while (i < area) {
    if (merged[i] === 0) { i++; continue; }
    const start = i;
    const headerAt = out.length;
    out.push(start, 0, merged[i]);
    i++;
    while (i < area && merged[i] !== 0) { out.push(merged[i]); i++; }
    out[headerAt + 1] = i - start;
  }
  const xorRle = new Uint32Array(new ArrayBuffer(out.length * 4));
  xorRle.set(out);
  return { kind: "celPatch", celId, rect: { x, y, w, h }, xorRle };
}

function mergeCommands(first: HistoryCommand, second: HistoryCommand): HistoryCommand | undefined {
  if (first.kind === "docPatch" && second.kind === "docPatch") {
    if (first.celDeltas?.size || second.celDeltas?.size) return undefined;
    return {
      kind: "docPatch",
      before: composePatches(second.before, first.before),
      after: composePatches(first.after, second.after),
    };
  }
  if (first.kind === "celPatch" && second.kind === "celPatch" && first.celId === second.celId) {
    if (first.xorRle && second.xorRle && first.before === undefined && second.before === undefined) {
      return mergeXorRlePatches(first.celId, first.rect, first.xorRle, second.rect, second.xorRle);
    }
    const a = first.rect;
    const b = second.rect;
    if (first.before !== undefined && second.after !== undefined
      && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h) {
      return { kind: "celPatch", celId: first.celId, rect: first.rect, before: first.before, after: second.after };
    }
  }
}

type Step = HistoryEntry & { point: symbol };
type HistoryState = {
  base: symbol;
  past: readonly Step[];
  future: readonly Step[];
  transaction: Step | null;
};

const sizes = new WeakMap<HistoryEntry, number>();

function pixelBytes(entry: HistoryEntry) {
  const known = sizes.get(entry);
  if (known !== undefined) return known;
  let bytes = 0;
  for (const command of entry.commands) {
    if (command.kind === "celPatch") {
      if (command.before !== undefined || command.after !== undefined) {
        bytes += (command.before?.byteLength ?? 0) + (command.after?.byteLength ?? 0);
      } else if (command.xorRle) {
        bytes += command.xorRle.byteLength;
      }
      continue;
    }
    if (command.celDeltas) {
      for (const delta of command.celDeltas.values()) bytes += delta.byteLength;
    }
    for (const patch of [command.before, command.after]) {
      for (const store of [patch.celStore, patch.tilemapStore, patch.tilePixelStore]) {
        if (store) for (const buffer of store.values()) bytes += buffer?.byteLength ?? 0;
      }
    }
  }
  sizes.set(entry, bytes);
  return bytes;
}

function appendStep(state: HistoryState, entry: Step, retainedFuture: readonly Step[] = []) {
  const past = [...state.past, entry];
  // Preserve at least the last operation, even for one very large transformation.
  let bytes = pixelBytes(entry);
  for (const redoStep of retainedFuture) bytes += pixelBytes(redoStep);
  let first = past.length - 1;
  while (first > 0 && past.length - first < MAX_HISTORY_STEPS) {
    bytes += pixelBytes(past[first - 1]);
    if (bytes > MAX_HISTORY_PIXEL_BYTES) break;
    first--;
  }
  return first ? { past: past.slice(first), base: past[first - 1].point } : { past, base: state.base };
}

export class HistoryStack {
  private state: HistoryState = { base: Symbol(), past: [], future: [], transaction: null };

  /** Identity survives undo/redo, unlike depth. A saved point retains no pixel buffers. */
  get point(): symbol {
    const { base, past, transaction } = this.state;
    return transaction?.commands.length ? transaction.point : past.at(-1)?.point ?? base;
  }

  get undoDepth(): number {
    const { past, transaction } = this.state;
    return transaction?.commands.length ? appendStep(this.state, transaction, this.state.future).past.length : past.length;
  }

  get redoDepth(): number {
    return this.state.future.length;
  }

  /** Oldest to newest. undoDepth is the number of entries currently applied. */
  get entries(): readonly HistoryEntry[] {
    const { past, future, transaction } = this.state;
    const recorded = transaction?.commands.length ? appendStep(this.state, transaction, future).past : past;
    return [...recorded, ...[...future].reverse()];
  }

  private with(update: Partial<HistoryState>): HistoryStack {
    const next = new HistoryStack();
    next.state = { ...this.state, ...update };
    return next;
  }

  /** Relocate document references on both sides of undo without changing saved points. */
  mapDocumentPatches(patch: (value: DocPatch) => DocPatch): HistoryStack {
    const mapStep = (step: Step): Step => {
      const commands = step.commands.map(command => {
        if (command.kind !== "docPatch") return command;
        const before = patch(command.before), after = patch(command.after);
        return before === command.before && after === command.after ? command : { ...command, before, after };
      });
      return commands.every((cmd, i) => cmd === step.commands[i]) ? step : { ...step, commands };
    };
    const { past, future, transaction } = this.state;
    const a = past.map(mapStep), b = future.map(mapStep), pending = transaction && mapStep(transaction);
    if (pending === transaction && a.every((step, i) => step === past[i]) && b.every((step, i) => step === future[i])) return this;
    return this.with({ past: a, future: b, transaction: pending });
  }

  beginTransaction(info: HistoryEntryInfo = {}): HistoryStack {
    return this.state.transaction ? this : this.with({ transaction: { ...info, commands: [], point: this.point } });
  }

  commitTransaction(): HistoryStack {
    const { transaction } = this.state;
    if (!transaction) return this;
    return this.with({
      ...(transaction.commands.length ? appendStep(this.state, transaction, this.state.future) : {}),
      transaction: null,
    });
  }

  /** Record a change already applied by the caller. */
  record(command: HistoryCommand, info: HistoryEntryInfo = {}): HistoryStack {
    const { transaction } = this.state;
    if (!transaction) {
      const entry = { label: info.label, timestamp: info.timestamp ?? Date.now(), commands: [command], point: Symbol() };
      return this.with({ ...appendStep(this.state, entry), future: [] });
    }
    const previous = transaction.commands.at(-1);
    const merged = previous && mergeCommands(previous, command);
    const commands = merged ? [...transaction.commands.slice(0, -1), merged] : [...transaction.commands, command];
    return this.with({
      transaction: { label: transaction.label ?? info.label, timestamp: transaction.timestamp ?? info.timestamp ?? Date.now(), commands, point: Symbol() },
      future: [],
    });
  }

  execute(doc: PixelDocument, command: HistoryCommand, info?: HistoryEntryInfo): HistoryResult {
    return { doc: applyCommand(doc, command, "after"), history: this.record(command, info) };
  }

  undo(doc: PixelDocument): HistoryResult {
    const history = this.commitTransaction();
    const { past, future } = history.state;
    const entry = past.at(-1);
    if (!entry) return { doc, history };
    const previous = entry.commands.reduceRight((value, command) => applyCommand(value, command, "before"), doc);
    return { doc: previous, history: history.with({ past: past.slice(0, -1), future: [...future, entry] }) };
  }

  redo(doc: PixelDocument): HistoryResult {
    const history = this.commitTransaction();
    const { past, future } = history.state;
    const entry = future.at(-1);
    if (!entry) return { doc, history };
    const next = entry.commands.reduce((value, command) => applyCommand(value, command, "after"), doc);
    return { doc: next, history: history.with({ past: [...past, entry], future: future.slice(0, -1) }) };
  }

  /** 0 is the state before the oldest retained entry. 1 applies that entry, and so on. */
  tryJumpToHistory(doc: PixelDocument, targetIndex: number): Result<HistoryResult> {
    const history = this.commitTransaction();
    const currentIndex = history.undoDepth;
    const total = currentIndex + history.redoDepth;
    if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex > total) {
      return { ok: false, error: projectError("INVALID_INPUT", "历史记录位置无效，请重新选择。", "Invalid history position. Choose a different step.") };
    }
    if (targetIndex === currentIndex) return { ok: true, value: { doc, history } };
    const { past, future } = history.state;
    // Clone each touched Cel at most once across the entire jump and mutate only our local copies.
    const working: WorkingBuffers = { celStore: new Map(doc.celStore), owned: new Set() };
    let nextDoc: PixelDocument = { ...doc, celStore: working.celStore };
    if (targetIndex < currentIndex) {
      for (let i = currentIndex - 1; i >= targetIndex; i--) {
        const entry = past[i];
        for (let c = entry.commands.length - 1; c >= 0; c--) {
          nextDoc = applyCommandWith(nextDoc, entry.commands[c], "before", working);
        }
      }
      const moved = past.slice(targetIndex).reverse();
      return {
        ok: true,
        value: {
          doc: nextDoc,
          history: history.with({ past: past.slice(0, targetIndex), future: [...future, ...moved] }),
        },
      };
    }
    const stepsForward = targetIndex - currentIndex;
    const applied: Step[] = [];
    for (let i = future.length - 1; i >= future.length - stepsForward; i--) {
      const entry = future[i];
      for (let c = 0; c < entry.commands.length; c++) {
        nextDoc = applyCommandWith(nextDoc, entry.commands[c], "after", working);
      }
      applied.push(entry);
    }
    return {
      ok: true,
      value: {
        doc: nextDoc,
        history: history.with({ past: [...past, ...applied], future: future.slice(0, future.length - stepsForward) }),
      },
    };
  }

  /** Kept for clients that assert an invalid target. The history panel uses tryJumpToHistory. */
  jumpToHistory(doc: PixelDocument, targetIndex: number): HistoryResult {
    const result = this.tryJumpToHistory(doc, targetIndex);
    if (!result.ok) throw result.error;
    return result.value;
  }
}
