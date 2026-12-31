import { useEffect, useMemo, useRef, useState } from "react";
import { Check, FilePlus2, FlipHorizontal2, FlipVertical2, Grid2X2, Layers, Pencil, Plus, Stamp, Trash2, X } from "lucide-react";
import { Artwork } from "../Artwork";
import { listSprites, readSprite, removeSprite, renameSprite, saveSprite, spriteInfo } from "../core/spriteLibrary";
import type { SpriteInfo } from "../core/spriteLibrary";
import { recordDiagnostic } from "../core/diagnostics";
import { toUserMessage } from "../core/errorMessages";
import { tryCaptureSprite, centered, tryCheckPlacement, frameIndexes, tryInsertSprite, trySpriteProject, spriteSequence } from "../core/sprites";
import type { CaptureRange, Placement, Repeat, Sprite } from "../core/sprites";
import type { PixelDocument, SelectionMask } from "../core/types";
import { Dialog, SearchField, label as t } from "../ui";
import { ScrubNumber, SegmentedControl } from "./ui/Controls";
import { SpritePreview } from "./SpritePreview";
import "./spriteLibrary.css";

type Props = {
  doc: PixelDocument | null; title: string; capture: boolean; selection: SelectionMask;
  target?: { name: string; path: string | null }; captureHint: string;
  layerIds: string[]; frameIds: string[]; variant: string | null;
  blank: (name: string, width: number, height: number, fps: number) => PixelDocument;
  onOpen: (project: PixelDocument) => void; onInsert: (project: PixelDocument) => void; onClose: () => void;
};

function message(reason: unknown) {
  recordDiagnostic("sprites.storage", reason, null);
  if (reason instanceof DOMException && reason.name === "QuotaExceededError") {
    return t("本机存储空间不足，请先释放空间。", "Local storage is full. Free up some space first.");
  }
  return t("无法读写本机素材库，请重试。", "Could not access the local sprite library. Please try again.");
}

function size(bytes: number) {
  return bytes < 1048576 ? Math.ceil(bytes / 1024) + " KB" : (bytes / 1048576).toFixed(1) + " MB";
}

function frameCount(count: number) {
  return count + t(" 帧", count === 1 ? " frame" : " frames");
}

function dimensions(w: number, h: number, count: number) {
  return <>{w}×{h} px<span className="sl-divider"> · </span><span>{frameCount(count)}</span></>;
}

function Capture({ doc, title, layerIds, frameIds, selection, variant, onSave, busy }: Props & {
  doc: PixelDocument; onSave: (sprite: Sprite, name: string) => void; busy: boolean;
}) {
  const [layers] = useState(layerIds);
  const [picked, pick] = useState(layers.length > 1);
  const [range, setRange] = useState<CaptureRange>(frameIds.length ? "selected" : "current");
  const [trim, setTrim] = useState(true);
  const [mask, setMask] = useState(!!selection);
  const [name, setName] = useState(title.slice(0, 64));
  const [sprite, setSprite] = useState<Sprite>();
  const [error, setError] = useState("");
  useEffect(() => {
    const request = new AbortController();
    setSprite(undefined);
    setError("");
    void tryCaptureSprite(doc, frameIndexes(doc, range, frameIds), mask ? selection : null,
      picked ? layers : null, trim, variant, request.signal)
      .then(result => {
        if (request.signal.aborted) return;
        if (result.ok) setSprite(result.value);
        else setError(result.error.message);
      })
      .catch(reason => {
        if (request.signal.aborted) return;
        recordDiagnostic("sprites.capture", reason);
        setError(toUserMessage(reason));
      });
    return () => request.abort();
  }, [doc, layers, frameIds, selection, variant, picked, range, trim, mask]);

  return <>
    <div className="sl-line sl-head">
      <strong>{t("名称", "Name")}</strong>
      <input className="sl-input" aria-label={t("素材名称", "Sprite name")} value={name} maxLength={64}
        onChange={e => setName(e.target.value)} disabled={busy} />
      {sprite && <small>{dimensions(sprite.w, sprite.h, sprite.frames.length)}</small>}
    </div>
    {sprite ? <SpritePreview sprite={sprite} /> : <div className="sl-empty">{error || t("正在生成预览…", "Rendering…")}</div>}
    <div className="sl-line sl-layers"><span>{t("图层", "Layers")}</span>
      <SegmentedControl ariaLabel={t("收藏图层", "Source layers")} value={picked ? "picked" : "visible"}
        options={[{ value: "visible", label: t("可见合成", "Visible") },
          { value: "picked", label: t("所选图层", "Selected") + " · " + layers.length }]}
        onChange={value => pick(value === "picked")} />
      <div className="sl-line sl-push">
        <label><input type="checkbox" checked={mask} disabled={!selection}
          onChange={e => setMask(e.target.checked)} />{t("仅选区", "Selection only")}</label>
        <label><input type="checkbox" checked={trim} onChange={e => setTrim(e.target.checked)} />{t("裁去透明边", "Trim transparent edges")}</label>
      </div>
    </div>
    <div className="sl-line"><span>{t("帧范围", "Frames")}</span>
      <SegmentedControl<CaptureRange> ariaLabel={t("收藏帧范围", "Source frames")} value={range} options={[
        { value: "current", label: t("当前帧", "Current") },
        { value: "selected", label: t("所选帧", "Selected") + (frameIds.length ? " · " + frameIds.length : ""), disabled: !frameIds.length },
        { value: "all", label: t("全部帧", "All") + " · " + doc.frames.length }
      ]} onChange={setRange} />
    </div>
    <div className="sl-line sl-actions">
      <small>{t("逐帧合成，保留时长", "Flatten frames and keep timing")}</small>
      <button className="primary sl-push" disabled={!name.trim() || !sprite || busy}
        onClick={() => sprite && onSave(sprite, name.trim())}><Stamp />{t("保存到素材库", "Save to library")}</button>
    </div>
  </>;
}

