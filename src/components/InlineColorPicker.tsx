import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent } from "react";
import { Plus } from "lucide-react";
import { CollapseChevron, CollapsibleSection } from "./ui/Controls";
import { clampUnit, hsvToRgb, rgbToHsv } from "../core/drawing/color";
import type { HSV } from "../core/drawing/color";
import { formatColor, packRgba, parseColor, unpackRgba } from "../core/palette/color";
import { generateHueShiftedRamp } from "../core/palette/harmony";
import type { Locale } from "../core/settings";
import "./panels.css";

export type ColorPickerTarget = "foreground" | "background";
export type InlineColorPickerProps = {
  foreground: string;
  background: string;
  target: ColorPickerTarget;
  recentColors: readonly string[];
  collapsed: boolean;
  onCollapsedChange: (collapsed: boolean) => void;
  onTargetChange: (target: ColorPickerTarget) => void;
  onColorChange: (target: ColorPickerTarget, hex: string) => void;
  onAddRamp: (colors: string[]) => void;
  onOpenFullPicker?: (target: ColorPickerTarget) => void;
  locale?: Locale;
};

type PickerValue = HSV & { alpha: number };
type RetainedPicker = { hex: string; value: PickerValue };
const AXIS_KEYS: Partial<Record<string, readonly [number, number]>> = {
  ArrowUp: [0, 1], ArrowDown: [0, -1], ArrowLeft: [-1, 0], ArrowRight: [1, 0],
};
const TARGETS = ["foreground", "background"] as const;

function validColor(text: string): string | null {
  try {
    return formatColor(parseColor(text));
  } catch {
    return null;
  }
}

