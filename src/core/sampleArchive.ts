import { strFromU8, unzipSync } from "fflate";
import { materialMapsFromNormalMap, withMaterialMaps } from "./types";
import type { CelStore, DecodedPixelDocument, ProjectManifest, TilemapStore, TilePixelStore } from "./types";

/** For trusted, bundled examples only. User projects go through the native validator. */
export function decodeBundledSample(bytes: Uint8Array): DecodedPixelDocument {
  const files = unzipSync(bytes);
  const { materialMaps, normalMap, ...manifest } = JSON.parse(strFromU8(files["project.json"])) as ProjectManifest;
  const celStore: CelStore = new Map();
  const tilemapStore: TilemapStore = new Map();
  const tilePixelStore: TilePixelStore = new Map();
  for (const [name, data] of Object.entries(files)) {
    const id = name.split("/").at(-1)!.replace(/\.(rgba|tmap)$/, "");
    if (name.startsWith("cels/") || name.startsWith("materials/")) celStore.set(id, new Uint8ClampedArray(data));
    if (name.startsWith("tilesets/")) tilePixelStore.set(id, new Uint8ClampedArray(data));
    if (name.startsWith("tilemaps/")) {
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      tilemapStore.set(id, Uint32Array.from({ length: data.length / 4 }, (_, i) => view.getUint32(4 * i, true)));
    }
  }
  const maps = materialMaps ?? materialMapsFromNormalMap(normalMap ?? { enabled: false, cels: {} });
  return withMaterialMaps({ ...manifest, celStore, tilemapStore, tilePixelStore }, maps);
}
