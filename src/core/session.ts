import { isTabDirty } from "./workspace";
import type { DocTab, Viewport, WorkspaceState } from "./workspace";

export const SESSION_KEY = "pixelpen.recovery.workspace.v1";

export type SessionTab = {
  id: string;
  name: string;
  path: string | null;
  frame: number;
  layer: number;
  viewport: Viewport;
  active: boolean;
};

/** Store navigation only. Never persist pixels or trust a path as the save target of recovered work. */
export function sessionTab(item: DocTab, active: boolean): SessionTab {
  return { id: item.id, name: item.doc.name, path: item.path, frame: item.activeFrame,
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
        && Number.isSafeInteger(t.frame) && Number.isSafeInteger(t.layer)
        && Number.isFinite(view?.pan?.x) && Number.isFinite(view.pan.y)
        && (view.zoom === null || (Number.isFinite(view.zoom) && view.zoom > 0 && view.zoom <= 256));
    });
  } catch { return []; }
}

export function restoreView(tab: DocTab, saved: SessionTab): DocTab {
  return { ...tab, viewport: saved.viewport,
    activeFrame: Math.max(0, Math.min(tab.doc.frames.length - 1, saved.frame)),
    activeLayer: Math.max(0, Math.min(tab.doc.layers.length - 1, saved.layer)) };
}
