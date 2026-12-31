import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Pencil, Plus, RotateCcw, Star, SwatchBook, Trash2, X } from "lucide-react";
import { Artwork } from "../Artwork";
import { IconButton, label } from "../ui";
import { toolName } from "../shortcuts";
import { SegmentedControl } from "./ui/Controls";
import { applyBrushPreset, builtins, changeToolBrush, defaultBrushForTool, removePreset, validateBrushSettings } from "../core/drawing/brushPresets";
import { paintFreehand } from "../core/drawing/freehand";
import type { BrushLibrary, BrushPreset, FreehandTool } from "../core/drawing/brushPresets";
import { createBrushMask, stampBrush } from "../core/drawing/brushes";
import { stampDither } from "../core/drawing/dither";
import { stampSpray, stampJumble } from "../core/drawing/spray";
import { stampShading } from "../core/drawing/shading";
import "./brushPresets.css";

function sample({ tool, brush }: BrushPreset) {
  const scatter = tool === "spray" || tool === "jumble";
  const h = Math.max(16, scatter ? brush.sprayRadius * 3 : brush.width * 2), w = h * 3;
  const source = new Uint8ClampedArray(w * h * 4);
  const ink = [194, 237, 219, 255] as const;
  if (tool === "eraser" || tool === "shade" || tool === "jumble") {
    for (let i = 0; i < w * h; i++) {
      if (tool !== "jumble" || i % w < w / 2) source.set([88, 150, 135, 255], i * 4);
    }
  }
  const points = Array.from({ length: w - h }, (_, i) =>
    ({ x: Math.floor(h / 2) + i, y: Math.round(h * (0.48 + 0.19 * Math.sin(i / (w - h) * 5.7 + 0.45))) }));
  const mask = createBrushMask(brush.width, brush.shape);
  const options = { radius: brush.sprayRadius, density: brush.sprayDensity / 100, seed: 14 };
  const draw = () => {
    if (tool === "brush" || tool === "eraser") {
      const samples = points.map(point => ({ point }));
      return paintFreehand(source, w, h, tool, samples[0], samples, {
        brush, options: { brush: mask }, color: tool === "eraser" ? [0, 0, 0, 0] : ink,
        background: ink, ramp: [], random: Math.random,
      });
    }
    if (tool === "spray") return stampSpray(source, w, h, points.filter((_, i) => i % 3 === 0), { ...options, foreground: ink });
    if (tool === "jumble") return stampJumble(source, w, h, points, options);
    if (tool === "dither") return stampDither(source, w, h, points, { brush: mask, pattern: brush.pattern, foreground: ink,
      ...(brush.dual ? { mode: "dual", background: [94, 153, 184, 255] } : { mode: "single" }) });
    // The swatch has a single solid source color. Replacement always uses the target ink.
    if (tool === "shade" && brush.shadeMode !== "replace") return stampShading(source, w, h, points, { brush: mask, direction: brush.shadeDirection,
      mode: "auto", valueStep: brush.shadeStrength / 100, hueStep: brush.shadeStrength });
    return stampBrush(source, w, h, points, ink, { brush: mask });
  };
  return { width: w, height: h, pixels: draw().pixels };
}

function Swatch({ preset }: { preset: BrushPreset }) {
  const art = useMemo(() => sample(preset), [preset]);
  return <Artwork {...art} className="brush-swatch" />;
}

type Props = {
  library: BrushLibrary; setLibrary: (library: BrushLibrary) => void;
  tool: FreehandTool; select: (tool: FreehandTool) => void;
};
type Filter = "all" | "favorites" | "recent";

