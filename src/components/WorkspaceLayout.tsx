import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { label } from "../ui";
import type { MenuItem } from "../ui";
import { clampSize, defaultLayout, limits, readWorkspace, selectLayout } from "../core/inspector";
import type { Layout, LayoutPreset } from "../core/inspector";
import "./workspaceLayout.css";

export type { Layout } from "../core/inspector";

const KEY = "pixelpen.layout.v1";
type LayoutSize = "width" | "layers" | "preview";
function defaults() { return defaultLayout(window.innerHeight); }

function loadLayout() {
  let stored: unknown;
  try { stored = JSON.parse(localStorage.getItem(KEY) ?? "{}"); } catch { /* Use defaults. */ }
  return readWorkspace(stored, window.innerHeight);
}

export function useWorkspaceLayout() {
  const [workspace, set] = useState(loadLayout);
  const { layout, preset, followInspector } = workspace;
  function adjust(patch: Partial<Layout>) {
    set(old => ({ ...old, layout: { ...old.layout, ...patch } }));
  }
  function select(preset: LayoutPreset) {
    const height = window.innerHeight;
    set(old => selectLayout(old, preset, height));
  }
  function reset() {
    const layout = defaults();
    set(old => ({ ...selectLayout(old, "standard", window.innerHeight), layout }));
  }
  function toggleFollow() { set(old => ({ ...old, followInspector: !old.followInspector })); }
  useEffect(() => {
    const save = () => {
      const { layout, ...preferences } = workspace;
      try { localStorage.setItem(KEY, JSON.stringify({ ...layout, ...preferences })); } catch { /* best effort */ }
    };
    const timer = window.setTimeout(save, 100);
    window.addEventListener("pagehide", save);
    return () => { window.clearTimeout(timer); window.removeEventListener("pagehide", save); };
  }, [workspace]);
  const style = {
    "--inspector-w": layout.width ? `clamp(212px, ${layout.width}px, min(520px, 100vw - var(--rail-w) - 300px))` : undefined,
    "--pp-layer-h": layout.layers ? layout.layers + "px" : undefined,
    "--pp-preview-h": layout.preview ? `min(${layout.preview}px, 35vh)` : undefined,
  } as CSSProperties;
  return { layout, adjust, style, preset, select, reset, toggleFollow, followInspector };
}
export type LayoutControls = Pick<ReturnType<typeof useWorkspaceLayout>, "layout" | "adjust">;

export function layoutMenu(controls: ReturnType<typeof useWorkspaceLayout>, open: (tab: "paint" | "tile") => void): MenuItem[] {
  const { layout, adjust, preset, select, reset, followInspector, toggleFollow } = controls;
  function item(key: LayoutPreset, text: string) {
    const checked = preset === key;
    return { text, keywords: "布局预设 layout preset", checked, action: () => {
      if (checked) return;
      select(key);
      open(key === "scene" ? "tile" : "paint");
    } };
  }
  return [
    item("standard", label("标准布局", "Standard layout")),
    item("drawing", label("绘制布局", "Drawing layout")),
    item("animation", label("动画布局", "Animation layout")),
    item("scene", label("场景布局", "Scene layout")),
    null,
    { text: label("检查器跟随工具和图层", "Follow tools and layers"), checked: followInspector, action: toggleFollow },
    { text: label("固定图层面板", "Pin layers"), checked: layout.pinned, action: () => adjust({ pinned: !layout.pinned }) },
    { text: label("最大化图层面板", "Maximize layers"), checked: layout.maximize,
      action: () => { adjust({ maximize: !layout.maximize }); open("paint"); } },
    { text: label("恢复默认布局", "Reset layout"), action: () => { reset(); open("paint"); } },
  ];
}

export function LayoutHandle({ size, title, layout, adjust }: LayoutControls & { size: LayoutSize; title: string }) {
  const drag = useRef<{ id: number; start: number; value: number; before: number } | null>(null);
  const horizontal = size !== "width";
  const [min, max] = limits[size];
  function measured(el: HTMLElement) {
    const panel = size === "width" ? el.parentElement : size === "preview" ? el.previousElementSibling : el.nextElementSibling;
    const rect = panel?.getBoundingClientRect();
    return Math.round((horizontal ? rect?.height : rect?.width) || layout[size]);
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
