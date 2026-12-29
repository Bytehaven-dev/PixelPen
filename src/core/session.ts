import { isTabDirty } from "./workspace";
import type { DocTab, Viewport, WorkspaceState } from "./workspace";

export const SESSION_KEY = "pixelpen.recovery.workspace.v1";

/** Settings store unsigned seconds, but a browser timer accepts only signed 32-bit milliseconds. */
export function scheduleRecovery(seconds: number, tick: () => void) {
  if (!seconds) return;
  const interval = seconds * 1000;
  const maxDelay = 2_147_483_647;
  if (interval <= maxDelay) {
    const timer = window.setInterval(tick, interval);
    return () => window.clearInterval(timer);
  }

  let due = performance.now() + interval;
  let timer = window.setTimeout(wake, maxDelay);
  function wake() {
    const now = performance.now();
    const elapsed = now >= due;
    // A suspended window should perform one snapshot on waking, never a backlog.
    if (elapsed) due = now + interval;
    timer = window.setTimeout(wake, Math.min(maxDelay, Math.ceil(due - now)));
    if (elapsed) tick();
  }
  return () => window.clearTimeout(timer);
}

export type SessionTab = {
  id: string;
  name: string;
  path: string | null;
  /** Display and asset provenance only. Never used to open or write a project. */
  sourcePath?: string;
  frame: number;
  layer: number;
  viewport: Viewport;
  active: boolean;
};

/** Store navigation only. Never persist pixels or trust a path as the save target of recovered work. */
export function sessionTab(item: DocTab, active: boolean): SessionTab {
  return { id: item.recovery?.archive?.docId ?? item.id, name: item.doc.name, path: item.path,
    ...(item.recovery?.sourcePath && { sourcePath: item.recovery.sourcePath }), frame: item.activeFrame,
    layer: item.activeLayer, viewport: item.viewport, active };
}

export function sessionTabs(state: WorkspaceState): SessionTab[] {
  return state.tabs.filter(item => item.path || isTabDirty(item))
    .map(item => sessionTab(item, item.id === state.activeTabId));
}

export function readSession(raw: string | null): SessionTab[] {
  if (!raw) return [];
  try {
    const tabs = JSON.parse(raw);
    if (!Array.isArray(tabs)) return [];
    return tabs.filter((t) => {
      const view = t?.viewport;
      return typeof t?.id === "string" && typeof t.name === "string"
        && (t.path === null || (typeof t.path === "string" && /\.pxp$/i.test(t.path)))
        && (t.sourcePath === undefined || (typeof t.sourcePath === "string" && /\.pxp$/i.test(t.sourcePath)))
        && Number.isSafeInteger(t.frame) && Number.isSafeInteger(t.layer)
        && Number.isFinite(view?.pan?.x) && Number.isFinite(view.pan.y)
        && (view.zoom === null || (Number.isFinite(view.zoom) && view.zoom > 0 && view.zoom <= 256));
    });
  } catch { return []; }
}

export function restoreView(tab: DocTab, saved: SessionTab, selection: "session" | "snapshot" = "session"): DocTab {
  // The latest session's layer and frame indices may point to different content in an earlier version.
  if (selection === "snapshot") return { ...tab, viewport: saved.viewport };
  return { ...tab, viewport: saved.viewport,
    activeFrame: Math.max(0, Math.min(tab.doc.frames.length - 1, saved.frame)),
    activeLayer: Math.max(0, Math.min(tab.doc.layers.length - 1, saved.layer)) };
}
