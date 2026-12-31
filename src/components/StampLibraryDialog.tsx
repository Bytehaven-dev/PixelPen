import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, RefObject } from "react";
import { Check, Pencil, Plus, Save, Scan, Stamp, Trash2, X } from "lucide-react";
import { Artwork } from "../Artwork";
import { Dialog, IconButton, label } from "../ui";
import { MAX_CUSTOM_BRUSHES } from "../core/types";
import type { PixelDocument } from "../core/types";
import type { CapturedCustomBrush } from "../core/drawing/customBrush";
import { samePixelBuffer } from "../core/drawing/pixels";
import { listPersonalStamps, readPersonalStamp, removePersonalStamp, savePersonalStamp, stampThumbnail } from "../core/drawing/stampLibrary";
import type { StampEntry, StampInfo, StampInk } from "../core/drawing/stampLibrary";
import { stampPixelState } from "../core/drawing/stampPixelState";
import { recordDiagnostic } from "../core/diagnostics";
import { AppError } from "../core/errors";
import { SegmentedControl } from "./ui/Controls";
import { guardToolLibrary, libraryEscape, ToolLibraryList } from "./ui/ToolLibrary";
import { bindAnchoredPanel } from "./ui/anchoredPanel";
import { settleToolbarMotion } from "./ui/useToolbarMotion";
import { StampEditor } from "./StampEditor";
import "./stampLibrary.css";

type Shelf = "personal" | "project";
type Removal = { shelf: "personal"; id: string; version?: number } | { shelf: "project"; id: string; revision: number };
type Draft = {
  initial: StampInk | null;
  image?: CapturedCustomBrush;
  original?: { entry: StampEntry; shelf: Shelf };
};
type Props = {
  popup: RefObject<HTMLDialogElement | null>; closing: boolean;
  doc: PixelDocument; current: StampInk | null; fg: string; bg: string; revision: number; captureLabel: string;
  pick: (stamp: string | StampInk, mode?: "rememberSource") => void;
  save: (name: string, ink: StampInk, replaceId?: string, expected?: StampEntry, newId?: string) => number | undefined;
  remove: (id: string, revision: number) => number | undefined; capture: () => void; undo?: () => void; cancel: () => void;
};

function Preview({ image }: { image: CapturedCustomBrush }) {
  const { w, h, pixels } = image;
  // Fit the fallback to .stamp-thumbnail in CSS pixels before fractional display scaling.
  const preview = useMemo(() => stampThumbnail({ w, h, pixels }, { w: 58, h: 40 }), [w, h, pixels]);
  return <span className="stamp-thumbnail checker checker-slate"><Artwork pixels={preview.pixels} width={preview.w} height={preview.h} /></span>;
}

// A command can open the library while another tool is active. Anchor to the
// dock in that case, without switching tools until a stamp is actually chosen.
function placeStampLibrary(panel: HTMLElement, button: HTMLElement | null) {
  const gap = 6;
  const dock = button?.closest<HTMLElement>(".controls") ?? document.querySelector<HTMLElement>(".controls");
  const rect = (button ?? dock?.querySelector(".controls-head") ?? dock)?.getBoundingClientRect();
  const width = panel.offsetWidth;
  const edge = dock?.dataset.dock;
  // In narrow windows, clamping a side flyout would cover the button itself.
  const toRight = edge === "left" && rect && innerWidth - rect.right >= width + 2 * gap;
  const toLeft = edge === "right" && rect && rect.left >= width + 2 * gap;
  const left = !rect ? (innerWidth - width) / 2 : toRight ? rect.right + gap
    : toLeft ? rect.left - width - gap : rect.left;
  panel.style.left = Math.round(Math.max(gap, Math.min(left, innerWidth - width - gap))) + "px";
  panel.removeAttribute("data-compact");
  if (toLeft || toRight) {
    panel.dataset.side = toRight ? "right" : "left";
    panel.style.bottom = "";
    panel.style.maxHeight = "";
    panel.style.top = Math.round(Math.max(gap, Math.min(rect.top, innerHeight - panel.offsetHeight - gap))) + "px";
    return;
  }
  // Reserve a row plus all fixed controls, even if the previous cap hid some of
  // them. Switching between short and long lists alone must not flip the shelf.
  const list = panel.querySelector<HTMLElement>(".stamp-list")!;
  const required = () => panel.offsetHeight - list.offsetHeight + (panel.scrollHeight - panel.clientHeight)
    + parseFloat(getComputedStyle(list).minHeight);
  const minimum = required();
  const above = Math.floor((rect?.top ?? innerHeight) - 2 * gap);
  const below = rect ? Math.floor(innerHeight - rect.bottom - 2 * gap) : 0;
  let up = above >= below || (edge === "bottom" && above >= minimum);
  // Keep a bottom dock opening upward across shelf changes if tighter spacing
  // alone leaves enough room for the current stamp and one complete row.
  if (!up && edge === "bottom") {
    panel.toggleAttribute("data-compact", true);
    up = above >= required();
  }
  const space = up ? above : below;
  panel.dataset.side = up ? "top" : "bottom";
  panel.toggleAttribute("data-compact", space < minimum);
  panel.style.maxHeight = space + "px";
  panel.style[up ? "top" : "bottom"] = "";
  panel.style[up ? "bottom" : "top"] = innerHeight - space - gap + "px";
}

