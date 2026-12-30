import { isTabDirty } from "./workspace";
import type { DocTab, Viewport, WorkspaceState } from "./workspace";

export const SESSION_KEY = "pixelpen.recovery.workspace.v1";
const MAX_SESSION_ZOOM = 256;
const MAX_SESSION_PAN = 1_000_000;
const ORIGIN = { x: 0, y: 0 };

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

function normalizeViewport(view: unknown, dimensions?: { width?: number; height?: number }): Viewport {
  const source = view && typeof view === "object" ? view as Partial<Viewport> : {};
  const zoom = source.zoom;
  if (typeof zoom !== "number" || !Number.isFinite(zoom) || zoom <= 0 || zoom > MAX_SESSION_ZOOM) {
    return { zoom: null, pan: { ...ORIGIN } };
  }

  const pan = source.pan;
  const x = typeof pan?.x === "number" && Number.isFinite(pan.x) ? pan.x : 0;
  const y = typeof pan?.y === "number" && Number.isFinite(pan.y) ? pan.y : 0;
  const maxDimension = Math.max(dimensions?.width ?? 0, dimensions?.height ?? 0);
  // Keep the artwork crossing the canvas center when dimensions are known.
  // Reading a session happens before its document opens, so use a generous
  // fallback there and apply the document-aware bound during restoration.
  const maxPan = maxDimension > 0 ? Math.max(4096, maxDimension * zoom / 2) : MAX_SESSION_PAN;
  return Math.abs(x) <= maxPan && Math.abs(y) <= maxPan
    ? { zoom, pan: { x, y } }
    : { zoom, pan: { ...ORIGIN } };
}

export function readSession(raw: string | null): SessionTab[] {
  if (!raw) return [];
  try {
    const tabs = JSON.parse(raw);
    if (!Array.isArray(tabs)) return [];
    return tabs.flatMap((t) => {
      const view = t?.viewport;
      const valid = typeof t?.id === "string" && typeof t.name === "string"
        && (t.path === null || (typeof t.path === "string" && /\.pxp$/i.test(t.path)))
        && (t.sourcePath === undefined || (typeof t.sourcePath === "string" && /\.pxp$/i.test(t.sourcePath)))
        && Number.isSafeInteger(t.frame) && Number.isSafeInteger(t.layer)
        && view && typeof view === "object";
      return valid ? [{ ...t, viewport: normalizeViewport(view) } as SessionTab] : [];
    });
  } catch { return []; }
}

export function restoreView(tab: DocTab, saved: SessionTab, selection: "session" | "snapshot" = "session"): DocTab {
  // The latest session's layer and frame indices may point to different content in an earlier version.
  const viewport = normalizeViewport(saved.viewport, { width: tab.doc.width, height: tab.doc.height });
  if (selection === "snapshot") return { ...tab, viewport };
  return { ...tab, viewport,
    activeFrame: Math.max(0, Math.min(tab.doc.frames.length - 1, saved.frame)),
    activeLayer: Math.max(0, Math.min(tab.doc.layers.length - 1, saved.layer)) };
}
