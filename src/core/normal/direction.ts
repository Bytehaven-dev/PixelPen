import { getMaterialMaps, withMaterialMaps } from "../types";
import type { ExportTarget, PixelDocument } from "../types";

/** The whole track has one encoding, even while disabled or empty. */
export function projectNormalInvertY(doc: Pick<PixelDocument, "materialMaps">): boolean {
  return doc.materialMaps?.normalInvertY === true;
}

/** Reinterpret existing bytes, including old projects authored with the DirectX toggle. */
export function setNormalInvertY(doc: PixelDocument, invertY: boolean): PixelDocument {
  if (projectNormalInvertY(doc) === invertY) return doc;
  const maps = { ...getMaterialMaps(doc) };
  if (invertY) maps.normalInvertY = true;
  else delete maps.normalInvertY;
  return withMaterialMaps(doc, maps);
}

/** Godot and Unity use +Y, Unreal uses -Y. Generic images retain their source encoding. */
export function outputNormalInvertY(target: ExportTarget, source: boolean): boolean {
  switch (target) {
    case "godot-spriteframes":
    case "godot-tileset":
    case "unity-2d": return false;
    case "unreal-paper2d": return true;
    default: return source;
  }
}
