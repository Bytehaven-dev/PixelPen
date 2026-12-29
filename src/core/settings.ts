import { pathKey } from "./projectAssets";
import { MAX_DEFAULT_FPS } from "./timeline/playback";
import { MAX_SIDE } from "./types";
import { AppError, toAppError, type Result } from "./errors";

export type Locale = "zh-CN" | "en-US";
export type RecentFile = { path: string; openedAtMs: number; pinned?: boolean };
export type DefaultCanvas = { width: number; height: number; fps: number };
export type ThemeChecker = "light" | "dark" | "slate";
export type ThemeMode = "dark" | "light" | "system";
export type ControlBarPosition = "top" | "bottom" | "left" | "right";
export type RightClickAction = "bg" | "eraser" | "picker";

export type Settings = {
  locale: Locale;
  /** Most recent first. */
  recentFiles: RecentFile[];
  /** Last active drawing tool. Kept as a string so settings remain independent from the tool registry. */
  lastTool: string;
  /** Whole seconds. Zero disables scheduled recovery snapshots. */
  recoveryIntervalSec: number;
  customKeymap: Record<string, string>;
  defaultCanvas: DefaultCanvas;
  themeChecker: ThemeChecker;
  themeMode: ThemeMode;
  controlBarPosition: ControlBarPosition;
  rightClickAction: RightClickAction;
  fastStartup: boolean;
  autoCheckUpdates: boolean;
  onboardingCompleted: boolean;
};

export const MAX_RECENT_FILES = 15;

export function defaultSettings(): Settings {
  return {
    locale: "zh-CN",
    recentFiles: [],
    lastTool: "pencil",
    recoveryIntervalSec: 30,
    customKeymap: {},
    defaultCanvas: { width: 32, height: 32, fps: 8 },
    themeChecker: "slate",
    themeMode: "dark",
    controlBarPosition: "bottom",
    rightClickAction: "bg",
    fastStartup: true,
    autoCheckUpdates: true,
    onboardingCompleted: false,
  };
}

/** Legacy synchronous validation for callers that expect a Settings object. */
export function startupSettings(value: unknown): Settings {
  const result = tryStartupSettings(value);
  if (!result.ok) throw result.error;
  return result.value;
}

/** Apply defaults only to missing fields. Bad values must not turn into writable defaults. */
export function tryStartupSettings(value: unknown): Result<Settings> {
  const record = (item: unknown) => !!item && typeof item === "object" && !Array.isArray(item);
  const unsigned = (item: number) => Number.isInteger(item) && item >= 0 && item <= 0xffff_ffff;
  const prefs = value as Partial<Settings>;
  if (!record(value) || (prefs.defaultCanvas !== undefined && !record(prefs.defaultCanvas))) {
    return { ok: false, error: new AppError("INVALID_INPUT", "Invalid settings") };
  }
  const defaults = defaultSettings();
  const settings = { ...defaults, ...prefs, defaultCanvas: { ...defaults.defaultCanvas, ...prefs.defaultCanvas } };
  const { width, height, fps } = settings.defaultCanvas;
  if (!unsigned(width) || !width || width > MAX_SIDE || !unsigned(height) || !height || height > MAX_SIDE
    || !unsigned(fps) || !fps || !unsigned(settings.recoveryIntervalSec)
    || !["zh-CN", "en-US"].includes(settings.locale) || !["light", "dark", "system"].includes(settings.themeMode)
    || !["light", "dark", "slate"].includes(settings.themeChecker)
    || settings.controlBarPosition !== resolveControlBarPosition(settings.controlBarPosition)
    || settings.rightClickAction !== resolveRightClickAction(settings.rightClickAction)
    || typeof settings.lastTool !== "string" || typeof settings.fastStartup !== "boolean"
    || typeof settings.autoCheckUpdates !== "boolean" || typeof settings.onboardingCompleted !== "boolean"
    || !record(settings.customKeymap) || Object.values(settings.customKeymap).some(v => typeof v !== "string")
    || !Array.isArray(settings.recentFiles) || settings.recentFiles.some(file => !file || typeof file.path !== "string"
      || !Number.isSafeInteger(file.openedAtMs) || file.openedAtMs < 0 || (file.pinned !== undefined && typeof file.pinned !== "boolean"))) {
    return { ok: false, error: new AppError("INVALID_INPUT", "Invalid settings") };
  }
  // Older releases accepted frame rates beyond the minimum frame duration.
  // Migrate the in-memory copy without writing a settings file on startup.
  settings.defaultCanvas.fps = Math.min(fps, MAX_DEFAULT_FPS);
  return { ok: true, value: settings };
}

