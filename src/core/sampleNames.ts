import type { SampleKind } from "./bridge";

export const sampleNames = {
  harbor: ["潮汐灯塔", "Tidewatch"],
  fox: ["林间邮差", "Forest Courier"],
  potion: ["星糖药水", "Starlight Potion"],
} as const satisfies Record<SampleKind, readonly [string, string]>;
