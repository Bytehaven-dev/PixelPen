import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Move, Pause, Play } from "lucide-react";
import { Artwork } from "../Artwork";
import { blendPixels, compositeFrame } from "../core/compositor";
import { buildPaletteSwap, findPaletteVariant } from "../core/palette/swap";
import { renderSprite } from "../core/sprites";
import type { Placement, Sequence, Sprite } from "../core/sprites";
import type { PixelDocument } from "../core/types";
import { label as t } from "../ui";

type Props = {
  sprite: Sprite;
  doc?: PixelDocument | null;
  variant?: string | null;
  position?: Placement;
  move?: (next: Placement) => void;
  sequence?: Sequence;
  onFrame?: (index: number) => void;
};

export function SpritePreview({ sprite, doc, position, move, sequence, variant, onFrame }: Props) {
  const [cursor, seek] = useState(0);
  const [playing, play] = useState(false);
  const [solo, setSolo] = useState(false);
  const drag = useRef<{ x: number; y: number; start: Placement } | null>(null);
  const count = sequence?.length ?? sprite.frames.length;
  const step = Math.min(cursor, count - 1);
  const index = sequence?.[step]?.source ?? step;
  const target = sequence?.[step]?.target ?? doc?.activeFrame ?? 0;
  const dest = !solo && doc && position ? doc : null;
  const width = dest?.width ?? sprite.w, height = dest?.height ?? sprite.h;
  const duration = (sequence && doc?.frames[target]?.durationMs) ?? sprite.frames[index].durationMs;

  useEffect(() => {
    if (playing && count > 1) {
      const timer = setTimeout(() => seek((step + 1) % count), duration);
      return () => clearTimeout(timer);
    }
  }, [playing, count, step, duration]);
  useEffect(() => { onFrame?.(index); }, [onFrame, index]);

  const canvas = useMemo(() => dest?.frames[target]
    ? compositeFrame(dest, target, { forExport: true, variantId: variant }) : null, [dest, target, variant]);
  const image = useMemo(() => {
    const pixels = renderSprite(sprite, index, width, height, dest ? position : undefined);
    const skin = dest && findPaletteVariant(dest, variant);
    if (!pixels || !skin) return pixels;
    const layer = new Uint8ClampedArray(pixels.length);
    blendPixels(layer, pixels, 100, "normal", buildPaletteSwap(dest.palette, skin));
    return layer;
  }, [dest, sprite, width, height, index, position, variant]);

  function stepTo(next: number) {
    play(false);
    seek((next + count) % count);
  }

  return <div className="sl-player">
    <div className="sl-stage">
      <div className={"sl-canvas checker checker-slate" + (dest ? " movable" : "")}
        style={{ aspectRatio: width + " / " + height, width: "min(100cqw, calc(100cqh * " + width / height + "))" }}
        onPointerDown={e => {
          if (!dest || !position || !move || e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { x: e.clientX, y: e.clientY, start: position };
        }}
        onPointerMove={e => {
          if (!drag.current || !move || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
          const { x, y, start } = drag.current, rect = e.currentTarget.getBoundingClientRect();
          move({ ...start, x: start.x + Math.round((e.clientX - x) * width / rect.width),
            y: start.y + Math.round((e.clientY - y) * height / rect.height) });
        }}
        onLostPointerCapture={() => { drag.current = null; }}>
        {canvas && <Artwork width={width} height={height} pixels={canvas} />}
        <Artwork width={width} height={height} pixels={image} />
        {dest && position && <i style={{ left: position.x / width * 100 + "%", top: position.y / height * 100 + "%",
          width: sprite.w / width * 100 + "%", height: sprite.h / height * 100 + "%" }} />}
      </div>
      {doc && <button className="sl-isolate" aria-pressed={solo} onClick={() => setSolo(!solo)}>
        {solo ? t("返回画布", "On canvas") : t("仅看素材", "Isolate")}</button>}
      {dest && <span className="sl-drag"><Move size={12} />{t("拖动定位", "Drag to move")}</span>}
    </div>
    <div className="sl-controls">
      <button className="pp-icon" title={t("上一帧", "Previous frame")} disabled={count < 2} onClick={() => stepTo(step - 1)}><ChevronLeft /></button>
      <button className="pp-icon" title={playing ? t("暂停", "Pause") : t("播放", "Play")} aria-pressed={playing}
        disabled={count < 2} onClick={() => play(!playing)}>{playing ? <Pause /> : <Play />}</button>
      <button className="pp-icon" title={t("下一帧", "Next frame")} disabled={count < 2} onClick={() => stepTo(step + 1)}><ChevronRight /></button>
      <input type="range" aria-label={t("预览帧", "Preview frame")} min={1} max={count} disabled={count < 2}
        value={step + 1} onChange={e => stepTo(+e.target.value - 1)} />
      <span>{step + 1} / {count}</span><span>{duration} ms</span>
    </div>
  </div>;
}