function placeBrushLibrary(button: HTMLElement, panel: HTMLElement, anchor: DOMRect) {
  const gap = 6;
  const rail = button.closest(".workspace")?.querySelector(".rail")?.getBoundingClientRect();
  const canvas = button.closest(".stage-shell")?.querySelector(".canvas-workarea");
  const area = canvas?.getBoundingClientRect();
  const board = canvas?.querySelector(".sprite-board")?.getBoundingClientRect() ?? area;
  // A zoomed or panned board can extend far outside its visible work area.
  const visible = area && board && {
    left: Math.max(area.left, board.left), right: Math.min(area.right, board.right),
    top: Math.max(area.top, board.top), bottom: Math.min(area.bottom, board.bottom),
  };
  const art = visible && visible.left < visible.right && visible.top < visible.bottom ? visible : undefined;
  const top = (rail?.top ?? 0) + gap, bottom = innerHeight - gap, right = innerWidth - gap;
  const railEnd = (rail?.right ?? 0) + gap;
  const idealWidth = panel.offsetWidth, minWidth = Math.min(256, idealWidth);
  const list = panel.querySelector<HTMLElement>(".brush-list")!;
  // Reserve the same space when switching filters, even if the current list is empty.
  const fixed = panel.offsetHeight - list.offsetHeight;
  const idealHeight = fixed + parseFloat(getComputedStyle(list).maxHeight);
  const above = anchor.top - gap - top, below = bottom - anchor.bottom - gap;
  const minHeight = Math.min(fixed + 46, Math.max(above, below));
  const choices: { left: number; y: number; width: number; height: number; up: boolean; overlap: number; distance: number }[] = [];
  function add(left: number, y: number, width: number, height: number, up: boolean) {
    if (width < minWidth || height < minHeight) return;
    const overlap = art ? Math.max(0, Math.min(left + width, art.right) - Math.max(left, art.left))
      * Math.max(0, Math.min(y + height, art.bottom) - Math.max(y, art.top)) : 0;
    const distance = Math.max(0, left - anchor.right, anchor.left - left - width, y - anchor.bottom, anchor.top - y - height);
    choices.push({ left, y, width, height, up, overlap, distance });
  }
  // Try the trigger first, then the free strips around the visible board.
  const strips = [[gap, right, top, bottom]];
  if (art) strips.push([railEnd, art.left - gap, top, bottom], [gap, art.left - gap, top, bottom],
    [art.right + gap, right, top, bottom], [gap, right, top, art.top - gap], [gap, right, art.bottom + gap, bottom]);
  for (const [start, end, minY, maxY] of strips) {
    const width = Math.min(idealWidth, end - start);
    const upEnd = Math.min(anchor.top - gap, maxY), downStart = Math.max(anchor.bottom + gap, minY);
    for (const x of [anchor.left, anchor.right - width]) {
      const left = Math.max(start, Math.min(x, end - width));
      const height = Math.min(upEnd - minY, idealHeight);
      add(left, upEnd - height, width, height, true);
      add(left, downStart, width, Math.min(maxY - downStart, idealHeight), false);
    }
  }
  const height = Math.min(bottom - top, idealHeight);
  const up = above > below;
  const y = Math.max(top, Math.min(up ? anchor.bottom - height : anchor.top, bottom - height));
  const leftWidth = Math.min(idealWidth, anchor.left - 2 * gap);
  add(anchor.left - gap - leftWidth, y, leftWidth, height, up);
  add(anchor.right + gap, y, Math.min(idealWidth, right - anchor.right - gap), height, up);
  const best = choices.sort((a, b) => a.overlap - b.overlap || a.distance - b.distance || b.height - a.height
    || Number(a.left < railEnd) - Number(b.left < railEnd) || b.width - a.width)[0];
  panel.style.left = Math.round(best.left) + "px";
  panel.style.width = Math.floor(best.width) + "px";
  panel.style.maxHeight = Math.floor(best.height) + "px";
  panel.style[best.up ? "bottom" : "top"] = Math.round(best.up ? innerHeight - best.y - best.height : best.y) + "px";
}

