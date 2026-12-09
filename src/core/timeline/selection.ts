export type FrameSelectionState = {
  /** Currently active frame shown on the canvas. */
  activeFrame: number;
  /** Range anchor index used when extending selection with Shift. */
  anchor: number;
  /** Multi-frame selection set (size >= 2); empty when only activeFrame is selected. */
  selected: ReadonlySet<number>;
};

export type FrameSelectModifiers = {
  shift?: boolean;
  toggle?: boolean;
};

function clampIndex(index: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(total - 1, Math.trunc(index)));
}

function normalizeSet(indices: Set<number>, fallbackActive: number): { selected: Set<number>; activeFrame: number } {
  if (indices.size <= 1) {
    const only = indices.size === 1 ? indices.values().next().value! : fallbackActive;
    return { selected: new Set(), activeFrame: only };
  }
  if (indices.has(fallbackActive)) {
    return { selected: indices, activeFrame: fallbackActive };
  }
  // Pick the nearest remaining selected frame when the previously active frame was deselected.
  let nearest = fallbackActive;
  let bestDist = Infinity;
  for (const candidate of indices) {
    const dist = Math.abs(candidate - fallbackActive);
    if (dist < bestDist || (dist === bestDist && candidate < nearest)) {
      bestDist = dist;
      nearest = candidate;
    }
  }
  return { selected: indices, activeFrame: nearest };
}

/**
 * Computes the next timeline frame selection state for plain click, Shift+Click (range from
 * current frame or active anchor), Ctrl/Cmd+Click (non-contiguous toggle), and Ctrl/Cmd+Shift+Click
 * (additive range).
 */
export function selectFrameIndices(
  state: FrameSelectionState,
  target: number,
  total: number,
  modifiers: FrameSelectModifiers = {},
): FrameSelectionState {
  if (total <= 0) return { activeFrame: 0, anchor: 0, selected: new Set() };
  const index = clampIndex(target, total);
  const current = clampIndex(state.activeFrame, total);
  const shift = Boolean(modifiers.shift);
  const toggle = Boolean(modifiers.toggle);

  // Filter any stale indices if frame count shrank.
  const existing = new Set<number>();
  for (const idx of state.selected) {
    if (idx >= 0 && idx < total) existing.add(idx);
  }

  // Plain click: jump to target and reset anchor to target.
  if (!shift && !toggle) {
    return { activeFrame: index, anchor: index, selected: new Set() };
  }

  // When no multi-selection exists yet, Shift ALWAYS anchors from the current active frame
  // rather than a stale anchor (e.g. frame 0 after inserting frames or stepping with hotkeys).
  const effectiveAnchor = existing.size > 0 ? clampIndex(state.anchor, total) : current;

  // Shift+Click (contiguous range) or Ctrl/Cmd+Shift+Click (additive range).
  // Keep the user's current activeFrame in place whenever it remains part of the selection.
  if (shift) {
    const next = toggle
      ? new Set<number>(existing.size > 0 ? existing : [current])
      : new Set<number>();
    const from = Math.min(effectiveAnchor, index);
    const to = Math.max(effectiveAnchor, index);
    for (let i = from; i <= to; i++) next.add(i);
    const normalized = normalizeSet(next, current);
    return {
      activeFrame: normalized.activeFrame,
      anchor: effectiveAnchor,
      selected: normalized.selected,
    };
  }

  // Ctrl/Cmd+Click: non-contiguous toggle.
  // Keep the user's current activeFrame in place unless they explicitly deselect it.
  const next = new Set<number>(existing.size > 0 ? existing : [current]);
  if (next.has(index)) {
    if (next.size <= 1) {
      return { activeFrame: index, anchor: index, selected: new Set() };
    }
    next.delete(index);
    const fallback = index === current ? index : current;
    const normalized = normalizeSet(next, fallback);
    return {
      activeFrame: normalized.activeFrame,
      anchor: normalized.activeFrame,
      selected: normalized.selected,
    };
  }

  next.add(index);
  const normalized = normalizeSet(next, current);
  return {
    activeFrame: normalized.activeFrame,
    anchor: index,
    selected: normalized.selected,
  };
}

/** Returns sorted unique selected frame indices, or `[fallback]` when not multi-selected. */
export function sortedSelectedFrames(selected: ReadonlySet<number>, fallback: number, total: number): number[] {
  const safeFallback = clampIndex(fallback, total);
  if (selected.size > 1 && selected.has(safeFallback)) {
    return [...selected].filter((i) => i >= 0 && i < total).sort((a, b) => a - b);
  }
  return [safeFallback];
}

/** Returns true when `indices` (sorted ascending) form a contiguous range with at least 2 frames. */
export function isContiguousFrames(indices: readonly number[]): boolean {
  if (indices.length < 2) return false;
  for (let i = 1; i < indices.length; i++) {
    if (indices[i] !== indices[i - 1] + 1) return false;
  }
  return true;
}
