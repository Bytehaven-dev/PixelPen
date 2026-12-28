export type CanvasGuide = {
  id: string;
  axis: "x" | "y";
  pos: number;
};

export type GuidesState = {
  items: CanvasGuide[];
  visible: boolean;
  locked: boolean;
  snap: boolean;
};

export function defaultGuidesState(): GuidesState {
  return { items: [], visible: true, locked: false, snap: true };
}

/** Keep off-canvas guides in view state so undoing a crop restores them. */
export function canvasGuides(guides: GuidesState | undefined, width: number, height: number): CanvasGuide[] {
  return guides?.visible ? guides.items.filter(g => g.pos >= 0 && g.pos <= (g.axis === "x" ? width : height)) : [];
}

/** Snaps a coordinate (or box leading/trailing edge) to the nearest guide on the same axis. */
export function snapValueToGuides(
  value: number,
  guides: readonly CanvasGuide[],
  axis: "x" | "y",
  threshold = 1,
): number {
  let best = value;
  let bestDist = threshold + 0.0001;
  for (const g of guides) {
    if (g.axis !== axis) continue;
    const dist = Math.abs(value - g.pos);
    if (dist < bestDist) {
      bestDist = dist;
      best = g.pos;
    }
  }
  return best;
}

/** Snaps a moving box `[pos, pos + size]` so either its leading edge, trailing edge, or center aligns to a guide. */
export function snapBoxToGuides(
  pos: number,
  size: number,
  guides: readonly CanvasGuide[],
  axis: "x" | "y",
  threshold = 1,
): number {
  let bestPos = pos;
  let bestDist = threshold + 0.0001;
  for (const g of guides) {
    if (g.axis !== axis) continue;
    const candidates = [
      { delta: Math.abs(pos - g.pos), snapped: g.pos },
      { delta: Math.abs(pos + size - g.pos), snapped: g.pos - size },
    ];
    for (const c of candidates) {
      if (c.delta < bestDist) {
        bestDist = c.delta;
        bestPos = c.snapped;
      }
    }
  }
  return bestPos;
}

export function createCenterGuides(width: number, height: number): CanvasGuide[] {
  return [
    { id: `guide_x_${Date.now()}`, axis: "x", pos: Math.round(width / 2) },
    { id: `guide_y_${Date.now() + 1}`, axis: "y", pos: Math.round(height / 2) },
  ];
}
