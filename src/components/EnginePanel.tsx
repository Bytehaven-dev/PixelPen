
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Box, Crosshair, Eye, EyeOff, Flag, Grid2X2, MapPin, Paperclip, Plus, RefreshCw, Settings2, Trash2 } from "lucide-react";
import {
  addBox, addFrameEvent, addSocket, BOX_LABELS, getBoxesAtFrame, getEffectivePivot, getPivotInPixels, getSocketAtFrame,
  normalizeAngle, removeBox, removeFrameEvent, removeSocket, removeSocketKeyframe, setEffectivePivotInPixels, setFramePivot,
  setSlice9, setSliceMargin, setSocketAttachment, setSocketKeyframe, updateBox, updateFrameEvent, updateSocket,
} from "../core/metadata";
import { projectRelativeAssetPath } from "../core/metadata/assetPaths";
import { loadSocketAttachmentAsset } from "../core/metadata/attachments";
import type { SocketAttachmentAsset } from "../core/metadata/attachments";
import { layoutSlice9 } from "../core/metadata/slice9";
import { PROJECT_EXTENSION } from "../core/types";
import type { BoxKind, FrameEvent, GameMetadata, JsonValue, MetadataBox, PixelDocument, Pixels, Slice9, SocketAttachment } from "../core/types";
import { BOX_COLORS, useSocketAttachmentAssets } from "./MetadataOverlay";

export type EnginePanelProps = {
  doc: PixelDocument;
  frameIndex: number;
  /** Full-size, composited RGBA8 for the current frame. */
  previewPixels: Pixels | null;
  hiddenIds: ReadonlySet<string>;
  selectedId?: string | null;
  projectPath?: string | null;
  overlayVisible?: boolean;
  syncing?: boolean;
  onSetAnnotationHidden(id: string, hidden: boolean): void;
  onSelectAnnotation?(id: string | null): void;
  onOverlayVisibleChange?(visible: boolean): void;
  onMetadataChange(metadata: GameMetadata, label: string): void;
  onFrameEventsChange(frameIndex: number, events: FrameEvent[]): void;
  onManageProfiles?(): void;
  onSyncProfiles?(): void;
  onAutoSyncChange?(profileId: string, enabled: boolean): void;
};

const fieldStyle: CSSProperties = {
  width: "100%", minWidth: 0, height: 25, border: "1px solid var(--rule)",
  background: "var(--well)", color: "var(--text)", borderRadius: 4, padding: "0 5px",
};
const stack: CSSProperties = { display: "grid", gap: 6 };
const row: CSSProperties = { display: "flex", alignItems: "center", gap: 4, minWidth: 0 };
const fieldRow: CSSProperties = { display: "grid", gridAutoColumns: "minmax(0, 1fr)", gridAutoFlow: "column", gap: 5 };
const entry: CSSProperties = { ...stack, padding: 5, border: "1px solid var(--rule)", borderRadius: 5 };
const quiet: CSSProperties = { fontSize: 11, color: "var(--muted)" };
const smallButton: CSSProperties = { ...quiet, borderColor: "var(--rule)", minHeight: 24, padding: "1px 5px" };
type Commit = (raw: string) => boolean | number | void;

function Field({ label, value, commit, numeric = false, hint = true }: {
  label: string; value: string | number; commit: Commit; numeric?: boolean; hint?: boolean;
}) {
  const model = String(value);
  const [draft, setDraft] = useState(model);
  const [invalid, setInvalid] = useState(false);
  const skipBlur = useRef(false);
  useEffect(() => { setDraft(model); setInvalid(false); }, [model]);
  return <label style={{ display: "block", flex: "1 1 0", minWidth: 0, ...quiet }}>
    {hint && label}
    <input type={numeric ? "number" : "text"} step={numeric ? "any" : undefined} className="mono"
      style={invalid ? { ...fieldStyle, borderColor: BOX_COLORS.hitbox } : fieldStyle}
      aria-label={label} aria-invalid={invalid || undefined} title={invalid ? "请输入有效值" : label} value={draft}
      onChange={(event) => { setDraft(event.currentTarget.value); setInvalid(false); }}
      onBlur={() => {
        if (skipBlur.current) { skipBlur.current = false; return; }
        if (draft === model) return;
        const result = commit(draft);
        setInvalid(result === false);
        if (typeof result === "number") setDraft(String(result));
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          skipBlur.current = true;
          setDraft(model);
          setInvalid(false);
          event.stopPropagation();
          event.currentTarget.blur();
        }
        if (event.key === "Enter") {
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.blur();
        }
      }} />
  </label>;
}

