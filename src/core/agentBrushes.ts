import { agentFailure } from "./agentDrawing";
import type { StreamStep } from "./agentDrawing";
import { MAX_BRUSH_LIMIT } from "./agentBrushPolicy";
import { writableAgentLayer, type AgentWriteMask } from "./agentWriteScope";
import type { Result } from "./errors";
import type { PixelDocument, Rect } from "./types";

export type BrushSpec = { id: string; name?: string; frame: number; layer: string; bounds?: Rect };
export type BrushBatch = { brushId: string; count: number; name?: string };
type Tip = { x: number; y: number; cel: string };
export type AgentBrush = BrushSpec & { stopped: boolean; opCount: number; tip?: Tip; frameId: string };

const invalid = (message: string) => agentFailure("INVALID_ARGS", message);
const protectedTarget = (message: string) => agentFailure("WRITE_SCOPE", message);
const validId = (id: unknown) => typeof id === "string" && /^[a-zA-Z0-9_-]{1,32}$/.test(id);
const validName = (name: unknown) => name === undefined || (typeof name === "string" && name.length <= 64
  && !!name.trim() && [...name].length <= 32 && !/[\p{Cc}\p{Cs}]/u.test(name));
const onlyKeys = (item: object, keys: string[]) => Object.keys(item).every(key => keys.includes(key));

function validRect(rect: Rect, doc: PixelDocument) {
  return !!rect && [rect.x, rect.y, rect.w, rect.h].every(Number.isSafeInteger)
    && rect.x >= 0 && rect.y >= 0 && rect.w > 0 && rect.h > 0
    && rect.x + rect.w <= doc.width && rect.y + rect.h <= doc.height && onlyKeys(rect, ["x", "y", "w", "h"]);
}

function intersects(a?: Rect, b?: Rect) {
  return !a || !b || (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h);
}

// Desktop masks are packed relative to the selection, without padding between rows.
export function scopePixels(scope: AgentWriteMask, doc: PixelDocument) {
  const { bounds, width, height } = scope;
  if (width !== doc.width || height !== doc.height || !validRect(bounds, doc)) {
    return protectedTarget("The approved selection no longer matches the canvas.");
  }
  const invalidMask = () => protectedTarget("The approved selection mask is invalid. Select the area again.");
  const size = Math.ceil(bounds.w * bounds.h / 8);
  if (typeof scope.bits !== "string" || scope.bits.length !== 4 * Math.ceil(size / 3)) return invalidMask();
  let bits: string;
  try { bits = atob(scope.bits); } catch { return invalidMask(); }
  if (bits.length !== size) return invalidMask();
  const contains = (x: number, y: number) => {
    x -= bounds.x;
    y -= bounds.y;
    if (x < 0 || y < 0 || x >= bounds.w || y >= bounds.h) return false;
    const bit = y * bounds.w + x;
    return !!(bits.charCodeAt(bit >> 3) & (1 << (bit & 7)));
  };
  // Scan bytes, including only the relevant bits at each row's edges. The
  // same full-layer mask can cover many frames in a single request.
  function intersectsRect(r: Rect) {
    const left = Math.max(0, r.x - bounds.x), right = Math.min(bounds.w, r.x + r.w - bounds.x);
    const top = Math.max(0, r.y - bounds.y), bottom = Math.min(bounds.h, r.y + r.h - bounds.y);
    for (let y = top; y < bottom; y++) {
      const end = y * bounds.w + right;
      for (let bit = y * bounds.w + left; bit < end;) {
        const shift = bit & 7, length = Math.min(8 - shift, end - bit);
        if ((bits.charCodeAt(bit >> 3) >> shift) & ((1 << length) - 1)) return true;
        bit += length;
      }
    }
    return false;
  }
  let whole: boolean | undefined;
  return { contains, touches: (rect?: Rect) => rect ? intersectsRect(rect) : (whole ??= intersectsRect(bounds)) };
}

