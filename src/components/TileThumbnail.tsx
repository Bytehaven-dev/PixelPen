import { useLayoutEffect, useRef } from "react";
import type { Pixels, TileCollision } from "../core/types";

export const tileCollisions: ReadonlyArray<[TileCollision, string, string]> = [
  ["none", "无", "None"], ["full", "整格", "Full"], ["slopeL", "左斜坡", "Slope L"], ["slopeR", "右斜坡", "Slope R"], ["customRect", "自定义矩形", "Custom rect"],
];

export function TileThumbnail({ pixels, tileW, tileH }: { pixels?: Pixels; tileW: number; tileH: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const scale = 32 / Math.max(tileW, tileH);
  const width = Math.max(1, Math.round(tileW * scale));
  const height = Math.max(1, Math.round(tileH * scale));
  useLayoutEffect(() => {
    const ctx = canvas.current?.getContext("2d");
    if (!ctx) return;
    const thumbnail = ctx.createImageData(width, height);
    if (pixels) {
      for (let y = 0, to = 0; y < height; y++) {
        const fromY = Math.floor((y + 0.5) * tileH / height) * tileW;
        for (let x = 0; x < width; x++, to += 4) {
          const source = (fromY + Math.floor((x + 0.5) * tileW / width)) * 4;
          thumbnail.data.set(pixels.subarray(source, source + 4), to);
        }
      }
    }
    ctx.putImageData(thumbnail, 0, 0);
  }, [pixels, width, height, tileW, tileH]);
  return <canvas ref={canvas} width={width} height={height} aria-hidden="true"
    style={{ maxWidth: "100%", maxHeight: "100%", objectFit: "contain", imageRendering: "pixelated" }} />;
}
