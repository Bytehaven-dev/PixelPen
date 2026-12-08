export type DesktopPlatform = "windows" | "macos" | "linux";

export const MENU_COLLAPSE_BREAKPOINT = 1160;
export const INTERACTIVE_DRAG_EXCLUDE_SELECTOR =
  'button, input, select, textarea, a, [role="tab"], [role="menuitem"], [role="menuitemcheckbox"], [data-no-drag]';

type NavigatorLike = {
  platform?: string;
  userAgent?: string;
  userAgentData?: { platform?: string };
};

/** Detects the host desktop OS synchronously from navigator metadata. */
export function detectDesktopPlatform(
  nav: NavigatorLike | undefined = typeof navigator !== "undefined" ? navigator : undefined,
): DesktopPlatform {
  const hint = nav?.userAgentData?.platform ?? nav?.platform ?? "";
  const ua = nav?.userAgent ?? "";
  if (/^mac/i.test(hint) || /macintosh|mac os x/i.test(ua)) return "macos";
  if (/^linux/i.test(hint) || (/linux/i.test(ua) && !/android/i.test(ua))) return "linux";
  return "windows";
}

/** Shows custom Win32/Linux caption buttons only inside desktop Tauri runtime on non-macOS hosts. */
export function shouldShowWindowControls(runtime: boolean, platform: DesktopPlatform): boolean {
  return runtime && platform !== "macos";
}

/** Reserves left titlebar safety space for macOS traffic lights when not in native fullscreen. */
export function shouldReserveTrafficLightSpace(
  runtime: boolean,
  platform: DesktopPlatform,
  fullscreen: boolean,
): boolean {
  return runtime && platform === "macos" && !fullscreen;
}

/** Binds blank-region double-click maximize only on non-macOS desktop platforms. */
export function shouldDoubleClickMaximize(runtime: boolean, platform: DesktopPlatform): boolean {
  return runtime && platform !== "macos";
}

/** Formats native OS window title without dirty dots to avoid resetting macOS trafficLightPosition. */
export function formatWindowTitle(projectName: string | null | undefined, hasActiveDoc: boolean): string {
  const trimmed = projectName?.trim();
  return hasActiveDoc && trimmed ? `${trimmed} — PixelPen` : "PixelPen";
}

/** Collapses the flat top menu bar into a cascading hamburger menu below 1160px. */
export function shouldCollapseMenuBar(width: number): boolean {
  return Number.isFinite(width) && width < MENU_COLLAPSE_BREAKPOINT;
}

/** Checks whether a pointer target belongs to an interactive control excluded from window dragging. */
export function isInteractiveDragTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const node = target as { closest?: (selector: string) => unknown; parentElement?: { closest?: (selector: string) => unknown } | null };
  if (typeof node.closest === "function") {
    return Boolean(node.closest(INTERACTIVE_DRAG_EXCLUDE_SELECTOR));
  }
  if (node.parentElement && typeof node.parentElement.closest === "function") {
    return Boolean(node.parentElement.closest(INTERACTIVE_DRAG_EXCLUDE_SELECTOR));
  }
  return false;
}
