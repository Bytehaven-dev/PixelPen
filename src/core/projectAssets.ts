import type { WorkspaceAsset, SyncChoice, BatchSyncReport, WorkspaceProfile } from "./bridge";

export type AssetFilter = {
  kind: "all" | WorkspaceAsset["kind"];
  status: "all" | WorkspaceAsset["syncStatus"] | "error" | "dirty";
  order: "name" | "modified" | "frames";
  starred: boolean;
};
export const initialFilter: AssetFilter = { kind: "all", status: "all", order: "name", starred: false };
export const bookmarkKey = "pixelpen.assetStars.v1";

export function pathKey(path: string) {
  return /^[A-Z]:[\\/]|^\\\\/i.test(path) ? path.replaceAll("/", "\\").toLowerCase() : path;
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
  } catch { /* Ignore malformed local preferences. */ }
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

export type SyncPlan = { choices: SyncChoice[]; jobs: { asset: WorkspaceAsset; profiles: WorkspaceProfile[] }[];
  fresh: number; manual: number; unsaved: number; count: number; files: number; duplicate: string | null };

/** The preview and native command use the same explicit path and profile list. */
export function planSync(assets: readonly WorkspaceAsset[], dirty: ReadonlySet<string>, changedOnly: boolean, includeManual: boolean,
  excluded: ReadonlySet<string> = new Set()): SyncPlan {
  const plan: SyncPlan = { choices: [], jobs: [], fresh: 0, manual: 0, unsaved: 0, count: 0, files: 0, duplicate: null };
  const outputs = new Set<string>();
  for (const asset of assets) {
    if (asset.kind !== "pxp" || asset.error || !asset.profiles?.length) continue;
    if (dirty.has(pathKey(asset.path))) { plan.unsaved++; continue; }
    const profiles = asset.profiles.filter((p) => {
      if (!includeManual && !p.autoSyncOnSave) { plan.manual++; return false; }
      if (changedOnly && p.fresh) { plan.fresh++; return false; }
      return true;
    });
    if (!profiles.length) continue;
    plan.jobs.push({ asset, profiles });
    const ids = [];
    for (const p of profiles) {
      if (excluded.has(profileKey(asset.path, p.id))) continue;
      if (p.firstFile) {
        const output = pathKey(p.outputDir.replace(/[\\/]+$/, "") + "/" + p.firstFile);
        if (outputs.has(output)) plan.duplicate ??= output;
        outputs.add(output);
      }
      ids.push(p.id);
      plan.count++;
      plan.files += p.fileCount;
    }
    if (ids.length) plan.choices.push({ path: asset.path, modifiedAtMs: asset.modifiedAtMs, profileIds: ids });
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
