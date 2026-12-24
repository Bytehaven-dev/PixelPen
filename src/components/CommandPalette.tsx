import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { Check, Clock, Command, Crosshair, Folder, Image, Search, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Artwork, FrameThumbnail } from "../Artwork";
import type { frameThumbnailSource } from "../Artwork";
import type { FrameCache } from "../core/frameCache";
import { t } from "../core/i18n";
import { filterPalette, inScope, paletteScopes, paletteWindow, RESULT_HEIGHT } from "../core/navigation";
import type { Destination, PaletteEntry, PaletteFilter, PaletteMode } from "../core/navigation";
import type { Locale } from "../core/settings";
import type { PixelDocument } from "../core/types";
import { eventChord, shortcutLabel } from "../shortcuts";
import type { ShortcutId } from "../shortcuts";

export type UiCommandPaletteItem = PaletteEntry & {
  icon?: LucideIcon;
  preview?: {
    doc: PixelDocument; frame: number; target?: Destination; variant?: string | null;
    cache?: FrameCache | null; source?: ReturnType<typeof frameThumbnailSource>;
  };
};

export type CommandPaletteProps = {
  mode: PaletteMode;
  items: readonly UiCommandPaletteItem[];
  locale: Locale;
  bindings: ReadonlyMap<string, ShortcutId>;
  onMode: (mode: PaletteMode) => void;
  onClose: () => void;
};

function Preview({ item, en }: { item: UiCommandPaletteItem; en: boolean }) {
  const image = item.preview;
  if (!image) return <aside className="pp-palette-preview">
    <Clock size={26} /><b>{item.title}</b><span>{item.detail}</span>
  </aside>;
  const { doc, frame, variant, source, cache, target } = image;
  const layer = target?.kind === "layer" ? doc.layers.find((node) => node.id === target.layerId) : null;
  const cel = layer && doc.frames[frame].cels[layer.id];
  const art = cel ? doc.celStore.get(cel) : null;
  const tag = target?.kind === "tag" && doc.tags.find((node) => node.id === target.tagId);
  const label = (zh: string, english: string) => en ? english : zh;
  const info = target?.kind === "layer" ? [target.state, target.path] : tag
    ? [item.detail, tag.direction === "reverse" ? label("倒放", "Reverse") : tag.direction === "pingpong" ? label("往返", "Ping-pong") : label("正放", "Forward")]
    : target?.kind === "frame" ? [doc.frames[frame].durationMs + " ms", target.annotated && item.detail]
    : [doc.frames.length + label(" 帧", " frames"), item.detail];

  return <aside className="pp-palette-preview">
    <div className="pp-palette-image checker checker-slate">
      {layer?.kind === "raster" ? art ? <Artwork width={doc.width} height={doc.height} pixels={art} maxSide={208} />
        : <span>{label("当前帧为空", "Empty on this frame")}</span>
        : layer?.kind === "group" ? <Folder size={38} />
        : layer?.kind === "reference" ? <Image size={38} />
        : <FrameThumbnail doc={doc} index={frame} variantId={variant} maxSide={208} cache={cache} source={source} />}
    </div>
    <b>{item.title}</b>
    <span>{doc.width} × {doc.height} · {info[0]}</span>
    {info[1] && <span>{info[1]}</span>}
    {layer?.kind === "tilemap" && <span>{label("显示合成帧", "Composite frame")}</span>}
  </aside>;
}

