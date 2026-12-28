import { MAX_FRAMES } from "./types";
import type { ExportProfile, ExportTarget, PackingOptions } from "./types";

export const MAX_GRID_COLUMNS = MAX_FRAMES;

/** Match sync.rs safe_component when profile_location fills in a blank base name. */
export function defaultExportBase(name: string) {
  const base = name.replace(/[\u0000-\u001f\u007f-\u009f\uFFFE\uFFFF<>:"/\\|?*]/gu, "_").replace(/^[ .]+|[ .]+$/g, "");
  if (!base) return "pixelpen";
  const device = base.split(".", 1)[0].trimEnd().toUpperCase();
  return /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/.test(device) ? "_" + base : base;
}

function integerIn(value: number, min: number, max: number) {
  return Number.isInteger(value) && value >= min && value <= max;
}

export function validGridColumns(value: number | undefined, maximum = MAX_GRID_COLUMNS) {
  return value === undefined || integerIn(value, 1, maximum);
}

export function exportFormat(target: ExportTarget) {
  const animationTarget = target === "gif" || target === "apng" || target === "webp";
  const mapTarget = target === "tiled-tmx" || target === "godot-tilemap" || target === "ldtk-json";
  const tileTarget = target === "godot-tileset" || target === "tiled-tsx";
  return { animationTarget, mapTarget, tileTarget };
}

export function framePacking(p: PackingOptions): PackingOptions {
  return {
    ...p, layout: "packed", columns: undefined, padding: 0, extrude: 0,
    trim: false, dedup: false, pot: false, square: false,
  };
}

/** Resolve the editable draft once for live preview, saved profiles and one-off exports. */
export function resolveExportPacking(target: ExportTarget, p: PackingOptions, currentFrame = false) {
  const format = exportFormat(target);
  const frameOnly = format.animationTarget || target === "png-sequence";
  const framePreview = frameOnly || (target === "png-sheet" && currentFrame);
  // Map exporters pack indexed tiles into a grid. TileSet/TSX instead use the authored grid.
  const grid = !frameOnly && !format.tileTarget && (format.mapTarget || p.layout === "grid");
  const showColumns = grid && !framePreview;
  const columnsOk = validGridColumns(p.columns);
  const paddingOk = integerIn(p.padding, 0, 8);
  const extrudeOk = integerIn(p.extrude, 0, 2);
  const issue = showColumns && !columnsOk ? "columns"
    : !integerIn(p.scale, 1, 8) ? "scale"
    : !framePreview && !paddingOk ? "padding"
    : !framePreview && !extrudeOk ? "extrude" : undefined;
  const fields = { ...format, framePreview, showColumns, issue };
  if (issue) return { ...fields, preset: undefined, output: undefined };

  const frame = framePacking(p);
  // A current-frame PNG is a one-off. Keep its valid sheet settings for later sync.
  const preset = frameOnly ? frame : {
    ...p, columns: grid && columnsOk ? p.columns : undefined,
    padding: paddingOk ? p.padding : 0, extrude: extrudeOk ? p.extrude : 0,
  };
  return { ...fields, preset, output: framePreview ? frame : preset };
}

export function cleanExportProfile(draft: ExportProfile, packingOptions: PackingOptions | undefined) {
  if (!packingOptions) return;
  const { engineOptions } = draft;
  const ppuOk = engineOptions.ppu === undefined || (Number.isFinite(engineOptions.ppu) && engineOptions.ppu > 0);
  if (!ppuOk && draft.target === "unity-2d") return;
  return {
    ...draft, packingOptions, name: draft.name.trim(), outputDir: draft.outputDir.trim(), baseName: draft.baseName.trim(),
    engineOptions: ppuOk ? engineOptions : { ...engineOptions, ppu: undefined },
  };
}
