import { defaultMetadata, defaultTileConfig } from "../types.ts";

export const pixels = (...bytes) => Uint8ClampedArray.from(bytes);
export const values = (buffer) => Array.from(buffer);
export const raster = (id, fields = {}) => ({
  id, name: id, kind: "raster", parentId: null, visible: true, opacity: 100,
  locked: false, alphaLock: false, blendMode: "normal", ...fields,
});

export function project(layers, keys, buffers, details = {}) {
  return {
    width: 1, height: 1, layers, activeLayer: 0, activeFrame: 0, fps: 8,
    tags: [], tilesets: [], tilemapStore: new Map(), tilePixelStore: new Map(),
    metadata: defaultMetadata(), tileConfig: defaultTileConfig(),
    normalMap: { enabled: false, cels: {} }, exportProfiles: [],
    frames: keys.map((cels, index) => ({ id: `frame_${index}`, durationMs: 125, cels, events: [] })),
    celStore: new Map(Object.entries(buffers).map(([id, bytes]) => [id, pixels(...bytes)])),
    palette: [], paletteVariants: [], ...details,
  };
}

export const selected = (doc) => doc.layers[doc.activeLayer];
export const flags = (doc) => doc.layers.map(({ visible }) => visible);

export const outline = (props = {}) => ({
  id: "outline", kind: "outline", enabled: true, mode: "solid", connectivity: 4, inner: false,
  thickness: 1, color: "#000000", ...props,
});
