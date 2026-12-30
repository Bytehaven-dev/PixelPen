import { reviewTargetValid, type AgentAuthorization } from "./agentAuthorization";
import { scopePixels, validateBrushStep, type AgentBrush } from "./agentBrushes";
import { agentFailure } from "./agentDrawing";
import { pixelWords } from "./drawing/pixels";
import type { Result } from "./errors";
import { countCelReferences, getCelId } from "./timeline/ops";
import type { PixelDocument, Pixels } from "./types";

const unsafe = () => agentFailure("WRITE_SCOPE", "The reviewed brush edits cannot be safely separated. Keep the draft and inspect the targets.");

/** Build from the original, never by painting over a shared draft cel. Ownership
 * comes from the immutable grant, not names, tips or coordinates from the UI. */
export function reviewBrushSelection(grant: AgentAuthorization, draft: PixelDocument,
  excludedIds: readonly string[]): Result<PixelDocument> {
  const { before, group } = grant;
  if (!group || !reviewTargetValid(grant, draft)) return unsafe();
  const { brushes, boundary } = group;
  const excluded = new Set(excludedIds);
  if (excluded.size !== excludedIds.length || excludedIds.some(id => !brushes.some(b => b.id === id))) return unsafe();
  if (!excluded.size) return { ok: true, value: draft };
  const specs = brushes.map(({ id, frame, layer, bounds }) => ({ id, frame, layer, bounds }));
  const checked = validateBrushStep(before, { action: "begin", count: 0, brushes: specs }, undefined, brushes.length, boundary?.mask);
  if (!checked.ok || brushes.some(b => before.frames[b.frame].id !== b.frameId)) return unsafe();
  const mask = boundary && scopePixels(boundary.mask, before);
  if (mask && "error" in mask) return mask;
  const { width, height } = before;
  const beforeRefs = countCelReferences(before), draftRefs = countCelReferences(draft);
  const edits: { frame: number; layer: string; id: string; pixels: Pixels }[] = [];
  const freed = new Map<string, string>();
  for (const brush of brushes) {
    const { frame, layer } = brush;
    const owners = brushes.filter(b => b.frame === frame && b.layer === layer);
    if (owners[0] !== brush) continue;
    const original = getCelId(before.frames[frame], layer);
    const id = getCelId(draft.frames[frame], layer);
    if (!original && !id) continue;
    if (!id || (id !== original && before.celStore.has(id))) return unsafe();
    const source = original ? before.celStore.get(original) : undefined;
    const ink = draft.celStore.get(id);
    if (!ink || ink.length !== width * height * 4 || (original && source?.length !== ink.length)) return unsafe();
    if (ink === source && id === original) continue;
    const a = source && pixelWords(source), b = pixelWords(ink);
    const alphaLocked = before.layers.find(l => l.id === layer)?.alphaLock;
    const shared = draftRefs.get(id) !== 1;
    if (shared && id !== original) return unsafe();
    const keepSome = owners.some(b => !excluded.has(b.id));
    let adopted = false;
    let mixed: Pixels | undefined;
    let output: ReturnType<typeof pixelWords> | undefined;
    for (let i = 0; i < b.length; i++) {
      if ((a?.[i] ?? 0) === b[i]) continue;
      // The rasterizer detaches on first write. A still-shared modified buffer
      // cannot be attributed safely, including material maps and stamp references.
      if (shared) return unsafe();
      const x = i % width, y = Math.floor(i / width);
      const owner = !brush.bounds ? brush
        : owners.find(({ bounds: r }) => r && x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h);
      if (!owner || (mask && !mask.contains(x, y)) ||
          (alphaLocked && (!source?.[i * 4 + 3] || source[i * 4 + 3] !== ink[i * 4 + 3]))) return unsafe();
      if (!excluded.has(owner.id)) adopted = true;
      else if (keepSome) {
        if (!output) {
          mixed = ink.slice();
          output = pixelWords(mixed);
        }
        output[i] = a?.[i] ?? 0;
      }
    }
    if (!adopted) {
      if (original && id !== original) freed.set(original, id);
      continue;
    }
    edits.push({ frame, layer, id, pixels: mixed ?? ink });
  }
  if (!edits.length) return { ok: true, value: before };
  const frames = before.frames.slice(), celStore = new Map(before.celStore);
  for (const edit of edits) {
    const { frame, layer, pixels } = edit;
    const original = getCelId(before.frames[frame], layer);
    // The last edited sibling may still use the original ID. If an earlier
    // sibling rejoined it, reuse that sibling's detached slot for the kept ink.
    const id = original && beforeRefs.get(original) === 1 ? original : freed.get(edit.id) ?? edit.id;
    if (id !== original) frames[frame] = { ...frames[frame], cels: { ...frames[frame].cels, [layer]: id } };
    celStore.set(id, pixels);
  }
  const value = { ...before, frames, celStore };
  const refs = countCelReferences(value);
  if (edits.some(({ frame, layer }) => refs.get(frames[frame].cels[layer]) !== 1)) return unsafe();
  return { ok: true, value };
}

/** opCount is the acknowledged stream count. Applied brushes are a separate
 * decision, including for a stopped brush whose existing strokes were kept. */
export function reviewedBrushes(brushes: readonly AgentBrush[], doc: PixelDocument, excluded: readonly string[]) {
  return brushes.map(({ tip, ...brush }) => {
    const applied = !excluded.includes(brush.id);
    const cel = applied && getCelId(doc.frames[brush.frame], brush.layer);
    return { ...brush, applied, ...(tip && cel ? { tip: { ...tip, cel } } : {}) };
  });
}
