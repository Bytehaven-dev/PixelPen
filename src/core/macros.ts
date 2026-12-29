import { asserting, invalid, valid, type ValidationResult } from "./validation";
import type { MacroDef, MacroStep } from "./bridge";
import { toUserMessage } from "./errorMessages";
import type { Result } from "./errors";
import type { Locale } from "./settings";
import { getMaterialMaps, type PixelDocument } from "./types";

export const macroKey = "pixelpen.actions.v1";
export const MACRO_FILE_SUFFIX = ".pxmacro.json";
export const PACK_FILE_SUFFIX = ".pxpack.json";
export const MAX_MACRO_STEPS = 64;
export const MAX_IMPORT_BYTES = 512 * 1024;

export type ActionPack = {
  format: "pixelpen.actions.v1";
  id: string;
  name: string;
  version: string;
  description: string;
  actions: MacroDef[];
};
export type MacroLibrary = { saved: MacroDef[]; packs: (ActionPack & { enabled: boolean })[] };
export type FolderMacroOutcome = {
  path: string;
  relativePath: string;
  status: "success" | "failed" | "notRun";
  original: "saved" | "unchanged" | "unknown";
  error?: string;
};
export type FolderMacroReport = { text: string; entries: FolderMacroOutcome[] };
export type MacroDraftStep = { id: number; definition: MacroStep; enabled: boolean };
export type MacroDraft = { name: string; steps: readonly MacroDraftStep[] };

const defaults: readonly MacroStep[] = [
  { kind: "outline", mode: "selOut", connectivity: 8, inner: false, thickness: 1, color: "#222034" },
  { kind: "cleanup", maxIslandSize: 1 },
  { kind: "autoTrim", margin: 1 },
  { kind: "generateNormals", bevel: 3 },
  { kind: "syncAllProfiles" },
];

function builtInActions(locale: Locale): MacroDef[] {
  const en = locale === "en-US";
  return [
    { name: en ? "Clean up and trim" : "去杂点与裁边", steps: [defaults[1], defaults[2]] },
    { name: en ? "Sticker border" : "贴纸白边", steps: [
      { kind: "outline", mode: "solid", connectivity: 8, inner: false, thickness: 2, color: "#ffffff" },
      defaults[2],
    ] },
    { name: en ? "Sprite outline" : "精灵描边", steps: [defaults[1], defaults[0]] },
    { name: en ? "Normal maps" : "全帧法线", steps: [defaults[3]] },
  ];
}

const templates = { zh: builtInActions("zh-CN"), en: builtInActions("en-US") };

export function createMacroDraft(definition?: MacroDef): MacroDraft {
  const enabled = definition?.steps ?? [];
  const included = new Set(enabled.map((step) => step.kind));
  const steps = [
    ...enabled.map((step) => ({ definition: step, enabled: true })),
    ...defaults.filter((step) => !included.has(step.kind)).map((step) => ({ definition: step, enabled: false })),
  ];
  return { name: definition?.name ?? "", steps: steps.map((step, id) => ({ ...step, id })) };
}

export function macroFromDraft(draft: MacroDraft): MacroDef {
  return { name: draft.name.trim(), steps: draft.steps.filter((step) => step.enabled).map((step) => step.definition) };
}

export function writesFiles(action: MacroDef) {
  return action.steps.some((step) => step.kind === "syncAllProfiles");
}

export function generatesNormals(action: MacroDef) {
  return action.steps.some(step => step.kind === "generateNormals");
}

export type NormalMacroApproval = { source: PixelDocument; signal?: AbortSignal };

/** Macros target the 2D track, even on a 3D project. Disabled tracks still own pixels. */
export function normalMacroReview(doc: PixelDocument, action: MacroDef) {
  const step = action.steps.filter(step => step.kind === "generateNormals").at(-1);
  if (!step) return;
  const count = Object.keys(getMaterialMaps(doc).cels.normal).length;
  if (!count && !doc.material3d) return;
  return { count, missing: doc.frames.length - count, step };
}

/** Only project transforms can cross the preview bridge, even with repeated or interleaved export steps. */
export function previewAction(action: MacroDef): MacroDef {
  return { ...action, steps: action.steps.filter((step) => step.kind !== "syncAllProfiles") };
}

export type MacroPreview = { after: PixelDocument; error?: never } | { error: string; code?: string; after?: never };

