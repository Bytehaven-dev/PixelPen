import type { CelId, PixelDocument, Pixels, ProjectManifest, Rect } from "./types";
import type { Result } from "./errors";
import { projectError } from "./projectErrors";

export const MAX_HISTORY_STEPS = 200;
export const MAX_HISTORY_PIXEL_BYTES = 96 * 1024 * 1024;
export const MAX_HISTORY_SNAPSHOTS = 3;

export type CelPatchCommand = {
  kind: "celPatch";
  celId: CelId;
  rect: Rect;
  before: Pixels;
  after: Pixels;
};

/** Include both sides of each changed field and each added, removed or replaced Cel. */
export type DocPatch = Partial<Omit<ProjectManifest, "format" | "version">> & {
  celStore?: ReadonlyMap<CelId, Pixels | undefined>;
  tilemapStore?: ReadonlyMap<CelId, Uint32Array<ArrayBuffer> | undefined>;
  tilePixelStore?: ReadonlyMap<CelId, Pixels | undefined>;
};
export type DocPatchCommand = { kind: "docPatch"; before: DocPatch; after: DocPatch };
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

function readRect(pixels: Pixels, width: number, rect: Rect): Pixels {
  const rowBytes = rect.w * 4;
  const result = new Uint8ClampedArray(rowBytes * rect.h);
  for (let y = 0; y < rect.h; y++) {
    const offset = ((rect.y + y) * width + rect.x) * 4;
    result.set(pixels.subarray(offset, offset + rowBytes), y * rowBytes);
  }
  return result;
}

/** Capture the changed rectangle from two full-size buffers. */
export function captureCelPatch(
  doc: Pick<PixelDocument, "width" | "height">, celId: CelId, rect: Rect, before: Pixels, after: Pixels,
): CelPatchCommand | null {
  const { width, height } = doc;
  checkRect(rect, width, height);
  if (before.length !== width * height * 4 || after.length !== before.length) {
    throw projectError("INTERNAL", "像素改动尺寸与画布不一致。", "Pixel edit dimensions do not match the canvas.");
  }
  const previous = readRect(before, width, rect);
  const next = readRect(after, width, rect);
  return previous.every((value, index) => value === next[index])
    ? null
    : { kind: "celPatch", celId, rect: { ...rect }, before: previous, after: next };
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
  function storeChanges<T>(previous: ReadonlyMap<string, T> | undefined, next: ReadonlyMap<string, T> | undefined) {
    if (previous === next) return null;
    const removed = new Map<string, T | undefined>(), added = new Map<string, T | undefined>();
    for (const id of new Set([...(previous?.keys() ?? []), ...(next?.keys() ?? [])])) {
      const from = previous?.get(id), to = next?.get(id);
      if (from !== to) { removed.set(id, from); added.set(id, to); }
    }
    return removed.size ? [removed, added] as const : null;
  }
  const cels = storeChanges(before.celStore, after.celStore);
  if (cels) [diff.before.celStore, diff.after.celStore] = cels;
  const maps = storeChanges(before.tilemapStore, after.tilemapStore);
  if (maps) [diff.before.tilemapStore, diff.after.tilemapStore] = maps;
  const tiles = storeChanges(before.tilePixelStore, after.tilePixelStore);
  if (tiles) [diff.before.tilePixelStore, diff.after.tilePixelStore] = tiles;
  return Object.keys(diff.after).length ? diff : null;
}

/** Treat document objects, pixel buffers and recorded patch values as immutable. */
export function applyCommand(
  doc: PixelDocument, command: HistoryCommand, side: "before" | "after",
): PixelDocument {
  if (command.kind === "docPatch") {
    const { celStore, tilemapStore, tilePixelStore, ...fields } = command[side];
    const next = { ...doc, ...fields };
    // Sparse commands (e.g. tools constructing patches directly) can omit the
    // cursor. Follow the selected object when possible, otherwise its neighbour.
    if (fields.frames && fields.activeFrame === undefined) {
      next.activeFrame = retainedIndex(doc.frames, next.frames, doc.activeFrame);
    }
    if (fields.layers && fields.activeLayer === undefined) {
      next.activeLayer = retainedIndex(doc.layers, next.layers, doc.activeLayer);
    }
    if (celStore?.size) next.celStore = applyStorePatch(doc.celStore, celStore);
    if (tilemapStore?.size) next.tilemapStore = applyStorePatch(doc.tilemapStore, tilemapStore);
    if (tilePixelStore?.size) next.tilePixelStore = applyStorePatch(doc.tilePixelStore, tilePixelStore);
    return next;
  }

  const { rect, celId } = command;
  const { width, height } = doc;
  checkRect(rect, width, height);
  const source = doc.celStore.get(celId);
  const patch = command[side];
  const rowBytes = rect.w * 4;
  if (!source || source.length !== width * height * 4) {
    throw projectError("CORRUPT_PROJECT", "历史记录所需的像素数据缺失或尺寸不符。", "Pixel data needed for this history step is missing or incorrectly sized.");
  }
  if (patch?.length !== rowBytes * rect.h) {
    throw projectError("INTERNAL", "历史记录的像素尺寸与改动区域不符。", "History pixels do not match the edited region.");
  }

  const pixels = source.slice();
  for (let y = 0; y < rect.h; y++) {
    const offset = ((rect.y + y) * width + rect.x) * 4;
    pixels.set(patch.subarray(y * rowBytes, (y + 1) * rowBytes), offset);
  }
  const celStore = new Map(doc.celStore);
  celStore.set(celId, pixels);
  return { ...doc, celStore };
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

function mergeCommands(first: HistoryCommand, second: HistoryCommand): HistoryCommand | undefined {
  if (first.kind === "docPatch" && second.kind === "docPatch") {
    return {
      kind: "docPatch",
      before: composePatches(second.before, first.before),
      after: composePatches(first.after, second.after),
    };
  }
  if (first.kind === "celPatch" && second.kind === "celPatch" && first.celId === second.celId) {
    const a = first.rect;
    const b = second.rect;
    if (a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h) {
      return { ...first, after: second.after };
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
      bytes += command.before.byteLength + command.after.byteLength;
      continue;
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

function appendStep(state: HistoryState, entry: Step) {
  const past = [...state.past, entry];
  // Preserve at least the last operation, even for one very large transformation.
  let bytes = pixelBytes(entry);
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
    return transaction?.commands.length ? appendStep(this.state, transaction).past.length : past.length;
  }

  get redoDepth(): number {
    return this.state.future.length;
  }

  /** Oldest to newest. undoDepth is the number of entries currently applied. */
  get entries(): readonly HistoryEntry[] {
    const { past, future, transaction } = this.state;
    const recorded = transaction?.commands.length ? appendStep(this.state, transaction).past : past;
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
      ...(transaction.commands.length ? appendStep(this.state, transaction) : {}),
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
    if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex > history.undoDepth + history.redoDepth) {
      return { ok: false, error: projectError("INVALID_INPUT", "历史记录位置无效，请重新选择。", "Invalid history position. Choose a different step.") };
    }
    let result = { doc, history };
    while (result.history.undoDepth > targetIndex) result = result.history.undo(result.doc);
    while (result.history.undoDepth < targetIndex) result = result.history.redo(result.doc);
    return { ok: true, value: result };
  }

  /** Kept for clients that assert an invalid target. The history panel uses tryJumpToHistory. */
  jumpToHistory(doc: PixelDocument, targetIndex: number): HistoryResult {
    const result = this.tryJumpToHistory(doc, targetIndex);
    if (!result.ok) throw result.error;
    return result.value;
  }
}
