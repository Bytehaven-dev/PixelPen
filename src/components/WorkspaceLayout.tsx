import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { label } from "../ui";
import type { MenuItem } from "../ui";
import "./workspaceLayout.css";

const KEY = "pixelpen.layout.v1";
export type Layout = {
  width: number; timeline: number; layers: number; preview: number;
  collapseTimeline: boolean; hidePreview: boolean; hidePicker: boolean; hidePalette: boolean; pinned: boolean; maximize: boolean;
};
type LayoutSize = "width" | "layers" | "preview";
const limits = { width: [216, 520], layers: [156, 760], preview: [48, 440], timeline: [132, 420] };
function clampSize(key: keyof typeof limits, value: number) {
  const [min, max] = limits[key];
  return Math.round(Math.max(min, Math.min(value, max)));
}
function defaults(): Layout {
  // Zero uses intrinsic sizing until the user drags a divider.
  return { width: 0, timeline: window.innerHeight < 690 ? 143 : 171,
    layers: 0, preview: 0,
    collapseTimeline: false, hidePreview: window.innerHeight < 650, hidePicker: false, hidePalette: false, pinned: true, maximize: false };
}
function loadLayout() {
  const base = defaults();
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    for (const key of ["width", "layers", "preview", "timeline"] as const) {
      if (Number.isFinite(saved?.[key]) && saved[key] > 0) base[key] = clampSize(key, saved[key]);
    }
    for (const key of ["collapseTimeline", "hidePreview", "hidePalette", "hidePicker", "pinned", "maximize"] as const) {
      if (typeof saved?.[key] === "boolean") base[key] = saved[key];
    }
  } catch { /* A restricted storage profile can still use the layout. */ }
  return base;
}

export function useWorkspaceLayout() {
  const [layout, set] = useState(loadLayout);
  function adjust(patch: Partial<Layout>) { set((old) => ({ ...old, ...patch })); }
  useEffect(() => {
    const save = () => {
      try { localStorage.setItem(KEY, JSON.stringify(layout)); } catch { /* best effort */ }
    };
    const timer = window.setTimeout(save, 100);
    window.addEventListener("pagehide", save);
    return () => { window.clearTimeout(timer); window.removeEventListener("pagehide", save); };
  }, [layout]);
  const style = {
    "--inspector-w": layout.width ? `clamp(212px, ${layout.width}px, min(520px, 100vw - var(--rail-w) - 300px))` : undefined,
    "--pp-layer-h": layout.layers ? layout.layers + "px" : undefined,
    "--pp-preview-h": layout.preview ? `min(${layout.preview}px, 35vh)` : undefined,
  } as CSSProperties;
  return { layout, adjust, style };
}
export type LayoutControls = Pick<ReturnType<typeof useWorkspaceLayout>, "layout" | "adjust">;

export function layoutMenu({ layout, adjust }: LayoutControls, open: (tab: "paint" | "tile") => void): MenuItem[] {
  function preset(options: Partial<Layout>, tab: "paint" | "tile" = "paint") {
    adjust({ ...defaults(), ...options });
    open(tab);
  }
  return [
    { text: label("绘制布局", "Drawing layout"), action: () => preset({ width: 308, timeline: 148, hidePreview: true, layers: 296 }) },
    { text: label("动画布局", "Animation layout"), action: () => preset({ width: 300, timeline: 248, preview: 152, hidePicker: true, hidePalette: true, layers: 278 }) },
    { text: label("场景布局", "Scene layout"), action: () => preset({ width: 336, timeline: 148, hidePreview: true }, "tile") },
    null,
    { text: label("固定图层面板", "Pin layers"), checked: layout.pinned, action: () => adjust({ pinned: !layout.pinned }) },
    { text: label("最大化图层面板", "Maximize layers"), checked: layout.maximize,
      action: () => { adjust({ maximize: !layout.maximize }); open("paint"); } },
    { text: label("恢复默认布局", "Reset layout"), action: () => preset({}) },
  ];
}

export function LayoutHandle({ size, title, layout, adjust }: LayoutControls & { size: LayoutSize; title: string }) {
  const drag = useRef<{ id: number; start: number; value: number; before: number } | null>(null);
  const horizontal = size !== "width";
  const [min, max] = limits[size];
  function measured(el: HTMLElement) {
    const panel = size === "width" ? el.parentElement : size === "preview" ? el.previousElementSibling : el.nextElementSibling;
    return Math.round((horizontal ? panel?.clientHeight : panel?.clientWidth) || layout[size]);
  }
  function resize(value: number) {
    const ceiling = size === "width" ? window.innerWidth - 372 : size === "preview" ? window.innerHeight * .35 : max;
    adjust({ [size]: clampSize(size, Math.min(value, ceiling)) });
  }
  return <div className={"pp-layout-handle adjust-" + size} role="separator" tabIndex={0}
    aria-label={title} aria-orientation={horizontal ? "horizontal" : "vertical"} data-tip={title}
    aria-valuemin={min} aria-valuemax={max} aria-valuenow={layout[size] || undefined}
    onDoubleClick={() => adjust({ [size]: defaults()[size] })}
    onPointerDown={(event) => {
      if (event.button || drag.current) return;
      event.preventDefault();
      const el = event.currentTarget;
      drag.current = { id: event.pointerId, start: horizontal ? event.clientY : event.clientX, value: measured(el), before: layout[size] };
      el.setPointerCapture(event.pointerId);
      el.focus({ preventScroll: true });
    }}
    onPointerMove={(event) => {
      const state = drag.current;
      if (state?.id !== event.pointerId) return;
      const diff = (horizontal ? event.clientY : event.clientX) - state.start;
      resize(state.value + diff * (size === "preview" ? 1 : -1));
    }}
    onPointerCancel={() => { if (drag.current) adjust({ [size]: drag.current.before }); drag.current = null; }}
    onLostPointerCapture={() => { drag.current = null; }}
    onKeyDown={(event) => {
      if (event.key === "Escape" && drag.current) {
        adjust({ [size]: drag.current.before });
        event.currentTarget.releasePointerCapture(drag.current.id);
        drag.current = null;
      } else if (event.key === "Home") adjust({ [size]: defaults()[size] });
      else if (event.key === (horizontal ? "ArrowUp" : "ArrowLeft") || event.key === (horizontal ? "ArrowDown" : "ArrowRight")) {
        const sign = event.key === "ArrowUp" || event.key === "ArrowLeft" ? 1 : -1;
        resize(measured(event.currentTarget) + sign * (size === "preview" ? -1 : 1) * (event.shiftKey ? 24 : 8));
      } else return;
      event.preventDefault();
    }} />;
}
