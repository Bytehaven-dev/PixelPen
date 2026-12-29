import type { MaterialMapsData, PixelDocument } from "../types";

export type ExportBranch = {
  // No root selects the merged image. Only multi-skin jobs key by variant.
  rootLayerId?: string;
  itemId?: string;
  variantId?: string;
  cels: Partial<MaterialMapsData["cels"]>;
};

// A branch is only meaningful for the disposable export snapshot. The project
// manifest, saved presets and manual frame tracks must never acquire these IDs.
export const exportBranches = new WeakMap<PixelDocument, ExportBranch[]>();

export function branchCelIds(branches: ExportBranch[]) {
  const ids = new Set<string>();
  for (const branch of branches) {
    for (const track of Object.values(branch.cels)) {
      for (const id of Object.values(track)) ids.add(id);
    }
  }
  return [...ids].sort();
}