/** Resolve user appearance preference ("dark" | "light" | "system") to concrete theme. */
export function resolveThemeMode(mode: ThemeMode | undefined, systemPrefersLight: boolean): "dark" | "light" {
  if (mode === "light") return "light";
  if (mode === "system") return systemPrefersLight ? "light" : "dark";
  return "dark";
}

/** Validate and normalize floating control bar dock edge ("top" | "bottom" | "left" | "right"). */
export function resolveControlBarPosition(position: unknown): ControlBarPosition {
  if (position === "top" || position === "bottom" || position === "left" || position === "right") {
    return position;
  }
  return "bottom";
}

/** Validate and normalize right-click canvas action ("bg" | "eraser" | "picker"). */
export function resolveRightClickAction(action: unknown): RightClickAction {
  if (action === "bg" || action === "eraser" || action === "picker") {
    return action;
  }
  return "bg";
}

export function normalizeRecentFiles(files: RecentFile[]): RecentFile[] {
  const unique = new Map<string, RecentFile>();
  for (const file of files) {
    if (!file.path) continue;
    const key = pathKey(file.path);
    const prior = unique.get(key);
    const latest = prior && prior.openedAtMs >= file.openedAtMs ? prior : file;
    unique.set(key, prior?.pinned || file.pinned ? { ...latest, pinned: true } : latest);
  }
  return [...unique.values()].sort((a, b) =>
    Number(!!b.pinned) - Number(!!a.pinned) || b.openedAtMs - a.openedAtMs).slice(0, MAX_RECENT_FILES);
}

export type RecentEdit =
  | { path: string; openedAtMs: number; relocatedFrom?: string }
  | { path: string; action: "remove" | { pinned: boolean } };

export function changeRecentFile(settings: Settings, path: string, action: "pin" | "remove" | { pinned: boolean } | { relocatedTo: string }): Settings {
  const key = pathKey(path);
  const files = settings.recentFiles.flatMap(file => {
    if (pathKey(file.path) !== key) return [file];
    if (action === "remove") return [];
    if (typeof action === "object" && "pinned" in action) return [{ ...file, pinned: action.pinned }];
    return [action === "pin" ? { ...file, pinned: !file.pinned } : { ...file, path: action.relocatedTo }];
  });
  return { ...settings, recentFiles: normalizeRecentFiles(files) };
}

export function addRecentFile(settings: Settings, path: string, openedAtMs = Date.now()): Settings {
  if (!path) return settings;
  return { ...settings, recentFiles: normalizeRecentFiles([{ path, openedAtMs }, ...settings.recentFiles]) };
}

export function applyRecentEdit(settings: Settings, edit: RecentEdit): Settings {
  if ("action" in edit) return changeRecentFile(settings, edit.path, edit.action);
  const next = edit.relocatedFrom ? changeRecentFile(settings, edit.relocatedFrom, { relocatedTo: edit.path }) : settings;
  return addRecentFile(next, edit.path, edit.openedAtMs);
}

function changedFields<T extends object>(before: T, next: T, stored: T): T {
  if (before === next) return stored;
  const result = { ...stored };
  for (const key of Object.keys(before) as (keyof T)[]) {
    if (!Object.hasOwn(next, key)) delete result[key];
  }
  for (const key of Object.keys(next) as (keyof T)[]) {
    if (before[key] !== next[key]) result[key] = next[key];
  }
  return result;
}