export function InlineColorPicker({
  foreground, background, target, recentColors, collapsed, onCollapsedChange,
  onTargetChange, onColorChange, onAddRamp, onOpenFullPicker, locale = "zh-CN",
}: InlineColorPickerProps) {
  const english = locale === "en-US";
  const pickerId = useId();
  const heading = useRef<HTMLButtonElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [retained, setRetained] = useState<Partial<Record<ColorPickerTarget, RetainedPicker>>>({});
  const [input, setInput] = useState<{ target: ColorPickerTarget; text: string } | null>(null);
  const colors = { foreground, background };
  const color = validColor(colors[target]) ?? "#000000";
  const [r, g, b, alpha] = unpackRgba(parseColor(color));
  const hsv = rgbToHsv([r, g, b]);
  const remembered = retained[target];
  // Keep the chosen hue and SV position through rounding and at black or gray.
  const { h, s, v } = remembered?.hex === color ? remembered.value : hsv;
  const text = input?.target === target ? input.text : color;
  const ramp = useMemo(() => generateHueShiftedRamp(color), [color]);
  const title = english ? "Color picker" : "拾色";
  const rampLabel = english ? "Automatic shade ramp" : "自动冷暖色阶";
  const recentLabel = english ? "Recent colors" : "最近使用颜色";
  const addLabel = english ? "Add ramp to palette" : "添加整条色阶到调色板";

  useLayoutEffect(() => {
    const element = canvas.current;
    const context = element?.getContext("2d");
    if (!element || !context) return;
    const { width, height } = element;
    const saturation = context.createLinearGradient(0, 0, width, 0);
    saturation.addColorStop(0, "#fff");
    saturation.addColorStop(1, `hsl(${h} 100% 50%)`);
    context.fillStyle = saturation;
    context.fillRect(0, 0, width, height);
    const value = context.createLinearGradient(0, 0, 0, height);
    value.addColorStop(0, "#0000");
    value.addColorStop(1, "#000");
    context.fillStyle = value;
    context.fillRect(0, 0, width, height);
  }, [h, collapsed]);

  function update(change: Partial<PickerValue>) {
    const value = { h, s, v, alpha, ...change };
    const hex = formatColor(packRgba(...hsvToRgb(value), value.alpha));
    setRetained((current) => ({ ...current, [target]: { hex, value } }));
    setInput(null);
    if (hex !== color) onColorChange(target, hex);
  }

  function pickPosition(event: PointerEvent<HTMLDivElement>) {
    const { left, top, width, height } = event.currentTarget.getBoundingClientRect();
    update({
      s: clampUnit((event.clientX - left) / width),
      v: 1 - clampUnit((event.clientY - top) / height),
    });
  }

  function choose(hex: string) {
    setInput(null);
    onColorChange(target, hex);
  }

  return <section className="pp-picker" aria-label={title} onKeyDown={(event) => {
    if (event.key !== "Escape" || collapsed) return;
    event.preventDefault();
    event.stopPropagation();
    setInput(null);
    heading.current?.focus();
    onCollapsedChange(true);
  }}>
    <button ref={heading} type="button" className="pp-picker-heading" aria-expanded={!collapsed} aria-controls={pickerId}
      onClick={() => onCollapsedChange(!collapsed)}>
      <CollapseChevron open={!collapsed} size={14} />{title}
    </button>
    <CollapsibleSection id={pickerId} open={!collapsed}>
      <div className="pp-picker-body">
        <div className="pp-picker-controls">
          <div className="pp-sv" role="group" tabIndex={0}
            aria-label={english ? "Saturation and value, use arrow keys to adjust" : "饱和度与明度，使用方向键调整"}
            onPointerDown={(event) => {
              if (event.button !== 0 || !event.isPrimary) return;
              event.currentTarget.focus({ preventScroll: true });
              event.currentTarget.setPointerCapture(event.pointerId);
              pickPosition(event);
            }}
            onPointerMove={(event) => {
              if (event.currentTarget.hasPointerCapture(event.pointerId)) pickPosition(event);
            }}
            onDoubleClick={() => onOpenFullPicker?.(target)}
            onContextMenu={(event) => {
              if (!onOpenFullPicker) return;
              event.preventDefault();
              onOpenFullPicker(target);
            }}
            onKeyDown={(event) => {
              const direction = AXIS_KEYS[event.key];
              if (!direction) return;
              event.preventDefault();
              event.stopPropagation();
              const step = event.shiftKey ? 0.05 : 0.01;
              update({ s: clampUnit(s + direction[0] * step), v: clampUnit(v + direction[1] * step) });
            }}>
            <canvas ref={canvas} width={120} height={72} aria-hidden="true" />
            <span className="pp-sv-cursor" aria-hidden="true" style={{ left: `${s * 100}%`, top: `${(1 - v) * 100}%` }} />
          </div>
          <div className="pp-picker-fields">
            <input type="range" className="pp-hue" min={0} max={360} value={h}
              aria-label={english ? "Hue" : "色相"} aria-valuetext={`${Math.round(h)}°`}
              onChange={(event) => update({ h: event.currentTarget.valueAsNumber })} />
            <input type="range" className="pp-alpha" min={0} max={255} value={alpha}
              style={{ "--pp-opaque": formatColor(packRgba(r, g, b, 255)) } as CSSProperties}
              aria-label={english ? "Opacity" : "不透明度"} aria-valuetext={`${Math.round(alpha * 100 / 255)}%`}
              onChange={(event) => update({ alpha: event.currentTarget.valueAsNumber })} />
            <div className="pp-picker-hex-row">
              {TARGETS.map((item) => {
                const label = item === "foreground" ? (english ? "Foreground" : "前景色") : (english ? "Background" : "背景色");
                return <button type="button" className="pp-color-chip checker checker-slate" key={item}
                  aria-label={label} title={`${label} ${colors[item]}`} aria-pressed={item === target}
                  onClick={() => { setInput(null); onTargetChange(item); }}
                  onDoubleClick={() => onOpenFullPicker?.(item)}
                  onContextMenu={(event) => {
                    if (!onOpenFullPicker) return;
                    event.preventDefault();
                    onOpenFullPicker(item);
                  }}>
                  <span aria-hidden="true" style={{ backgroundColor: colors[item] }} />
                </button>;
              })}
              <input type="text" className="pp-hex" aria-label={english ? "Hex color" : "十六进制颜色"} value={text}
                maxLength={9} spellCheck={false} autoComplete="off" aria-invalid={validColor(text) === null}
                onBlur={() => setInput(null)}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setInput({ target, text: value });
                  const next = validColor(value);
                  if (next && next !== color) onColorChange(target, next);
                }} />
            </div>
          </div>
        </div>
        <div className="pp-ramp" role="group" aria-label={rampLabel}>
          {ramp.map((hex, index) => <button type="button" key={index} className="pp-color-chip checker checker-slate"
            title={hex} aria-label={`${rampLabel} ${index + 1} · ${hex}`}
            aria-pressed={index === 3} onClick={() => choose(hex)}>
            <span aria-hidden="true" style={{ backgroundColor: hex }} />
          </button>)}
          <button type="button" className="pp-icon" aria-label={addLabel} title={addLabel} onClick={() => onAddRamp([...ramp])}>
            <Plus aria-hidden="true" />
          </button>
        </div>
        <div className="pp-recent" role="group" aria-label={recentLabel}>
          {Array.from({ length: 12 }, (_, index) => {
            const hex = recentColors[index];
            return hex ? <button type="button" key={index} className="pp-color-chip checker checker-slate"
              title={hex} aria-label={`${recentLabel} ${index + 1} · ${hex}`} onClick={() => choose(hex)}>
              <span aria-hidden="true" style={{ backgroundColor: hex }} />
            </button> : <span key={index} className="pp-color-empty" aria-hidden="true" />;
          })}
        </div>
      </div>
    </CollapsibleSection>
  </section>;
}

export default InlineColorPicker;
