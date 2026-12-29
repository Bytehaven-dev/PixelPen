import type { Pixels } from "../types";

export const material3DChannels = ["base", "height", "normal", "roughness", "metallic", "ao", "emission"] as const;
export type Material3DChannel = typeof material3DChannels[number];
export type Material3DSettings = {
  layers: Record<Material3DChannel, string>;
  normalSource: "height" | "paint";
  strength: number;
  /** Logical size before extrusion. A zero size is valid for a single surface. */
  tileSize: number;
  atlas: boolean;
};

/** RGBA8, albedo and emission in sRGB. Normals are +Y, ORM is linear. */
export type Material3DMaps = {
  width: number;
  height: number;
  base: Pixels;
  normal: Pixels;
  orm: Pixels;
  emission: Pixels;
};
