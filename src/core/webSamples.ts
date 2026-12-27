import { unzipSync, strFromU8 } from "fflate";
import { materialMapsFromNormalMap, withMaterialMaps } from "./types";
import type { CelStore, DecodedPixelDocument, ProjectManifest, TilemapStore, TilePixelStore } from "./types";
import type { SampleKind } from "./bridge";
import fox from "../../src-tauri/assets/fox.pxp?url";
import harbor from "../../src-tauri/assets/harbor.pxp?url";
import potion from "../../src-tauri/assets/potion.pxp?url";

// Only the bundled examples. User files go through the native PXP validator.
export async function readSample(kind: SampleKind): Promise<DecodedPixelDocument> {
  const response = await fetch({ fox, harbor, potion }[kind]);
  if (!response.ok) throw new Error("Sample unavailable");
  const files = unzipSync(new Uint8Array(await response.arrayBuffer()));
  const { materialMaps, ...manifest } = JSON.parse(strFromU8(files["project.json"])) as ProjectManifest;
  const celStore: CelStore = new Map();
  const tilemapStore: TilemapStore = new Map();
  const tilePixelStore: TilePixelStore = new Map();
  for (const [name, data] of Object.entries(files)) {
    const id = name.split("/")[1]?.split(".")[0];
    if (name.startsWith("cels/")) celStore.set(id, new Uint8ClampedArray(data));
    if (name.startsWith("tilesets/")) tilePixelStore.set(id, new Uint8ClampedArray(data));
    if (name.startsWith("tilemaps/")) {
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      tilemapStore.set(id, Uint32Array.from({ length: data.length / 4 }, (_, i) => view.getUint32(4 * i, true)));
    }
  }
  return withMaterialMaps({ ...manifest, celStore, tilemapStore, tilePixelStore },
    materialMapsFromNormalMap({ enabled: false, cels: {} }, materialMaps));
}
