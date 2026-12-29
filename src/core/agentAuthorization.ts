import { agentScopeInfo, captureAgentScope, writableAgentLayer } from "./agentWriteScope";
import type { AgentWriteScope } from "./agentWriteScope";
import type { AgentBrush } from "./agentBrushes";
import type { DocTab } from "./workspace";
import type { PixelDocument, Pixels } from "./types";
import { pixelWords } from "./drawing/pixels";
import { agentFailure } from "./agentDrawing";
import { AppError, type Result } from "./errors";

/** Owned by one stream target. Never persisted, copied from an Agent, or reused after recovery. */
export type AgentAuthorization = {
  readonly group?: {
    readonly brushes: readonly AgentBrush[];
    readonly boundary?: AgentWriteScope;
    readonly confirmEach: boolean;
  };
  readonly callerId: string;
  readonly tabId: string;
  readonly revision: number;
  readonly path: string | null;
  readonly diskVersion?: string;
  readonly diskConflict: boolean;
  readonly canSave: boolean;
  readonly scope: AgentWriteScope;
  readonly before: PixelDocument;
  readonly frames: number[];
  readonly layerName: string;
  readonly wholeFrame: boolean;
  clippedWrites: number | null;
};

function scopeForTab(tab: DocTab, frames: readonly string[]): AgentWriteScope | null {
  const { doc } = tab;
  if (!writableAgentLayer(doc, tab.activeLayer)) return null;
  const layerId = doc.layers[tab.activeLayer].id;
  if (tab.selection) return captureAgentScope(tab, frames, layerId);
  // Build the whole-frame option directly as packed bits, never a full byte-per-pixel marquee.
  const { width, height } = doc;
  const pixels = width * height;
  const tail = pixels % 8;
  const bits = btoa("\xff".repeat(Math.floor(pixels / 8)) + (tail ? String.fromCharCode((1 << tail) - 1) : ""));
  return { pixels, mask: { width, height, bounds: { x: 0, y: 0, w: width, h: height }, bits, layerId,
    frameIds: frames.length ? [...new Set(frames)] : [doc.frames[tab.activeFrame].id] } };
}

export function prepareAuthorization(tab: DocTab, callerId: string | undefined, configured?: AgentWriteScope,
  selectedFrames: readonly string[] = [], canSave = false): Result<AgentAuthorization> {
  if (!callerId) return agentFailure("WRITE_SCOPE", "A desktop session is required for scoped approval.");
  const scope = configured ?? scopeForTab(tab, selectedFrames);
  const info = agentScopeInfo(tab.doc, scope ?? undefined);
  if (!scope || !info?.valid || !info.frames.length) {
    return agentFailure("WRITE_SCOPE", "Choose an unlocked raster layer and a valid scope in the Agent hub.");
  }
  return { ok: true, value: { tabId: tab.id, revision: tab.revision, path: tab.path, diskVersion: tab.diskVersion,
    diskConflict: !!tab.diskConflict, canSave, scope, before: tab.doc, callerId, frames: info.frames, clippedWrites: 0,
    wholeFrame: scope.pixels === tab.doc.width * tab.doc.height,
    layerName: tab.doc.layers.find(layer => layer.id === scope.mask.layerId)!.name } };
}

export function authorizationTargetValid(grant: AgentAuthorization, tab: DocTab) {
  return grant.tabId === tab.id && grant.revision === tab.revision && grant.path === tab.path
    && grant.diskVersion === tab.diskVersion && grant.diskConflict === !!tab.diskConflict
    && (!grant.group || brushTargetsValid(grant.group.brushes, tab.doc))
    && !!agentScopeInfo(tab.doc, grant.scope)?.valid;
}

function brushTargetsValid(brushes: readonly AgentBrush[], doc: PixelDocument) {
  return brushes.every(b => doc.frames[b.frame]?.id === b.frameId
    && writableAgentLayer(doc, doc.layers.findIndex(layer => layer.id === b.layer)));
}

