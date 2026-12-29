import { useLayoutEffect, useRef } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import { FLAT_NORMAL_COLOR, normalBallPoint, normalBallRgb, normalRgbToHex } from "../core/normal/encoding";
import { label } from "../ui";

export type NormalBallPickerProps = {
  value: string;
  onChange: (color: string) => void;
  invertY?: boolean;
};

const size = 111;
const radius = 52;
const center = size / 2;
const pixelCenter = (offset: number, extent: number) => Math.floor(offset * size / extent) + 0.5;

export function NormalBallPicker({ value, onChange, invertY = false }: NormalBallPickerProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const pointer = useRef<number | null>(null);
  const selected = normalBallPoint(value, invertY);

  useLayoutEffect(() => {
    const context = canvas.current?.getContext("2d");
    if (!context) return;
    const image = context.createImageData(size, size);
    for (let y = 0, i = 0; y < size; y++) {
      for (let x = 0; x < size; x++, i += 4) {
        const dx = x + 0.5 - center;
        const dy = y + 0.5 - center;
        const distanceSquared = dx * dx + dy * dy;
        if (distanceSquared >= (radius + 0.5) ** 2) continue;
        const u = dx / radius;
        const v = dy / radius;
        const [r, g, b] = normalBallRgb(u, v, invertY);
        image.data[i] = r;
        image.data[i + 1] = g;
        image.data[i + 2] = b;
        image.data[i + 3] = 255 * Math.min(1, radius + 0.5 - Math.sqrt(distanceSquared));
      }
    }
    context.putImageData(image, 0, 0);
  }, [invertY]);

  function choose(event: PointerEvent<HTMLCanvasElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = (pixelCenter(event.clientX - rect.left, rect.width) - center) / radius;
    const y = (pixelCenter(event.clientY - rect.top, rect.height) - center) / radius;
    onChange(normalRgbToHex(normalBallRgb(x, y, invertY)));
  }

  function start(event: PointerEvent<HTMLCanvasElement>) {
    if (event.button !== 0 || pointer.current !== null) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    pointer.current = event.pointerId;
    choose(event);
  }

  function end(event: PointerEvent<HTMLCanvasElement>) {
    if (pointer.current === event.pointerId) pointer.current = null;
  }

  function onKeyDown(event: KeyboardEvent<HTMLCanvasElement>) {
    const delta = 1 / 16;
    let { x, y } = selected;
    switch (event.key) {
      case "ArrowLeft": x -= delta; break;
      case "ArrowRight": x += delta; break;
      case "ArrowUp": y -= delta; break;
      case "ArrowDown": y += delta; break;
      case "Home": x = y = 0; break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
    onChange(normalRgbToHex(normalBallRgb(x, y, invertY)));
  }

  return <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 6, flexWrap: "wrap" }}>
    <div style={{ position: "relative", flex: "none" }}>
      <canvas ref={canvas} width={size} height={size} tabIndex={0} aria-label={label("法线方向色盘", "Normal direction wheel")}
        title={label("拖动或用方向键选择法线方向", "Drag or use arrow keys to pick normal direction")}
        onPointerDown={start}
        onPointerMove={(event) => { if (pointer.current === event.pointerId) choose(event); }}
        onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end} onKeyDown={onKeyDown}
        style={{ display: "block", borderRadius: "50%", cursor: "crosshair", touchAction: "none" }}
      />
      <span aria-hidden="true" style={{
        position: "absolute", left: center + selected.x * radius, top: center + selected.y * radius,
        width: 9, height: 9, transform: "translate(-50%, -50%)", borderRadius: "50%",
        border: "1px solid white", boxShadow: "0 0 0 1px #181e26", pointerEvents: "none",
      }} />
    </div>
    <div style={{ flex: "1 1 84px", display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", justifyContent: "center" }}>
      <output className="mono" aria-label={label("画笔法线色", "Normal brush color")}
        style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "var(--font-control)" }}>
        <span aria-hidden="true" style={{
          width: 16, height: 16, borderRadius: 3, background: value, border: "1px solid var(--rule)",
        }} />
        {value}
      </output>
      <button type="button" className="pp-panel-btn" onClick={() => onChange(FLAT_NORMAL_COLOR)}
        style={{ fontSize: "var(--font-control)" }} aria-label={label("重置平面法线", "Reset flat normal")}
        title={label("重置画笔为 #8080FF", "Reset brush to #8080FF")}>{label("重置平面", "Reset flat")}</button>
    </div>
  </div>;
}
