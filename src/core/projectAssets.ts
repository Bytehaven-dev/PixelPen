import type { WorkspaceAsset, SyncChoice, BatchSyncReport, WorkspaceProfile, FolderMacroEntry } from "./bridge";
import { recordDiagnostic } from "./diagnostics";

export type AssetFilter = {
  kind: "all" | WorkspaceAsset["kind"];
  status: "all" | WorkspaceAsset["syncStatus"] | "error" | "dirty";
  order: "name" | "modified" | "frames";
  starred: boolean;
};
export const initialFilter: AssetFilter = { kind: "all", status: "all", order: "name", starred: false };
export const bookmarkKey = "pixelpen.assetStars.v1";

export function pathKey(path: string) {
  // Asset paths use //server/share while native dialogs return \\server\share.
  if (!/^[A-Z]:[\\/]|^\\\\|^\/\/[^\\/]+[\\/][^\\/]+/i.test(path)) return path;
  const windows = path.replaceAll("/", "\\");
  if (/^[\x00-\x7f]*$/.test(windows)) return windows.toLowerCase();
  // A fallback for paths without a native key. Fold reversible UTF-16 pairs
  // only, with no word context (Σ) or compatibility substitutions (K).
  return windows.replace(/[A-Z\u0080-\uffff]/g, ch => {
    const lower = ch.toLowerCase();
    return lower.length === 1 && lower.toUpperCase() === ch ? lower : ch;
  });
}

export function parentDirectory(path?: string | null) {
  if (!path) return null;
  const at = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  if (at < 0) return null;
  return path.slice(0, at === 0 || (at === 2 && path[1] === ":") ? at + 1 : at);
}

export function readStars(raw: string | null): Set<string> {
  try {
    const parsed = JSON.parse(raw ?? "[]");
    if (Array.isArray(parsed)) return new Set(parsed.filter((item) => typeof item === "string" && item).map(pathKey));
  } catch (error) { recordDiagnostic("favorites.decode", error, null); }
  return new Set();
}

export function filterAssets(assets: readonly WorkspaceAsset[], query: string, filter: AssetFilter,
  stars: ReadonlySet<string>, dirty: ReadonlySet<string>, locale: string) {
  const fold = (s: string) => s.replaceAll("\\", "/").toLocaleLowerCase(locale);
  const words = fold(query.trim()).split(/\s+/).filter(Boolean);
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
  return assets.filter((a) => {
    if (filter.kind !== "all" && filter.kind !== a.kind) return false;
    const key = pathKey(a.path);
    if (filter.starred && !stars.has(key)) return false;
    const state = a.error ? "error" : dirty.has(key) ? "dirty" : a.kind === "pxp" ? a.syncStatus : null;
    if (filter.status !== "all" && filter.status !== state) return false;
    if (!words.length) return true;
    const text = fold([a.relativePath, ...(a.profiles ?? []).map((p) => p.name + " " + p.target)].join(" "));
    return words.every((word) => text.includes(word));
  }).sort((a, b) => {
    const diff = filter.order === "modified" ? b.modifiedAtMs - a.modifiedAtMs
      : filter.order === "frames" ? (b.frameCount ?? 0) - (a.frameCount ?? 0) : 0;
    return diff || collator.compare(a.relativePath, b.relativePath);
  });
}

export const profileKey = (path: string, id: string) => JSON.stringify([path, id]);

function claimOutput(owners: Map<string, string>, conflicts: Set<string>, output: string, owner: string) {
  const previous = owners.get(output);
  if (previous === undefined) {
    owners.set(output, owner);
    return false;
  }
  conflicts.add(previous);
  conflicts.add(owner);
  return true;
}

export function planFolderMacro(entries: readonly FolderMacroEntry[], excluded: ReadonlySet<string> = new Set()) {
  const selected = entries.filter(entry => !entry.error && !excluded.has(entry.path));
  const owners = new Map<string, string>(), conflicts = new Set<string>(), duplicateKeys = new Set<string>();
  let duplicate: string | undefined;
  for (const entry of selected) {
    for (const output of entry.outputs) {
      if (claimOutput(owners, conflicts, output.key, entry.path)) {
        duplicate ??= output.path;
        duplicateKeys.add(output.key);
      }
    }
  }
  return { selected, conflicts, duplicateKeys, duplicate, files: owners.size };
}

/** Bind the checked sources to the reviewed names, including resolved directory aliases. */
export function matchesFolderPlan(reviewed: readonly FolderMacroEntry[], checked: readonly FolderMacroEntry[]) {
  if (!reviewed.length || reviewed.length !== checked.length || planFolderMacro(checked).duplicate) return false;
  return reviewed.every((entry, index) => {
    const next = checked[index];
    return !entry.error && !next.error && entry.path === next.path && entry.diskVersion === next.diskVersion
      && entry.outputs.length === next.outputs.length && entry.outputs.every((item, i) =>
        item.key === next.outputs[i].key && item.path === next.outputs[i].path && item.profile === next.outputs[i].profile
        && item.version === next.outputs[i].version);
  });
}

export type SyncPlan = { choices: SyncChoice[]; checks: SyncChoice[]; conflicts: Set<string>; jobs: { asset: WorkspaceAsset; profiles: WorkspaceProfile[] }[];
  fresh: number; manual: number; unsaved: number; count: number; files: number; duplicate: string | null;
  invalid?: "profile" | "scope" };

