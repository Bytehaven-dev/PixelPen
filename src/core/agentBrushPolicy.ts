import type { DocTab } from "./workspace";
import type { AgentWriteScope } from "./agentWriteScope";
import { agentScopeInfo, writableAgentLayer } from "./agentWriteScope";
import { recordDiagnostic } from "./diagnostics";

export const MAX_BRUSH_LIMIT = 8;
export const DEFAULT_BRUSH_LIMIT = 3;
const storageKey = "pixelpen.agentBrushLimit";
const largeRasterBytes = 16 * 1024 * 1024;

export function sanitizeBrushLimit(input: unknown): number {
  const value = typeof input === "string" && /^-?\d+$/.test(input.trim()) ? Number(input) : input;
  return typeof value === "number" && Number.isSafeInteger(value)
    ? Math.max(1, Math.min(MAX_BRUSH_LIMIT, value)) : DEFAULT_BRUSH_LIMIT;
}

export function loadBrushLimit(): number {
  try { return sanitizeBrushLimit(localStorage.getItem(storageKey)); }
  catch (error) {
    recordDiagnostic("agent.brushLimit.load", error, null);
    return DEFAULT_BRUSH_LIMIT;
  }
}

export function saveBrushLimit(value: number): void {
  try { localStorage.setItem(storageKey, String(sanitizeBrushLimit(value))); }
  catch (error) { recordDiagnostic("agent.brushLimit.save", error, null); }
}

// Estimate independent work from document metadata only. A scoped task is
// pinned to one layer. The editor separately validates the entire write mask.
function targetCount({ doc }: DocTab, ceiling: number, scope?: AgentWriteScope): number {
  if (scope) {
    // Even a missing frame beyond the suggestion ceiling invalidates the grant.
    const info = agentScopeInfo(doc, scope);
    if (!info?.valid || scope.pixels <= 0 || info.frames.length !== scope.mask.frameIds.length) return 1;
    return Math.min(ceiling, info.frames.length);
  }
  let targets = 0;
  for (let i = 0; i < doc.layers.length && targets < ceiling; i++) {
    if (writableAgentLayer(doc, i)) targets += doc.frames.length;
  }
  return targets;
}

/** New-task advice only. A single frame/layer can still be split into disjoint
 * rectangles up to maxBrushes. Neither number grants write access. */
export function brushPolicy(tab: DocTab, limit: number, scope?: AgentWriteScope) {
  const maxBrushes = sanitizeBrushLimit(limit);
  if (maxBrushes === 1) return { maxBrushes, suggestedBrushes: 1 };
  const { width, height, celStore } = tab.doc;
  // Every accepted step archives all raster cels, including those outside the scope.
  const large = width * height * 4 * celStore.size >= largeRasterBytes;
  const ceiling = Math.min(maxBrushes, large ? 2 : DEFAULT_BRUSH_LIMIT);
  const suggestedBrushes = Math.max(1, Math.min(ceiling, targetCount(tab, ceiling, scope)));
  return { maxBrushes, suggestedBrushes };
}