function mergeRecentFiles(before: RecentFile[], next: RecentFile[], stored: RecentFile[]) {
  if (before === next) return stored;
  const byPath = (files: RecentFile[]) => new Map(files.map(file => [pathKey(file.path), file]));
  const previous = byPath(before), updated = byPath(next), result = byPath(normalizeRecentFiles(stored));
  const oldest = next.length === MAX_RECENT_FILES ? next.at(-1) : undefined;
  for (const [key, file] of previous) {
    if (updated.has(key)) continue;
    // Entries evicted by the local limit may still fit after a remote removal.
    if (oldest && !file.pinned && (oldest.pinned || file.openedAtMs <= oldest.openedAtMs)) continue;
    result.delete(key);
  }
  for (const [key, file] of updated) {
    const old = previous.get(key), current = result.get(key);
    const opened = !old || file.openedAtMs !== old.openedAtMs;
    const pinChanged = !!file.pinned !== !!old?.pinned;
    if (!opened && !pinChanged) continue;
    const latest = current && (!opened || current.openedAtMs > file.openedAtMs) ? current : file;
    result.set(key, { ...latest, pinned: pinChanged ? !!file.pinned : !!current?.pinned });
  }
  return normalizeRecentFiles([...result.values()]);
}

/** Apply only this window's edits to the latest saved preferences. */
export function mergeSettings(before: Settings, next: Settings, stored: Settings, recentEdits: readonly RecentEdit[] = []): Settings {
  if (before === stored) return next;
  return {
    ...changedFields(before, next, stored),
    defaultCanvas: changedFields(before.defaultCanvas, next.defaultCanvas, stored.defaultCanvas),
    customKeymap: changedFields(before.customKeymap, next.customKeymap, stored.customKeymap),
    // At capacity an open and a relocation can produce identical local lists.
    // Apply the actual operations to the latest list before enforcing its limit.
    recentFiles: recentEdits.length
      ? recentEdits.reduce(applyRecentEdit, stored).recentFiles
      : mergeRecentFiles(before.recentFiles, next.recentFiles, stored.recentFiles),
  };
}

type SavedSettings = { local: Settings; stored: Settings };
type WriteSettings = (settings: Settings, expected: Settings) => Promise<Settings | null>;

/** Preserve the original Promise<SavedSettings> contract for external callers. */
export async function saveSettingsChanges(
  saved: SavedSettings, next: Settings, write: WriteSettings, merge = mergeSettings,
) {
  const result = await trySaveSettingsChanges(saved, next, write, merge);
  if (!result.ok) throw result.error;
  return result.value;
}

/** Keep the local baseline separate from the disk snapshot so later edits don't undo a merge. */
export async function trySaveSettingsChanges(
  saved: SavedSettings, next: Settings, write: WriteSettings,
  merge: (before: Settings, next: Settings, stored: Settings) => Settings | Result<Settings> = mergeSettings,
): Promise<Result<SavedSettings>> {
  let expected = saved.stored;
  for (let attempt = 0; attempt < 8; attempt++) {
    const merged = merge(saved.local, next, expected);
    if (!("defaultCanvas" in merged) && !merged.ok) return merged;
    const stored = "defaultCanvas" in merged ? merged : merged.value;
    let conflict: Settings | null;
    try {
      conflict = await write(stored, expected);
    } catch (error) {
      return { ok: false, error: toAppError(error, "IO") };
    }
    // Only null acknowledges a write. Keep the raw conflict as the next CAS
    // token, but never try to merge or overwrite malformed stored preferences.
    if (conflict === null) return { ok: true, value: { local: next, stored } };
    const valid = tryStartupSettings(conflict);
    if (!valid.ok) return valid;
    expected = conflict;
  }
  return { ok: false, error: new AppError("CONFLICT",
    next.locale === "en-US" ? "Settings changed in another window. Please retry." : "其他窗口正在修改设置，请重试。",
    { retryable: true }) };
}