// Each brush has a specific (frame, layer, rectangle) tuple. Never grant the
// cross product of the layers and frames, or use the first brush for its peers.
export function authorizationBoundary(grant?: AgentAuthorization) {
  return grant?.group ? grant.group.boundary : grant?.scope;
}

export function prepareBrushAuthorization(tab: DocTab, callerId: string | undefined, brushes: readonly AgentBrush[],
  boundary: AgentWriteScope | undefined, confirmEach: boolean, canSave: boolean): Result<AgentAuthorization> {
  const first = brushes[0];
  if (!first || !brushTargetsValid(brushes, tab.doc)) return agentFailure("WRITE_SCOPE", "Check the brush targets.");
  const base = prepareAuthorization({ ...tab, activeLayer: tab.doc.layers.findIndex(l => l.id === first.layer),
    activeFrame: first.frame, selection: null }, callerId, boundary, [first.frameId], canSave);
  if (!base.ok) return base;
  return { ok: true, value: { ...base.value, group: { brushes, boundary, confirmEach } } };
}

export function verifyAuthorization(grant: AgentAuthorization, tab: DocTab, callerId: string | undefined) {
  if (grant.callerId !== callerId || grant.tabId !== tab.id) return agentFailure("WRITE_SCOPE", "Different session or tab.");
  if (grant.revision !== tab.revision) return agentFailure("REVISION_CONFLICT", "Scoped approval expired.", {
    expected: grant.revision, actual: tab.revision,
  });
  if (!authorizationTargetValid(grant, tab)) {
    return agentFailure("WRITE_SCOPE", "The original target changed or was locked. Inspect again.");
  }
}

export function reviewTargetValid(grant: AgentAuthorization, after: PixelDocument) {
  return after.width === grant.scope.mask.width && after.height === grant.scope.mask.height
    && (!grant.group || brushTargetsValid(grant.group.brushes, after))
    && grant.frames.every(frame => !!grant.before.frames[frame]?.id && grant.before.frames[frame].id === after.frames[frame]?.id);
}

export type LayerChange = { frame: number; pixels: number; linkChanged: boolean };
export function layerPixels(doc: PixelDocument, index: number, layerId: string): Pixels | undefined {
  const cel = doc.frames[index]?.cels[layerId];
  return cel ? doc.celStore.get(cel) : undefined;
}

/** Compare actual raster values, including hidden layers, transparent RGB and detached linked cells. */
export function summarizeScopedEdit(grant: AgentAuthorization, after: PixelDocument) {
  const { before, scope, frames } = grant;
  const { layerId, width, height } = scope.mask;
  const changed: LayerChange[] = [];
  const compared = new Map<Pixels | undefined, Map<Pixels | undefined, number>>();
  let total = 0;
  // Review is admitted only after this check. Mutation during render is an invariant violation.
  if (!reviewTargetValid(grant, after)) throw new AppError("WRITE_SCOPE", "Frame identity changed during review.");
  for (const frame of frames) {
    const linkChanged = before.frames[frame].cels[layerId] !== after.frames[frame].cels[layerId];
    const a = layerPixels(before, frame, layerId), b = layerPixels(after, frame, layerId);
    // Linked frames can share both buffers. Count their changes separately
    // in the summary, but compare each buffer pair only once.
    let pixels = a === b ? 0 : compared.get(a)?.get(b);
    if (pixels === undefined) {
      pixels = 0;
      const x = a && pixelWords(a), y = b && pixelWords(b);
      for (let i = 0; i < width * height; i++) if ((x?.[i] ?? 0) !== (y?.[i] ?? 0)) pixels++;
      if (!compared.has(a)) compared.set(a, new Map());
      compared.get(a)!.set(b, pixels);
    }
    if (pixels || linkChanged) changed.push({ frame, pixels, linkChanged });
    total += pixels;
  }
  return { changed, total };
}
