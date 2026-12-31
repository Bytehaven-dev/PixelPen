import { invoke } from "@tauri-apps/api/core";
import type { PlannedOutput } from "../bridge";
import type { PixelDocument, Pixels, Point, SelectionMask, Color } from "../types";
import { stampBrush } from "../drawing/brushes";
import { createBrushPainter } from "../drawing/brushInk";
import type { BrushSettings } from "../drawing/brushPresets";
import { PixelEditor, samePixelBuffer } from "../drawing/pixels";
import { AppError, toAppError, type Result } from "../errors";
import { asRangeError, projectError } from "../projectErrors";
import { MAX_SIDE } from "../types";
import { idAllocator } from "../layers/edit";
import { isLayerEffectivelyVisible, isLayerProtected } from "../layers/tree";
import { tryProjectBudget } from "../projectBudget";
import type { ActiveSelection } from "../selection/mask";
import { countCelReferences } from "../timeline/ops";
import { tryMakeHeightNormal, tryReadMaterial3DCel, selectMaterial3DChannel, trySelectMaterial3DChannel } from "./maps";
import type { Material3DChannel, Material3DMaps, Material3DSettings } from "./types";

export { hasPaintedNormal, tryHasPaintedNormal, materialChannel, spriteBaseView } from "./maps";

// Model edits are saved to GLB, independent of the .pxp pixel history.
const unsavedModels = new WeakSet<object>();
export function trackModelChanges(key: object | undefined, dirty: boolean) {
  if (!key) return;
  if (dirty) unsavedModels.add(key); else unsavedModels.delete(key);
}
export const modelChanged = (key?: object) => !!key && unsavedModels.has(key);

// A changed grid replaces the entire model session, including its UV history.
export function modelGridKey(size: Pick<Material3DMaps, "width" | "height">, grid: Pick<Material3DSettings, "atlas" | "tileSize">) {
  return [size.width, size.height, grid.atlas, grid.tileSize].join("/");
}

export function wouldDiscardUV(key: object | undefined, before: PixelDocument, after: PixelDocument) {
  return !!before.material3d && modelChanged(key) && (!after.material3d ||
    modelGridKey(before, before.material3d) !== modelGridKey(after, after.material3d));
}

export function activateSource(doc: PixelDocument, channel: Material3DChannel) {
  const settings = doc.material3d;
  return settings ? selectMaterial3DChannel(doc, settings, channel) : doc;
}

/** Sprite lighting is computed against a temporary view of the base. Commit only
 * the sprite maps and any layer bias edits, keeping the selected 3D layer intact. */
export function applySpriteLighting(doc: PixelDocument, view: PixelDocument, next: PixelDocument): PixelDocument {
  if (next === view) return doc;
  const layers = next.layers === view.layers ? doc.layers : doc.layers.map((layer, i) => {
    const edited = next.layers[i];
    return edited?.id === layer.id && edited.heightBias !== layer.heightBias
      ? { ...layer, heightBias: edited.heightBias } : layer;
  });
  return { ...next, layers, activeLayer: doc.activeLayer };
}

/** The source applies to every frame. Switching it never writes either track. */
export function setMaterialNormalSource(doc: PixelDocument, source: Material3DSettings["normalSource"]): PixelDocument {
  if (!doc.material3d) return doc;
  const result = trySetMaterialNormalSource(doc, source);
  if (!result.ok) throw asRangeError(result.error);
  return result.value;
}

export function trySetMaterialNormalSource(doc: PixelDocument, source: Material3DSettings["normalSource"]): Result<PixelDocument> {
  const settings = doc.material3d;
  if (!settings || (source !== "height" && source !== "paint")) {
    return { ok: false, error: projectError("INVALID_INPUT", "法线来源无效。", "Invalid normal source.") };
  }
  return { ok: true, value: source === settings.normalSource ? doc : { ...doc, material3d: { ...settings, normalSource: source } } };
}

