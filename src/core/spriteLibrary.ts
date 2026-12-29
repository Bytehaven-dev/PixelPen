import { blendPixels, compositeFrame } from "./compositor";
import { nearestThumbnail } from "./frameThumbnail";
import { layerIdAllocator, newRasterLayer } from "./layers/edit";
import { isOrderSlot } from "./layers/frameOrder";
import { buildPaletteSwap, findPaletteVariant } from "./palette/swap";
import { renderSprite } from "./sprites";
import type { Sprite } from "./sprites";
import type { PixelDocument, Pixels } from "./types";

export type SpriteInfo = {
  id: string; name: string; project: string; created: number; count: number; bytes: number;
  width: number; height: number; thumbnail: { width: number; height: number; pixels: Pixels };
};

/** Reuse the background during drags unless a foreground slot must draw
 * over the inserted root layer. In that case composite the placement as a draft. */
export function spritePlacementPreview(doc: PixelDocument, frame: number, variantId?: string | null) {
  const options = { forExport: true, variantId };
  if (doc.frames[frame] && doc.layers.some(layer => layer.frameOrder?.[frame] === "front" && isOrderSlot(layer))) {
    const layerId = layerIdAllocator(doc)();
    const preview = { ...doc, layers: [...doc.layers, newRasterLayer(layerId, "")] };
    return { canvas: null, render: (pixels: Pixels | null) =>
      compositeFrame(preview, frame, { ...options, draft: { layerId, pixels } }) };
  }
  const canvas = doc.frames[frame] ? compositeFrame(doc, frame, options) : null;
  const skin = findPaletteVariant(doc, variantId);
  const swap = skin && buildPaletteSwap(doc.palette, skin);
  return { canvas, render(pixels: Pixels | null) {
    if (!pixels || !swap) return pixels;
    const layer = new Uint8ClampedArray(pixels.length);
    blendPixels(layer, pixels, 100, "normal", swap);
    return layer;
  } };
}

export function spriteInfo(sprite: Sprite, name: string, project: string): SpriteInfo {
  const { w, h, frames } = sprite;
  const scale = Math.min(1, 64 / Math.max(w, h));
  const width = Math.max(1, Math.round(w * scale)), height = Math.max(1, Math.round(h * scale));
  const first = renderSprite(sprite, frames.findIndex(frame => frame.image))!;
  return { id: crypto.randomUUID(), name, project, created: Date.now(), count: frames.length,
    bytes: frames.reduce((size, frame) => size + (frame.image?.pixels.byteLength ?? 0), 0),
    width: w, height: h, thumbnail: { width, height, pixels: nearestThumbnail(first, w, h, width, height) } };
}

// Only read thumbnails while browsing. Save and delete both records in a single transaction.
function transaction<T>(mode: IDBTransactionMode, run: (info: IDBObjectStore, data: IDBObjectStore) => IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    const open = indexedDB.open("pixelpen-sprites", 1);
    open.onupgradeneeded = () => {
      open.result.createObjectStore("info", { keyPath: "id" });
      open.result.createObjectStore("data");
    };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction(["info", "data"], mode);
        tx.onabort = () => reject(tx.error);
        try {
          const request = run(tx.objectStore("info"), tx.objectStore("data"));
          tx.oncomplete = () => resolve(request.result);
        } catch (error) {
          tx.abort();
          reject(error);
        }
      } catch (error) { reject(error); }
      finally { db.close(); }
    };
  });
}

export async function listSprites() {
  const items = await transaction<SpriteInfo[]>("readonly", info => info.getAll());
  return items.sort((a, b) => b.created - a.created);
}

export function readSprite(id: string) {
  return transaction<Sprite | undefined>("readonly", (_, data) => data.get(id));
}

export function saveSprite(item: SpriteInfo, sprite: Sprite) {
  return transaction("readwrite", (info, data) => {
    data.add(sprite, item.id);
    return info.add(item);
  });
}

export function renameSprite(id: string, name: string) {
  return transaction<SpriteInfo | undefined>("readwrite", info => {
    const current = info.get(id);
    current.onsuccess = () => {
      if (current.result) info.put({ ...current.result, name });
    };
    return current;
  });
}

export function removeSprite(id: string) {
  return transaction("readwrite", (info, data) => {
    data.delete(id);
    return info.delete(id);
  });
}
