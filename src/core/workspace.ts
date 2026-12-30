import { createHistorySnapshotSlots, HistoryStack, setHistorySnapshot } from "./history";
import type { HistorySnapshot, HistorySnapshotSlot, HistorySnapshotSlots } from "./history";
import type { DocId, PixelDocument, Point, SelectionMask } from "./types";
import type { RecoverySnapshot } from "./bridge";
import { withRebasedAttachments } from "./metadata/assetPaths";

export type Viewport = { zoom: number | null; pan: Point };
export type SplitView = { enabled: boolean; ratio: number; viewport: Viewport; valueCheck: boolean; lightingPreview: boolean };
export type DocTab = {
  id: DocId;
  doc: PixelDocument;
  history: HistoryStack;
  historySnapshots: HistorySnapshotSlots;
  /** In-memory comparison sources. The saved document shares immutable buffers with history. */
  savedDoc?: PixelDocument;
  manualBaseline?: HistorySnapshot;
  path: string | null;
  /** Only an owned latest copy may rotate or discard its original recovery history. */
  recovery?: { sourcePath?: string; archive?: RecoverySnapshot };
  selection: SelectionMask;
  activeFrame: number;
  activeLayer: number;
  viewport: Viewport;
  splitView: SplitView;
  valueCheck: boolean;
  revision: number;
  /** Version of the PXP from which this tab was loaded or last saved. */
  diskVersion?: string;
  diskConflict?: boolean;
  /** The last Agent edit saved as a local recovery copy only. */
  agentRecoveryRevision?: number;
  savedRevision: number | null;
  savedPoint: symbol | null;
};
export type WorkspaceState = { tabs: readonly DocTab[]; activeTabId: DocId | null };
export type OpenTabOptions = { id: DocId; doc: PixelDocument; path?: string | null; diskVersion?: string; dirty?: boolean; recovery?: DocTab["recovery"]; background?: boolean };
export type SavedSnapshot = { doc?: PixelDocument; path?: string | null; revision: number; point?: symbol; diskVersion?: string };

export const createWorkspace = (): WorkspaceState => ({ tabs: [], activeTabId: null });
export const isTabDirty = (tab: DocTab): boolean => tab.revision !== tab.savedRevision && tab.history.point !== tab.savedPoint;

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

export function openTab(state: WorkspaceState, { id, doc, path = null, diskVersion, dirty = false, recovery, background }: OpenTabOptions): WorkspaceState {
  if (state.tabs.some((tab) => tab.id === id)) return background ? state : switchTab(state, id);
  const history = new HistoryStack();
  const tab: DocTab = {
    id, doc, path, diskVersion, recovery,
    history,
    historySnapshots: createHistorySnapshotSlots(),
    savedDoc: path && !dirty ? doc : undefined,
    selection: null,
    activeFrame: doc.activeFrame,
    activeLayer: doc.activeLayer,
    viewport: { zoom: null, pan: { x: 0, y: 0 } },
    splitView: { enabled: false, ratio: 0.5, viewport: { zoom: 1, pan: { x: 0, y: 0 } }, valueCheck: false, lightingPreview: false },
    valueCheck: false,
    revision: 0,
    savedRevision: dirty ? null : 0,
    savedPoint: dirty ? null : history.point,
  };
  return { tabs: [...state.tabs, tab], activeTabId: background && state.activeTabId ? state.activeTabId : id };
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
  state: WorkspaceState, id: DocId, changes: Partial<Pick<DocTab, "viewport" | "splitView" | "valueCheck" | "manualBaseline">>,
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
  return updateTab(state, id, (tab) => ({
    ...tab, ...changes, revision: tab.revision + 1,
    savedPoint: changes.history && changes.history.point !== tab.history.point ? tab.savedPoint : null,
  }));
}

/** Capture the revision at the start of a save so later edits stay dirty. */
export function markSaved(state: WorkspaceState, id: DocId, snapshot: SavedSnapshot): WorkspaceState {
  return updateTab(state, id, (tab) => {
    if (!Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0 || snapshot.revision > tab.revision) return tab;
    const path = snapshot.path === undefined ? tab.path : snapshot.path;
    const savedPoint = snapshot.point ?? (snapshot.revision === tab.revision ? tab.history.point : null);
    const diskVersion = snapshot.diskVersion ?? (path === tab.path ? tab.diskVersion : undefined);
    // Intervening edits stay dirty, but they and the undo history now use the new directory.
    const doc = withRebasedAttachments(tab.doc, tab.path, path);
    const history = path === tab.path ? tab.history
      : tab.history.mapDocumentPatches(patch => withRebasedAttachments(patch, tab.path, path));
    const savedDoc = snapshot.doc ?? (snapshot.revision === tab.revision ? doc : undefined);
    return { ...tab, doc, history, path, recovery: path ? undefined : tab.recovery,
      diskVersion, diskConflict: false, savedRevision: snapshot.revision, savedPoint, savedDoc };
  });
}

export function adjacentTab(tabs: readonly DocTab[], current: DocId | null, step: -1 | 1) {
  const index = tabs.findIndex((item) => item.id === current);
  if (index < 0 || tabs.length < 2) return;
  return tabs[(index + tabs.length + step) % tabs.length].id;
}

/** Bulk closing only handles saved projects with no outstanding work. */
export function cleanNeighbors(tabs: readonly DocTab[], current: DocId, rightOnly: boolean, pending: ReadonlyMap<DocId, unknown>) {
  const index = tabs.findIndex((item) => item.id === current);
  if (index < 0) return [];
  return tabs.filter((item, position) => (rightOnly ? position > index : position !== index)
    && item.path && !isTabDirty(item) && !item.diskConflict && !pending.has(item.id));
}

export const canBatchSave = (item: DocTab) => isTabDirty(item) && !item.diskConflict;

export const WorkspaceManager = { createWorkspace, openTab, closeTab, switchTab, reorderTab, uniqueDocumentName, setTabView, setTabSnapshot, markDirty, markSaved, isTabDirty };
