import type { Result } from "./errors";
import { FILE_MISSING, inspectProjectTarget, saveProject } from "./bridge";
import { withRebasedAttachments } from "./metadata/assetPaths";
import { pathKey } from "./projectAssets";
import { pointCopy } from "./restorePoints";
import type { DocTab, WorkspaceState } from "./workspace";

export function rescueProjects(latest: WorkspaceState, committed: WorkspaceState) {
  const previous = new Map(committed.tabs.map(tab => [tab.id, tab]));
  const tabs: readonly DocTab[] = Array.isArray(latest.tabs) ? latest.tabs : committed.tabs;
  return tabs.flatMap(tab => {
    const older = previous.get(tab?.id);
    const current = tab?.doc ? tab : older;
    if (!current) return [];
    const changed = older && (older.doc !== current.doc || older.activeFrame !== current.activeFrame || older.activeLayer !== current.activeLayer);
    return [{ current, older: changed ? older : undefined }];
  });
}

/** Always create a detached copy. Never allow an overwrite, even after picker confirmation. */
export async function writeRescueCopy(tab: DocTab, selected: string, projects: ReturnType<typeof rescueProjects>): Promise<Result<boolean>> {
  const target = await inspectProjectTarget(selected);
  if (target.diskVersion !== FILE_MISSING) return { ok: true, value: false };
  const names = new Set([pathKey(selected), pathKey(target.path)]);
  for (const { current, older } of projects) {
    for (const source of [current?.path, current?.recovery?.sourcePath, older?.path, older?.recovery?.sourcePath]) {
      if (source && names.has(pathKey(source))) return { ok: true, value: false };
    }
  }
  const doc = { ...tab.doc, activeFrame: tab.activeFrame, activeLayer: tab.activeLayer };
  const detached = pointCopy(doc, "", tab.path);
  // Forward the missing-file stamp so a concurrent creator still wins at publication.
  const saved = await saveProject(target.path, withRebasedAttachments(detached, null, target.path), target.diskVersion);
  return saved.ok ? { ok: true, value: true } : saved;
}
