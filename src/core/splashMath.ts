export type SplashRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type SplashDockTransform = {
  dx: number;
  dy: number;
  scale: number;
};

/**
 * Computes the exact GPU translate3d + scale delta to fly a centered splash logo
 * (`baseSize × baseSize`) seamlessly onto a target logo rect (e.g. `.titlebar-brand img`).
 */
export function computeSplashDockTransform(
  viewportWidth: number,
  viewportHeight: number,
  target: SplashRect | null,
  baseSize = 72,
): SplashDockTransform {
  const safeBase = Math.max(1, baseSize);
  const startCx = viewportWidth / 2;
  const startCy = viewportHeight / 2;
  const rect = target ?? { x: 17, y: 12, width: 16, height: 16 };
  const endCx = rect.x + rect.width / 2;
  const endCy = rect.y + rect.height / 2;
  return {
    dx: Number((endCx - startCx).toFixed(2)),
    dy: Number((endCy - startCy).toFixed(2)),
    scale: Number((Math.max(4, rect.width) / safeBase).toFixed(4)),
  };
}
