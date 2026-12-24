import type { CelId, PixelDocument, Pixels, ProjectManifest, Rect } from "./types";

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

export type HistorySnapshot = HistoryEntryInfo & { width: number; height: number; pixels: Pixels };
export type HistorySnapshotSlot = 0 | 1 | 2;
export type HistorySnapshotSlots = readonly [HistorySnapshot | null, HistorySnapshot | null, HistorySnapshot | null];

export function createHistorySnapshotSlots(): HistorySnapshotSlots {
  return [null, null, null];
}

/** Save a visual RGBA snapshot, or clear a slot with null. */
export function setHistorySnapshot(
  slots: HistorySnapshotSlots, slot: HistorySnapshotSlot, snapshot: HistorySnapshot | null,
): HistorySnapshotSlots {
  if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_HISTORY_SNAPSHOTS) throw new RangeError("历史快照槽位无效。");
  if (snapshot) {
    const { width, height, pixels } = snapshot;
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1
      || pixels.length !== width * height * 4) {
      throw new RangeError("历史快照像素尺寸无效。");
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
    throw new RangeError("像素改动区域超出画布。");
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
    throw new RangeError("像素缓冲区尺寸与画布不一致。");
  }
  const previous = readRect(before, width, rect);
  const next = readRect(after, width, rect);
  return previous.every((value, index) => value === next[index])
    ? null
    : { kind: "celPatch", celId, rect: { ...rect }, before: previous, after: next };
}

/** Treat document objects, pixel buffers and recorded patch values as immutable. */
export function applyCommand(
  doc: PixelDocument, command: HistoryCommand, side: "before" | "after",
): PixelDocument {
  if (command.kind === "docPatch") {
    const { celStore, tilemapStore, tilePixelStore, ...fields } = command[side];
    const next = { ...doc, ...fields };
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
  if (!source || source.length !== width * height * 4 || patch.length !== rowBytes * rect.h) {
    throw new RangeError("像素改动与 Cel 缓冲区不匹配。");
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
  jumpToHistory(doc: PixelDocument, targetIndex: number): HistoryResult {
    const history = this.commitTransaction();
    if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex > history.undoDepth + history.redoDepth) {
      throw new RangeError("历史记录位置无效。");
    }
    let result = { doc, history };
    while (result.history.undoDepth > targetIndex) result = result.history.undo(result.doc);
    while (result.history.undoDepth < targetIndex) result = result.history.redo(result.doc);
    return result;
  }
}
