import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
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
import { displayChord, eventChord, paletteShortcut } from "../shortcuts";
import type { ShortcutId } from "../shortcuts";
import { focusOverlayInput } from "../ui";

export type UiCommandPaletteItem = PaletteEntry & {
  icon?: LucideIcon;
  categoryLabel?: string;
  badges?: ReactNode;
  folder?: string;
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
  onClose: (selection?: UiCommandPaletteItem) => void;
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

function visibleRow(index: number, scroll: number, height: number) {
  const top = index * RESULT_HEIGHT - scroll;
  return index >= 0 && top >= -1 && top + RESULT_HEIGHT <= height + 1;
}

// Plain text and editing/navigation keys belong to the search box.
function canSwitchMode(chord: string) {
  return /^(?:ctrl|alt)\+|^(?:shift\+)?f(?:[1-9]|1\d|2[0-4])$/.test(chord);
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
  const returnFocus = useRef<(() => void) | null>(null);
  const [height, setHeight] = useState(340);
  const [scroll, setScroll] = useState(0);
  const available = useMemo(() => items.filter((entry) => !entry.disabled), [items]);
  const scopes = paletteScopes[mode].filter((key) => key === "all" || key === scope || available.some((entry) => inScope(entry, key)));
  const boundShortcut = nav ? undefined : paletteShortcut(query, bindings);
  const switchTo = nav ? "commandPalette" : "quickNavigate";
  const switchKey = [...bindings].find(([chord, action]) => action === switchTo && canSwitchMode(chord))?.[0];
  const filtered = useMemo(() => filterPalette(items, scope, query, mode, { boundShortcut }), [items, scope, query, mode, boundShortcut]);
  const emptyMessage = useMemo(() => {
    if (nav || filtered.length || !query.trim()) return t("palette.empty");
    const [candidate] = filterPalette(items, "all", query, mode, { boundShortcut, includeDisabled: true });
    if (candidate?.disabled) return en ? "This command is currently unavailable" : "该命令当前不可用";
    if (candidate && !inScope(candidate, scope)) return en ? "Switch to All to see this result" : "切换到「全部」查看此结果";
    if (boundShortcut) return en ? "This shortcut is unavailable here" : "此快捷键在这里不可用";
    return t("palette.empty");
  }, [nav, filtered.length, query, items, mode, boundShortcut, en, scope]);
  const active = index < filtered.length && visibleRow(index, scroll, height) ? index : -1;
  const { first, last } = paletteWindow(filtered.length, scroll, height);
  const frameCount = nav ? available.filter((entry) => entry.kind === "frame").length : 0;

  function measureList(list: HTMLDivElement) {
    const { scrollTop, clientHeight } = list;
    setHeight(clientHeight);
    setScroll(scrollTop);
    setIndex(current => visibleRow(current, scrollTop, clientHeight) ? current : -1);
  }

  function restoreFocus() {
    const restore = returnFocus.current;
    returnFocus.current = null;
    restore?.();
  }

  useLayoutEffect(() => {
    const list = listRef.current!;
    const measure = () => measureList(list);
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    measure();
    returnFocus.current = focusOverlayInput(inputRef.current!);
    return () => {
      observer.disconnect();
      restoreFocus();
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
    // Keep the panel and its original focus target while starting a fresh search.
    reset("all", "");
    onMode(next);
  }

  function execute(item?: UiCommandPaletteItem) {
    if (!item || item.disabled) return;
    // Restore once before the command can focus its own destination.
    restoreFocus();
    onClose(item);
    item.run();
  }

  function onKey(event: KeyboardEvent) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
    const chord = eventChord(event.nativeEvent);
    const action = chord && canSwitchMode(chord) && bindings.get(chord);
    const nextMode = action === "quickNavigate" ? "navigate" : action === "commandPalette" ? "commands" : null;
    // The key held on the opener can repeat after focus moves to the search box.
    if (event.repeat && (nextMode || event.key === "Enter" || event.key === "Escape")) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const count = filtered.length;
    // A key can arrive before the scroll event. Check actual viewport bounds, not the overscan range.
    const list = listRef.current!;
    const current = visibleRow(active, list.scrollTop, list.clientHeight) ? active : -1;
    const start = Math.min(count - 1, Math.ceil(list.scrollTop / RESULT_HEIGHT));
    const end = Math.max(start, Math.floor((list.scrollTop + list.clientHeight) / RESULT_HEIGHT) - 1);
    const page = Math.max(1, Math.floor(list.clientHeight / RESULT_HEIGHT) - 1);
    if (nextMode) {
      if (nextMode === mode) onClose();
      else switchMode(nextMode);
    } else if (event.key === "Escape") {
      onClose();
    } else if (event.key === "Tab") {
      reset(scopes[(scopes.indexOf(scope) + (event.shiftKey ? -1 : 1) + scopes.length) % scopes.length], query);
    } else if (event.key === "Enter") execute(filtered[current]);
    else if (!count) return;
    else if (event.key === "ArrowDown") move(current < 0 ? start : (current + 1) % count);
    else if (event.key === "ArrowUp") move(current < 0 ? Math.min(count - 1, end) : (current - 1 + count) % count);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(count - 1);
    else if (event.key === "PageDown") move(Math.min((current < 0 ? start : current) + page, count - 1));
    else if (event.key === "PageUp") move(Math.max((current < 0 ? end : current) - page, 0));
    else return;
    event.preventDefault();
    event.stopPropagation();
  }
  return <div className="pp-palette-backdrop" role="presentation"
    onPointerDown={(event) => {
      if (event.target !== event.currentTarget) return;
      event.preventDefault();
      onClose();
    }}>
    <section className={"pp-palette" + (nav ? " pp-navigate" : "")} role="dialog" aria-modal="true"
      aria-label={title} data-shortcuts-local onKeyDown={onKey}
      onMouseDown={event => {
        // Keep the combobox active across result, preview and empty-area clicks.
        if (event.target !== inputRef.current) event.preventDefault();
      }}
      onBlur={event => {
        // restoreFocus releases the guard before an action focuses its own destination.
        if (returnFocus.current && !event.currentTarget.contains(event.relatedTarget) && !document.querySelector("dialog[open]")) {
          inputRef.current?.focus({ preventScroll: true });
        }
      }}>
      <div className="pp-palette-search">
        <Search size={16} aria-hidden="true" />
        <input ref={inputRef} type="text" role="combobox" aria-expanded="true" aria-autocomplete="list"
          aria-controls={id} aria-activedescendant={active >= first && active < last ? id + "-" + active : undefined}
          value={query} aria-label={title} onChange={(event) => reset(scope, event.currentTarget.value)}
          placeholder={nav ? en ? "Search by frame number or name…" : "输入帧号或名称定位…" : t("palette.placeholder")} />
        {query && <button type="button" className="pp-icon" aria-label={en ? "Clear" : "清空搜索"}
          onClick={() => reset(scope, "")}><X size={14} /></button>}
        <button className="pp-palette-mode" onClick={() => switchMode(nav ? "commands" : "navigate")}>
          {nav ? <Command size={13} /> : <Crosshair size={13} />}
          {nav ? en ? "Commands" : "命令" : en ? "Navigate" : "定位"}
          {switchKey && <kbd>{displayChord(switchKey)}</kbd>}
        </button>
      </div>
      <div className="pp-palette-filters">
        {scopes.map((key) => <button key={key} type="button" aria-pressed={scope === key}
          onClick={() => reset(key, query)}>{labels[key]}</button>)}
      </div>
      <div className="pp-palette-body">
        <div ref={listRef} id={id} className="pp-palette-list" role="listbox" aria-label={title}
          onScroll={(event) => measureList(event.currentTarget)}>
          {filtered.length ? <div style={{ height: filtered.length * RESULT_HEIGHT, position: "relative" }}>
            {filtered.slice(first, last).map((item, offset) => {
              const position = first + offset;
              const selected = position === active;
              const modeStart = item.kind === "command" ? item.title.lastIndexOf(" · ") : -1;
              const category = item.categoryLabel ?? item.category;
              const target = item.preview?.target;
              const detail = target?.kind === "layer" && !target.path && item.detail === category
                ? undefined : item.folder ?? item.detail;
              return <button key={item.id} id={id + "-" + position} type="button" tabIndex={-1}
                role="option" aria-selected={selected} aria-setsize={filtered.length} aria-posinset={position + 1}
                data-palette-index={position} title={item.detail || (item.kind === "command" ? item.category + " › " + item.title : item.title)}
                style={{ top: position * RESULT_HEIGHT + 1, height: RESULT_HEIGHT - 2 }}
                className={"pp-palette-item" + (selected ? " is-selected" : "")}
                onMouseMove={(event) => { if (!selected && (event.movementX || event.movementY)) setIndex(position); }}
                onClick={() => execute(item)}>
                {item.icon && <span className="pp-palette-icon" aria-hidden="true"><item.icon size={14} /></span>}
                <span className="pp-palette-cat">{category}</span>
                <span className="pp-palette-name" title={target ? item.title : undefined}>{modeStart < 0 ? item.title
                  : <>{item.title.slice(0, modeStart + 3)}<span>{item.title.slice(modeStart + 3)}</span></>}</span>
                {item.badges}
                {detail && <span className="pp-palette-detail" dir={item.kind === "project" && !item.folder ? "rtl" : "auto"}>
                  {detail}
                </span>}
                {item.checked && <Check size={13} className="pp-palette-check" aria-label={t("palette.current")} />}
                {item.shortcut && <kbd className="mono">{item.shortcut}</kbd>}
              </button>;
            })}
          </div> : <div className="pp-palette-empty" role="status">
            {nav ? frameCount && /^(?:#)?\d+$/.test(query.trim()) && (scope === "all" || scope === "frame")
              ? (en ? "Enter a frame from 1 to " : "请输入帧号，范围为 1 至 ") + frameCount
              : en ? "No matching locations" : "没有匹配的位置" : emptyMessage}
          </div>}
        </div>
        {nav && active >= 0 && <Preview item={filtered[active]} en={en} />}
      </div>
      <div className="pp-palette-footer">
        <span>{active < 0 && filtered.length ? "—" : active + 1} / {filtered.length}</span>
        <kbd>Tab</kbd>{en ? "Filter" : "切换分类"}
        {active < 0 && filtered.length > 0 && <><kbd>↑ ↓</kbd>{en ? "Select" : "选择"}</>}
        {active >= 0 && <><kbd>Enter</kbd>{nav ? en ? "Go" : "定位" : en ? "Run" : "执行"}</>}
        <kbd>Esc</kbd>{en ? "Close" : "关闭"}
      </div>
    </section>
  </div>;
}

export default CommandPalette;
