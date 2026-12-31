import type { Tool } from "../../shortcuts";
import { recordDiagnostic } from "../diagnostics";
import { editorErrorMessage } from "../editorErrorMessages";
import { AppError, type Result } from "../errors";
import { projectError } from "../projectErrors";
import type { BrushTintMode } from "../types";
import type { RotationMethod } from "../selection/transform";
import type { BrushShape } from "./brushes";
import type { BayerMode, DitherPattern } from "./dither";
import type { PressureCurve } from "./pressure";

export type Stabilizer = "off" | "low" | "medium" | "high";
export type BrushSettings = {
  width: number; shape: BrushShape; perfect: boolean; cleanup: boolean; stabilizer: Stabilizer;
  hardness: number; opacity: number;
  pattern: DitherPattern; dual: boolean; shadeMode: "auto" | "ramp" | "replace"; shadeStrength: number;
  shadeDirection: "lighten" | "darken"; ramp: string;
  tolerance: number; contiguous: boolean; sampleMerged: boolean; diagonal: boolean; closeGap: number; regionOffset: number;
  shapeMode: "stroke" | "fill" | "strokeAndFill"; polygon: boolean; rotation: RotationMethod; isoLock: boolean;
  pressure: "off" | "size" | "density"; pressureCurve: PressureCurve;
  gradientKind: "linear" | "radial"; gradientDither: BayerMode | "none"; gradientMidpoint: number;
  curveDegree: 2 | 3; sprayRadius: number; sprayDensity: number;
  stampTint: BrushTintMode; stampSpacing: number; stampRandom: boolean;
};

export const initialBrush: BrushSettings = {
  width: 1, shape: "square", perfect: false, cleanup: false, stabilizer: "off",
  hardness: 100, opacity: 100,
  pattern: { kind: "bayer4" }, dual: false, shadeMode: "auto", shadeDirection: "lighten",
  shadeStrength: 12, ramp: "", tolerance: 0, contiguous: true, sampleMerged: false,
  diagonal: false, closeGap: 0, regionOffset: 0,
  shapeMode: "stroke", polygon: false, rotation: "rotsprite", isoLock: false,
  pressure: "off", pressureCurve: "linear", gradientKind: "linear", gradientDither: "bayer4", gradientMidpoint: 50,
  curveDegree: 2, sprayRadius: 4, sprayDensity: 35, stampTint: "original", stampSpacing: 1, stampRandom: false,
};

const roundBrush: BrushSettings = { ...initialBrush, width: 8, shape: "circle" };
export function defaultBrushForTool(tool: Tool): BrushSettings {
  return tool === "brush" ? roundBrush : initialBrush;
}

const freehand = ["pencil", "brush", "eraser", "dither", "shade", "spray", "jumble"] as const;
export type FreehandTool = typeof freehand[number];
export function isFreehand(tool: Tool): tool is FreehandTool {
  return freehand.some((name) => tool === name);
}
const remembered = [...freehand, "stamp", "line", "bezier", "rect", "ellipse", "gradient", "fill", "wand", "lasso", "select"] as const;
export type BrushPreset = { id: string; name: string; english?: string; tool: FreehandTool; brush: BrushSettings };
export type BrushLibrary = {
  tools: Partial<Record<Tool, BrushSettings>>;
  saved: BrushPreset[]; recent: string[]; favorites: string[];
  customDither?: Extract<DitherPattern, { kind: "custom" }>;
};
function builtin(id: string, name: string, english: string, tool: FreehandTool, options: Partial<BrushSettings>): BrushPreset {
  return { id, name, english, tool, brush: { ...defaultBrushForTool(tool), ...options } };
}
export const builtins = [
  builtin("fine", "精细勾线笔", "Fine liner", "pencil", { perfect: true }),
  builtin("outline", "轮廓笔", "Outline", "pencil", { width: 2, stabilizer: "low" }),
  builtin("block", "铺色笔", "Block in", "pencil", { width: 4 }),
  builtin("shadow", "像素阴影笔", "Shadow", "shade", { width: 3, shadeDirection: "darken", shadeStrength: 18 }),
  builtin("dither", "50% 抖动笔", "50% dither", "dither", { width: 5, pattern: { kind: "bayer4" } }),
  builtin("light", "像素高光笔", "Highlight", "shade", { shadeStrength: 22 }),
  builtin("texture", "纹理喷枪", "Texture spray", "spray", { sprayRadius: 4, sprayDensity: 16 }),
];

