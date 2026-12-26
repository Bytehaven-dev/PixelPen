export type Locale = "zh-CN" | "en-US";
export type RecentFile = { path: string; openedAtMs: number };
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

export function addRecentFile(settings: Settings, path: string, openedAtMs = Date.now()): Settings {
  if (!path) return settings;
  const recentFiles = [{ path, openedAtMs }, ...settings.recentFiles.filter((file) => file.path !== path)];
  return { ...settings, recentFiles: recentFiles.slice(0, MAX_RECENT_FILES) };
}
