export type AspectPreviewMetrics = {
  boxWidth: number;
  boxHeight: number;
  ratioLabel: string;
  totalPixels: number;
  cellsX: number;
  cellsY: number;
};

export type TooltipRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type TooltipSize = {
  width: number;
  height: number;
};

export type TooltipViewport = {
  width: number;
  height: number;
};

export type TooltipSide = "bottom" | "top" | "right" | "left";

export type TooltipPlacement = {
  left: number;
  top: number;
  side: TooltipSide;
};

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

/** Computes scaled wireframe dimensions, simplified ratio, and grid density for canvas previews. */
export function computeAspectPreview(
  width: number,
  height: number,
  maxBoxWidth = 104,
  maxBoxHeight = 76,
): AspectPreviewMetrics {
  const safeW = Number.isFinite(width) && width > 0 ? Math.round(width) : 1;
  const safeH = Number.isFinite(height) && height > 0 ? Math.round(height) : 1;
  const scale = Math.min(maxBoxWidth / safeW, maxBoxHeight / safeH);
  const boxWidth = Math.max(18, Math.round(safeW * scale));
  const boxHeight = Math.max(18, Math.round(safeH * scale));
  const divisor = gcd(safeW, safeH);
  const rw = safeW / divisor;
  const rh = safeH / divisor;
  const ratioLabel = rw <= 32 && rh <= 32
    ? `${rw}:${rh}`
    : `${(safeW / safeH).toFixed(2).replace(/\.?0+$/, "")}:1`;
  const cellsX = Math.max(2, Math.min(12, Math.round(boxWidth / 12)));
  const cellsY = Math.max(2, Math.min(10, Math.round(boxHeight / 12)));
  return {
    boxWidth,
    boxHeight,
    ratioLabel,
    totalPixels: safeW * safeH,
    cellsX,
    cellsY,
  };
}

/** Calculates a clamped scrub value from horizontal pointer delta. */
export function computeScrubValue(
  startValue: number,
  deltaPx: number,
  min: number,
  max: number,
  step = 1,
  pixelsPerStep = 6,
): number {
  if (!Number.isFinite(startValue) || !Number.isFinite(deltaPx)) return min;
  const safeStep = step > 0 ? step : 1;
  const safePps = pixelsPerStep > 0 ? pixelsPerStep : 6;
  const steps = Math.trunc(deltaPx / safePps);
  const raw = startValue + steps * safeStep;
  const clamped = Math.min(max, Math.max(min, raw));
  const precision = Math.max(0, (String(safeStep).split(".")[1] ?? "").length);
  return Number(clamped.toFixed(precision));
}

/** Computes a safe 0–100 fill percentage for custom slider tracks. */
export function sliderFillPercent(value: number, min: number, max: number): number {
  if (!Number.isFinite(value) || max <= min) return 0;
  const ratio = (value - min) / (max - min);
  return Math.max(0, Math.min(100, Number((ratio * 100).toFixed(2))));
}

/** Splits a composite tooltip string ("Action · Ctrl+S") into label and optional shortcut badge. */
export function splitTooltipContent(raw: string): { text: string; keys?: string } {
  const trimmed = raw.trim();
  const separator = trimmed.lastIndexOf(" · ");
  if (separator < 1) return { text: trimmed };
  const head = trimmed.slice(0, separator).trim();
  const tail = trimmed.slice(separator + 3).trim();
  const looksLikeShortcut = /^(?:(?:Ctrl|Cmd|Alt|Shift|Meta|⌘|⌥|⇧)\+)*[A-Za-z0-9[\],.\-/+]+(?:\s*\/\s*(?:(?:Ctrl|Cmd|Alt|Shift|Meta|⌘|⌥|⇧)\+)*[A-Za-z0-9[\],.\-/+]+)*$|^(?:F\d{1,2}|Esc|Enter|Space|Delete|Tab)$/i.test(tail);
  if (!looksLikeShortcut) return { text: trimmed };
  return { text: head, keys: tail };
}