function Place({ doc, selection, variant, frameIds, name, sprite, onOpen, onInsert, blank, blocked }: Props & {
  name: string; sprite: Sprite; blocked: boolean;
}) {
  const board = { x: 0, y: 0, w: doc?.width ?? sprite.w, h: doc?.height ?? sprite.h };
  const center = centered(sprite, board);
  const [pos, setPos] = useState(() => selection?.bounds.w ? centered(sprite, selection.bounds) : center);
  const [repeat, setRepeat] = useState<Repeat>(frameIds.length ? "selected" : "once");
  const [still, setStill] = useState(0);
  const [error, setError] = useState("");
  const sequence = useMemo(() => doc ? spriteSequence(doc, sprite, repeat, frameIds, still) : [],
    [doc, sprite, repeat, frameIds, still]);
  const limit = useMemo(() => {
    if (!doc) return;
    const checked = tryCheckPlacement(doc, sprite, sequence);
    return checked.ok ? undefined : checked.error.message;
  }, [doc, sequence, sprite]);
  const extra = Math.max(0, (sequence.at(-1)?.target ?? 0) + 1 - (doc?.frames.length ?? 0));
  const clipped = pos.x < 0 || pos.y < 0 || pos.x + sprite.w > board.w || pos.y + sprite.h > board.h;

  function move(next: Placement) {
    setError("");
    setPos({ ...next, x: Math.max(1 - sprite.w, Math.min(board.w - 1, next.x)),
      y: Math.max(1 - sprite.h, Math.min(board.h - 1, next.y)) });
  }

  function apply(asProject: boolean) {
    try {
      const result = asProject ? trySpriteProject(blank(name, sprite.w, sprite.h, sprite.fps), sprite, name)
        : doc && tryInsertSprite(doc, sprite, name, sequence, pos);
      if (!result) return;
      if (!result.ok) return setError(result.error.message);
      if (asProject) onOpen(result.value);
      else onInsert(result.value);
    } catch (reason) {
      recordDiagnostic("sprites.insert", reason);
      setError(toUserMessage(reason));
    }
  }

  return <>
    <SpritePreview key={repeat} sprite={sprite} doc={doc} position={pos} move={move} variant={variant}
      sequence={!doc || repeat === "still" ? undefined : sequence} onFrame={repeat === "still" ? setStill : undefined} />
    {doc && <>
      <div className="sl-line sl-position"><span>{t("位置", "Position")}</span>
        <ScrubNumber prefix="X" ariaLabel="X" compact value={pos.x} min={1 - sprite.w} max={board.w - 1}
          onChange={x => move({ ...pos, x })} resetValue={center.x} />
        <ScrubNumber prefix="Y" ariaLabel="Y" compact value={pos.y} min={1 - sprite.h} max={board.h - 1}
          onChange={y => move({ ...pos, y })} resetValue={center.y} />
        <button className="pp-button" onClick={() => move({ ...pos, x: center.x, y: center.y })}>{t("居中", "Center")}</button>
        <button className="pp-button" disabled={sprite.x >= board.w || sprite.y >= board.h}
          onClick={() => move({ ...pos, x: sprite.x, y: sprite.y })}>{t("原位", "Original")}</button>
        <button className="pp-icon sl-push" aria-label={t("水平翻转", "Flip horizontal")} data-tip={t("水平翻转", "Flip horizontal")} aria-pressed={pos.flipX}
          onClick={() => move({ ...pos, flipX: !pos.flipX })}><FlipHorizontal2 /></button>
        <button className="pp-icon" aria-label={t("垂直翻转", "Flip vertical")} data-tip={t("垂直翻转", "Flip vertical")} aria-pressed={pos.flipY}
          onClick={() => move({ ...pos, flipY: !pos.flipY })}><FlipVertical2 /></button>
      </div>
      <div className="sl-line sl-placement"><span>{t("放置", "Place")}</span>
        <SegmentedControl<Repeat> ariaLabel={t("放置方式", "Placement mode")} value={repeat} options={[
          { value: "once", label: t("从当前帧开始", "From current") },
          { value: "still", label: t("仅预览帧", "Single frame") },
          { value: "selected", label: t("循环到所选帧", "Loop selection"), disabled: !frameIds.length },
          { value: "all", label: t("循环到全部帧", "Loop all") }
        ]} onChange={mode => { setRepeat(mode); setError(""); setStill(0); }} />
      </div>
    </>}
    <div className="sl-line sl-actions">
      <small className={error || limit || (doc && clipped) ? "sl-warning" : ""} role="status">
        {error || limit || (doc && clipped ? t("超出画布的部分会被裁切", "Parts outside the canvas will be cropped")
          : !doc ? null
          : extra ? t("末尾补 ", "Append ") + frameCount(extra) + t("，沿用素材时长", " with sprite timing")
          : t("写入 ", "Place on ") + frameCount(sequence.length) + t("，保留原时长", " · Keep timing"))}
      </small>
      <button className="secondary sl-push" onClick={() => apply(true)} disabled={blocked}
        data-tip={t("使用完整原始素材，忽略画布放置设置", "Use the original sprite without placement changes")}>
        <FilePlus2 />{t("用完整素材新建", "New from full sprite")}</button>
      {doc && <button className="primary" disabled={!!limit || blocked} onClick={() => apply(false)}><Layers />{t("放到新图层", "New layer")}</button>}
    </div>
  </>;
}

