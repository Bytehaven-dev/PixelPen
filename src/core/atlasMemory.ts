import { MAX_ATLAS_SIDE, nextPow2 } from "./atlasLayout";
import { atlasSources, buildAtlasPreview, buildTilePreview } from "./atlasPreview";
import type { AtlasSource } from "./atlasPreview";
import { exportFormat } from "./exportProfile";
import { layerAncestors } from "./layers/tree";
import { spriteBaseView } from "./material3d/maps";
import { TILE_INDEX_MASK, TILE_ROT_90 } from "./types";
import type { ExportProfile, PackingOptions, PixelDocument, Tileset } from "./types";

function gcd(a: number, b: number) {
  while (b) [a, b] = [b, a % b];
  return a;
}

// Match indexed_geometry in atlas.rs. Native maps export separate indexed
// sheets, without the diffuse atlas's material layers or animation frames.
function indexedBytes(set: Tileset, extra: number, options: PackingOptions, ldtk: boolean) {
  const { scale, padding, extrude } = options;
  const fragment = gcd(set.tileW, set.tileH);
  const count = Math.max(1, (set.tiles.length + extra) *
    (ldtk ? set.tileW / fragment * (set.tileH / fragment) : 1));
  const w = (ldtk ? fragment : set.tileW) * scale + padding + 2 * extrude;
  const h = (ldtk ? fragment : set.tileH) * scale + padding + 2 * extrude;
  const limitCols = Math.max(1, Math.floor((MAX_ATLAS_SIDE + padding) / w));
  const limitRows = Math.max(1, Math.floor((MAX_ATLAS_SIDE + padding) / h));
  const preferred = Math.ceil(Math.sqrt(count * h / w));
  const columns = options.columns || Math.min(limitCols, Math.max(Math.ceil(count / limitRows), preferred));
  let width = columns * w - padding, height = Math.ceil(count / columns) * h - padding;
  if (!ldtk && options.square) width = height = Math.max(width, height);
  if (!ldtk && options.pot) { width = nextPow2(width); height = nextPow2(height); }
  return width * height * 4;
}

function mapBytes(doc: PixelDocument, profile: ExportProfile, source: AtlasSource) {
  const { packingOptions: options } = profile;
  const ldtk = profile.target === "ldtk-json";
  const frames = doc.frames[source.frame];
  const variants = new Map<Tileset, Set<string>>();
  let maximum = 0;
  for (const [index, layer] of doc.layers.entries()) {
    if (source.rootLayerId && !layerAncestors(doc.layers, index).some(parent => parent.id === source.rootLayerId)) continue;
    const id = frames.cels[layer.id];
    if (layer.kind === "raster" && id) {
      let w = doc.width * options.scale, h = doc.height * options.scale;
      if (ldtk) {
        const cell = Math.min(64, Math.max(w, h));
        w = Math.ceil(w / cell) * cell;
        h = Math.ceil(h / cell) * cell;
      }
      maximum = Math.max(maximum, w * h * 4);
    }
    if (layer.kind !== "tilemap") continue;
    const set = doc.tilesets?.find(item => item.id === layer.tilesetId);
    if (!set) continue;
    const baked = variants.get(set) ?? new Set<string>();
    variants.set(set, baked);
    const cells = doc.tilemapStore?.get(id);
    if (!cells) continue;
    const { tileW, tileH } = set;
    const columns = Math.ceil(doc.width / tileW), fragment = gcd(tileW, tileH);
    for (const [offset, raw] of cells.entries()) {
      if (!(raw & TILE_INDEX_MASK)) continue;
      const w = Math.min(tileW, doc.width - offset % columns * tileW);
      const h = Math.min(tileH, doc.height - Math.floor(offset / columns) * tileH);
      const clip = (w !== tileW || h !== tileH) && (!ldtk || w % fragment !== 0 || h % fragment !== 0);
      if (clip || ((ldtk || tileW !== tileH) && (raw & TILE_ROT_90))) baked.add([raw, w, h].join("/"));
    }
  }
  for (const [set, baked] of variants) maximum = Math.max(maximum, indexedBytes(set, baked.size, options, ldtk));
  return maximum;
}

/** Largest single output and associated channels, as in sync.rs max_atlas_memory. */
export function maxAtlasMemory(input: PixelDocument) {
  const doc = spriteBaseView(input);
  const profiles = doc.exportProfiles.filter(({ target }) => target !== "png-sequence" && !exportFormat(target).animationTarget);
  if (!profiles.length) {
    return buildAtlasPreview(doc, { layout: "packed", padding: 1, extrude: 0, trim: true, dedup: true,
      pot: false, square: false, scale: 1, layerSplit: "merged" }, { layoutOnly: true }).vramBytes;
  }
  let maximum = 0;
  for (const profile of profiles) {
    const { mapTarget, tileTarget } = exportFormat(profile.target);
    const options = profile.packingOptions;
    const sources = atlasSources(doc, options.layerSplit, doc.activeFrame, false, mapTarget);
    for (const source of sources) {
      const bytes = mapTarget ? mapBytes(doc, profile, source)
        : tileTarget ? buildTilePreview(doc, options, source, undefined, false, true).vramBytes
        : buildAtlasPreview(doc, options, { source, layoutOnly: true }).vramBytes;
      maximum = Math.max(maximum, bytes);
    }
  }
  return maximum;
}
