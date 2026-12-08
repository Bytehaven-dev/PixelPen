export type Locale = "zh-CN" | "en-US";
export type RecentFile = { path: string; openedAtMs: number };
export type DefaultCanvas = { width: number; height: number; fps: number };
export type ThemeChecker = "light" | "dark" | "slate";

export type Settings = {
  locale: Locale;
  /** Most recent first. */
  recentFiles: RecentFile[];
  /** Whole seconds. Zero disables scheduled recovery snapshots. */
  recoveryIntervalSec: number;
  customKeymap: Record<string, string>;
  defaultCanvas: DefaultCanvas;
  themeChecker: ThemeChecker;
  autoCheckUpdates: boolean;
};

export const MAX_RECENT_FILES = 15;

export function defaultSettings(): Settings {
  return {
    locale: "zh-CN",
    recentFiles: [],
    recoveryIntervalSec: 30,
    customKeymap: {},
    defaultCanvas: { width: 32, height: 32, fps: 8 },
    themeChecker: "slate",
    autoCheckUpdates: true,
  };
}

export function addRecentFile(settings: Settings, path: string, openedAtMs = Date.now()): Settings {
  if (!path) return settings;
  const recentFiles = [{ path, openedAtMs }, ...settings.recentFiles.filter((file) => file.path !== path)];
  return { ...settings, recentFiles: recentFiles.slice(0, MAX_RECENT_FILES) };
}
