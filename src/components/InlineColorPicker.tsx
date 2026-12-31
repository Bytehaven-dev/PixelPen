import { memo, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent } from "react";
import { Pin, Plus, SlidersHorizontal, Star } from "lucide-react";
import type { RampAnchor } from "./useRampAnchor";
import { CollapseChevron, CollapsibleSection, ScrubNumber, SegmentedControl } from "./ui/Controls";
import { clampUnit, hsvToRgb, rgbToHsv } from "../core/drawing/color";
import type { HSV } from "../core/drawing/color";
import { formatColor, packRgba, parseColor, unpackRgba } from "../core/palette/color";
import { tryNormalizeColor } from "../core/colorInput";
import { tryGenerateHueShiftedRamp } from "../core/palette/harmony";
import type { Locale } from "../core/settings";
import { IconButton } from "../ui";
import "./panels.css";

export type ColorPickerTarget = "foreground" | "background";
export type InlineColorPickerProps = {
  foreground: string;
  background: string;
  target: ColorPickerTarget;
  recentColors: readonly string[];
  favorites: readonly string[];
  favorite: (hex: string) => void;
  anchor: RampAnchor;
  collapsed: boolean;
  onCollapsedChange: (collapsed: boolean) => void;
  onTargetChange: (target: ColorPickerTarget) => void;
  onColorChange: (target: ColorPickerTarget, hex: string, remember?: boolean) => void;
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

export function InlineColorPicker({
  foreground, background, target, recentColors, favorites, favorite, anchor, collapsed, onCollapsedChange,
  onTargetChange, onColorChange, onAddRamp, onOpenFullPicker, locale = "zh-CN",
}: InlineColorPickerProps) {
  const english = locale === "en-US";
  const pickerId = useId();
  const heading = useRef<HTMLButtonElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const svDrag = useRef<{ element: HTMLDivElement; pointerId: number } | null>(null);
  const [retained, setRetained] = useState<Partial<Record<ColorPickerTarget, RetainedPicker>>>({});
  const [input, setInput] = useState<{ target: ColorPickerTarget; text: string; original: string } | null>(null);
  const [view, setView] = useState<"recent" | "favorites">("recent");
  const [channels, setChannels] = useState<"rgb" | "hsv" | null>(null);
  const [channelsOpen, setChannelsOpen] = useState(false);
  const editingChannels = channelsOpen && !collapsed;
  const colors = { foreground, background };
  const color = tryNormalizeColor(colors[target]) ?? "#000000";
  const [r, g, b, alpha] = unpackRgba(parseColor(color));
  const hsv = rgbToHsv([r, g, b]);
  const remembered = retained[target];
  // Keep the chosen hue and SV position through rounding and at black or gray.
  const { h, s, v } = remembered?.hex === color ? remembered.value : hsv;
  const text = input?.target === target ? input.text : color;
  const ramp = useMemo(() => tryGenerateHueShiftedRamp(anchor.base), [anchor.base]);
  const starred = favorites.includes(color);
  const starLabel = starred ? (english ? "Remove favorite" : "取消收藏当前颜色") : (english ? "Favorite current color" : "收藏当前颜色");
  const channelLabel = english ? "Edit RGB or HSV channels" : "编辑 RGB 或 HSV 通道";
  const pinLabel = anchor.pinned ? (english ? "Unpin ramp base" : "解锁色阶基色") : (english ? "Pin ramp base" : "锁定色阶基色");
  const title = english ? "Color picker" : "拾色";
  const rampLabel = english ? "Automatic shade ramp" : "自动冷暖色阶";
  const libraryLabel = view === "recent" ? (english ? "Recent colors" : "最近使用颜色") : (english ? "Favorite colors" : "收藏的颜色");
  const library = view === "recent" ? recentColors : favorites;
  const addLabel = english ? "Add ramp to palette" : "添加整条色阶到调色板";

  useLayoutEffect(() => {
    if (collapsed) {
      const drag = svDrag.current;
      svDrag.current = null;
      if (drag?.element.hasPointerCapture(drag.pointerId)) drag.element.releasePointerCapture(drag.pointerId);
      return;
    }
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
    if (collapsed) return;
    const value = { h, s, v, alpha, ...change };
    const hex = formatColor(packRgba(...hsvToRgb(value), value.alpha));
    setRetained((current) => ({ ...current, [target]: { hex, value } }));
    setInput(null);
    if (hex !== color) onColorChange(target, hex, false);
  }

  function pickPosition(event: PointerEvent<HTMLDivElement>) {
    const { left, top, width, height } = event.currentTarget.getBoundingClientRect();
    update({
      s: clampUnit((event.clientX - left) / width),
      v: 1 - clampUnit((event.clientY - top) / height),
    });
  }

  function choose(hex: string, secondary = false) {
    setInput(null);
    onColorChange(secondary ? "background" : target, hex);
  }

  function changeRGB(index: number, next: number) {
    const values: [number, number, number] = [r, g, b];
    values[index] = next;
    const hsv = rgbToHsv(values);
    update({ ...hsv, h: hsv.s ? hsv.h : h });
  }

  function commitHex() {
    if (input?.target !== target) return;
    const hex = tryNormalizeColor(input.text);
    onColorChange(target, hex ?? input.original, !!hex);
    setInput(null);
  }

  return <section className="pp-picker" aria-label={title} onKeyDown={(event) => {
    if (event.key !== "Escape" || collapsed || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    setInput(null);
    heading.current?.focus();
    onCollapsedChange(true);
  }}>
    <div className="pp-picker-head">
      <button ref={heading} type="button" className="pp-picker-toggle" aria-label={title} data-tip={title} aria-expanded={!collapsed} aria-controls={pickerId}
        onClick={() => onCollapsedChange(!collapsed)}>
        <CollapseChevron open={!collapsed} size={14} />
      </button>
      <div className="pp-picker-hex-row">
        {TARGETS.map((item) => {
          const label = item === "foreground" ? (english ? "Foreground" : "前景色") : (english ? "Background" : "背景色");
          return <button type="button" className="pp-target" key={item}
            aria-label={label} title={`${label} ${colors[item]}`} aria-pressed={item === target}
            onClick={() => { setInput(null); onTargetChange(item); }}
            onDoubleClick={() => onOpenFullPicker?.(item)}
            onContextMenu={(event) => {
              if (!onOpenFullPicker) return;
              event.preventDefault();
              onOpenFullPicker(item);
            }}>
            <span className="checker checker-slate" aria-hidden="true"><i style={{ backgroundColor: colors[item] }} /></span>
            <span className="pp-target-label">{item === "foreground" ? (english ? "FG" : "前景") : (english ? "BG" : "背景")}</span>
          </button>;
        })}
        <input type="text" className="pp-hex" aria-label={english ? "Hex color" : "十六进制颜色"} value={text}
          maxLength={9} spellCheck={false} autoComplete="off" aria-invalid={tryNormalizeColor(text) === null}
          onBlur={commitHex}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); }
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              if (input?.target === target) onColorChange(target, input.original, false);
              setInput(null);
            }
          }}
          onChange={(event) => {
            const value = event.currentTarget.value;
            setInput({ target, text: value, original: input?.original ?? color });
            const next = tryNormalizeColor(value);
            if (next && next !== color) onColorChange(target, next, false);
          }} />
      </div>
      <IconButton icon={Star} className="pp-star" title={starLabel} active={starred}
        click={() => { favorite(color); if (!starred) setView("favorites"); }} />
      <IconButton icon={SlidersHorizontal} title={channelLabel} active={editingChannels}
        click={() => {
          if (collapsed) onCollapsedChange(false);
          // Keep the current mode visible while closing. A fresh edit starts in RGB.
          if (!channelsOpen) setChannels("rgb");
          setChannelsOpen(collapsed || !channelsOpen);
        }} />
    </div>
    <CollapsibleSection id={pickerId} open={!collapsed}>
      <div className="pp-picker-body">
        <div className="pp-picker-controls">
          <div className="pp-sv" role="group" tabIndex={0}
            aria-label={english ? "Saturation and value, use arrow keys to adjust" : "饱和度与明度，使用方向键调整"}
            onPointerDown={(event) => {
              if (collapsed || event.button !== 0 || !event.isPrimary) return;
              event.currentTarget.focus({ preventScroll: true });
              event.currentTarget.setPointerCapture(event.pointerId);
              svDrag.current = { element: event.currentTarget, pointerId: event.pointerId };
              pickPosition(event);
            }}
            onLostPointerCapture={event => {
              if (svDrag.current?.pointerId === event.pointerId) svDrag.current = null;
            }}
            onPointerMove={(event) => {
              if (svDrag.current?.pointerId === event.pointerId && event.currentTarget.hasPointerCapture(event.pointerId)) pickPosition(event);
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
          </div>
        </div>
        <CollapsibleSection open={channelsOpen}>
          {channels && <div className="pp-channels" data-shortcuts-local>
            <button type="button" className="pp-channel-mode" aria-label={english ? "Switch RGB / HSV" : "切换 RGB / HSV"}
              data-tip={english ? "Switch RGB / HSV" : "切换 RGB / HSV"}
              onClick={() => setChannels(channels === "rgb" ? "hsv" : "rgb")}>{channels.toUpperCase()}</button>
            {(channels === "rgb" ? [r, g, b] : [Math.round(h), Math.round(s * 100), Math.round(v * 100)]).map((value, index) => {
              const channel = channels.toUpperCase()[index];
              return <ScrubNumber key={channel} compact disabled={!editingChannels} label={channel} ariaLabel={channel} value={value} min={0}
                max={channels === "rgb" ? 255 : index === 0 ? 360 : 100}
                onChange={(next) => {
                  if (channels === "rgb") changeRGB(index, next);
                  else update(index === 0 ? { h: next } : index === 1 ? { s: next / 100 } : { v: next / 100 });
                }} />;
            })}
            <ScrubNumber compact disabled={!editingChannels} label="A" ariaLabel="Alpha" min={0} max={255} value={alpha}
              onChange={(next) => update({ alpha: next })} />
          </div>}
        </CollapsibleSection>
        {!ramp.ok ? <small role="alert">{ramp.error.message}</small> : <div className="pp-ramp" role="group" aria-label={rampLabel}>
          {ramp.value.map((hex, index) => <button type="button" key={index} className="pp-color-chip checker checker-slate"
            title={hex} aria-label={`${rampLabel} ${index + 1} · ${hex}`}
            aria-pressed={hex === color} onClick={(event) => {
              if (!event.shiftKey || target === "background") anchor.select(hex);
              choose(hex, event.shiftKey);
            }}>
            <span aria-hidden="true" style={{ backgroundColor: hex }} />
          </button>)}
          <button type="button" className="pp-icon" aria-pressed={anchor.pinned} aria-label={pinLabel} data-tip={pinLabel}
            onClick={anchor.toggle}><Pin /></button>
          <button type="button" className="pp-icon" aria-label={addLabel} title={addLabel} onClick={() => onAddRamp([...ramp.value])}>
            <Plus aria-hidden="true" />
          </button>
        </div>}
      </div>
    </CollapsibleSection>
    <div className="pp-picker-history">
      <SegmentedControl size="xs" ariaLabel={english ? "Color history" : "颜色列表"} value={view}
        options={[{ value: "recent", label: english ? "Recent" : "最近" }, { value: "favorites", label: english ? "Stars" : "收藏" }]}
        onChange={setView} />
      <div className="pp-recent" role="group" key={view} aria-label={libraryLabel}>
        {view === "favorites" && !favorites.length
          ? <small>{english ? "No favorites" : "暂无收藏"}</small>
          : library.map((hex, index) => {
            const tip = hex + (favorites.includes(hex)
              ? (english ? " · Right-click to unstar" : " · 右键取消收藏")
              : (english ? " · Right-click to favorite" : " · 右键收藏"));
            return <button type="button" key={hex} className="pp-color-chip checker checker-slate"
              data-tip={tip} aria-label={`${libraryLabel} ${index + 1} · ${hex}`} aria-pressed={hex === color}
              onClick={(e) => choose(hex, e.shiftKey)}
              onContextMenu={(e) => {
                e.preventDefault();
                const chip = e.currentTarget;
                if (view === "favorites" && chip === document.activeElement) {
                  const neighbor = chip.nextElementSibling ?? chip.previousElementSibling;
                  (neighbor instanceof HTMLButtonElement ? neighbor : heading.current)?.focus({ preventScroll: true });
                }
                favorite(hex);
              }}>
              <span aria-hidden="true" style={{ backgroundColor: hex }} />
            </button>;
          })}
      </div>
    </div>
  </section>;
}

export default memo(InlineColorPicker);
