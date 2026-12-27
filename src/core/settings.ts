import { pathKey } from "./projectAssets";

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

export function changeRecentFile(settings: Settings, path: string, action: "pin" | "remove" | { relocatedTo: string }): Settings {
  const key = pathKey(path);
  const files = settings.recentFiles.flatMap(file => {
    if (pathKey(file.path) !== key) return [file];
    if (action === "remove") return [];
    return [action === "pin" ? { ...file, pinned: !file.pinned } : { ...file, path: action.relocatedTo }];
  });
  return { ...settings, recentFiles: normalizeRecentFiles(files) };
}

export function addRecentFile(settings: Settings, path: string, openedAtMs = Date.now()): Settings {
  if (!path) return settings;
  return { ...settings, recentFiles: normalizeRecentFiles([{ path, openedAtMs }, ...settings.recentFiles]) };
}
