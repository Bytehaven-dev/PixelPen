import type { RecoverySnapshot, RestorePoint } from "./bridge";
import type { SessionTab } from "./session";
import type { PixelDocument } from "./types";
import { withRebasedAttachments } from "./metadata/assetPaths";
import { pathKey } from "./projectAssets";

export function belongsToTab(point: RestorePoint, id: string, path: string | null) {
  if (point.sourcePath && path) return pathKey(point.sourcePath) === pathKey(path);
  return !!id && point.tabId === id;
}

export function filterPoints(points: RestorePoint[], query: string, current?: { id: string; path: string | null }) {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return points.filter((point) => {
    if (current && !belongsToTab(point, current.id, current.path)) return false;
    const text = [point.label, point.projectName, point.sourcePath].join(" ").toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** Opening a point must not overwrite engine assets the first time the new copy is saved. */
export function pointCopy(doc: PixelDocument, suffix: string, sourcePath: string | null = null): PixelDocument {
  return { ...withRebasedAttachments(doc, sourcePath, null), name: doc.name + suffix,
    exportProfiles: doc.exportProfiles.map((profile) => profile.autoSyncOnSave ? { ...profile, autoSyncOnSave: false } : profile) };
}

/** An archive's old path can locate assets, never the save target. Only clean tabs reopen by path. */
export function recoveryItems(archives: RecoverySnapshot[], session: SessionTab[]): RecoverySnapshot[] {
  const pending = new Map(archives.map((item) => [item.docId, item]));
  const seen = new Set<string>();
  const items: RecoverySnapshot[] = [];
  for (const saved of session) {
    if (seen.has(saved.id)) continue;
    seen.add(saved.id);
    const archived = pending.get(saved.id);
    if (archived) items.push({ ...archived, name: saved.name, sourcePath: archived.sourcePath ?? saved.sourcePath ?? saved.path ?? undefined });
    else if (saved.path) items.push({ docId: saved.id, modifiedAtMs: 0, path: saved.path, name: saved.name });
    pending.delete(saved.id);
  }
  return [...items, ...pending.values()];
}

export function recoveryVersions(item: RecoverySnapshot) {
  return [{ version: item.version ?? 0, modifiedAtMs: item.modifiedAtMs }, ...(item.previous ?? [])];
}

export type PendingRecovery = RecoverySnapshot & { sourceTabId?: string; session?: SessionTab };

/** Kept copies can have newer navigation and source data than the startup session. */
export function sessionWithPending(current: SessionTab[], previous: SessionTab[], pending: PendingRecovery[], scanFailed = false) {
  const saved = new Map(previous.map(item => [item.id, item]));
  const ids = new Set(current.map(item => item.id));
  let active = current.some((item) => item.active);
  const deferred: SessionTab[] = [];
  function defer(item: SessionTab | undefined) {
    if (!item || ids.has(item.id)) return;
    ids.add(item.id);
    deferred.push(active && item.active ? { ...item, active: false } : item);
    active ||= item.active;
  }
  for (const row of pending) defer(row.session ?? saved.get(row.docId));
  // Until the archives can be listed, an old path may be the source of a dirty
  // backup. Keep its metadata without offering it as a clean file to reopen.
  if (scanFailed) previous.forEach(defer);
  return [...deferred, ...current];
}