export function BrushPresets({ tool, select, library, setLibrary }: Props) {
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<DOMRect>();
  const [filter, setFilter] = useState<Filter>("all");
  const [editing, setEditing] = useState<{ id?: string; name: string }>();
  const [deleting, setDeleting] = useState<string>();
  const title = label("笔刷预设", "Brush presets");
  const brush = library.tools[tool] ?? defaultBrushForTool(tool);
  const current = useMemo(() => validateBrushSettings(tool, brush), [tool, brush]);
  const scatter = tool === "spray" || tool === "jumble";
  function dismiss() {
    setAnchor(undefined);
    setEditing(undefined);
    setDeleting(undefined);
  }
  useLayoutEffect(() => {
    if (!anchor || !trigger.current || !panel.current) return;
    placeBrushLibrary(trigger.current, panel.current, anchor);
    panel.current.focus({ preventScroll: true });
    function outside(event: Event) {
      const target = event.target as Node;
      if (!trigger.current?.contains(target) && !panel.current?.contains(target)) dismiss();
    }
    function dismissForLayout() {
      if (panel.current?.contains(document.activeElement)) trigger.current?.focus({ preventScroll: true });
      dismiss();
    }
    function onScroll(event: Event) {
      const button = trigger.current;
      if (!button || !(event.target instanceof Node) || !event.target.contains(button)) return;
      const rect = button.getBoundingClientRect();
      if (rect.left === anchor?.left && rect.top === anchor.top) return;
      dismissForLayout();
    }
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", dismissForLayout);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", dismissForLayout);
    };
  }, [anchor]);
  function save() {
    const name = editing?.name.trim();
    if (!editing || !name) return;
    if (editing.id) {
      setLibrary({ ...library, saved: library.saved.map((item) => item.id === editing.id ? { ...item, name } : item) });
    } else {
      if (!current.ok) return;
      const item = { id: crypto.randomUUID(), name, tool, brush };
      setLibrary(applyBrushPreset({ ...library, saved: [item, ...library.saved] }, item));
      setFilter("all");
      panel.current?.querySelector(".brush-list")?.scrollTo(0, 0);
    }
    setEditing(undefined);
    panel.current?.focus();
  }
  const all = [...library.saved, ...builtins];
  const currentId = anchor && library.recent.find((id) => {
    const item = all.find((entry) => entry.id === id);
    return item?.tool === tool && JSON.stringify(item.brush) === JSON.stringify(brush);
  });
  const presets = filter === "all" ? all : library[filter].map((id) => all.find((item) => item.id === id)!).filter(Boolean);
  return <>
    <button ref={trigger} type="button" className={"pp-chip brush-trigger" + (anchor ? " is-on" : "")}
      aria-label={title} aria-haspopup="dialog" aria-expanded={!!anchor} data-tip={title}
      onClick={() => anchor ? dismiss() : setAnchor(trigger.current!.getBoundingClientRect())}>
      <SwatchBook size={13} /><span>{label("预设", "Presets")}</span>
    </button>
    {anchor && createPortal(
      <div ref={panel} role="dialog" aria-label={title} tabIndex={-1} data-shortcuts-local className="brush-library"
        onWheel={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
          e.preventDefault();
          e.stopPropagation();
          if (editing || deleting) { setEditing(undefined); setDeleting(undefined); panel.current?.focus(); }
          else { dismiss(); trigger.current?.focus(); }
        }}>
        <header><strong>{title}</strong>
          <span>{toolName(tool)} · {scatter ? "R" + brush.sprayRadius : brush.width} px</span>
          <IconButton icon={RotateCcw} title={label("重置当前工具", "Reset current tool")} click={() => {
            setLibrary(changeToolBrush(library, tool, defaultBrushForTool(tool))); dismiss(); select(tool);
          }} />
          <IconButton icon={X} title={label("关闭", "Close")} click={() => { dismiss(); trigger.current?.focus(); }} />
        </header>
        <SegmentedControl size="sm" fullWidth ariaLabel={label("筛选预设", "Filter presets")} value={filter}
          options={[{ value: "all", label: label("全部", "All") }, { value: "favorites", label: label("收藏", "Favorites") },
            { value: "recent", label: label("最近使用", "Recent") }]}
          onChange={(next) => { setFilter(next as Filter); setDeleting(undefined); }} />
        <div key={filter} className="brush-list">
          {presets.map((item) => {
            const { id, tool: mode, brush: settings } = item;
            const name = label(item.name, item.english ?? item.name);
            const favorite = library.favorites.includes(id);
            const radius = mode === "spray" || mode === "jumble";
            const active = currentId === id;
            const checked = validateBrushSettings(mode, settings);
            return <div key={id} className="brush-row" data-current={active || undefined}>
              <button className="brush-pick" type="button" aria-label={name} disabled={!checked.ok}
                data-tip={checked.ok ? name : checked.error.message} onClick={() => {
                setLibrary(applyBrushPreset(library, item)); dismiss(); select(mode);
              }}>
                {checked.ok && <Swatch preset={item} />}
                <span><b>{name}</b><small>{checked.ok
                  ? toolName(mode) + " · " + (radius ? "R" + settings.sprayRadius : settings.width) + " px"
                  : checked.error.message}</small></span>
              </button>
              {deleting === id ? <>
                <button type="button" className="brush-remove" onClick={() => {
                  setLibrary(removePreset(library, id)); setDeleting(undefined); panel.current?.focus();
                }}>{label("确认删除", "Remove")}</button>
                <IconButton icon={X} title={label("取消", "Cancel")} click={() => setDeleting(undefined)} />
              </> : <>
                {!item.english && <>
                  <IconButton icon={Pencil} title={label("重命名 ", "Rename ") + name} click={() => setEditing({ id, name })} />
                  <IconButton icon={Trash2} title={label("删除 ", "Delete ") + name} click={() => {
                    // Replacing the focused button would send Delete and Escape to the canvas.
                    panel.current?.focus({ preventScroll: true });
                    setDeleting(id);
                    setEditing(undefined);
                  }} />
                </>}
                <IconButton icon={Star} title={(favorite ? label("取消收藏 ", "Unfavorite ") : label("收藏 ", "Favorite ")) + name}
                  active={favorite} className="brush-favorite" click={() => {
                    if (filter === "favorites") panel.current?.focus({ preventScroll: true });
                    setLibrary({ ...library,
                      favorites: favorite ? library.favorites.filter((key) => key !== id) : [id, ...library.favorites] });
                  }} />
              </>}
            </div>;
          })}
          {!presets.length && <p>{filter === "recent" ? label("尚未使用预设", "No recent presets")
            : label("点星标收藏预设", "Star a preset to save it here")}</p>}
        </div>
        {!current.ok && !editing?.id && <output role="alert">{current.error.message}</output>}
        {editing ? <form onSubmit={(e) => { e.preventDefault(); save(); }}>
          <input key={editing.id} autoFocus aria-label={label("预设名称", "Preset name")} placeholder={label("预设名称", "Preset name")}
            maxLength={40} value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })}
            onFocus={(e) => e.target.select()} />
          <button className="brush-confirm" disabled={!editing.name.trim() || (!editing.id && !current.ok)} type="submit"><Check size={13} />{label("保存", "Save")}</button>
          <IconButton icon={X} title={label("取消", "Cancel")} click={() => { setEditing(undefined); panel.current?.focus(); }} />
        </form> : <button type="button" className="brush-save" disabled={!current.ok} onClick={() => {
          setEditing({ name: "" }); setDeleting(undefined);
        }}><Plus size={14} />{label("保存当前笔刷", "Save current brush")}</button>}
      </div>, document.body)}
  </>;
}