// The row disappears on the first click. A canvas stroke starts on pointerdown,
// before a second click can report its click count. Moving away is a real stroke.
function guardStampDoubleClick(click: MouseEvent) {
  if (!click.detail) return;
  const { clientX, clientY } = click;
  const type = click instanceof PointerEvent ? click.pointerType : "mouse";
  const nextPress = (event: PointerEvent) => {
    window.clearTimeout(timer);
    if (event.button !== 0 || event.pointerType !== type || !event.isPrimary
      || Math.hypot(event.clientX - clientX, event.clientY - clientY) > 3
      || !(event.target instanceof Element && event.target.closest(".canvas-viewport, .pp-model-canvas"))) return;
    event.preventDefault();
    event.stopPropagation();
  };
  const timer = window.setTimeout(() => document.removeEventListener("pointerdown", nextPress, true), 400);
  document.addEventListener("pointerdown", nextPress, { capture: true, once: true });
}

function failure(error: unknown) {
  return error instanceof AppError ? error.message :
    label("无法访问本机印章库，请检查存储空间和权限。", "Check available storage and permission to access your stamps.");
}

function sameSettings(item: StampInfo | StampEntry, ink: StampInk) {
  return item.w === ink.w && item.h === ink.h && item.tintMode === ink.tintMode && item.spacing === ink.spacing;
}

function useStampMatch(shelf: Shelf, items: StampInfo[] | undefined, current: StampInk | null) {
  const id = current?.source?.shelf === shelf ? current.source.id : undefined;
  const query = useMemo(() => {
    if (!current || !items) return;
    // An explicit choice must not move to an identical copy when the original changes.
    const eligible = (item: StampInfo) => (id === undefined || item.id === id) && sameSettings(item, current);
    if (shelf === "project") {
      return { match: items.find(item => eligible(item) && samePixelBuffer(item.thumbnail.pixels, current.pixels)) };
    }
    // Only use previews to narrow an unbound capture or a stamp from the other shelf.
    let preview: CapturedCustomBrush | undefined;
    const candidates = items.filter(item => eligible(item) && (id !== undefined ||
      samePixelBuffer(item.thumbnail.pixels, (preview ??= stampThumbnail(current)).pixels)));
    if (candidates.length) return { candidates, current };
  }, [items, shelf, id, current?.pixels, current?.w, current?.h, current?.tintMode, current?.spacing]);

  const [checked, setChecked] = useState<{ candidates: StampInfo[]; match?: StampInfo }>();
  useEffect(() => {
    if (!query?.candidates) return;
    const { candidates, current } = query;
    let live = true;
    void (async () => {
      for (const item of candidates) {
        try {
          const full = await readPersonalStamp(item.id);
          if (!live) return;
          if (full && full.version === item.version && sameSettings(full, current) && samePixelBuffer(full.pixels, current.pixels)) {
            setChecked({ candidates, match: item });
            return;
          }
        } catch (cause) {
          if (!live) return;
          recordDiagnostic("stamp.match", cause, null);
          if (!(cause instanceof AppError && cause.code === "INPUT_CORRUPT")) break;
        }
      }
      setChecked({ candidates });
    })();
    return () => { live = false; };
  }, [query]);
  if (!query?.candidates) return query?.match;
  // Keep an old result out of the UI even before the previous effect is cleaned up.
  return checked?.candidates === query.candidates ? checked.match : null;
}

