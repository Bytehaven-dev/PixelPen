import { Artwork } from "../Artwork";
import type { Pixels, TileCollision } from "../core/types";

export const tileCollisions: ReadonlyArray<[TileCollision, string, string]> = [
  ["none", "无", "None"], ["full", "整格", "Full"], ["slopeL", "左斜坡", "Slope L"], ["slopeR", "右斜坡", "Slope R"], ["customRect", "自定义矩形", "Custom rect"],
];

const THUMB_STYLE = { maxWidth: "100%", maxHeight: "100%", objectFit: "contain", imageRendering: "pixelated" } as const;

export function TileThumbnail({ pixels, tileW, tileH }: { pixels?: Pixels; tileW: number; tileH: number }) {
  return <Artwork pixels={pixels ?? null} width={tileW} height={tileH} maxSide={32} integerUpscale style={THUMB_STYLE} />;
}