function numeric(commit: (value: number) => number | void): Commit {
  return (raw) => {
    if (!raw.trim()) return false;
    const value = Number(raw);
    return Number.isFinite(value) ? commit(value) : false;
  };
}

function nameChange(commit: (value: string) => void): Commit {
  return (raw) => {
    const name = raw.trim();
    if (!name) return false;
    commit(name);
  };
}

function IconAction({ label, children, action, pressed }: {
  label: string; children: ReactNode; action(): void; pressed?: boolean;
}) {
  return <button type="button" className="icon-button" title={label} aria-label={label} aria-pressed={pressed} onClick={action}>
    {children}
  </button>;
}

function SlicePreviews({ pixels, width, height, slice }: {
  pixels: Pixels; width: number; height: number; slice: Slice9;
}) {
  const canvases = useRef<(HTMLCanvasElement | null)[]>([]);
  const targets = [[width * 2, height], [width, height * 2], [width * 2, height * 2]];
  useEffect(() => {
    const source = document.createElement("canvas");
    source.width = width;
    source.height = height;
    const sourceContext = source.getContext("2d");
    if (!sourceContext || pixels.length !== width * height * 4) return;
    sourceContext.putImageData(new ImageData(pixels, width, height), 0, 0);
    canvases.current.forEach((canvas, index) => {
      if (!canvas) return;
      const targetWidth = index === 1 ? width : width * 2;
      const targetHeight = index === 0 ? height : height * 2;
      const ratio = Math.min(1, 256 / Math.max(targetWidth, targetHeight));
      canvas.width = Math.max(1, Math.round(targetWidth * ratio));
      canvas.height = Math.max(1, Math.round(targetHeight * ratio));
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.imageSmoothingEnabled = false;
      ctx.scale(canvas.width / targetWidth, canvas.height / targetHeight);
      for (const patch of layoutSlice9(slice, width, height, targetWidth, targetHeight)) {
        const s = patch.source;
        const d = patch.target;
        ctx.drawImage(source, s.x, s.y, s.w, s.h, d.x, d.y, d.w, d.h);
      }
    });
  }, [pixels, slice, width, height]);

  return <div style={{ ...fieldRow, marginTop: 5 }} aria-label="九宫格拉伸预览">
    {targets.map(([targetWidth, targetHeight], index) => <figure key={index} style={{ margin: 0, textAlign: "center" }}>
      <div className="checker checker-dark" style={{
        display: "grid", placeItems: "center", height: 42, borderRadius: 4, border: "1px solid var(--rule)", backgroundColor: "var(--well)",
      }}>
        <canvas ref={(node) => { canvases.current[index] = node; }} style={{
          display: "block", width: "auto", height: "auto", maxWidth: "100%", maxHeight: 40, imageRendering: "pixelated",
        }} role="img" aria-label={targetWidth + " × " + targetHeight + " 拉伸效果"} />
      </div>
      <figcaption className="mono" style={quiet}>{targetWidth}×{targetHeight}</figcaption>
    </figure>)}
  </div>;
}

function BoxProperties({ box, change }: { box: MetadataBox; change(props: MetadataBox["props"]): void }) {
  const props = box.props;
  return <details style={quiet}>
    <summary>自定义属性</summary>
    <div style={{ ...stack, marginTop: 4 }}>
      {Object.entries(props).map(([key, value]) => <div key={key} style={row}>
        <Field label="属性名" value={key} hint={false} commit={(raw) => {
          const name = raw.trim();
          if (!name || (name !== key && Object.hasOwn(props, name))) return false;
          change(Object.fromEntries(Object.entries(props).map(([oldKey, val]) => [oldKey === key ? name : oldKey, val])));
        }} />
        <Field label={key + " 的 JSON 值"} value={JSON.stringify(value)} hint={false} commit={(raw) => {
          try {
            const parsed: JsonValue = JSON.parse(raw, (_, parsedValue: unknown) => {
              if (typeof parsedValue === "number" && !Number.isFinite(parsedValue)) throw new RangeError();
              return parsedValue;
            });
            change({ ...props, [key]: parsed });
          } catch {
            return false;
          }
        }} />
        <IconAction label={"删除属性 " + key} action={() => {
          const next = { ...props };
          delete next[key];
          change(next);
        }}><Trash2 /></IconAction>
      </div>)}
      <button type="button" style={smallButton} onClick={() => {
        let suffix = Object.keys(props).length + 1;
        while (Object.hasOwn(props, "key_" + suffix)) suffix++;
        change({ ...props, ["key_" + suffix]: null });
      }}>添加属性</button>
    </div>
  </details>;
}