export function changeToolBrush(library: BrushLibrary, tool: Tool, patch: Partial<BrushSettings>): BrushLibrary {
  const brush = { ...(library.tools[tool] ?? defaultBrushForTool(tool)), ...patch };
  return { ...library, tools: { ...library.tools, [tool]: brush },
    ...(tool === "dither" && brush.pattern.kind === "custom" ? { customDither: brush.pattern } : {}) };
}

/** Accept both the generated comma-separated ramp and hand-entered HEX colors. */
export function parseBrushRamp(text: string) {
  const tokens = text.trim().split(/[\s,]+/).filter(Boolean);
  const invalid = tokens.find(value => !/^#?[a-f\d]{6}([a-f\d]{2})?$/i.test(value));
  const colors = invalid ? [] : tokens.map(value => "#" + value.replace(/^#/, "").toUpperCase());
  return { colors, invalid: invalid ?? (text.trim() && !tokens.length ? text.trim() : null) };
}
export function applyBrushPreset(library: BrushLibrary, preset: BrushPreset): BrushLibrary {
  return { ...changeToolBrush(library, preset.tool, preset.brush),
    recent: [preset.id, ...library.recent.filter((id) => id !== preset.id)].slice(0, 8) };
}
export function removePreset(library: BrushLibrary, id: string): BrushLibrary {
  return { ...library, saved: library.saved.filter((item) => item.id !== id),
    favorites: library.favorites.filter((key) => key !== id), recent: library.recent.filter((key) => key !== id) };
}

const integer = (min: number, max: number) => (n: unknown) =>
  typeof n === "number" && Number.isInteger(n) && n >= min && n <= max;
const choice = (...values: string[]) => (v: unknown) => typeof v === "string" && values.includes(v);
const bool = (v: unknown) => typeof v === "boolean";
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function validPattern(value: unknown) {
  if (!record(value)) return false;
  if (value.kind === "custom") {
    const rows = value.matrix;
    if (!Array.isArray(rows) || ![4, 8].includes(rows.length)) return false;
    for (const row of rows) {
      if (!Array.isArray(row) || row.length !== rows.length) return false;
      for (const cell of row) if (!bool(cell)) return false;
    }
    return true;
  }
  if (choice("bayer2", "bayer4", "bayer8")(value.kind)) {
    return value.coverage === undefined || typeof value.coverage === "number" && value.coverage >= 0 && value.coverage <= 1;
  }
  return choice("checker", "diagonal", "vertical")(value.kind);
}
const validators: Record<keyof BrushSettings, (v: unknown) => boolean> = {
  width: integer(1, 32), shape: choice("square", "circle"), perfect: bool, cleanup: bool,
  hardness: integer(0, 100), opacity: integer(0, 100),
  stabilizer: choice("off", "low", "medium", "high"), pattern: validPattern, dual: bool,
  shadeMode: choice("auto", "ramp", "replace"), shadeDirection: choice("lighten", "darken"),
  shadeStrength: integer(1, 100), ramp: (v) => typeof v === "string" && v.length <= 8192,
  diagonal: bool, closeGap: integer(0, 3), regionOffset: integer(-4, 4),
  tolerance: integer(0, 255), contiguous: bool, sampleMerged: bool, shapeMode: choice("stroke", "fill", "strokeAndFill"),
  polygon: bool, rotation: choice("nearest", "rotsprite"), isoLock: bool,
  pressure: choice("off", "size", "density"), pressureCurve: choice("soft", "linear", "firm"),
  gradientKind: choice("linear", "radial"), gradientDither: choice("none", "bayer2", "bayer4", "bayer8"),
  gradientMidpoint: integer(1, 99), curveDegree: integer(2, 3), sprayRadius: integer(2, 32),
  sprayDensity: integer(5, 100), stampTint: choice("original", "fgTint"), stampSpacing: integer(1, 64), stampRandom: bool,
};

const fieldMessages: Partial<Record<keyof BrushSettings, string>> = {
  width: "brush.size", stampSpacing: "brush.spacingPixels", sprayRadius: "brush.sprayRadius",
  sprayDensity: "brush.sprayDensity", tolerance: "draw.colorTolerance", closeGap: "draw.gap",
  regionOffset: "draw.offset", ramp: "draw.ramp",
};

/** Reuse the preference limits, but never silently substitute defaults for an active stroke or preset. */
export function validateBrushSettings(tool: Tool, brush: BrushSettings): Result<void> {
  for (const key of Object.keys(validators) as (keyof BrushSettings)[]) {
    if (validators[key](brush[key])) continue;
    if (key === "hardness") return { ok: false, error: projectError("INVALID_INPUT",
      "请将笔刷硬度设为 0 到 100 之间的整数。", "Set brush hardness to a whole number from 0 to 100.") };
    if (key === "opacity") return { ok: false, error: tool === "eraser"
      ? projectError("INVALID_INPUT", "请将擦除强度设为 0 到 100 之间的整数。", "Set eraser strength to a whole number from 0 to 100.")
      : projectError("INVALID_INPUT", "请将笔刷不透明度设为 0 到 100 之间的整数。", "Set brush opacity to a whole number from 0 to 100.") };
    if (key === "gradientMidpoint") return { ok: false, error: projectError("INVALID_INPUT",
      "请将渐变中点设为 1% 到 99% 之间的整数。", "Set the gradient midpoint to a whole percentage from 1% to 99%.") };
    if (key === "shadeStrength") return { ok: false, error: projectError("INVALID_INPUT",
      "请将明暗强度设为 1 到 100 之间的整数。", "Set shading strength to a whole number from 1 to 100.") };
    if (key === "curveDegree") return { ok: false, error: projectError("INVALID_INPUT",
      "请选择二次或三次贝塞尔曲线。", "Choose a quadratic or cubic Bézier curve.") };
    if (key === "pattern" && brush.pattern?.kind === "custom") return { ok: false, error: projectError("INVALID_INPUT",
      "请重新设置 4×4 或 8×8 自定义抖动矩阵。", "Set a complete 4×4 or 8×8 custom dither matrix.") };
    const messageKey = key === "pattern" && typeof brush.pattern?.kind === "string" && brush.pattern.kind.startsWith("bayer")
      ? "draw.ditherCoverage" : fieldMessages[key];
    const message = editorErrorMessage(messageKey, "");
    return { ok: false, error: message ? new AppError("INVALID_INPUT", message, { messageKey })
      : projectError("INVALID_INPUT", "笔刷参数无效，请重置当前工具。", "Invalid brush settings. Reset the current tool.") };
  }
  if (tool === "gradient" || tool === "spray" || (tool === "shade" && brush.shadeMode === "ramp")) {
    const { colors, invalid } = parseBrushRamp(brush.ramp);
    if (invalid || colors.length === 1) return { ok: false, error: projectError("INVALID_INPUT",
      "请在自定义色带中填写至少两个 6 或 8 位 HEX 色值，或留空。",
      "Enter at least two 6- or 8-digit hex colors in the custom ramp, or leave it empty.") };
  }
  return { ok: true, value: undefined };
}

function readBrush(tool: Tool, data: Record<string, unknown>): BrushSettings {
  const brush = { ...defaultBrushForTool(tool) };
  for (const [key, valid] of Object.entries(validators)) {
    if (valid(data[key])) Object.assign(brush, { [key]: data[key] });
  }
  return brush;
}

/** Only preferences are local. Document pixels and captured stamps stay in the project. */
export function readBrushLibrary(raw: string | null): BrushLibrary {
  const library: BrushLibrary = { tools: {}, saved: [], recent: [], favorites: [] };
  if (!raw) return library;
  let data: unknown;
  try { data = JSON.parse(raw); } catch (error) { recordDiagnostic("brush.libraryParse", error, null); return library; }
  if (!record(data)) return library;
  if (record(data.tools)) {
    for (const tool of remembered) {
      const entry = data.tools[tool];
      if (record(entry)) library.tools[tool] = readBrush(tool, entry);
    }
  }
  const pattern = library.tools.dither?.pattern;
  if (pattern?.kind === "custom") library.customDither = pattern;
  else if (record(data.customDither) && data.customDither.kind === "custom" && validPattern(data.customDither)) {
    library.customDither = data.customDither as BrushLibrary["customDither"];
  }
  const ids = new Set(builtins.map((preset) => preset.id));
  if (Array.isArray(data.saved)) {
    for (const item of data.saved) {
      if (!record(item) || typeof item.id !== "string" || !item.id || ids.has(item.id) || !record(item.brush)
        || typeof item.name !== "string" || !item.name.trim()) continue;
      const tool = freehand.find((name) => name === item.tool);
      if (!tool) continue;
      ids.add(item.id);
      library.saved.push({ id: item.id, name: item.name.trim().slice(0, 40), tool, brush: readBrush(tool, item.brush) });
    }
  }
  const known = (list: unknown): string[] => Array.isArray(list) ? [...new Set(list.filter((id) => ids.has(id)))] : [];
  library.recent = known(data.recent).slice(0, 8);
  library.favorites = known(data.favorites);
  return library;
}
