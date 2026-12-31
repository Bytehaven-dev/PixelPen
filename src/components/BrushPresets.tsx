import { useLayoutEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Pencil, Plus, RotateCcw, Star, SwatchBook, Trash2, X } from "lucide-react";
import { Artwork } from "../Artwork";
import { IconButton, label } from "../ui";
import { toolName } from "../shortcuts";
import { SegmentedControl } from "./ui/Controls";
import { libraryEscape, placeToolLibrary, ToolLibraryList } from "./ui/ToolLibrary";
import { bindAnchoredPanel, usePopupPresence } from "./ui/anchoredPanel";
import { settleToolbarMotion } from "./ui/useToolbarMotion";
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

export function BrushPresets({ tool, select, library, setLibrary }: Props) {
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const { ref: panel, displayed, closing } = usePopupPresence(trigger);
  const [filter, setFilter] = useState<Filter>("all");
  const [editing, setEditing] = useState<{ id?: string; name: string }>();
  const [deleting, setDeleting] = useState<string>();
  const title = label("笔刷预设", "Brush presets");
  const brush = library.tools[tool] ?? defaultBrushForTool(tool);
  const current = useMemo(() => validateBrushSettings(tool, brush), [tool, brush]);
  const scatter = tool === "spray" || tool === "jumble";
  function dismiss() {
    setTrigger(null);
    setEditing(undefined);
    setDeleting(undefined);
  }
  useLayoutEffect(() => {
    if (!trigger || !panel.current) return;
    placeToolLibrary(panel.current, trigger);
    return bindAnchoredPanel(panel.current, trigger, dismiss);
  }, [trigger]);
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
  const currentId = displayed && library.recent.find((id) => {
    const item = all.find((entry) => entry.id === id);
    return item?.tool === tool && JSON.stringify(item.brush) === JSON.stringify(brush);
  });
  const presets = filter === "all" ? all : library[filter].map((id) => all.find((item) => item.id === id)!).filter(Boolean);
  return <>
    <button type="button" className={"pp-chip brush-trigger" + (trigger ? " is-on" : "")}
      aria-label={title} aria-haspopup="dialog" aria-expanded={!!trigger} data-tip={title}
      onClick={event => {
        if (trigger) return dismiss();
        settleToolbarMotion(event.currentTarget);
        setTrigger(event.currentTarget);
      }}>
      <SwatchBook size={13} /><span>{label("预设", "Presets")}</span>
    </button>
    {displayed && createPortal(
      <div ref={panel} inert={closing} role="dialog" aria-label={title} tabIndex={-1} data-shortcuts-local className="tool-library brush-library"
        onWheel={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (!libraryEscape(e)) return;
          if (editing || deleting) { setEditing(undefined); setDeleting(undefined); panel.current?.focus({ preventScroll: true }); }
          else { dismiss(); trigger?.focus(); }
        }}>
        <header><strong>{title}</strong>
          <span>{toolName(tool)} · {scatter ? "R" + brush.sprayRadius : brush.width} px</span>
          <IconButton icon={RotateCcw} title={label("重置当前工具", "Reset current tool")} click={() => {
            setLibrary(changeToolBrush(library, tool, defaultBrushForTool(tool))); dismiss(); select(tool);
          }} />
          <IconButton icon={X} title={label("关闭", "Close")} click={() => { dismiss(); trigger?.focus(); }} />
        </header>
        <SegmentedControl size="sm" fullWidth ariaLabel={label("筛选预设", "Filter presets")} value={filter}
          options={[{ value: "all", label: label("全部", "All") }, { value: "favorites", label: label("收藏", "Favorites") },
            { value: "recent", label: label("最近使用", "Recent") }]}
          onChange={(next) => { setFilter(next as Filter); setDeleting(undefined); }} />
        <ToolLibraryList category={filter} className="brush-list">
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
                <button type="button" className="brush-remove danger" onClick={event => {
                  if (event.detail > 1) return;
                  setLibrary(removePreset(library, id)); setDeleting(undefined); panel.current?.focus();
                }}>{label("确认删除", "Remove")}</button>
                <button type="button" className="secondary" aria-label={label("取消", "Cancel")} onClick={() => {
                  setDeleting(undefined); panel.current?.focus({ preventScroll: true });
                }}>{label("取消", "Cancel")}</button>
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
        </ToolLibraryList>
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