export type RetryScope = Map<string, { writes: Set<string>; checks: Set<string>; modifiedAtMs: number }>;

export function failedSyncScope(report: BatchSyncReport, submitted: readonly SyncChoice[]): RetryScope {
  const results = new Map(report.entries.map(entry => [entry.path, entry]));
  const retry: RetryScope = new Map();
  let canRetry = false;
  for (const choice of submitted) {
    const entry = results.get(choice.path);
    const failed = new Set(entry?.status === "failed" ? entry.failedProfileIds ?? choice.profileIds : []);
    const writes = new Set(choice.profileIds.filter(id => failed.has(id)));
    if (writes.size) canRetry = true;
    // Even an entirely successful or check-only project still owns its files.
    retry.set(choice.path, { writes, modifiedAtMs: choice.modifiedAtMs, checks: new Set([
      ...(choice.checkOnlyIds ?? []), ...choice.profileIds.filter(id => !writes.has(id)),
    ]) });
  }
  return canRetry ? retry : new Map();
}

/** The preview and native command use the same explicit path and profile list. */
export function planSync(assets: readonly WorkspaceAsset[], dirty: ReadonlySet<string>, changedOnly: boolean, includeManual: boolean,
  excluded: ReadonlySet<string> = new Set(), retry?: RetryScope): SyncPlan {
  const plan: SyncPlan = { choices: [], checks: [], conflicts: new Set(), jobs: [], fresh: 0, manual: 0, unsaved: 0, count: 0, files: 0, duplicate: null };
  const outputs = new Map<string, string>();
  if (retry) {
    const current = new Map(assets.map(asset => [asset.path, asset]));
    for (const [path, scope] of retry) {
      const asset = current.get(path);
      if (!asset || asset.error || dirty.has(pathKey(path)) || asset.kind !== "pxp"
        || (scope.checks.size && scope.modifiedAtMs !== undefined && scope.modifiedAtMs !== asset.modifiedAtMs)
        || [...scope.writes, ...scope.checks].some(id => !asset.profiles?.some(p => p.id === id))) {
        plan.invalid = "scope";
      }
    }
  }
  for (const asset of assets) {
    if (asset.kind !== "pxp" || asset.error || !asset.profiles?.length) continue;
    if (dirty.has(pathKey(asset.path))) { plan.unsaved++; continue; }
    const scope = retry?.get(asset.path);
    if (retry && !scope) continue;
    const idsInProject = asset.profiles.map(p => p.id);
    if (idsInProject.some(id => !id.trim()) || new Set(idsInProject).size !== idsInProject.length) {
      plan.invalid = "profile";
      continue;
    }
    const profiles = asset.profiles.filter((p) => {
      if (scope?.checks.has(p.id)) return true;
      if (scope && !scope.writes.has(p.id)) return false;
      if (!includeManual && !p.autoSyncOnSave) { plan.manual++; return false; }
      return true;
    });
    const candidates = scope ? profiles.filter(p => scope.writes.has(p.id)) : profiles;
    if (candidates.length) plan.jobs.push({ asset, profiles: candidates });
    const ids: string[] = [], checks: string[] = [];
    for (const p of scope ? asset.profiles : profiles) {
      const key = profileKey(asset.path, p.id);
      if (!scope?.checks.has(p.id) && (excluded.has(key) || (scope && !scope.writes.has(p.id)))) continue;
      // Reserve the paths of fresh profiles as well. Otherwise a stale job can
      // silently replace their outputs before the server checks freshness.
      const names = p.outputFiles?.length ? p.outputFiles : p.firstFile ? [p.firstFile] : [];
      for (const [index, name] of names.entries()) {
        const output = pathKey(p.outputDir.replace(/[\\/]+$/, "") + "/" + name);
        const native = p.outputKeys?.[index];
        const duplicate = claimOutput(outputs, plan.conflicts, native?.key ?? output, key);
        const alias = native?.identity && claimOutput(outputs, plan.conflicts, native.identity, key);
        if (duplicate || alias) plan.duplicate ??= output;
      }
      if (scope && (scope.checks.has(p.id) || excluded.has(key) || !includeManual && !p.autoSyncOnSave)) {
        checks.push(p.id);
        continue;
      }
      if (changedOnly && p.fresh) { plan.fresh++; checks.push(p.id); continue; }
      ids.push(p.id);
      plan.count++;
      plan.files += p.fileCount;
    }
    const choice = { path: asset.path, modifiedAtMs: asset.modifiedAtMs, profileIds: ids,
      ...(checks.length ? { checkOnlyIds: checks } : {}) };
    if (ids.length) plan.choices.push(choice);
    else if (checks.length) plan.checks.push(choice);
  }
  if (plan.invalid) {
    plan.choices = [];
    plan.count = plan.files = 0;
  }
  return plan;
}

export function summarizeSync(report: BatchSyncReport) {
  const failed = new Set<string>();
  let synced = 0, skipped = 0, files = 0;
  for (const entry of report.entries) {
    if (entry.status === "failed") failed.add(entry.path);
    else if (entry.status === "synced") synced++;
    else skipped++;
    files += entry.files.length;
  }
  return { failed, synced, skipped, files };
}
