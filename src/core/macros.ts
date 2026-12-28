import type { MacroDef, MacroStep } from "./bridge";
import type { Locale } from "./settings";
import type { PixelDocument } from "./types";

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

/** Only project transforms can cross the preview bridge, even with repeated or interleaved export steps. */
export function previewAction(action: MacroDef): MacroDef {
  return { ...action, steps: action.steps.filter((step) => step.kind !== "syncAllProfiles") };
}

export type MacroPreview = { after: PixelDocument; error?: never } | { error: string; after?: never };

/** A native call can't be interrupted. Keep only the latest edit behind it and ignore obsolete replies. */
export function createMacroPreview(render: (doc: PixelDocument, action: MacroDef) => Promise<PixelDocument>) {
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
        const after = await render(doc, effects);
        if (id === revision) publish({ after });
      } catch (error) {
        if (id === revision) publish({ error: error instanceof Error ? error.message : String(error) });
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

function parseJson(contents: string, locale: Locale): unknown {
  try { return JSON.parse(contents.replace(/^\uFEFF/, "")); }
  catch { throw new Error(locale === "en-US" ? "Invalid JSON file." : "文件的 JSON 格式无效。"); }
}

function validText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
}

function readAction(raw: unknown, locale: Locale, named: boolean): MacroDef {
  const en = locale === "en-US";
  if (!isObject(raw) || !validText(raw.name, 100) || !Array.isArray(raw.steps) || raw.steps.length > MAX_MACRO_STEPS
    || (named && (!raw.name.trim() || !raw.steps.length))) {
    throw new Error(en ? "Check the action name and steps (up to 64)." : "请检查动作名称和步骤，最多支持 64 步。");
  }
  const steps = raw.steps.map((item, index) => {
    const step = readStep(item);
    if (!step) throw new Error(en ? "Invalid step " + (index + 1) + "." : "动作第 " + (index + 1) + " 步无效。");
    return step;
  });
  return { name: raw.name.trim(), steps };
}

export function parseMacroFile(contents: string, locale: Locale = "zh-CN"): MacroDef {
  // Older single-file drafts may be unnamed or contain no enabled steps.
  const raw = parseJson(contents, locale);
  return readAction(isObject(raw) && !Object.hasOwn(raw, "name") ? { ...raw, name: "" } : raw, locale, false);
}

function readPack(raw: unknown, locale: Locale): ActionPack {
  const en = locale === "en-US";
  if (!isObject(raw) || raw.format !== "pixelpen.actions.v1" || typeof raw.id !== "string"
    || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(raw.id)
    || !validText(raw.name, 80) || !raw.name.trim() || !validText(raw.version, 24) || !raw.version.trim()
    || (raw.description !== undefined && !validText(raw.description, 240))
    || !Array.isArray(raw.actions) || !raw.actions.length || raw.actions.length > 32) {
    throw new Error(en ? "Invalid action pack. Expected pixelpen.actions.v1 with 1–32 actions." : "动作包格式无效，需要 pixelpen.actions.v1 和 1 至 32 个动作。");
  }
  const names = new Set<string>();
  const actions = raw.actions.map((item, index) => {
    try {
      const action = readAction(item, locale, true);
      if (names.has(action.name)) throw new Error(en ? "Duplicate action name." : "动作名称重复。");
      names.add(action.name);
      return action;
    } catch (error) {
      throw new Error((en ? "Action " + (index + 1) : "第 " + (index + 1) + " 个动作") + " · " + (error as Error).message);
    }
  });
  return { format: raw.format, id: raw.id, name: raw.name.trim(), version: raw.version.trim(),
    description: raw.description?.trim() ?? "", actions };
}

export function parseActionPack(contents: string, locale: Locale = "zh-CN") {
  return readPack(parseJson(contents, locale), locale);
}

export function installPack(library: MacroLibrary, pack: ActionPack): MacroLibrary {
  const existing = library.packs.find((item) => item.id === pack.id);
  const next = { ...pack, enabled: existing?.enabled ?? true };
  return { ...library, packs: existing
    ? library.packs.map((item) => item === existing ? next : item)
    : [...library.packs, next] };
}

export function saveAction(library: MacroLibrary, action: MacroDef, previous: MacroDef | null, locale: Locale): MacroLibrary {
  const next = readAction(action, locale, true);
  if (library.saved.some((item) => item !== previous && item.name === next.name)) {
    throw new Error(locale === "en-US" ? "Choose a different name." : "本机已有同名动作，请换个名称。");
  }
  return { ...library, saved: previous && library.saved.includes(previous)
    ? library.saved.map((item) => item === previous ? next : item)
    : [next, ...library.saved] };
}

export function readMacroLibrary(text: string | null): MacroLibrary {
  const library: MacroLibrary = { saved: [], packs: [] };
  if (!text) return library;
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return library; }
  if (!isObject(raw)) return library;
  if (Array.isArray(raw.saved)) {
    for (const item of raw.saved) {
      try {
        const action = readAction(item, "zh-CN", true);
        if (!library.saved.some((entry) => entry.name === action.name)) library.saved.push(action);
      } catch { /* Keep other valid actions available. */ }
    }
  }
  if (Array.isArray(raw.packs)) {
    for (const item of raw.packs) {
      try {
        const pack = readPack(item, "zh-CN");
        if (!library.packs.some((entry) => entry.id === pack.id)) library.packs.push({ ...pack, enabled: item.enabled === true });
      } catch { /* A broken pack cannot register commands. */ }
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