/** A native call can't be interrupted. Keep only the latest edit behind it and ignore obsolete replies. */
export function createMacroPreview(render: (doc: PixelDocument, action: MacroDef) => Promise<PixelDocument | Result<PixelDocument>>) {
  let running = false;
  let waiting: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let revision = 0;

  function cancel() {
    revision++;
    clearTimeout(timer);
    waiting = undefined;
  }

  function request(doc: PixelDocument | null, action: MacroDef, publish: (result: MacroPreview) => void) {
    cancel();
    const effects = previewAction(action);
    if (!doc || !effects.steps.length) return;
    const id = revision;
    const start = async () => {
      running = true;
      try {
        const result = await render(doc, effects);
        if (id !== revision) return;
        if (!("ok" in result)) publish({ after: result });
        else if (result.ok) publish({ after: result.value });
        else publish({ error: toUserMessage(result.error), code: result.error.code });
      } catch (error) {
        if (id === revision) publish({ error: toUserMessage(error) });
      } finally {
        running = false;
        const next = waiting;
        waiting = undefined;
        next?.();
      }
    };
    timer = setTimeout(() => {
      if (running) waiting = start;
      else void start();
    }, 80);
  }
  return { request, cancel };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isU32(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

// Rebuild each step using just the fields understood by the native engine.
function readStep(value: unknown): MacroStep | null {
  if (!isObject(value)) return null;
  const { kind, mode, connectivity, inner, thickness, color, maxIslandSize, margin, bevel } = value;
  switch (kind) {
    case "outline":
      return (mode === "selOut" || mode === "solid") && (connectivity === 4 || connectivity === 8)
        && typeof inner === "boolean" && (thickness === 1 || thickness === 2)
        && typeof color === "string" && /^#?(?:[\da-f]{6}|[\da-f]{8})$/i.test(color)
        ? { kind, mode, connectivity, inner, thickness, color } : null;
    case "cleanup": return isU32(maxIslandSize) ? { kind, maxIslandSize } : null;
    case "autoTrim": return isU32(margin) ? { kind, margin } : null;
    case "generateNormals": return isU32(bevel) && bevel >= 1 && bevel <= 16 ? { kind, bevel } : null;
    case "syncAllProfiles": return { kind };
    default: return null;
  }
}

function parseJson(contents: string, locale: Locale): ValidationResult<unknown> {
  try { return valid(JSON.parse(contents.replace(/^\uFEFF/, ""))); }
  catch (cause) { return invalid("INPUT_CORRUPT", "macro.json", "file", {}, undefined, { locale, cause }); }
}

export function tryMacroFileKind(file: Pick<File, "name" | "size">, locale: Locale): ValidationResult<"macro" | "pack"> {
  if (file.size > MAX_IMPORT_BYTES) return invalid("LIMIT_EXCEEDED", "macro.bytes", "size", { limit: MAX_IMPORT_BYTES }, undefined, { locale });
  const name = file.name.toLowerCase();
  if (name.endsWith(MACRO_FILE_SUFFIX)) return valid("macro");
  if (name.endsWith(PACK_FILE_SUFFIX)) return valid("pack");
  return invalid("UNSUPPORTED_FORMAT", "macro.format", "name", {}, undefined, { locale });
}

function validText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
}

function readAction(raw: unknown, locale: Locale, named: boolean, action?: number): ValidationResult<MacroDef> {
  const params: Record<string, number> = action === undefined ? {} : { action };
  if (!isObject(raw) || !validText(raw.name, 100) || (named && !raw.name.trim())) {
    return invalid("INVALID_INPUT", "macro.steps", "name", { ...params, limit: MAX_MACRO_STEPS }, action, { locale });
  }
  if (!Array.isArray(raw.steps) || raw.steps.length > MAX_MACRO_STEPS || (named && !raw.steps.length)) {
    const over = Array.isArray(raw.steps) && raw.steps.length > MAX_MACRO_STEPS;
    return invalid(over ? "LIMIT_EXCEEDED" : "INVALID_INPUT", "macro.steps", "steps",
      { ...params, limit: MAX_MACRO_STEPS }, action, { locale });
  }
  const steps: MacroStep[] = [];
  for (const [i, item] of raw.steps.entries()) {
    const step = readStep(item);
    if (!step) return invalid("INVALID_INPUT", "macro.step", "steps", params, i + 1, { locale });
    steps.push(step);
  }
  return valid({ name: raw.name.trim(), steps });
}

export function tryParseMacroFile(contents: string, locale: Locale = "zh-CN"): ValidationResult<MacroDef> {
  // Older single-file drafts may be unnamed or contain no enabled steps.
  const parsed = parseJson(contents, locale);
  if (!parsed.ok) return parsed;
  const raw = parsed.value;
  return readAction(isObject(raw) && !Object.hasOwn(raw, "name") ? { ...raw, name: "" } : raw, locale, false);
}

function readPack(raw: unknown, locale: Locale): ValidationResult<ActionPack> {
  if (!isObject(raw) || raw.format !== "pixelpen.actions.v1" || typeof raw.id !== "string"
    || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(raw.id)
    || !validText(raw.name, 80) || !raw.name.trim() || !validText(raw.version, 24) || !raw.version.trim()
    || (raw.description !== undefined && !validText(raw.description, 240))
    || !Array.isArray(raw.actions) || !raw.actions.length || raw.actions.length > 32) {
    const over = isObject(raw) && Array.isArray(raw.actions) && raw.actions.length > 32;
    return invalid(over ? "LIMIT_EXCEEDED" : "INVALID_INPUT", "macro.pack", "actions", { limit: 32 }, undefined, { locale });
  }
  const names = new Set<string>();
  const actions: MacroDef[] = [];
  for (const [i, item] of raw.actions.entries()) {
    const result = readAction(item, locale, true, i + 1);
    if (!result.ok) return result;
    const action = result.value;
    if (names.has(action.name)) return invalid("CONFLICT", "macro.duplicate", "name", { action: i + 1 }, i + 1, { locale });
    names.add(action.name);
    actions.push(action);
  }
  return valid<ActionPack>({ format: raw.format, id: raw.id, name: raw.name.trim(), version: raw.version.trim(),
    description: raw.description?.trim() ?? "", actions });
}

export function tryParseActionPack(contents: string, locale: Locale = "zh-CN"): ValidationResult<ActionPack> {
  const parsed = parseJson(contents, locale);
  return parsed.ok ? readPack(parsed.value, locale) : parsed;
}

export const parseMacroFile = asserting(tryParseMacroFile);
export const parseActionPack = asserting(tryParseActionPack);

export function installPack(library: MacroLibrary, pack: ActionPack): MacroLibrary {
  const existing = library.packs.find((item) => item.id === pack.id);
  const next = { ...pack, enabled: existing?.enabled ?? true };
  return { ...library, packs: existing
    ? library.packs.map((item) => item === existing ? next : item)
    : [...library.packs, next] };
}

export function trySaveAction(library: MacroLibrary, action: MacroDef, previous: MacroDef | null, locale: Locale): ValidationResult<MacroLibrary> {
  const result = readAction(action, locale, true);
  if (!result.ok) return result;
  const next = result.value;
  if (library.saved.some((item) => item !== previous && item.name === next.name)) {
    return invalid("CONFLICT", "macro.name", "name", {}, undefined, { locale });
  }
  return valid({ ...library, saved: previous && library.saved.includes(previous)
    ? library.saved.map((item) => item === previous ? next : item)
    : [next, ...library.saved] });
}

export const saveAction = asserting(trySaveAction);

export function readMacroLibrary(text: string | null): MacroLibrary {
  const library: MacroLibrary = { saved: [], packs: [] };
  if (!text) return library;
  const parsed = parseJson(text, "zh-CN");
  if (!parsed.ok || !isObject(parsed.value)) return library;
  const raw = parsed.value;
  if (Array.isArray(raw.saved)) {
    for (const item of raw.saved) {
      const action = readAction(item, "zh-CN", true);
      if (action.ok && !library.saved.some(entry => entry.name === action.value.name)) library.saved.push(action.value);
    }
  }
  if (Array.isArray(raw.packs)) {
    for (const item of raw.packs) {
      const pack = readPack(item, "zh-CN");
      if (pack.ok && !library.packs.some(entry => entry.id === pack.value.id)) {
        library.packs.push({ ...pack.value, enabled: item.enabled === true });
      }
    }
  }
  return library;
}

export function actionGroups(library: MacroLibrary, locale: Locale) {
  const en = locale === "en-US";
  return [
    { key: "saved", name: en ? "My actions" : "我的动作", actions: library.saved },
    { key: "builtins", name: en ? "Action presets" : "动作预设", actions: en ? templates.en : templates.zh },
    ...library.packs.filter((pack) => pack.enabled).map((pack) => ({ key: "pack:" + pack.id, name: pack.name, actions: pack.actions })),
  ];
}