export function StampLibraryDialog({ popup, closing, doc, current, fg, bg, revision, captureLabel, pick, save, remove, capture, undo, cancel }: Props) {
  const [shelf, setShelf] = useState<Shelf>(doc.customBrushes?.length ? "project" : "personal");
  const [personal, setPersonal] = useState<StampInfo[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [listError, setListError] = useState("");
  const [removal, setDeleting] = useState<Removal>();
  // A clean project can reload with a different stamp under the same ID.
  const deleting = removal?.shelf === shelf && (removal.shelf === "personal" || removal.revision === revision) ? removal : undefined;
  const [draft, setDraft] = useState<Draft>();
  const [discard, setDiscard] = useState(false);
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState("");
  const [saved, setSaved] = useState<{ message: string; revision?: number }>();
  const mounted = useRef(false);
  const nameField = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const browsing = !draft && !saving;
  const dismiss = useEffectEvent(cancel);
  function restoreFocus(layoutChanged = false) {
    // Resizing can replace the entire menu row with the compact menu button
    // after this event. The command button survives both titlebar layouts.
    const useLauncher = trigger.current?.isConnected && !(layoutChanged && trigger.current.hasAttribute("data-titlebar-menu"));
    const launcher = useLauncher ? trigger.current : document.querySelector<HTMLElement>(".titlebar-command");
    launcher?.focus({ preventScroll: true });
  }
  useLayoutEffect(() => {
    if (closing) {
      clearRowAction();
      setSaved(undefined);
      return;
    }
    // Menu and palette actions restore their launcher before opening the shelf.
    // A quick reopen can reuse this component with a different launcher.
    const active = document.activeElement;
    trigger.current = active instanceof HTMLElement && active.closest(".shell") && !active.closest(".canvas-viewport") ? active : null;
  }, [closing]);
  useLayoutEffect(() => {
    const panel = popup.current;
    if (closing || !browsing || !panel) return;
    const button = document.querySelector<HTMLElement>(".controls .stamp-library-trigger");
    settleToolbarMotion(button ?? document.querySelector(".controls"));
    trigger.current ??= button;
    const position = () => placeStampLibrary(panel, button);
    position();
    const observer = new ResizeObserver(position);
    observer.observe(panel);
    if (button) observer.observe(button);
    // The current stamp or a notice can appear while the panel is already at its cap.
    const sections = new MutationObserver(position);
    sections.observe(panel, { childList: true });
    const detach = busy ? guardToolLibrary(panel, position) : bindAnchoredPanel(panel, button, dismiss, {
      restoreFocus: () => restoreFocus(true),
    });
    return () => { sections.disconnect(); observer.disconnect(); detach(); };
  }, [browsing, busy, closing, popup]);
  useLayoutEffect(() => {
    // Row actions and external reloads can both remove the focused button.
    if (!closing && browsing && document.activeElement === document.body) popup.current?.focus({ preventScroll: true });
  });
  const project = useMemo(() => (doc.customBrushes ?? []).flatMap(item => {
    const pixels = doc.celStore.get(item.celId);
    return pixels ? [{ ...item, thumbnail: { w: item.w, h: item.h, pixels } }] : [];
  }), [doc.customBrushes, doc.celStore]);
  const local = shelf === "personal";
  const entries: StampInfo[] = local ? personal ?? [] : project;
  const matching = useStampMatch(shelf, local ? personal : project, current);
  const full = !local && (doc.customBrushes?.length ?? 0) >= MAX_CUSTOM_BRUSHES;
  const original = draft?.original?.shelf === shelf ? draft.original.entry : undefined;
  const content = useMemo((): StampInk | null => {
    if (!draft) return current;
    const image = draft.image ?? draft.initial;
    if (!image || stampPixelState(image.pixels) !== "visible") return null;
    return { w: image.w, h: image.h, pixels: image.pixels, source: draft.initial?.source,
      tintMode: draft.initial?.tintMode ?? "original", spacing: draft.initial?.spacing ?? 1 };
  }, [current, draft]);

  async function refreshPersonal(live = () => mounted.current) {
    try {
      const records = await listPersonalStamps();
      if (live()) { setPersonal(records); setListError(""); }
    } catch (cause) {
      if (live()) { setListError(failure(cause)); setPersonal([]); }
    }
  }
  async function handleFailure(cause: unknown) {
    if (!mounted.current) return;
    setError(failure(cause));
    if (local && cause instanceof AppError && (cause.kind === "conflict" || cause.code === "NOT_FOUND" || cause.code === "INPUT_CORRUPT")) {
      // Refresh the rows, never the version the user started editing.
      setDeleting(undefined);
      await refreshPersonal();
    }
  }
  useLayoutEffect(() => {
    if (closing) return;
    mounted.current = true;
    let live = true;
    void refreshPersonal(() => live);
    return () => { live = false; mounted.current = false; };
  }, [closing]);
  useEffect(() => {
    if (saving) { nameField.current?.focus(); nameField.current?.select(); }
  }, [saving]);

  function close() {
    if (busy) return;
    if (deleting) { setDeleting(undefined); return; }
    if (saving) { setSaving(false); setError(""); return; }
    if (!draft) {
      cancel();
      restoreFocus();
      return;
    }
    if (draft.image) setDiscard(!discard);
    else setDraft(undefined);
  }
  function clearRowAction() {
    setDeleting(undefined);
    setError("");
  }
  function startDrawing(initial: StampInk | null) {
    clearRowAction();
    setDraft({ initial });
  }
  function startSave() {
    clearRowAction();
    setName(draft?.original?.entry.name || label("印章", "Stamp"));
    setSaving(true);
    setSaved(undefined);
  }
  function chooseShelf(next: Shelf) {
    clearRowAction();
    setShelf(next);
    setSaved(undefined);
  }
  async function open(item: StampInfo, edit: boolean) {
    if (busy) return;
    clearRowAction();
    setSaved(undefined);
    if (!local && !edit) return pick(item.id);
    setBusy(true);
    try {
      const ink: StampEntry | undefined = local ? await readPersonalStamp(item.id) :
        { id: item.id, name: item.name, w: item.w, h: item.h, pixels: item.thumbnail.pixels.slice(),
          tintMode: item.tintMode, spacing: item.spacing };
      if (!mounted.current) return;
      if (!ink) {
        setError(label("印章已移除。", "Stamp removed."));
        await refreshPersonal();
        return;
      }
      const selected = { ...ink, source: { shelf, id: ink.id } };
      if (!edit) return pick(selected);
      if (local && ink.version !== item.version) await refreshPersonal();
      if (mounted.current) setDraft({ initial: selected, original: { entry: ink, shelf } });
    } catch (cause) { await handleFailure(cause); }
    finally { if (mounted.current) setBusy(false); }
  }
  async function store(replace = false) {
    if (!content || !name.trim() || busy || (replace ? !original : full)) return;
    const expected = replace ? original : undefined;
    setBusy(true);
    setError("");
    try {
      let next: number | undefined;
      let id: string;
      if (local) {
        const info = await savePersonalStamp(content, name.trim(), expected?.id, expected?.version);
        if (!mounted.current) return;
        id = info.id;
        setPersonal(items => [info, ...(items ?? []).filter(item => item.id !== info.id)]);
      } else {
        id = expected?.id ?? crypto.randomUUID();
        next = save(name.trim(), content, expected?.id, expected, id);
        if (next === undefined) return setError(expected
          ? label("未能更新印章。若原印章已更改或删除，请另存副本或保存到「我的印章」。",
            "Could not update the stamp. If the original changed or was removed, save a copy or save to My stamps.")
          : label("未保存，请检查工程状态。", "Could not save. Check the project."));
      }
      const loaded = { ...content, source: { shelf, id } };
      if (draft) return pick(loaded);
      pick(loaded, "rememberSource");
      setSaving(false);
      setSaved({ message: label("已保存印章", "Stamp saved"), revision: next });
    } catch (cause) { await handleFailure(cause); }
    finally { if (mounted.current) setBusy(false); }
  }
  async function erase() {
    if (busy || !deleting) return;
    const { id } = deleting;
    setBusy(true);
    setError("");
    try {
      let next: number | undefined;
      if (deleting.shelf === "personal") {
        await removePersonalStamp(id, deleting.version);
        if (!mounted.current) return;
        setPersonal(items => items?.filter(item => item.id !== id));
      } else {
        next = remove(id, deleting.revision);
        if (next === undefined) return setError(label("未移除，请检查工程状态。", "Could not remove. Check the project."));
      }
      setDeleting(undefined);
      setSaved({ message: label("已移除印章", "Stamp removed"), revision: next });
    } catch (cause) { await handleFailure(cause); }
    finally { if (mounted.current) setBusy(false); }
  }
  const library = label("印章库", "Stamp library");
  const create = label("绘制印章", "Draw stamp");
  const useNow = label("直接使用", "Use now");
  const title = saving ? label("保存印章", "Save stamp") : draft ? draft.initial ? label("编辑印章", "Edit stamp") : create : library;
  const mine = label("我的印章", "My stamps"), shared = label("本工程", "Project");
  const shelves = <SegmentedControl size="sm" fullWidth ariaLabel={label("印章位置", "Stamp location")} disabled={busy}
    value={shelf} options={[{ value: "personal", label: mine }, { value: "project", label: shared + " · " + project.length + "/" + MAX_CUSTOM_BRUSHES }]}
    onChange={chooseShelf} />;
  const message = error || (local && (!draft || saving) ? listError : "");
  // Only the shelf fades out. Unmount the native modal before App returns
  // focus to the tool button so the rest of the window can receive focus.
  if (closing && !browsing) return null;
  if (!browsing) return <Dialog icon={Stamp} title={title} close={close} localShortcuts closeDisabled={busy}
    className={"stamp-library" + (draft && !saving ? " with-editor" : "")}>
    {draft && <div hidden={saving} className="stamp-workspace">
      <StampEditor initial={draft.initial} fg={fg} bg={bg} palette={doc.palette}
        onChange={image => { setDraft({ ...draft, image }); setDiscard(false); }} />
    </div>}
    {saving && content ? <form className="stamp-save" onSubmit={e => { e.preventDefault(); if (!original) void store(); }}>
      <label><Preview image={content} /><span>{label("印章名称", "Stamp name")} · {content.w}×{content.h} px
        <input ref={nameField} value={name} maxLength={128} disabled={busy} onChange={e => setName(e.target.value)} /></span></label>
      {shelves}
      {full && !original && <span role="status">{label("本工程印章已满，可保存到「我的印章」。", "Project full. Save to My stamps instead.")}</span>}
      <div className="dialog-footer">
        <button type="button" className="secondary" onClick={close} disabled={busy}>{label("返回", "Back")}</button>
        {original && <button type="button" className="secondary" disabled={busy || !name.trim() || full}
          onClick={() => void store()}>{label("另存副本", "Save copy")}</button>}
        <button className="primary" type={original ? "button" : "submit"} disabled={busy || !name.trim() || (full && !original) || (local && !personal)}
          onClick={original ? () => void store(true) : undefined}>
          {original ? label("更新并使用", "Update & use") : draft ? label("保存并使用", "Save & use") :
            local ? label("保存到我的印章", "Save to My stamps") : label("保存到工程", "Save to project")}</button>
      </div>
    </form> : draft ? <div className="dialog-footer">
      {discard ? <>
        <span>{label("放弃这次修改？", "Discard edits?")}</span>
        <button className="secondary" onClick={() => setDiscard(false)}>{label("继续绘制", "Keep drawing")}</button>
        <button className="danger" onClick={() => { setDraft(undefined); setDiscard(false); }}>{label("放弃修改", "Discard")}</button>
      </> : <>
        <button className="secondary" onClick={close}>{label("返回", "Back")}</button>
        <button className="secondary" onClick={startSave} disabled={!content}><Save size={14} />{label("保存…", "Save…")}</button>
        <button className="primary" onClick={() => content && pick(content)} disabled={!content}><Check size={14} />{useNow}</button>
      </>}
    </div> : null}
    {message && <span role="alert">{message}</span>}
  </Dialog>;

  // Keep the shelf painted while it fades, but release dialog-based input guards immediately.
  return <dialog open={!closing} ref={popup} inert={closing} aria-label={library} aria-busy={busy} className="tool-library stamp-library" data-shortcuts-local
    style={{ "--stamp-rows": Math.max(project.length, personal?.length ?? 0) } as CSSProperties}
    data-has-current={!!current || undefined}
    onWheel={event => event.stopPropagation()} onKeyDown={event => { if (libraryEscape(event)) close(); }}>
      <header><h2>{library}</h2>
        <IconButton icon={X} title={label("关闭", "Close")} click={close} disabled={busy} />
      </header>
      {shelves}
      {current && matching === undefined && (!local || personal) && <div className="stamp-current">
        <Preview image={current} />
        <span><strong>{label("当前印章", "Current stamp")}</strong><small>{current.w}×{current.h} px</small></span>
        <IconButton icon={Pencil} title={label("编辑当前印章", "Edit current stamp")} disabled={busy}
          click={() => startDrawing(current)} />
        <button className="secondary" onClick={startSave} disabled={busy}><Save size={14} />{label("保存…", "Save…")}</button>
      </div>}
      <ToolLibraryList category={shelf} className="stamp-list">
        {!entries.length && !message && <div className="stamp-empty">{local && !personal ? label("正在载入…", "Loading…") :
          local ? label("保存在这里的印章可跨工程使用", "Stamps saved here work across projects") :
            label("保存在这里的印章会随工程分享", "Stamps saved here travel with the project")}</div>}
        {entries.map(item => <div className="stamp-row" key={item.id} data-current={item === matching || undefined}>
          <button type="button" className="stamp-pick" aria-label={item.name} data-tip={item.name} disabled={busy}
            aria-current={item === matching || undefined}
            onClick={event => { guardStampDoubleClick(event.nativeEvent); void open(item, false); }}>
            <Preview image={item.thumbnail} /><span><strong>{item.name}</strong><small>{item.w}×{item.h} px</small></span>
            {item === matching && <Check size={15} aria-hidden />}
          </button>
          {deleting?.id === item.id ? <>
            <button className="danger" disabled={busy} onClick={() => void erase()}>{label("确认移除", "Remove")}</button>
            <button className="secondary" onClick={close} disabled={busy}>{label("取消", "Cancel")}</button>
          </> : <>
            <IconButton icon={Pencil} title={label("编辑 ", "Edit ") + item.name} disabled={busy} click={() => void open(item, true)} />
            <IconButton icon={Trash2} title={label("移除 ", "Remove ") + item.name} disabled={busy}
              click={() => {
                setDeleting(shelf === "personal" ? { shelf, id: item.id, version: item.version } : { shelf, id: item.id, revision });
                setSaved(undefined);
                setError("");
              }} />
          </>}
        </div>)}
      </ToolLibraryList>
      {saved && <div className="stamp-notice" role="status">{saved.message}
        {undo && saved.revision === revision && <button className="secondary" onClick={() => { undo(); setSaved(undefined); }}>{label("撤销", "Undo")}</button>}
      </div>}
      <div className="stamp-actions">
        <button className="secondary" disabled={busy} onClick={capture}><Scan size={14} />
          {captureLabel}</button>
        <button className="primary" disabled={busy} onClick={() => startDrawing(null)}><Plus size={14} />{create}</button>
      </div>
      {message && <span role="alert">{message}</span>}
  </dialog>;
}
