import { defaultExportBase, exportFormat } from "./exportProfile";
import { resolveProjectAssetPath } from "./metadata/assetPaths";
import { pathKey } from "./projectAssets";
import type { PlannedOutput, previewExportProfile } from "./bridge";
import type { ExportProfile, PixelDocument } from "./types";

/** Mirror sync.rs selected_frame. A view change need not increment the document revision. */
export function profileSyncKey(doc: PixelDocument, profile: ExportProfile, revision: number, path: string | null) {
  const { tileTarget, mapTarget } = exportFormat(profile.target);
  const frame = doc.activeFrame;
  const sources = !tileTarget && !mapTarget ? null
    : profile.packingOptions.layerSplit === "byTag" && doc.tags.length
      ? doc.tags.map(tag => frame >= tag.from && frame <= tag.to ? frame : tag.from)
      : [frame];
  const destination = resolveProjectAssetPath(profile.outputDir, path);
  const file = path?.split(/[\\/]/).pop();
  const name = file?.replace(/(.+)\.[^.]*$/, "$1") ?? doc.name;
  return JSON.stringify([revision, pathKey(destination), profile.baseName || defaultExportBase(name), sources]);
}

type SyncSource = { id: string; path: string | null; doc: PixelDocument };
type PlannedProfile = { label: string; outputs: PlannedOutput[]; keys: string[]; error?: string };
// All failed profiles from one batch share the successful destinations, including
// those written by later retries. Keep only keys and labels, never the documents.
export type SaveSyncPlan = {
  peers: string[]; jobs: Map<string, PlannedProfile>; published: Map<string, string>;
  firstSavePaths?: ReadonlyMap<string, string>;
};

/** Reserve outputs across the whole batch. Saved snapshots use their final
 * paths, and unsaved peers still participate in collision checks. */
export async function planSaveSync(sources: readonly SyncSource[], preview: typeof previewExportProfile, retryTab?: string,
  label: (zh: string, en: string) => string = (_, en) => en, published = new Map<string, string>(),
  firstSavePaths?: ReadonlyMap<string, string>) {
  const plans = new Map<string, SaveSyncPlan>();
  const owners = new Map<string, PlannedProfile>();
  for (const { id, path: savedPath, doc } of sources) {
    // A later successful save supersedes the attempted path. Never bind it to the tab.
    const path = savedPath ?? firstSavePaths?.get(id) ?? null;
    const jobs = new Map<string, PlannedProfile>();
    plans.set(id, { jobs, published, firstSavePaths, peers: sources.filter(source => source.id !== id).map(source => source.id) });
    for (const profile of doc.exportProfiles) {
      // Retrying one profile still protects manual siblings in that project.
      if (!profile.autoSyncOnSave && retryTab !== id) continue;
      const job: PlannedProfile = { label: (path ?? doc.name) + " · " + profile.name + " (" + profile.id + ")", outputs: [], keys: [] };
      if (!profile.id.trim() || jobs.has(profile.id)) job.error = label("预设 ID 为空或重复", "Missing or duplicate profile ID");
      jobs.set(profile.id, job);
      try {
        // Keep only the output lists between previews, never a set of encoded projects.
        job.outputs = await preview(doc, path, profile, {});
        if (!job.outputs?.length) throw new Error(label("预设没有输出文件", "No output files"));
        for (const file of job.outputs) {
          const key = file.key ?? pathKey(resolveProjectAssetPath(file.path, path));
          job.keys.push(key);
          const owner = owners.get(key);
          if (owner) {
            const message = label("输出路径冲突", "Output conflict") + " · " + file.path + " · " + owner.label + " ↔ " + job.label;
            owner.error ??= message;
            job.error ??= message;
          } else owners.set(key, job);
          if (file.conflict) job.error ??= label("输出冲突", "Output conflict") + " · " + file.path + " (" + file.conflict + ")";
        }
      } catch (error) {
        job.error = error instanceof Error ? error.message : String(error);
        // An initial batch can skip a failed job. A retry must not overwrite a
        // peer's earlier export just because its current preview is unavailable.
        if (retryTab && id !== retryTab) {
          throw new Error(label("无法核对同批输出", "Cannot verify batch output") + " · " + job.label + " · " + job.error);
        }
      }
    }
  }
  return plans;
}
