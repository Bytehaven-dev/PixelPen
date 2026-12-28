import type { ExportProfile } from "./types";
import type { SessionTab } from "./session";
import { pathKey } from "./projectAssets";

export type FileStatus = "review" | "saving" | "backup" | "dirty" | "saved" | "draft" | "ready";

export function fileStatus(file: { diskConflict?: boolean; path: string | null } | undefined,
  dirty: boolean, backup: boolean, saving: boolean): FileStatus {
  if (!file) return "ready";
  if (file.diskConflict) return "review";
  if (saving) return "saving";
  if (backup) return "backup";
  if (dirty) return "dirty";
  return file.path ? "saved" : "draft";
}

export function frameDiffMode(enabled: boolean, frames: number, playing: boolean, lighting: boolean, material: boolean) {
  if (!enabled || frames < 2) return "off";
  if (playing) return "playing";
  if (lighting) return "lighting";
  if (material) return "material";
  return "visible";
}

export type OpenRequest = { path: string; relocatedFrom?: string; closed?: SessionTab };
export type SaveRequest = { as: boolean; path?: string };

export type StatusIssue = {
  tabId: string | null;
  source: "sync" | "save" | "reload" | "recovery" | "recoveryCleanup" | "agent" | "settings" | "release" | "general" | "open" | "filter";
  text: string;
  open?: OpenRequest;
  save?: SaveRequest;
  profileId?: string;
  profileName?: string;
  outputDir?: string;
  batchPeers?: readonly string[];
  batchOutputs?: Map<string, string>;
  firstSavePaths?: ReadonlyMap<string, string>;
};
export type NoticeOptions = { tabId?: string | null; source?: Exclude<StatusIssue["source"], "sync" | "open">; save?: SaveRequest };
export type StatusNotice = { tabId: string | null; text: string };

// Keep unrelated failures across successful commands. Repeated attempts replace the same issue.
export function reportIssue(issues: StatusIssue[], next: StatusIssue) {
  if (next.open) return [next, ...clearOpenIssues(issues, next.open.relocatedFrom ?? next.open.path)];
  return [next, ...issues.filter(old => next.tabId !== old.tabId || next.source !== old.source
    || next.profileId !== old.profileId || (next.source === "general" && next.text !== old.text))];
}

export function clearOpenIssues(issues: StatusIssue[], ...paths: string[]) {
  const keys = paths.map(pathKey);
  const keep = issues.filter(issue => !issue.open || !keys.includes(pathKey(issue.open.relocatedFrom ?? issue.open.path)));
  return keep.length === issues.length ? issues : keep;
}

export function clearIssues(issues: StatusIssue[], id: string | null, ...sources: StatusIssue["source"][]) {
  const keep = issues.filter(issue => issue.tabId !== id || (sources.length > 0 && !sources.includes(issue.source)));
  return keep.length === issues.length ? issues : keep;
}

export function visibleNotice(notice: StatusNotice | undefined, id: string | null, busy: boolean) {
  return !busy && notice?.tabId === id ? notice.text : undefined;
}

export type SyncOutcome = { profileId: string; profileName: string; success: boolean; error: string | null }
  & Pick<StatusIssue, "batchPeers" | "batchOutputs" | "firstSavePaths">;
// Only a completed project write can trigger output sync. A cancelled write has no output results.
export type ProjectWriteResult = { saved: false } | { saved: true; sync: SyncOutcome[] };

// Auto-sync can cover a strict subset. Never resolve a failed profile by syncing a different one.
export function applySyncOutcomes(issues: StatusIssue[], id: string, profiles: ExportProfile[], results: SyncOutcome[]) {
  const other = issues.filter(issue => issue.tabId !== id || issue.source !== "sync"
    || !results.some(result => result.profileId === issue.profileId));
  const failed: StatusIssue[] = [];
  for (const result of results) {
    if (result.success) continue;
    const profile = profiles.find(item => item.id === result.profileId);
    if (profile) failed.push({ tabId: id, source: "sync", profileId: profile.id, profileName: result.profileName,
      outputDir: profile.outputDir, text: result.error ?? "", ...(result.batchPeers && { batchPeers: result.batchPeers }),
      ...(result.batchOutputs && { batchOutputs: result.batchOutputs }),
      ...(result.firstSavePaths?.size && { firstSavePaths: result.firstSavePaths }) });
  }
  return [...failed, ...other];
}

export function orderedIssues(issues: StatusIssue[], id: string | null) {
  // An unsuccessful file write stays ahead of later task results. Prefer the active tab within a group.
  const priority = (item: StatusIssue) => (item.source === "save" ? 0 : 2) + (item.tabId === id ? 0 : 1);
  return [...issues].sort((a, b) => priority(a) - priority(b));
}