/** A selection refresh preserves the project-wide normal source. Only a full
 * conversion switches to paint. The caller records the entire edit as one diff. */
export function copyHeightToPaintedNormal(doc: PixelDocument, selection?: ActiveSelection): PixelDocument {
  if (!doc.material3d) return doc;
  const result = tryCopyHeightToPaintedNormal(doc, selection);
  if (!result.ok) throw asRangeError(result.error);
  return result.value;
}

export function tryCopyHeightToPaintedNormal(doc: PixelDocument, selection?: ActiveSelection): Result<PixelDocument> {
  const settings = doc.material3d;
  if (!settings) return { ok: false, error: projectError("INVALID_INPUT", "请先选择 3D 材质工程。", "Select a 3D material project first.") };
  const selected = trySelectMaterial3DChannel(doc, settings, "normal");
  if (!selected.ok) return selected;
  const { layers, activeLayer, activeFrame } = selected.value;
  const layer = layers[activeLayer];
  if (isLayerProtected(layers, activeLayer)) {
    return { ok: false, error: projectError("INVALID_INPUT", "请解锁手绘法线层及其所在组，并关闭 Alpha Lock。",
      "Unlock the painted normal layer and its group, and disable Alpha Lock.") };
  }
  // Layer opacity affects all frames. Changing it here would alter other painted normals.
  if (layer.opacity !== 100) {
    return { ok: false, error: projectError("INVALID_INPUT", "请将手绘法线层的不透明度设为 100% 后再复制。",
      "Set painted normal opacity to 100% before copying.") };
  }
  if (!isLayerEffectivelyVisible(layers, activeLayer)) {
    return { ok: false, error: projectError("INVALID_INPUT", "请先显示手绘法线层及其所在组。", "Show the painted normal layer and its group first.") };
  }
  const read = tryReadMaterial3DCel(doc, layer.id);
  if (!read.ok) return read;
  const previous = read.value;
  const patch = selection === undefined ? undefined : { selection, previous: previous?.pixels };
  const baked = tryMakeHeightNormal(doc, settings, patch);
  if (!baked.ok) return baked;
  const switched = patch ? selected : trySetMaterialNormalSource(selected.value, "paint");
  if (!switched.ok) return switched;
  const pixels = baked.value;
  let next = switched.value;
  // Even an identical linked cel must be detached before the first brush stroke.
  let id = previous?.id;
  if (!id || countCelReferences(doc).get(id) !== 1) {
    id = idAllocator("cel_normal", doc.celStore.keys())();
    const frames = doc.frames.slice(), frame = frames[activeFrame];
    frames[activeFrame] = { ...frame, cels: { ...frame.cels, [layer.id]: id } };
    next = { ...next, frames };
  } else if (previous && samePixelBuffer(previous.pixels, pixels)) {
    return switched;
  }
  next = { ...next, celStore: new Map(doc.celStore).set(id, pixels) };
  const budget = tryProjectBudget(next, { doc });
  return budget.ok ? { ok: true, value: next } : budget;
}

// A projected sample is already a visible texel. Expanding it in the 2D atlas
// could paint an unrelated island. Never interpolate between two UV islands.
export function surfaceStroke(doc: PixelDocument, pixels: Pixels, points: Point[], color: Color,
  alphaLock: boolean, selection?: SelectionMask | null, baseInk?: { tool: "brush" | "eraser"; brush: BrushSettings }) {
  const { width, height } = doc;
  const options = { alphaLock, selection: selection ?? undefined };
  if (!baseInk) return stampBrush(pixels, width, height, points, color, options);
  // Blend each hit against the stroke's original base color, even on a repeated UV.
  const edit = new PixelEditor(pixels, width, height);
  const paint = createBrushPainter(pixels, width, height, baseInk.tool, { ...baseInk.brush, width: 1 }, color, options);
  paint(edit, 1, points);
  return edit.finish();
}

