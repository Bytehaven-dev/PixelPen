import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Brush, Check, Pencil, Plus, RotateCcw, Star, Trash2, X } from "lucide-react";
import { Artwork } from "../Artwork";
import { IconButton, label } from "../ui";
import { toolName } from "../shortcuts";
import { SegmentedControl } from "./ui/Controls";
import { applyBrushPreset, builtins, changeToolBrush, initialBrush, removePreset } from "../core/drawing/brushPresets";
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
    if (tool === "spray") return stampSpray(source, w, h, points.filter((_, i) => i % 3 === 0), { ...options, foreground: ink });
    if (tool === "jumble") return stampJumble(source, w, h, points, options);
    if (tool === "dither") return stampDither(source, w, h, points, { brush: mask, pattern: brush.pattern, foreground: ink,
      ...(brush.dual ? { mode: "dual", background: [94, 153, 184, 255] } : { mode: "single" }) });
    if (tool === "shade") return stampShading(source, w, h, points, { brush: mask, direction: brush.shadeDirection,
      mode: "auto", valueStep: brush.shadeStrength / 100, hueStep: brush.shadeStrength });
    return stampBrush(source, w, h, points, tool === "eraser" ? [0, 0, 0, 0] : ink, { brush: mask });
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

export function BrushPresets({ tool, select, library, setLibrary }: Props) {
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<DOMRect>();
  const [filter, setFilter] = useState<Filter>("all");
  const [editing, setEditing] = useState<{ id?: string; name: string }>();
  const [deleting, setDeleting] = useState<string>();
  const title = label("笔刷预设", "Brush presets");
  const brush = library.tools[tool] ?? initialBrush;
  const scatter = tool === "spray" || tool === "jumble";
  function dismiss() {
    setAnchor(undefined);
    setEditing(undefined);
    setDeleting(undefined);
  }
  useEffect(() => {
    if (!anchor) return;
    panel.current?.focus({ preventScroll: true });
    function outside(event: Event) {
      const target = event.target as Node;
      if (!trigger.current?.contains(target) && !panel.current?.contains(target)) dismiss();
    }
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    window.addEventListener("resize", dismiss);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
      window.removeEventListener("resize", dismiss);
    };
  }, [anchor]);
  function save() {
    const name = editing?.name.trim();
    if (!editing || !name) return;
    if (editing.id) {
      setLibrary({ ...library, saved: library.saved.map((item) => item.id === editing.id ? { ...item, name } : item) });
    } else {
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
  const up = anchor && anchor.top > window.innerHeight - anchor.bottom;
  return <>
    <button ref={trigger} type="button" className={"pp-chip brush-trigger" + (anchor ? " is-on" : "")}
      aria-label={title} aria-haspopup="dialog" aria-expanded={!!anchor} data-tip={title}
      onClick={() => anchor ? dismiss() : setAnchor(trigger.current!.getBoundingClientRect())}>
      <Brush size={13} /><span>{label("预设", "Presets")}</span>
    </button>
    {anchor && createPortal(
      <div ref={panel} role="dialog" aria-label={title} tabIndex={-1} data-shortcuts-local className="brush-library"
        style={{ left: Math.max(6, Math.min(anchor.left, window.innerWidth - 342)),
          maxHeight: (up ? anchor.top : window.innerHeight - anchor.bottom) - 14,
          ...(up ? { bottom: window.innerHeight - anchor.top + 6 } : { top: anchor.bottom + 6 }) }}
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
            setLibrary(changeToolBrush(library, tool, initialBrush)); dismiss(); select(tool);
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
            return <div key={id} className="brush-row" data-current={active || undefined}>
              <button className="brush-pick" type="button" aria-label={name} data-tip={name} onClick={() => {
                setLibrary(applyBrushPreset(library, item)); dismiss(); select(mode);
              }}>
                <Swatch preset={item} />
                <span><b>{name}</b><small>{toolName(mode)} · {radius ? "R" + settings.sprayRadius : settings.width} px</small></span>
              </button>
              {deleting === id ? <>
                <button type="button" className="brush-remove" onClick={() => {
                  setLibrary(removePreset(library, id)); setDeleting(undefined); panel.current?.focus();
                }}>{label("确认删除", "Remove")}</button>
                <IconButton icon={X} title={label("取消", "Cancel")} click={() => setDeleting(undefined)} />
              </> : <>
                {!item.english && <>
                  <IconButton icon={Pencil} title={label("重命名 ", "Rename ") + name} click={() => setEditing({ id, name })} />
                  <IconButton icon={Trash2} title={label("删除 ", "Delete ") + name} click={() => { setDeleting(id); setEditing(undefined); }} />
                </>}
                <IconButton icon={Star} title={(favorite ? label("取消收藏 ", "Unfavorite ") : label("收藏 ", "Favorite ")) + name}
                  active={favorite} className="brush-favorite" click={() => setLibrary({ ...library,
                    favorites: favorite ? library.favorites.filter((key) => key !== id) : [id, ...library.favorites] })} />
              </>}
            </div>;
          })}
          {!presets.length && <p>{filter === "recent" ? label("尚未使用预设", "No recent presets")
            : label("点击预设旁的星标即可收藏", "Click the star to add a favorite")}</p>}
        </div>
        {editing ? <form onSubmit={(e) => { e.preventDefault(); save(); }}>
          <input key={editing.id} autoFocus aria-label={label("预设名称", "Preset name")} placeholder={label("输入预设名称", "Name this preset")}
            maxLength={40} value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })}
            onFocus={(e) => e.target.select()} />
          <button className="brush-confirm" disabled={!editing.name.trim()} type="submit"><Check size={13} />{label("保存", "Save")}</button>
          <IconButton icon={X} title={label("取消", "Cancel")} click={() => { setEditing(undefined); panel.current?.focus(); }} />
        </form> : <button type="button" className="brush-save" onClick={() => {
          setEditing({ name: "" }); setDeleting(undefined);
        }}><Plus size={14} />{label("保存当前笔刷", "Save current brush")}</button>}
      </div>, document.body)}
  </>;
}