/** Places a tooltip near its anchor while clamping within viewport bounds and flipping if needed. */
export function computeTooltipPlacement(
  anchor: TooltipRect,
  tip: TooltipSize,
  viewport: TooltipViewport,
  preferred: TooltipSide = "bottom",
  gap = 7,
  margin = 8,
): TooltipPlacement {
  const anchorRight = anchor.left + anchor.width;
  const anchorBottom = anchor.top + anchor.height;
  const clampX = (x: number) => Math.max(margin, Math.min(x, viewport.width - tip.width - margin));
  const clampY = (y: number) => Math.max(margin, Math.min(y, viewport.height - tip.height - margin));

  const trySide = (side: TooltipSide): { left: number; top: number; fits: boolean } => {
    if (side === "bottom") {
      const top = anchorBottom + gap;
      return { left: clampX(anchor.left + (anchor.width - tip.width) / 2), top, fits: top + tip.height + margin <= viewport.height };
    }
    if (side === "top") {
      const top = anchor.top - tip.height - gap;
      return { left: clampX(anchor.left + (anchor.width - tip.width) / 2), top, fits: top >= margin };
    }
    if (side === "right") {
      const left = anchorRight + gap;
      return { left, top: clampY(anchor.top + (anchor.height - tip.height) / 2), fits: left + tip.width + margin <= viewport.width };
    }
    const left = anchor.left - tip.width - gap;
    return { left, top: clampY(anchor.top + (anchor.height - tip.height) / 2), fits: left >= margin };
  };

  const order: TooltipSide[] = preferred === "right"
    ? ["right", "left", "bottom", "top"]
    : preferred === "top"
      ? ["top", "bottom", "right", "left"]
      : preferred === "left"
        ? ["left", "right", "bottom", "top"]
        : ["bottom", "top", "right", "left"];

  for (const side of order) {
    const candidate = trySide(side);
    if (candidate.fits) return { left: Math.round(candidate.left), top: Math.round(candidate.top), side };
  }
  const fallback = trySide(preferred);
  return {
    left: Math.round(clampX(fallback.left)),
    top: Math.round(clampY(fallback.top)),
    side: preferred,
  };
}

export type DragItemMetric = {
  left: number;
  width: number;
};

/**
 * Computes the insertion slot (0..metrics.length) symmetrically for both leftward and
 * rightward drags by testing the dragged ghost's leading edge against each neighbor's center.
 */
export function computeReorderSlot(
  metrics: readonly DragItemMetric[],
  from: number,
  ghostLeft: number,
): number {
  const count = metrics.length;
  if (from < 0 || from >= count) return 0;
  const dragged = metrics[from];
  const delta = ghostLeft - dragged.left;
  if (delta > 0) {
    const ghostRight = ghostLeft + dragged.width;
    let target = from;
    while (target + 1 < count) {
      const next = metrics[target + 1];
      if (ghostRight >= next.left + next.width / 2) target++;
      else break;
    }
    return target > from ? target + 1 : from;
  }
  if (delta < 0) {
    let target = from;
    while (target - 1 >= 0) {
      const prev = metrics[target - 1];
      if (ghostLeft <= prev.left + prev.width / 2) target--;
      else break;
    }
    return target;
  }
  return from;
}

/**
 * Computes the live horizontal displacement (px) for item `index` while dragging `from`
 * to insertion `slot` (0..metrics.length). Both directions slide intervening items by a full slot width.
 */
export function computeReorderShift(
  metrics: readonly DragItemMetric[],
  from: number,
  slot: number,
  index: number,
  gap: number,
): number {
  const count = metrics.length;
  if (from < 0 || from >= count || index < 0 || index >= count || slot < 0 || slot > count) return 0;
  const targetIndex = slot > from ? slot - 1 : slot;
  if (targetIndex === from) return 0;
  const dragged = metrics[from];
  const step = dragged.width + gap;
  if (index === from) {
    const target = metrics[targetIndex];
    return targetIndex > from
      ? (target.left + target.width) - (dragged.left + dragged.width)
      : target.left - dragged.left;
  }
  if (targetIndex > from && index > from && index <= targetIndex) return -step;
  if (targetIndex < from && index >= targetIndex && index < from) return step;
  return 0;
}

/**
 * Computes the exact circular reveal radius (px) from origin `(x, y)` needed to cover
 * all four corners of a `(width x height)` viewport cleanly during a theme transition.
 */
export function computeThemeTransitionRadius(
  x: number,
  y: number,
  width: number,
  height: number,
): number {
  const safeW = Number.isFinite(width) && width > 0 ? width : 0;
  const safeH = Number.isFinite(height) && height > 0 ? height : 0;
  const clampedX = Number.isFinite(x) ? Math.max(0, Math.min(x, safeW)) : safeW / 2;
  const clampedY = Number.isFinite(y) ? Math.max(0, Math.min(y, safeH)) : safeH / 2;
  return Math.ceil(Math.hypot(Math.max(clampedX, safeW - clampedX), Math.max(clampedY, safeH - clampedY)));
}
