import { samePixelBuffer } from "./drawing/pixels";
import { getMaterialMaps } from "./types";
import type { PixelDocument, Pixels } from "./types";

// IPC reconstructs objects, sorts map keys and omits optional empty collections.
function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length
      && left.every((item, i) => sameValue(item, right[i]));
  }
  const a = left as Record<string, unknown>, b = right as Record<string, unknown>;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    const x = Object.hasOwn(a, key) ? a[key] : undefined;
    const y = Object.hasOwn(b, key) ? b[key] : undefined;
    if (x === undefined || y === undefined) {
      const value = x ?? y;
      if (Array.isArray(value) && !value.length && (key === "liveFx" || key === "socketAttachments")) continue;
      if (key === "framePivots" && value && typeof value === "object" && !Object.keys(value).length) continue;
    }
    if (!sameValue(x, y)) return false;
  }
  return true;
}

type BufferView = Pixels | Uint32Array<ArrayBuffer>;

/** Reuse immutable input values so IPC edits only record actual changes in documentDiff. */
export function reuseMacroResult(before: PixelDocument, after: PixelDocument): PixelDocument {
  if (before === after) return before;
  const next = { ...after };
  let changed = false;
  let reusedBytes = 0, changedBytes = 0;

  function share<T extends BufferView>(old: Map<string, T> | undefined, fresh: Map<string, T> | undefined) {
    if (old === fresh || (!old?.size && !fresh?.size)) return old;
    const result = new Map(fresh);
    let matches = old?.size === result.size;
    for (const [id, view] of result) {
      const source = old?.get(id);
      if (source && samePixelBuffer(source, view)) {
        result.set(id, source);
        reusedBytes += source.byteLength;
      } else {
        matches = false;
        changedBytes += view.byteLength;
      }
    }
    if (matches) return old;
    changed = true;
    return result;
  }

  next.celStore = share(before.celStore, after.celStore)!;
  next.tilemapStore = share(before.tilemapStore, after.tilemapStore);
  next.tilePixelStore = share(before.tilePixelStore, after.tilePixelStore);
  // Small edits must not pin an entire reply packet. For large transforms, keep the views.
  function detachChanges<T extends BufferView>(old?: Map<string, T>, current?: Map<string, T>) {
    if (!current || old === current) return;
    for (const [id, view] of current) {
      if (view !== old?.get(id) && view.byteLength < view.buffer.byteLength) current.set(id, view.slice() as T);
    }
  }
  if (changedBytes && reusedBytes > changedBytes) {
    detachChanges(before.celStore, next.celStore);
    detachChanges(before.tilemapStore, next.tilemapStore);
    detachChanges(before.tilePixelStore, next.tilePixelStore);
  }
  if (sameValue(getMaterialMaps(before), getMaterialMaps(after))) {
    next.normalMap = before.normalMap;
    next.materialMaps = before.materialMaps;
  } else changed = true;
  function reuse<K extends keyof PixelDocument>(key: K) {
    if (sameValue(before[key], after[key])) next[key] = before[key];
    else changed = true;
  }
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)] as (keyof PixelDocument)[])) {
    if (key === "celStore" || key === "tilemapStore" || key === "tilePixelStore" || key === "normalMap" || key === "materialMaps") continue;
    if ((key === "tilesets" || key === "customBrushes" || key === "outfitPresets") && !before[key]?.length && !after[key]?.length) {
      Object.assign(next, { [key]: before[key] });
    } else reuse(key);
  }
  return changed ? next : before;
}