export type MaterialTarget = "godot" | "unity" | "png";
export const outputKinds = ["base", "normal", "orm", "emission"] as const;

export function materialNameIssue(name: string, target: MaterialTarget) {
  const device = name.split(".", 1)[0].trimEnd().toUpperCase();
  if (!name.trim() || name.length > 255 || /[\u0000-\u001f\u007f-\u009f\ufffe\uffff<>:"/\\|?*]|[ .]$/u.test(name)
      || /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/.test(device)
      || (target !== "png" && name.startsWith("."))) {
    return projectError("INVALID_INPUT", "请使用有效的材质文件名，去掉路径、保留名称和结尾的句点。",
      "Use a valid material file name without a path, reserved name or trailing period.");
  }
}

export function materialPacket(maps: Material3DMaps, directory: string, name: string, target: MaterialTarget,
  atlas: boolean, approved?: PlannedOutput[]) {
  const result = tryMaterialPacket(maps, directory, name, target, atlas, approved);
  if (!result.ok) throw result.error;
  return result.value;
}

export function tryMaterialPacket(maps: Material3DMaps, directory: string, name: string, target: MaterialTarget,
  atlas: boolean, approved?: PlannedOutput[]): Result<ArrayBuffer> {
  const { width, height } = maps;
  if (width > MAX_SIDE || height > MAX_SIDE) return { ok: false, error: projectError("LIMIT_EXCEEDED",
    "材质宽高最多为 1024 像素。", "Material dimensions cannot exceed 1024 px.") };
  const size = width * height * 4;
  if (![width, height].every(side => Number.isInteger(side) && side > 0) || outputKinds.some(key => maps[key]?.length !== size)) {
    return { ok: false, error: projectError("INTERNAL", "材质贴图尺寸不一致。", "Material map dimensions do not match.") };
  }
  const header = new TextEncoder().encode(JSON.stringify({ width, height, directory, name, atlas, target, approved }));
  if (header.byteLength > 128 * 1024) return { ok: false, error: projectError("LIMIT_EXCEEDED",
    "材质输出信息过长，请缩短输出路径和名称。", "Material output details are too long. Shorten the path and file name.") };
  const packet = new Uint8Array(4 + header.byteLength + size * 4);
  new DataView(packet.buffer).setUint32(0, header.byteLength, true);
  packet.set(header, 4);
  outputKinds.forEach((key, i) => {
    packet.set(maps[key], 4 + header.byteLength + size * i);
  });
  return { ok: true, value: packet.buffer };
}

export function materialOutput(maps: Material3DMaps, directory: string, name: string, target: MaterialTarget,
  atlas: boolean, approved?: PlannedOutput[]) {
  return invoke<PlannedOutput[]>("material_3d_package", materialPacket(maps, directory, name, target, atlas, approved));
}

export async function tryMaterialOutput(maps: Material3DMaps, directory: string, name: string, target: MaterialTarget,
  atlas: boolean, approved?: PlannedOutput[]): Promise<Result<PlannedOutput[]>> {
  const issue = materialNameIssue(name, target);
  if (issue) return { ok: false, error: issue };
  if (!/^(?:[a-z]:[\\/]|\/|\\\\)/i.test(directory)) return { ok: false, error: projectError("INVALID_INPUT",
    "请选择完整的材质输出目录。", "Select an absolute material output directory.") };
  const packet = tryMaterialPacket(maps, directory, name, target, atlas, approved);
  if (!packet.ok) return packet;
  let files: PlannedOutput[];
  try {
    files = await invoke<PlannedOutput[]>("material_3d_package", packet.value);
  } catch (cause) {
    return { ok: false, error: toAppError(cause, "EXPORT_FAILED") };
  }
  if (!Array.isArray(files) || !files.length || files.some(file => !file?.path)) {
    return { ok: false, error: new AppError("INVALID_RESPONSE", "Missing material output paths.") };
  }
  return { ok: true, value: files };
}