export default function SpriteLibrary(props: Props) {
  const { doc, title, capture, onClose } = props;
  const [items, setItems] = useState<SpriteInfo[]>([]);
  const [query, setQuery] = useState("");
  const [selected, select] = useState("");
  const [creating, create] = useState(capture);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [renaming, rename] = useState<string>();
  const [deleting, remove] = useState(false);
  const [loaded, setLoaded] = useState<{ id: string; sprite: Sprite }>();
  const lock = useRef(false);
  const blocked = busy || deleting || renaming !== undefined;
  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return needle ? items.filter(item => (item.name + " " + item.project).toLowerCase().includes(needle)) : items;
  }, [items, query]);
  const totalBytes = useMemo(() => items.reduce((total, item) => total + item.bytes, 0), [items]);
  const current = creating ? undefined : matches.find(item => item.id === selected) ?? matches[0];
  const id = current?.id;

  useEffect(() => {
    let stale = false;
    void listSprites().then(list => {
      if (stale) return;
      setItems(list);
      if (!list.length && doc) create(true);
    }).catch(reason => { if (!stale) setError(message(reason)); })
      .finally(() => { if (!stale) setLoading(false); });
    return () => { stale = true; };
  }, [doc]);

  useEffect(() => {
    if (!id || loaded?.id === id) return;
    let stale = false;
    setError("");
    void readSprite(id).then(sprite => {
      if (stale) return;
      if (sprite) setLoaded({ id, sprite });
      else setError(t("该素材已不存在。", "Sprite no longer exists."));
    }).catch(reason => { if (!stale) setError(message(reason)); });
    return () => { stale = true; };
  }, [id, loaded?.id]);

  function close() {
    if (lock.current) return;
    if (renaming !== undefined) rename(undefined);
    else if (deleting) remove(false);
    else onClose();
  }

  async function run(task: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try { await task(); }
    catch (reason) { setError(message(reason)); }
    finally { lock.current = false; setBusy(false); }
  }

  function save(sprite: Sprite, name: string) {
    void run(async () => {
      const item = spriteInfo(sprite, name, title);
      await saveSprite(item, sprite);
      setItems([item, ...items]);
      setLoaded({ id: item.id, sprite });
      setQuery("");
      select(item.id);
      create(false);
    });
  }

  function commitName() {
    if (!current || !renaming?.trim()) return;
    void run(async () => {
      const name = renaming.trim();
      const found = await renameSprite(current.id, name);
      setItems(items.flatMap(item => item.id !== current.id ? [item] : found ? [{ ...item, name }] : []));
      rename(undefined);
      setQuery("");
      select(current.id);
    });
  }

  return <Dialog className="pp-dialog sprite-library" icon={Grid2X2} title={t("多帧素材库", "Sprite library")} close={close} closeDisabled={busy}>
    <div className="sl-layout">
      <aside>
        <div className="sl-line">
          <strong>{t("本机收藏", "Local")} · {items.length}</strong>
          <button className="pp-button sl-push" disabled={blocked || !doc || loading} aria-pressed={creating} data-tip={props.captureHint}
            onClick={() => { create(true); setError(""); }}><Plus />{t("收藏素材", "Capture")}</button>
        </div>
        <SearchField value={query} disabled={blocked || !items.length}
          ariaLabel={t("搜索素材", "Search sprites")} placeholder={t("素材或工程", "Name or project")}
          onChange={next => { setQuery(next); create(false); setError(""); }} />
        <div className="sl-list">
          {matches.map(item => <button key={item.id} className="sl-item" aria-pressed={id === item.id} disabled={blocked}
            onClick={() => { select(item.id); create(false); setError(""); }} title={item.name + " · " + item.project}>
            <span className="sl-thumb checker checker-slate"><Artwork {...item.thumbnail} /></span>
            <span><b>{item.name}</b><small>{dimensions(item.width, item.height, item.count)}</small></span>
          </button>)}
          {!matches.length && !loading && <div className="sl-empty"><Stamp size={23} />
            {items.length ? t("没有匹配的素材", "No matches") : t("暂无收藏", "No sprites yet")}</div>}
        </div>
        <small>{t("像素数据", "Pixel data")} · {size(totalBytes)}</small>
      </aside>
      <section>
        {error && <div role="alert" className="sl-warning">{error}</div>}
        {loading ? <div className="sl-empty">{t("读取中…", "Loading…")}</div>
          : creating && doc ? <Capture {...props} doc={doc} onSave={save} busy={busy} />
          : current ? <>
            <div className="sl-line sl-head">
              {renaming !== undefined ? <>
                <input className="sl-input" autoFocus aria-label={t("素材名称", "Sprite name")} maxLength={64}
                  onFocus={e => e.target.select()} value={renaming} disabled={busy} onChange={e => rename(e.target.value)}
                  onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) commitName(); }} />
                <button className="pp-icon" aria-label={t("保存名称", "Save name")} data-tip={t("保存名称", "Save name")} disabled={busy || !renaming.trim()} onClick={commitName}><Check /></button>
                <button className="pp-icon" aria-label={t("取消", "Cancel")} data-tip={t("取消", "Cancel")} disabled={busy} onClick={close}><X /></button>
              </> : deleting ? <>
                <strong>{t("从本机删除此素材？", "Delete this local sprite?")}</strong>
                <button className="pp-button sl-push" disabled={busy} onClick={close}>{t("取消", "Cancel")}</button>
                <button className="danger" disabled={busy} onClick={() => void run(async () => {
                  await removeSprite(current.id);
                  setItems(items.filter(item => item.id !== current.id));
                  setLoaded(undefined);
                  remove(false);
                  if (items.length === 1 && doc) create(true);
                })}>{t("确认删除", "Delete")}</button>
              </> : <>
                <div className="sl-details">
                  <strong title={current.name}>{current.name}</strong>
                  <small title={current.project}>{t("来源 · ", "From · ")}{current.project}</small>
                  {props.target && <small title={props.target.path ?? props.target.name} aria-description={props.target.path ?? undefined}>
                    {t("目标 · ", "To · ")}{props.target.name}</small>}
                </div>
                <button className="pp-icon sl-push" aria-label={t("重命名素材", "Rename sprite")} data-tip={t("重命名素材", "Rename sprite")} disabled={busy} onClick={() => rename(current.name)}><Pencil /></button>
                <button className="pp-icon" aria-label={t("删除素材", "Delete sprite")} data-tip={t("删除素材", "Delete sprite")} disabled={busy} onClick={() => remove(true)}><Trash2 /></button>
              </>}
            </div>
            {loaded?.id === current.id && <Place key={current.id} {...props} name={current.name} sprite={loaded.sprite} blocked={blocked} />}
          </> : <div className="sl-empty">{items.length ? t("换个关键词试试", "Try another search") : t("打开工程后可收藏素材", "Open a project to capture sprites")}</div>}
      </section>
    </div>
  </Dialog>;
}
