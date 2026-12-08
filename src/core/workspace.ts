import { createHistorySnapshotSlots, HistoryStack, setHistorySnapshot } from "./history";
import type { HistorySnapshot, HistorySnapshotSlot, HistorySnapshotSlots } from "./history";
import type { DocId, PixelDocument, Point, SelectionMask } from "./types";

export type Viewport = { zoom: number | null; pan: Point };
export type SplitView = { enabled: boolean; ratio: number; viewport: Viewport; valueCheck: boolean; lightingPreview: boolean };
export type DocTab = {
  id: DocId;
  doc: PixelDocument;
  history: HistoryStack;
  historySnapshots: HistorySnapshotSlots;
  path: string | null;
  selection: SelectionMask;
  activeFrame: number;
  activeLayer: number;
  viewport: Viewport;
  splitView: SplitView;
  valueCheck: boolean;
  revision: number;
  savedRevision: number | null;
};
export type WorkspaceState = { tabs: readonly DocTab[]; activeTabId: DocId | null };
export type OpenTabOptions = { id: DocId; doc: PixelDocument; path?: string | null; dirty?: boolean };
export type SavedSnapshot = { path?: string | null; revision: number };

export const createWorkspace = (): WorkspaceState => ({ tabs: [], activeTabId: null });
export const isTabDirty = (tab: DocTab): boolean => tab.revision !== tab.savedRevision;

/** Return a non-colliding display name (e.g. `XXX` -> `XXX-1`, `XXX-2`, ...). */
export function uniqueDocumentName(desired: string, existingNames: Iterable<string>): string {
  const base = desired.trim() || "未命名精灵";
  const taken = new Set<string>();
  for (const name of existingNames) taken.add(name.trim());
  if (!taken.has(base)) return base;
  let suffix = 1;
  while (taken.has(`${base}-${suffix}`)) suffix++;
  return `${base}-${suffix}`;
}

/** Reorder a tab from `fromIndex` into insertion gap `toSlot` (0..tabs.length). */
export function reorderTab(state: WorkspaceState, fromIndex: number, toSlot: number): WorkspaceState {
  const count = state.tabs.length;
  if (fromIndex < 0 || fromIndex >= count || toSlot < 0 || toSlot > count) return state;
  if (toSlot === fromIndex || toSlot === fromIndex + 1) return state;
  const targetIndex = toSlot > fromIndex ? toSlot - 1 : toSlot;
  const tabs = [...state.tabs];
  const [moved] = tabs.splice(fromIndex, 1);
  tabs.splice(targetIndex, 0, moved);
  return { ...state, tabs };
}

function updateTab(state: WorkspaceState, id: DocId, update: (tab: DocTab) => DocTab): WorkspaceState {
  const index = state.tabs.findIndex((tab) => tab.id === id);
  if (index === -1) return state;
  const tabs = [...state.tabs];
  const next = update(tabs[index]);
  if (next === tabs[index]) return state;
  tabs[index] = next;
  return { ...state, tabs };
}

export function openTab(state: WorkspaceState, { id, doc, path = null, dirty = false }: OpenTabOptions): WorkspaceState {
  if (state.tabs.some((tab) => tab.id === id)) return switchTab(state, id);
  const tab: DocTab = {
    id, doc, path,
    history: new HistoryStack(),
    historySnapshots: createHistorySnapshotSlots(),
    selection: null,
    activeFrame: doc.activeFrame,
    activeLayer: doc.activeLayer,
    viewport: { zoom: null, pan: { x: 0, y: 0 } },
    splitView: { enabled: false, ratio: 0.5, viewport: { zoom: 1, pan: { x: 0, y: 0 } }, valueCheck: false, lightingPreview: false },
    valueCheck: false,
    revision: 0,
    savedRevision: dirty ? null : 0,
  };
  return { tabs: [...state.tabs, tab], activeTabId: id };
}

/** Close after the caller resolves unsaved changes. Activate the right neighbor, then the left. */
export function closeTab(state: WorkspaceState, id: DocId): WorkspaceState {
  const index = state.tabs.findIndex((tab) => tab.id === id);
  if (index === -1) return state;
  const tabs = state.tabs.filter((tab) => tab.id !== id);
  const activeTabId = state.activeTabId === id
    ? (tabs[index] ?? tabs[index - 1])?.id ?? null
    : state.activeTabId;
  return { tabs, activeTabId };
}

export function switchTab(state: WorkspaceState, id: DocId): WorkspaceState {
  if (id === state.activeTabId || !state.tabs.some((tab) => tab.id === id)) return state;
  return { ...state, activeTabId: id };
}

export function setTabView(
  state: WorkspaceState, id: DocId, changes: Partial<Pick<DocTab, "viewport" | "splitView" | "valueCheck">>,
): WorkspaceState {
  return updateTab(state, id, (tab) => ({ ...tab, ...changes }));
}

export function setTabSnapshot(
  state: WorkspaceState, id: DocId, slot: HistorySnapshotSlot, snapshot: HistorySnapshot | null,
): WorkspaceState {
  return updateTab(state, id, (tab) => ({ ...tab, historySnapshots: setHistorySnapshot(tab.historySnapshots, slot, snapshot) }));
}

/** Apply an edit and increment the revision together. For edits already applied, omit changes. */
export function markDirty(
  state: WorkspaceState, id: DocId, changes: Partial<Pick<DocTab, "doc" | "history" | "selection" | "activeFrame" | "activeLayer">> = {},
): WorkspaceState {
  return updateTab(state, id, (tab) => ({ ...tab, ...changes, revision: tab.revision + 1 }));
}

/** Capture the revision at the start of a save so later edits stay dirty. */
export function markSaved(state: WorkspaceState, id: DocId, snapshot: SavedSnapshot): WorkspaceState {
  return updateTab(state, id, (tab) => {
    if (!Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0 || snapshot.revision > tab.revision) return tab;
    const path = snapshot.path === undefined ? tab.path : snapshot.path;
    return { ...tab, path, savedRevision: snapshot.revision };
  });
}

export const WorkspaceManager = { createWorkspace, openTab, closeTab, switchTab, reorderTab, uniqueDocumentName, setTabView, setTabSnapshot, markDirty, markSaved, isTabDirty };