function checkTargets(doc: PixelDocument, brushes: AgentBrush[], scope?: AgentWriteMask) {
  const pixels = scope && scopePixels(scope, doc);
  if (pixels && "error" in pixels) return pixels;
  for (const brush of brushes) {
    if (doc.frames[brush.frame]?.id !== brush.frameId
      || !writableAgentLayer(doc, doc.layers.findIndex(l => l.id === brush.layer))
      || (brush.bounds && !validRect(brush.bounds, doc))) {
      return protectedTarget("Brush target changed or is not a writable raster layer.");
    }
    if (scope && (scope.layerId !== brush.layer || !scope.frameIds.includes(brush.frameId)
      || !pixels?.touches(brush.bounds))) {
      return protectedTarget("Each brush must intersect the approved selection on its layer and frame.");
    }
  }
}

function registerBrushes(doc: PixelDocument, specs: BrushSpec[], limit: number): Result<AgentBrush[]> {
  if (!Array.isArray(specs) || specs.length < 2 || specs.length > MAX_BRUSH_LIMIT) return invalid("Expected 2 to 8 brushes.");
  if (!Number.isSafeInteger(limit) || specs.length > limit) {
    return agentFailure("LIMIT_EXCEEDED", "Too many brushes for this tab. Check brushPolicy.", { limit });
  }
  const brushes: AgentBrush[] = [];
  for (const spec of specs) {
    if (!spec || !onlyKeys(spec, ["id", "name", "frame", "layer", "bounds"]) || !validId(spec.id)
      || brushes.some(b => b.id === spec.id)) return invalid("Expected unique brush IDs of 1 to 32 ASCII letters, digits, _ or -.");
    const { name, frame, layer, bounds } = spec;
    if (!validName(name)) return invalid("Invalid brush name.");
    if (!Number.isSafeInteger(frame) || frame < 0 || !doc.frames[frame] || typeof layer !== "string" || !layer.trim()
      || (bounds !== undefined && !validRect(bounds, doc))) return invalid("Invalid brush frame, layer ID or bounds.");
    if (brushes.some(b => b.frame === frame && b.layer === layer && intersects(bounds, b.bounds))) {
      return invalid("Brush rectangles on the same frame and layer must not overlap.");
    }
    brushes.push({ ...spec, ...(name && { name: name.trim() }), ...(bounds && { bounds: { ...bounds } }),
      frameId: doc.frames[frame].id, stopped: false, opCount: 0 });
  }
  return { ok: true, value: brushes };
}

/** Shared by the local control and remote stopBrush. Never advance the drawing sequence here. */
export function stopAgentBrush(brushes: AgentBrush[], id: string): AgentBrush[] | undefined {
  const item = brushes.find(b => b.id === id);
  if (!item) return;
  if (item.stopped) return brushes;
  const { tip: _tip, ...stopped } = item;
  return brushes.map(b => b === item ? { ...stopped, stopped: true } : b);
}