export function CommandPalette({ mode, items, locale, bindings, onMode, onClose }: CommandPaletteProps) {
  const id = useId();
  const en = locale === "en-US";
  const nav = mode === "navigate";
  const title = nav ? (en ? "Quick navigation" : "快速定位") : t("palette.title");
  const labels: Record<PaletteFilter, string> = en
    ? { all: "All", command: "Menu", tool: "Tools", macro: "Actions", project: "Projects", layer: "Layers", tag: "Tags", frame: "Frames", marked: "Markers & events" }
    : { all: "全部", command: "菜单", tool: "工具", macro: "动作", project: "工程", layer: "图层", tag: "动画标签", frame: "帧", marked: "标记与事件" };
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<PaletteFilter>("all");
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(340);
  const [scroll, setScroll] = useState(0);
  const available = useMemo(() => items.filter((entry) => !entry.disabled), [items]);
  const scopes = paletteScopes[mode].filter((key) => key === "all" || available.some((entry) => inScope(entry, key)));
  const filter = scopes.includes(scope) ? scope : "all";
  const filtered = useMemo(() => filterPalette(available, filter, query, mode), [available, filter, query, mode]);
  const active = Math.min(index, filtered.length - 1);
  const { first, last } = paletteWindow(filtered.length, scroll, height);
  const frameCount = nav ? available.filter((entry) => entry.kind === "frame").length : 0;

  useLayoutEffect(() => {
    const previous = document.activeElement;
    const list = listRef.current!;
    const measure = () => setHeight(list.clientHeight);
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    measure();
    inputRef.current?.focus({ preventScroll: true });
    return () => {
      observer.disconnect();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  function move(next: number) {
    const list = listRef.current!;
    const top = next * RESULT_HEIGHT;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (top + RESULT_HEIGHT > list.scrollTop + height) list.scrollTop = top + RESULT_HEIGHT - height;
    setScroll(list.scrollTop);
    setIndex(next);
  }

  function reset(next: PaletteFilter, text: string) {
    setQuery(text);
    setScope(next);
    move(0);
    inputRef.current?.focus();
  }

  function switchMode(next: PaletteMode) {
    onMode(next);
  }

  function execute(item?: UiCommandPaletteItem) {
    if (!item || item.disabled) return;
    onClose();
    item.run();
  }

  function onKey(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const chord = eventChord(event.nativeEvent);
    const action = chord && (event.ctrlKey || event.metaKey || event.altKey) && bindings.get(chord);
    const nextMode = action === "quickNavigate" ? "navigate" : action === "commandPalette" ? "commands" : null;
    const count = filtered.length;
    const page = Math.max(1, Math.floor(height / RESULT_HEIGHT) - 1);
    if (nextMode) {
      if (nextMode === mode) onClose();
      else switchMode(nextMode);
    } else if (event.key === "Escape") onClose();
    else if (event.key === "Tab") {
      reset(scopes[(scopes.indexOf(filter) + (event.shiftKey ? -1 : 1) + scopes.length) % scopes.length], query);
    } else if (event.key === "Enter") execute(filtered[active]);
    else if (!count) return;
    else if (event.key === "ArrowDown") move((active + 1) % count);
    else if (event.key === "ArrowUp") move((active - 1 + count) % count);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(count - 1);
    else if (event.key === "PageDown") move(Math.min(active + page, count - 1));
    else if (event.key === "PageUp") move(Math.max(active - page, 0));
    else return;
    event.preventDefault();
    event.stopPropagation();
  }
  return <div className="pp-palette-backdrop" role="presentation"
    onPointerDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section className={"pp-palette" + (nav ? " pp-navigate" : "")} role="dialog" aria-modal="true"
      aria-label={title} data-shortcuts-local onKeyDown={onKey}>
      <div className="pp-palette-search">
        <Search size={16} aria-hidden="true" />
        <input ref={inputRef} type="text" role="combobox" aria-expanded="true" aria-autocomplete="list"
          aria-controls={id} aria-activedescendant={active >= first && active < last ? id + "-" + active : undefined}
          value={query} aria-label={title} onChange={(event) => reset(filter, event.currentTarget.value)}
          placeholder={nav ? en ? "Frame #, layer, tag, marker, event or project…" : "输入帧号，或搜索图层、标签、备注、事件…" : t("palette.placeholder")} />
        {query && <button type="button" className="pp-icon" aria-label={en ? "Clear" : "清空搜索"}
          onClick={() => reset(filter, "")}><X size={14} /></button>}
        <button className="pp-palette-mode" onClick={() => switchMode(nav ? "commands" : "navigate")}>
          {nav ? <Command size={13} /> : <Crosshair size={13} />}
          {nav ? en ? "Commands" : "命令" : en ? "Navigate" : "定位"}
          <kbd>{shortcutLabel(bindings, nav ? "commandPalette" : "quickNavigate")}</kbd>
        </button>
      </div>
      <div className="pp-palette-filters">
        {scopes.map((key) => <button key={key} type="button" aria-pressed={filter === key}
          onClick={() => reset(key, query)}>{labels[key]}</button>)}
      </div>
      <div className="pp-palette-body">
        <div ref={listRef} id={id} className="pp-palette-list" role="listbox" aria-label={title}
          onScroll={(event) => setScroll(event.currentTarget.scrollTop)}>
          {filtered.length ? <div style={{ height: filtered.length * RESULT_HEIGHT, position: "relative" }}>
            {filtered.slice(first, last).map((item, offset) => {
              const position = first + offset;
              const selected = position === active;
              return <button key={item.id} id={id + "-" + position} type="button" tabIndex={-1}
                role="option" aria-selected={selected} aria-setsize={filtered.length} aria-posinset={position + 1}
                data-palette-index={position} title={item.detail || item.title}
                style={{ top: position * RESULT_HEIGHT + 1, height: RESULT_HEIGHT - 2 }}
                className={"pp-palette-item" + (selected ? " is-selected" : "")}
                onMouseMove={(event) => { if (!selected && (event.movementX || event.movementY)) setIndex(position); }}
                onMouseDown={(event) => event.preventDefault()} onClick={() => execute(item)}>
                {item.icon && <span className="pp-palette-icon" aria-hidden="true"><item.icon size={14} /></span>}
                <span className="pp-palette-cat">{item.category}</span>
                <span className="pp-palette-name">{item.title}</span>
                {item.detail && <span className="pp-palette-detail" dir={item.kind === "project" ? "rtl" : "auto"}>{item.detail}</span>}
                {item.checked && <Check size={13} className="pp-palette-check" aria-label={t("palette.current")} />}
                {item.shortcut && <kbd className="mono">{item.shortcut}</kbd>}
              </button>;
            })}
          </div> : <div className="pp-palette-empty">
            {nav ? frameCount && /^(?:#)?\d+$/.test(query.trim()) && (filter === "all" || filter === "frame")
              ? (en ? "Enter a frame from 1 to " : "请输入帧号，范围为 1 至 ") + frameCount
              : en ? "No matching locations" : "没有匹配的位置" : t("palette.empty")}
          </div>}
        </div>
        {nav && active >= 0 && <Preview item={filtered[active]} en={en} />}
      </div>
      <div className="pp-palette-footer">
        <span>{active + 1} / {filtered.length}</span>
        <kbd>Tab</kbd>{en ? "Filter" : "切换分类"}
        <kbd>↑ ↓</kbd>{en ? "Select" : "选择"}
        <kbd>Enter</kbd>{nav ? en ? "Go" : "定位" : en ? "Run" : "执行"}
        <kbd>Esc</kbd>{en ? "Close" : "关闭"}
      </div>
    </section>
  </div>;
}

export default CommandPalette;
