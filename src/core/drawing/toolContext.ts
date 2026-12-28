import type { Tool } from "../../shortcuts";
import type { RightClickAction } from "../settings";
import type { TilemapPaletteView } from "../tiles/palette";
import { isFreehand } from "./brushPresets";
import type { BrushSettings } from "./brushPresets";

export function hasBrush(tool: Tool) {
  return isFreehand(tool) || tool === "line" || tool === "bezier" || tool === "rect" || tool === "ellipse"
    || tool === "gradient" || tool === "stamp";
}

export function isSolidShape(tool: Tool, brush: BrushSettings) {
  return (tool === "rect" || tool === "ellipse") && brush.shapeMode === "fill";
}

export type ToolContext = {
  tiles: TilemapPaletteView | null;
  size: "width" | "sprayRadius" | null;
  right: RightClickAction;
};

/** Resolve what a canvas gesture will edit before offering controls or keyboard commands. */
export function toolContext(tool: Tool, brush: BrushSettings, floating: boolean,
  map: TilemapPaletteView | null, preference: RightClickAction): ToolContext {
  // Selection, metadata and navigation have their own gestures. Pixel mode samples colors normally.
  const brushTool = hasBrush(tool);
  const tiles = !floating && map && (brushTool || tool === "fill" || tool === "text"
    || (tool === "picker" && map.mode !== "pixel")) ? map : null;
  let size: ToolContext["size"] = null;
  if (!floating && !tiles && brushTool && tool !== "gradient" && tool !== "stamp" && !isSolidShape(tool, brush)) {
    size = tool === "spray" || tool === "jumble" ? "sprayRadius" : "width";
  }
  // Quick pick takes precedence. Tile stamps erase cells, in-place pixels use the background.
  const erase = tiles ? tiles.mode !== "pixel" && tool !== "picker" : preference === "eraser" && brushTool;
  const right = preference === "picker" && tool !== "picker" ? "picker" : erase || tool === "eraser" ? "eraser" : "bg";
  return { tiles, size, right };
}