/** Compute the next state without publishing it. Rust verifies every actual raster operation. */
export function validateBrushStep(doc: PixelDocument, step: StreamStep, previous: AgentBrush[] | undefined,
  limit: number, scope?: AgentWriteMask): Result<AgentBrush[] | undefined> {
  const { action, brushes, batches, brushId, count, seq } = step;
  if (!previous && brushes === undefined && batches === undefined && brushId === undefined && action !== "stopBrush") {
    return { ok: true, value: undefined };
  }
  const sequenced = action === "append" || action === "finish";
  if ((action !== "begin" && brushes !== undefined) || (action !== "append" && batches !== undefined)
    || (action !== "stopBrush" && brushId !== undefined) || (action !== "append" && count !== 0) || "ops" in step
    || (sequenced ? seq == null || !Number.isSafeInteger(seq) || seq < 1 : seq != null)) {
    return invalid("Unexpected collaborative step fields.");
  }
  if (action === "begin") {
    if (previous || !brushes) return invalid("Register brushes only on the initial empty begin.");
    const result = registerBrushes(doc, brushes, limit);
    if (!result.ok) return result;
    return checkTargets(doc, result.value, scope) ?? result;
  }
  if (!previous) return invalid("This stream has no registered brushes.");
  const blocked = checkTargets(doc, previous, scope);
  if (blocked) return blocked;
  if (action === "stopBrush") {
    const next = brushId && stopAgentBrush(previous, brushId);
    return next ? { ok: true, value: next } : invalid("Unknown brush ID.");
  }
  if (action === "heartbeat" || action === "finish" || action === "cancel" || action === "interrupt") {
    return { ok: true, value: previous };
  }
  if (action !== "append") return invalid("Unknown brush action.");
  if (!Array.isArray(batches) || !batches.length || batches.length > previous.length
    || !Number.isSafeInteger(count) || count < 1 || count > 256) return invalid("Expected brush batches with 1 to 256 operations.");
  const updates = new Map<string, BrushBatch>();
  let total = 0;
  for (const batch of batches) {
    if (!batch || !onlyKeys(batch, ["brushId", "count", "name"]) || !validId(batch.brushId)
      || updates.has(batch.brushId) || !Number.isSafeInteger(batch.count) || batch.count < 1 || batch.count > 256) {
      return invalid("Each brush may supply one nonempty batch per step.");
    }
    if (!validName(batch.name)) return invalid("Invalid brush name.");
    const brush = previous.find(b => b.id === batch.brushId);
    if (!brush) return invalid("Unknown brush ID.");
    if (brush.stopped) return protectedTarget("Brush stopped. Omit its batch and keep the other brushes.");
    updates.set(batch.brushId, batch);
    total += batch.count;
  }
  if (total !== count) return invalid("Brush batch counts do not match the step.");
  return { ok: true, value: previous.map(brush => {
    const update = updates.get(brush.id);
    if (!update) return brush;
    return { ...brush, opCount: brush.opCount + update.count, ...(update.name && { name: update.name.trim() }) };
  }) };
}

export function validBrushTip(doc: PixelDocument, brush: AgentBrush, tip: Tip) {
  const frame = doc.frames[brush.frame], r = brush.bounds;
  return !!tip && !brush.stopped && frame?.id === brush.frameId && typeof tip.cel === "string" && !!tip.cel
    && doc.layers.some(layer => layer.id === brush.layer && layer.kind === "raster")
    && frame.cels[brush.layer] === tip.cel && doc.celStore.get(tip.cel)?.length === doc.width * doc.height * 4
    && Number.isInteger(tip.x) && Number.isInteger(tip.y) && tip.x >= 0 && tip.y >= 0 && tip.x < doc.width && tip.y < doc.height
    && (!r || (tip.x >= r.x && tip.y >= r.y && tip.x < r.x + r.w && tip.y < r.y + r.h));
}

/** Only brushes included in this step can report a new tip. A clipped or skipped batch leaves its last real tip intact. */
export function acceptBrushTips(doc: PixelDocument, previous: AgentBrush[] | undefined, brushes: AgentBrush[],
  metadata: (Tip & { tips?: (Tip & { id: string })[] }) | null, scope?: AgentWriteMask): Result<AgentBrush[]> {
  if (!metadata) return { ok: true, value: brushes };
  const invalidTip = () => agentFailure("INVALID_RESPONSE", "Brush tips do not match the accepted batch targets.");
  const { tips } = metadata;
  if (!previous || !Array.isArray(tips) || !tips.length || tips.length > brushes.length) return invalidTip();
  const pixels = scope && scopePixels(scope, doc);
  if (pixels && "error" in pixels) return pixels;
  const updates = new Map<string, Tip>();
  for (const tip of tips) {
    const index = brushes.findIndex(b => b.id === tip?.id);
    const brush = brushes[index];
    if (!brush || updates.has(tip.id) || previous[index]?.id !== brush.id || previous[index].opCount >= brush.opCount
      || !validBrushTip(doc, brush, tip) || (scope && !pixels?.contains(tip.x, tip.y))) return invalidTip();
    updates.set(tip.id, { x: tip.x, y: tip.y, cel: tip.cel });
  }
  const last = tips[tips.length - 1];
  if (last.cel !== metadata.cel || last.x !== metadata.x || last.y !== metadata.y) return invalidTip();
  return { ok: true, value: brushes.map(b => updates.has(b.id) ? { ...b, tip: updates.get(b.id)! } : b) };
}
