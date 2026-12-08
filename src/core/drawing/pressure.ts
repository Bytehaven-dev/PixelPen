import { clampUnit } from "./color";

export type PressureCurve = "soft" | "linear" | "firm";

export function mapPressure(pressure: number, curve: PressureCurve = "linear"): number {
  if (!Number.isFinite(pressure)) throw new RangeError("Pressure must be finite.");
  const p = clampUnit(pressure);
  if (curve === "soft") return Math.sqrt(p);
  if (curve === "firm") return p * p;
  return p;
}

export function pressureToBrushSize(pressure: number, maxSize: number, curve?: PressureCurve): number {
  if (!Number.isInteger(maxSize) || maxSize < 1 || maxSize > 32) {
    throw new RangeError("The maximum brush size must be an integer between 1 and 32.");
  }
  return 1 + Math.round(mapPressure(pressure, curve) * (maxSize - 1));
}

/** Return 0..maxDensity, in the same units as Bayer coverage. */
export function pressureToDitherDensity(pressure: number, maxDensity = 1, curve?: PressureCurve): number {
  if (!Number.isFinite(maxDensity) || maxDensity < 0 || maxDensity > 1) {
    throw new RangeError("The maximum dither density must be between 0 and 1.");
  }
  return mapPressure(pressure, curve) * maxDensity;
}
