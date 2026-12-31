import { recordDiagnostic } from "./diagnostics";
import { defaultExportBase, exportFormat } from "./exportProfile";
import { AppError, type Result } from "./errors";
import { spriteBaseView } from "./material3d/maps";
import { resolveProjectAssetPath } from "./metadata/assetPaths";
import { pathKey } from "./projectAssets";
import type { PlannedOutput, previewExportProfile, previewSyncProfile } from "./bridge";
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

function outputKey(file: Pick<PlannedOutput, "path" | "key">, path: string | null) {
  return file.key ?? pathKey(resolveProjectAssetPath(file.path, path));
}

type SyncMatches = { matches: Map<string, string[]>; unverified: string[] };
export type SyncReview = { automatic: SyncMatches; manual: SyncMatches };

/** Plan against the saved project's channels and layers, even for a flattened
 * one-off. Keep the original approval list separate from sync destinations. */
export async function reviewSyncProfiles(doc: PixelDocument, path: string | null, files: PlannedOutput[],
  skip: ExportProfile | undefined, preview: typeof previewExportProfile, current: () => boolean,
  scope: "all" | "automatic" = "all"): Promise<SyncReview> {
  const review: SyncReview = {
    automatic: { matches: new Map(), unverified: [] },
    manual: { matches: new Map(), unverified: [] },
  };
  const source = spriteBaseView(doc);
  const outputs = new Map<string, string>();
  for (const file of files) {
    outputs.set(outputKey(file, path), file.path);
    if (file.identity) outputs.set(file.identity, file.path);
  }
  const names = files.map(file => file.path.split(/[\\/]/).pop()!);
  // A context-sensitive lowercase transform can change the last letter of a
  // stem once the extension is present (ΟΣ and ΟΣ.png). Only rule out ASCII.
  // A different stem can still reach an existing file through a hard link.
  const asciiNames = !files.some(file => file.identity) && names.every(name => /^[\x00-\x7f]*$/.test(name))
    ? names.map(name => name.toLowerCase()) : undefined;
  for (const profile of doc.exportProfiles) {
    if (!current()) break;
    if (profile === skip || (scope === "automatic" && !profile.autoSyncOnSave)) continue;
    // Skip unrelated stems before serializing a large project. Unity also
    // writes a script with a generated name. Directory aliases need native keys.
    const prefix = profile.baseName;
    if (asciiNames && prefix && profile.target !== "unity-2d" && /^[\x00-\x7f]+$/.test(prefix)
      && !asciiNames.some(name => name.startsWith(prefix.toLowerCase()))) continue;
    const { matches, unverified } = profile.autoSyncOnSave ? review.automatic : review.manual;
    try {
      const planned = await preview(source, path, profile, {});
      if (!Array.isArray(planned) || !planned.length) {
        unverified.push(profile.name);
        continue;
      }
      for (const file of planned) {
        const output = outputs.get(outputKey(file, path)) ?? (file.identity && outputs.get(file.identity));
        if (output) matches.set(output, [...(matches.get(output) ?? []), profile.name]);
      }
    } catch (error) {
      // Permit an explicit one-off even when a saved preset cannot be planned.
      recordDiagnostic("sync.profileReview", error, null);
      unverified.push(profile.name);
    }
  }
  return review;
}

/** Automatic-only callers must not plan disabled presets or clone the document. */
export async function reviewAutoSync(doc: PixelDocument, path: string | null, files: PlannedOutput[],
  skip: ExportProfile | undefined, preview: typeof previewExportProfile, current: () => boolean) {
  const result = await reviewSyncProfiles(doc, path, files, skip, preview, current, "automatic");
  return result.automatic;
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
export async function planSaveSync(sources: readonly SyncSource[], preview: typeof previewSyncProfile, retryTab?: string,
  label: (zh: string, en: string) => string = (_, en) => en, published = new Map<string, string>(),
  firstSavePaths?: ReadonlyMap<string, string>): Promise<Result<Map<string, SaveSyncPlan>>> {
  const plans = new Map<string, SaveSyncPlan>();
  const owners = new Map<string, PlannedProfile>();
  for (const { id, path: savedPath, doc } of sources) {
    const source = spriteBaseView(doc);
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
        const result = await preview(source, path, profile);
        if (Array.isArray(result)) job.outputs = result;
        else job.error = result.error;
        // A blocked job still owns its paths, but it has no publishable list.
        const claims = Array.isArray(result) ? result : result.reserved;
        if (!claims.length) job.error ||= label("预设没有输出文件", "No output files");
        for (const file of claims) {
          const key = outputKey(file, path);
          // Retain the stable name across publication. Existing file IDs can
          // change on replacement and only identify aliases in this plan.
          job.keys.push(key);
          for (const claim of file.identity ? [key, file.identity] : [key]) {
            const owner = owners.get(claim);
            if (owner) {
              const message = label("输出路径冲突", "Output conflict") + " · " + file.path + " · " + owner.label + " ↔ " + job.label;
              owner.error ??= message;
              job.error ??= message;
            } else owners.set(claim, job);
          }
          if ("conflict" in file && file.conflict) job.error ??= label("输出冲突", "Output conflict") + " · " + file.path + " (" + file.conflict + ")";
        }
      } catch (error) {
        job.error = error instanceof Error ? error.message : String(error);
        job.keys.length = 0;
      }
      // A retry cannot overwrite a peer's earlier export just because its
      // preview failed or returned no destinations that could be reserved.
      if (retryTab && id !== retryTab && !job.keys.length) {
        return { ok: false, error: new AppError("CONFLICT",
          label("无法核对同批输出", "Cannot verify batch output") + " · " + job.label + " · " + job.error) };
      }
    }
  }
  return { ok: true, value: plans };
}