type AttachmentDraft = Omit<SocketAttachment, "socketId">;

function AttachmentBinding({ attachment, asset, projectPath, change }: {
  attachment?: SocketAttachment;
  asset?: SocketAttachmentAsset;
  projectPath?: string | null;
  change(value: AttachmentDraft | null): void;
}) {
  const [feedback, setFeedback] = useState("");
  const [loading, setLoading] = useState(false);
  const alive = useRef(false);
  const latest = useRef({ change, attachment });
  useLayoutEffect(() => { latest.current = { change, attachment }; }, [change, attachment]);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  async function chooseFile() {
    setLoading(true);
    setFeedback("");
    try {
      const path = await open({ multiple: false, filters: [{ name: "PixelPen / PNG", extensions: [PROJECT_EXTENSION, "png"] }] });
      if (typeof path !== "string" || !alive.current) return;
      await loadSocketAttachmentAsset(path);
      if (!alive.current) return;
      const sourcePath = (projectPath && projectRelativeAssetPath(projectPath, path)) || path;
      const current = latest.current.attachment;
      latest.current.change({
        sourcePath, visible: true, zOrder: current?.zOrder ?? "front",
        offsetX: current?.offsetX ?? 0, offsetY: current?.offsetY ?? 0, angleOffset: current?.angleOffset ?? 0,
      });
    } catch (error) {
      if (alive.current) setFeedback("无法读取附件 · " + (error instanceof Error ? error.message : String(error)));
    } finally {
      if (alive.current) setLoading(false);
    }
  }

  const patch = (fields: Partial<AttachmentDraft>) => { if (attachment) change({ ...attachment, ...fields }); };
  return <div style={{ ...stack, paddingTop: 3, borderTop: "1px solid var(--rule)" }}>
    <div style={row}>
      <button type="button" className="secondary" style={smallButton} onClick={() => void chooseFile()}
        aria-label="选择挂点预览附件" disabled={loading}><Paperclip />{loading ? "读取中" : attachment ? "更换附件" : "绑定附件"}</button>
      {attachment && <>
        <select aria-label="附件层位" style={{ ...fieldStyle, width: "auto" }} value={attachment.zOrder}
          onChange={(event) => patch({ zOrder: event.currentTarget.value === "back" ? "back" : "front" })}>
          <option value="front">前景</option><option value="back">后景</option>
        </select>
        <span className="spacer" />
        <IconAction label="显示挂点附件" pressed={attachment.visible} action={() => patch({ visible: !attachment.visible })}>
          {attachment.visible ? <Eye /> : <EyeOff />}
        </IconAction>
        <IconAction label="解除附件绑定" action={() => { setFeedback(""); change(null); }}><Trash2 /></IconAction>
      </>}
    </div>
    {feedback && <span role="alert" style={{ ...quiet, color: BOX_COLORS.hitbox, overflowWrap: "anywhere" }}>{feedback}</span>}
    {attachment && <>
      <span style={{ ...quiet, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
        title={attachment.sourcePath}>{attachment.sourcePath.split(/[\\/]/).at(-1)}</span>
      {asset && asset.frameCount > 1 && <select aria-label="附件动画帧" style={fieldStyle} value={attachment.frame ?? ""}
        onChange={(event) => patch({ frame: event.currentTarget.value === "" ? undefined : Number(event.currentTarget.value) })}>
        <option value="">循环附件动画</option>
        {Array.from({ length: asset.frameCount }, (_, index) => <option key={index} value={index}>固定第 {index + 1} 帧</option>)}
      </select>}
      <div style={fieldRow}>
        <Field label="横向偏移" value={attachment.offsetX} numeric commit={numeric((offsetX) => patch({ offsetX }))} />
        <Field label="纵向偏移" value={attachment.offsetY} numeric commit={numeric((offsetY) => patch({ offsetY }))} />
        <Field label="附加角度" value={attachment.angleOffset} numeric commit={numeric((angleOffset) => patch({ angleOffset }))} />
      </div>
      <details style={quiet}>
        <summary>附件源锚点</summary>
        <div style={fieldRow}>
          {(["anchorX", "anchorY"] as const).map((key) => <Field key={key} label={key === "anchorX" ? "源锚点 X" : "源锚点 Y"}
            value={attachment[key] ?? ""} numeric commit={(raw) => {
              if (!raw.trim()) patch({ [key]: undefined });
              else return numeric((value) => patch({ [key]: value }))(raw);
            }} />)}
        </div>
      </details>
    </>}
  </div>;
}

export function EnginePanel(props: EnginePanelProps) {
  const { doc, frameIndex, hiddenIds, selectedId, onMetadataChange, onFrameEventsChange, onSelectAnnotation } = props;
  const { metadata: meta, width, height } = doc;
  const effectivePivot = getEffectivePivot(meta, frameIndex);
  const pivot = getPivotInPixels(effectivePivot, width, height);
  const pivotOverride = Boolean(meta.framePivots?.[frameIndex]);
  const attachmentAssets = useSocketAttachmentAssets(meta.socketAttachments, props.projectPath);
  const slice = meta.slice9;
  const boxes = getBoxesAtFrame(meta, frameIndex);
  const frame = doc.frames[frameIndex];
  const [boxKind, setBoxKind] = useState<BoxKind>("hitbox");
  const pivotXAxis = [0, width / 2, width];
  const pivotYAxis = [0, height / 2, height];
  const positionLabels = ["左上", "上中", "右上", "左中", "中间", "右中", "左下", "下中", "右下"];

  function edit(next: GameMetadata, label: string) {
    if (next !== meta) onMetadataChange(next, label);
  }

  function movePivot(x: number, y: number) {
    edit(setEffectivePivotInPixels(meta, frameIndex, { x, y }, width, height), pivotOverride ? "移动逐帧锚点" : "移动默认锚点");
  }

  function toggleHidden(id: string, name: string) {
    const hidden = hiddenIds.has(id);
    return <IconAction label={(hidden ? "显示 " : "隐藏 ") + name} action={() => props.onSetAnnotationHidden(id, !hidden)}>
      {hidden ? <EyeOff /> : <Eye />}
    </IconAction>;
  }

  return <div aria-label="引擎检查器">
    <section className="inspector-card" aria-label="锚点">
      <header>
        <h2><Crosshair />锚点</h2><span className="spacer" />
        {props.onOverlayVisibleChange && <IconAction label="显示标注叠加层" pressed={props.overlayVisible !== false}
          action={() => props.onOverlayVisibleChange?.(props.overlayVisible === false)}>
          {props.overlayVisible === false ? <EyeOff /> : <Eye />}
        </IconAction>}
      </header>
      <div style={{ display: "grid", gap: 8, gridTemplateColumns: "auto minmax(0, 1fr)", alignItems: "center" }}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 22px)", gridAutoRows: 21, gap: 2 }} role="group" aria-label="锚点位置">
          {pivotYAxis.flatMap((y, rowIndex) => pivotXAxis.map((x, column) => {
            const label = positionLabels[rowIndex * 3 + column];
            return <button key={label} type="button" title={label} aria-label={label}
              aria-pressed={Math.abs(pivot.x - x) < 1e-9 && Math.abs(pivot.y - y) < 1e-9}
              style={{ borderColor: "var(--rule)", padding: 0, display: "grid", placeItems: "center" }}
              onClick={() => movePivot(x, y)}>
              <span aria-hidden="true" style={{ width: 4, height: 4, background: "currentColor", borderRadius: "50%" }} />
            </button>;
          }))}
        </div>
        <div key={frame?.id} style={fieldRow}>
          <Field label="锚点 X" value={pivot.x} numeric commit={numeric((x) => movePivot(x, pivot.y))} />
          <Field label="锚点 Y" value={pivot.y} numeric commit={numeric((y) => movePivot(pivot.x, y))} />
        </div>
      </div>
      <label style={{ ...row, ...quiet, marginTop: 6 }}>
        <input type="checkbox" checked={pivotOverride} onChange={(event) => {
          const enabled = event.currentTarget.checked;
          edit(setFramePivot(meta, frameIndex, enabled ? effectivePivot : null), enabled ? "覆写当前帧锚点" : "恢复默认锚点");
        }} />逐帧锚点覆写
      </label>
    </section>

    <section className="inspector-card" aria-label="九宫格">
      <header><h2><Grid2X2 />九宫格</h2><span className="spacer" />
        <label style={row}><input type="checkbox" checked={!!slice} onChange={(event) => {
          const l = Math.floor(width / 4);
          const t = Math.floor(height / 4);
          edit(setSlice9(meta, event.currentTarget.checked ? { l, r: l, t, b: t } : null), "切换九宫格");
        }} />启用</label>
      </header>
      {slice && <>
        <div style={fieldRow}>
          {(["l", "r", "t", "b"] as const).map((side) => <Field key={side} label={side.toUpperCase()} numeric value={slice[side]}
            commit={numeric((value) => {
              const next = setSliceMargin(meta, side, value, width, height);
              edit(next, "调整九宫格");
              return next.slice9![side];
            })} />)}
        </div>
        {props.previewPixels ? <SlicePreviews pixels={props.previewPixels} width={width} height={height} slice={slice} />
          : <p style={quiet}>当前帧无像素预览</p>}
      </>}
    </section>

    <section className="inspector-card" aria-label="判定框">
      <header><h2><Box />判定框</h2><span className="spacer" />
        <select aria-label="新判定框类型" style={{ ...fieldStyle, width: "auto" }} value={boxKind}
          onChange={(event) => setBoxKind(event.currentTarget.value as BoxKind)}>
          {Object.entries(BOX_LABELS).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}
        </select>
        <IconAction label="添加判定框" action={() => {
          const w = Math.max(1, Math.floor(width / 2));
          const h = Math.max(1, Math.floor(height / 2));
          const next = addBox(meta, {
            kind: boxKind, name: boxKind, fromFrame: frameIndex, toFrame: frameIndex,
            rect: { x: Math.floor((width - w) / 2), y: Math.floor((height - h) / 2), w, h }, props: {},
          });
          edit(next, "添加判定框");
          onSelectAnnotation?.(next.boxes[next.boxes.length - 1].id);
        }}><Plus /></IconAction>
      </header>
      <div style={stack}>
        {!boxes.length && <p style={quiet}>当前帧无判定框</p>}
        {boxes.map((box) => {
          const change = (patch: Partial<Omit<MetadataBox, "id">>) => edit(updateBox(meta, box.id, patch), "编辑判定框");
          return <div key={box.id} style={{ ...entry, borderColor: selectedId === box.id ? BOX_COLORS[box.kind] : "var(--rule)" }}>
            <div style={row}>
              <button type="button" title="在画布中选中" style={{ ...smallButton, color: BOX_COLORS[box.kind] }}
                onClick={() => onSelectAnnotation?.(box.id)} disabled={!onSelectAnnotation}>{BOX_LABELS[box.kind]}</button>
              <Field label="判定框名称" hint={false} value={box.name} commit={nameChange((name) => change({ name }))} />
              {toggleHidden(box.id, box.name)}
              <IconAction label={"删除 " + box.name} action={() => edit(removeBox(meta, box.id), "删除判定框")}><Trash2 /></IconAction>
            </div>
            <div style={fieldRow}>
              <Field label="起始帧" value={box.fromFrame + 1} numeric commit={numeric((raw) => {
                const value = Math.max(1, Math.min(box.toFrame + 1, Math.round(raw)));
                if (value !== box.fromFrame + 1) change({ fromFrame: value - 1 });
                return value;
              })} />
              <Field label="结束帧" value={box.toFrame + 1} numeric commit={numeric((raw) => {
                const value = Math.max(box.fromFrame + 1, Math.min(doc.frames.length, Math.round(raw)));
                if (value !== box.toFrame + 1) change({ toFrame: value - 1 });
                return value;
              })} />
            </div>
            <BoxProperties box={box} change={(next) => change({ props: next })} />
          </div>;
        })}
      </div>
    </section>

    <section className="inspector-card" aria-label="挂点">
      <header><h2><MapPin />挂点</h2><span className="spacer" />
        <IconAction label="添加挂点" action={() => {
          const next = addSocket(meta, { name: "socket", keyframes: { [frameIndex]: { ...pivot, angle: 0 } } });
          edit(next, "添加挂点");
          onSelectAnnotation?.(next.sockets[next.sockets.length - 1].id);
        }}><Plus /></IconAction>
      </header>
      <div style={stack}>
        {!meta.sockets.length && <p style={quiet}>暂无挂点</p>}
        {meta.sockets.map((socket) => {
          const pose = getSocketAtFrame(socket, frameIndex);
          const keyed = Object.hasOwn(socket.keyframes, frameIndex);
          const attachment = meta.socketAttachments?.find(({ socketId }) => socketId === socket.id);
          const setKey = (patch: Partial<{ x: number; y: number; angle: number }>) => edit(
            setSocketKeyframe(meta, socket.id, frameIndex, { ...(pose ?? { ...pivot, angle: 0 }), ...patch }), "设置挂点关键帧",
          );
          return <div key={socket.id} style={{ ...entry, borderColor: selectedId === socket.id ? "var(--accent)" : "var(--rule)" }}>
            <div style={row}>
              {onSelectAnnotation && <IconAction label={"选中 " + socket.name} action={() => onSelectAnnotation(socket.id)}><MapPin /></IconAction>}
              <Field label="挂点名称" hint={false} value={socket.name} commit={nameChange((name) => {
                edit(updateSocket(meta, socket.id, { name }), "重命名挂点");
              })} />
              {toggleHidden(socket.id, socket.name)}
              <IconAction label={"删除 " + socket.name} action={() => edit(removeSocket(meta, socket.id), "删除挂点")}><Trash2 /></IconAction>
            </div>
            {pose && <div style={fieldRow}>
              <Field key={frame?.id + "x"} label="挂点 X" numeric value={pose.x} commit={numeric((x) => setKey({ x }))} />
              <Field key={frame?.id + "y"} label="挂点 Y" numeric value={pose.y} commit={numeric((y) => setKey({ y }))} />
              <Field key={frame?.id + "a"} label="角度 °" numeric value={pose.angle} commit={numeric((angle) => {
                const value = normalizeAngle(angle); setKey({ angle: value }); return value;
              })} />
            </div>}
            <div style={row}>
              <span style={quiet}>{keyed ? "当前帧关键帧" : pose ? "继承前一关键帧" : "当前帧无位置"}</span>
              <span className="spacer" />
              <button type="button" style={smallButton} onClick={() => {
                if (keyed) edit(removeSocketKeyframe(meta, socket.id, frameIndex), "删除挂点关键帧");
                else setKey({});
              }}>{keyed ? "删除关键帧" : "设为关键帧"}</button>
            </div>
            <AttachmentBinding attachment={attachment} asset={attachment && attachmentAssets.get(attachment.sourcePath)}
              projectPath={props.projectPath} change={(value) => edit(setSocketAttachment(meta, socket.id, value), "编辑挂点预览附件")} />
          </div>;
        })}
      </div>
    </section>

    <section className="inspector-card" aria-label="帧事件">
      <header><h2><Flag />帧事件</h2><span className="spacer" />
        {frame && <IconAction label="添加帧事件" action={() => onFrameEventsChange(frameIndex, addFrameEvent(frame.events, { name: "event" }))}>
          <Plus />
        </IconAction>}
      </header>
      <div style={stack} key={frame?.id}>
        {!frame?.events.length && <p style={quiet}>当前帧无事件</p>}
        {frame?.events.map((event, index) => <div key={index} style={row}>
          <Field label="事件名" value={event.name} commit={nameChange((name) =>
            onFrameEventsChange(frameIndex, updateFrameEvent(frame.events, index, { name })))} />
          <Field label="参数" value={event.payload ?? ""} commit={(payload) =>
            onFrameEventsChange(frameIndex, updateFrameEvent(frame.events, index, { payload: payload || undefined }))} />
          <IconAction label={"删除事件 " + event.name} action={() =>
            onFrameEventsChange(frameIndex, removeFrameEvent(frame.events, index))}><Trash2 /></IconAction>
        </div>)}
      </div>
    </section>

    <section className="inspector-card" aria-label="导出预设与同步">
      <header><h2><Settings2 />导出预设与同步</h2></header>
      <div style={stack}>
        {!doc.exportProfiles.length && <p style={quiet}>暂无导出预设</p>}
        {doc.exportProfiles.map((profile) => <div key={profile.id} style={entry}>
          <div style={{ whiteSpace: "nowrap", textOverflow: "ellipsis", overflow: "hidden" }} title={profile.outputDir}>
            {profile.name}<span style={quiet}> · {profile.target}</span>
          </div>
          <label style={row}><input type="checkbox" checked={profile.autoSyncOnSave} disabled={!props.onAutoSyncChange}
            onChange={(event) => props.onAutoSyncChange?.(profile.id, event.currentTarget.checked)} />保存时自动同步</label>
        </div>)}
        <div style={row}>
          {props.onManageProfiles && <button type="button" className="secondary" onClick={props.onManageProfiles}>管理预设</button>}
          {props.onSyncProfiles && <button type="button" className="secondary" onClick={props.onSyncProfiles}
            disabled={props.syncing || !doc.exportProfiles.length}><RefreshCw />{props.syncing ? "同步中" : "立即同步"}</button>}
        </div>
      </div>
    </section>
  </div>;
}
