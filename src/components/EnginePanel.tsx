
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { flushSync } from "react-dom";
import { OverlayBoundary, retryableLazy as lazy } from "./PanelBoundary";
import { open } from "@tauri-apps/plugin-dialog";
import { Box, Crosshair, Eye, EyeOff, Film, Flag, Grid2X2, MapPin, Paperclip, Plus, RefreshCw, Settings2, Trash2 } from "lucide-react";
import { SegmentedControl, ToggleSwitch, VisualSelect } from "./ui/Controls";
import type { VisualSelectOption } from "./ui/Controls";
import {
  addBox, addFrameEvent, addSocket, getBoxesAtFrame, getEffectivePivot, getPivotInPixels, getSocketAtFrame,
  normalizeAngle, removeBox, removeFrameEvent, removeSocket, removeSocketKeyframe, setEffectivePivotInPixels, setFramePivot,
  setSlice9, setSliceMargin, setSocketAttachment, setSocketKeyframe, updateBox, updateFrameEvent, updateSocket,
} from "../core/metadata";
import { projectRelativeAssetPath } from "../core/metadata/assetPaths";
import { recordDiagnostic } from "../core/diagnostics";
import { toUserMessage } from "../core/errorMessages";
import { type AppError, toAppError } from "../core/errors";
import { getLocale } from "../core/i18n";
import { setFrameOrder } from "../core/layers/frameOrder";
import { FrameOrderControls } from "./FrameOrderControls";
import { tryLoadSocketAttachmentAsset, watchSocketAttachmentAsset } from "../core/metadata/attachments";
import type { SocketAttachmentAsset } from "../core/metadata/attachments";
import { layoutSlice9 } from "../core/metadata/slice9";
import { PROJECT_EXTENSION } from "../core/types";
import type { BoxKind, FrameEvent, FrameId, GameMetadata, JsonValue, MetadataBox, PixelDocument, Pixels, Slice9, SocketAttachment } from "../core/types";
import { tryParseProjectJson } from "../core/projectJson";
import { label as uiLabel, syncProfilesLabel } from "../ui";
import { BOX_COLORS, BOX_LABEL_PAIRS, boxKindLabel, useSocketAttachmentAssets } from "./MetadataOverlay";

const ButtonFitDialog = lazy(() => import("./ButtonFitDialog"));

export type EnginePanelProps = {
  doc: PixelDocument;
  variantId?: string | null;
  frameIndex: number;
  selectedFrameIds?: readonly FrameId[];
  /** Full-size, composited RGBA8 for the current frame. */
  previewPixels: Pixels | null;
  hiddenIds: ReadonlySet<string>;
  selectedId?: string | null;
  projectPath?: string | null;
  overlayVisible?: boolean;
  syncing?: boolean;
  onSetAnnotationHidden(id: string, hidden: boolean): void;
  onSelectAnnotation?(id: string, mode: BoxKind | "socket"): void;
  /** Explicit navigation only. Adding a record or editing fields must keep focus in the inspector. */
  onLocateAnnotation(id: string): void;
  onOverlayVisibleChange?(visible: boolean): void;
  onMetadataChange(metadata: GameMetadata, label: string): void;
  onBeginFrameEdit?(): void;
  onFrameEventsChange(frameId: FrameId, events: FrameEvent[]): void;
  onManageProfiles?(): void;
  onSyncProfiles?(): void;
  onAutoSyncChange?(profileId: string, enabled: boolean): void;
};

const stack: CSSProperties = { display: "grid", gap: 6 };
const row: CSSProperties = { display: "flex", alignItems: "center", gap: 4, minWidth: 0 };
const fieldRow: CSSProperties = { display: "grid", gridAutoColumns: "minmax(0, 1fr)", gridAutoFlow: "column", gap: 5 };
const entry: CSSProperties = { ...stack, padding: 5, border: "1px solid var(--rule)", borderRadius: 5 };
const quiet: CSSProperties = { fontSize: 11, color: "var(--muted)" };
type Commit = (raw: string) => boolean | number | void | { ok: false; error: AppError };

function Field({ label, value, commit, numeric = false, hint = true }: {
  label: string; value: string | number; commit: Commit; numeric?: boolean; hint?: boolean;
}) {
  const model = String(value);
  const [draft, setDraft] = useState(model);
  const [invalid, setInvalid] = useState<boolean | string>(false);
  const skipBlur = useRef(false);
  useEffect(() => { setDraft(model); setInvalid(false); }, [model]);
  return <label style={{ display: "block", flex: "1 1 0", minWidth: 0, ...quiet }}>
    {hint && label}
    <input type={numeric ? "number" : "text"} step={numeric ? "any" : undefined} className="mono panel-field"
      aria-label={label} aria-invalid={invalid ? true : undefined} title={invalid ? uiLabel("请输入有效值", "Enter a valid value") : label} value={draft}
      onChange={(event) => { setDraft(event.currentTarget.value); setInvalid(false); }}
      onBlur={() => {
        if (skipBlur.current) { skipBlur.current = false; return; }
        if (draft === model) return;
        const result = commit(draft);
        setInvalid(typeof result === "object" ? result.error.message : result === false);
        if (typeof result === "number") setDraft(String(result));
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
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
    {typeof invalid === "string" && <span role="alert" className="field-error">{invalid}</span>}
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

function IconAction({ label, children, action, pressed, disabled }: {
  label: string; children: ReactNode; action(): void; pressed?: boolean; disabled?: boolean;
}) {
  return <button type="button" className="icon-button" data-tip={label} aria-label={label} aria-pressed={pressed} disabled={disabled} onClick={action}>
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

  return <div style={{ ...fieldRow, marginTop: 5 }} aria-label={uiLabel("九宫格拉伸预览", "Nine-slice stretch preview")}>
    {targets.map(([targetWidth, targetHeight], index) => <figure key={index} style={{ margin: 0, textAlign: "center" }}>
      <div className="checker checker-slate" style={{
        display: "grid", placeItems: "center", height: 42, borderRadius: 4, border: "1px solid var(--rule)", backgroundColor: "var(--well)",
      }}>
        <canvas ref={(node) => { canvases.current[index] = node; }} style={{
          display: "block", width: "auto", height: "auto", maxWidth: "100%", maxHeight: 40, imageRendering: "pixelated",
        }} role="img" aria-label={uiLabel(targetWidth + " × " + targetHeight + " 拉伸效果", `${targetWidth} × ${targetHeight} stretch preview`)} />
      </div>
      <figcaption className="mono" style={quiet}>{targetWidth}×{targetHeight}</figcaption>
    </figure>)}
  </div>;
}

function BoxProperties({ box, change }: { box: MetadataBox; change(props: MetadataBox["props"]): void }) {
  const props = box.props;
  return <details style={quiet}>
    <summary>{uiLabel("自定义属性", "Custom properties")}</summary>
    <div style={{ ...stack, marginTop: 4 }}>
      {Object.entries(props).map(([key, value]) => <div key={key} style={row}>
        <Field label={uiLabel("属性名", "Property name")} value={key} hint={false} commit={(raw) => {
          const name = raw.trim();
          if (!name || (name !== key && Object.hasOwn(props, name))) return false;
          change(Object.fromEntries(Object.entries(props).map(([oldKey, val]) => [oldKey === key ? name : oldKey, val])));
        }} />
        <Field label={uiLabel(key + " 的 JSON 值", `JSON value for ${key}`)} value={JSON.stringify(value)} hint={false} commit={(raw) => {
          const parsed = tryParseProjectJson<JsonValue>(raw);
          if (!parsed.ok) return parsed;
          change({ ...props, [key]: parsed.value });
        }} />
        <IconAction label={uiLabel("删除属性 " + key, "Delete property " + key)} action={() => {
          const next = { ...props };
          delete next[key];
          change(next);
        }}><Trash2 /></IconAction>
      </div>)}
      <button type="button" className="pp-panel-btn" onClick={() => {
        let suffix = Object.keys(props).length + 1;
        while (Object.hasOwn(props, "key_" + suffix)) suffix++;
        change({ ...props, ["key_" + suffix]: null });
      }}>{uiLabel("添加属性", "Add property")}</button>
    </div>
  </details>;
}

type AttachmentDraft = Omit<SocketAttachment, "socketId">;

function AttachmentBinding({ attachment, asset, projectPath, frames, frameIndex, selectedFrameIds, change }: {
  attachment?: SocketAttachment;
  asset?: SocketAttachmentAsset;
  projectPath?: string | null;
  frames: PixelDocument["frames"];
  frameIndex: number;
  selectedFrameIds?: readonly FrameId[];
  change(value: AttachmentDraft | null): void;
}) {
  const [feedback, setFeedback] = useState("");
  const [loading, setLoading] = useState(false);
  const request = useRef<AbortController | null>(null);
  const latest = useRef({ change, attachment, projectPath });
  useLayoutEffect(() => { latest.current = { change, attachment, projectPath }; }, [change, attachment, projectPath]);
  const source = attachment?.sourcePath;
  useLayoutEffect(() => {
    setFeedback("");
    setLoading(false);
    const release = source && watchSocketAttachmentAsset(source, projectPath,
      () => setFeedback(""), error => setFeedback(toUserMessage(error)));
    return () => {
      request.current?.abort();
      request.current = null;
      if (release) release();
    };
  }, [source, projectPath]);

  async function chooseFile(reload = false) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setLoading(true);
    setFeedback("");
    try {
      const path = reload ? source
        : await open({ multiple: false, filters: [{ name: "PixelPen / PNG", extensions: [PROJECT_EXTENSION, "png"] }] });
      if (typeof path !== "string" || signal.aborted) return;
      const loaded = await tryLoadSocketAttachmentAsset(path, reload ? projectPath : undefined, signal);
      if (signal.aborted) return;
      if (!loaded.ok) {
        if (loaded.error.severity === "error") recordDiagnostic("attachment.pick", loaded.error);
        if (loaded.error.kind !== "cancelled") setFeedback(toUserMessage(loaded.error));
        return;
      }
      if (reload) return;
      const owner = latest.current.projectPath;
      const sourcePath = (owner && projectRelativeAssetPath(owner, path)) || path;
      const current = latest.current.attachment;
      if (attachment && !current) return;
      if (current?.sourcePath === sourcePath) return;
      // Commit this binding before another picker resolving in the same turn
      // reads its row's metadata snapshot and replaces the attachment list.
      flushSync(() => latest.current.change({
        sourcePath, visible: true, zOrder: current?.zOrder ?? "front",
        ...(current?.frameOrder && { frameOrder: current.frameOrder }),
        offsetX: current?.offsetX ?? 0, offsetY: current?.offsetY ?? 0, angleOffset: current?.angleOffset ?? 0,
      }));
    } catch (cause) {
      const error = toAppError(cause);
      if (error.severity === "error") recordDiagnostic("attachment.pick", error);
      if (!signal.aborted && error.kind !== "cancelled") setFeedback(toUserMessage(error));
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoading(false);
      }
    }
  }

  const patch = (fields: Partial<AttachmentDraft>) => { if (attachment) change({ ...attachment, ...fields }); };
  return <div style={{ ...stack, paddingTop: 3, borderTop: "1px solid var(--rule)" }}>
    <div style={row}>
      <button type="button" className="pp-panel-btn" onClick={() => void chooseFile()}
        aria-label={uiLabel("选择挂点预览附件", "Choose socket preview attachment")} disabled={loading}>
        <Paperclip />{loading ? uiLabel("读取中", "Loading") : attachment ? uiLabel("更换附件", "Replace attachment") : uiLabel("绑定附件", "Attach preview")}
      </button>
      {attachment && <>
        <SegmentedControl
          size="xs"
          ariaLabel={uiLabel("附件层位", "Attachment order")}
          value={attachment.zOrder}
          options={[
            { value: "front", label: uiLabel("前景", "Front") },
            { value: "back", label: uiLabel("后景", "Back") },
          ]}
          onChange={(zOrder) => patch({ zOrder })}
        />
        <span className="spacer" />
        <IconAction label={uiLabel("重新加载挂点附件", "Reload socket attachment")} disabled={loading} action={() => void chooseFile(true)}>
          <RefreshCw />
        </IconAction>
        <IconAction label={uiLabel("显示挂点附件", "Show socket attachment")} pressed={attachment.visible} action={() => patch({ visible: !attachment.visible })}>
          {attachment.visible ? <Eye /> : <EyeOff />}
        </IconAction>
        <IconAction label={uiLabel("解除附件绑定", "Remove attachment")} action={() => {
          request.current?.abort();
          setFeedback("");
          change(null);
        }}><Trash2 /></IconAction>
      </>}
    </div>
    {feedback && <span role="alert" style={{ ...quiet, color: BOX_COLORS.hitbox, overflowWrap: "anywhere" }}>{feedback}</span>}
    {attachment && <>
      <span style={{ ...quiet, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
        data-tip={attachment.sourcePath}>{attachment.sourcePath.split(/[\\/]/).at(-1)}</span>
      <span style={quiet}>{uiLabel("逐帧遮挡 · 默认沿用附件层位", "Draw order · defaults to attachment order")}</span>
      <FrameOrderControls frames={frames} frameIndex={frameIndex} selectedFrameIds={selectedFrameIds}
        frameOrder={attachment.frameOrder} attachmentDefault={attachment.zOrder} english={getLocale() === "en-US"}
        onChange={(indices, order) => {
          const updated = setFrameOrder(attachment, frames.length, indices, order);
          if (updated !== attachment) change(updated);
        }} />
      {asset && asset.frameCount > 1 && <VisualSelect
        size="sm"
        ariaLabel={uiLabel("附件动画帧", "Attachment frame")}
        value={attachment.frame === undefined ? "" : String(attachment.frame)}
        options={[
          { value: "", label: uiLabel("循环附件动画", "Loop attachment animation"), icon: <Film size={13} /> },
          ...Array.from({ length: asset.frameCount }, (_, index): VisualSelectOption<string> => ({
            value: String(index),
            label: uiLabel(`固定第 ${index + 1} 帧`, `Pin frame ${index + 1}`),
            icon: <Film size={13} />,
          })),
        ]}
        onChange={(value) => patch({ frame: value === "" ? undefined : Number(value) })}
      />}
      <div style={fieldRow}>
        <Field label={uiLabel("横向偏移", "Offset X")} value={attachment.offsetX} numeric commit={numeric((offsetX) => patch({ offsetX }))} />
        <Field label={uiLabel("纵向偏移", "Offset Y")} value={attachment.offsetY} numeric commit={numeric((offsetY) => patch({ offsetY }))} />
        <Field label={uiLabel("附加角度", "Angle offset")} value={attachment.angleOffset} numeric commit={numeric((angleOffset) => patch({ angleOffset }))} />
      </div>
      <details style={quiet}>
        <summary>{uiLabel("附件源锚点", "Source pivot")}</summary>
        <div style={fieldRow}>
          {(["anchorX", "anchorY"] as const).map((key) => <Field key={key} label={key === "anchorX" ? uiLabel("源锚点 X", "Source X") : uiLabel("源锚点 Y", "Source Y")}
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
  const [checkingButtons, setCheckingButtons] = useState(false);
  const boxes = getBoxesAtFrame(meta, frameIndex);
  const [showOtherBoxes, setShowOtherBoxes] = useState(false);
  const otherCount = meta.boxes.length - boxes.length;
  const frame = doc.frames[frameIndex];
  // Stop the timeline before a click can cross a frame boundary, including
  // keyboard entry into fields that would otherwise unmount on the next tick.
  const frameEdit = { onPointerDownCapture: props.onBeginFrameEdit, onFocusCapture: props.onBeginFrameEdit };
  const [boxKind, setBoxKind] = useState<BoxKind>("hitbox");
  const pivotXAxis = [0, width / 2, width];
  const pivotYAxis = [0, height / 2, height];
  const positionLabels = [
    uiLabel("左上", "Top-left"), uiLabel("上中", "Top"), uiLabel("右上", "Top-right"),
    uiLabel("左中", "Left"), uiLabel("中间", "Center"), uiLabel("右中", "Right"),
    uiLabel("左下", "Bottom-left"), uiLabel("下中", "Bottom"), uiLabel("右下", "Bottom-right"),
  ];

  function edit(next: GameMetadata, label: string) {
    if (next !== meta) onMetadataChange(next, label);
  }

  function movePivot(x: number, y: number) {
    edit(setEffectivePivotInPixels(meta, frameIndex, { x, y }, width, height), pivotOverride ? uiLabel("移动逐帧锚点", "Move frame pivot") : uiLabel("移动默认锚点", "Move default pivot"));
  }

  function toggleHidden(id: string, name: string) {
    const hidden = hiddenIds.has(id);
    return <IconAction label={(hidden ? uiLabel("显示 ", "Show ") : uiLabel("隐藏 ", "Hide ")) + name} action={() => props.onSetAnnotationHidden(id, !hidden)}>
      {hidden ? <EyeOff /> : <Eye />}
    </IconAction>;
  }

  return <div className="inspector-stack" aria-label={uiLabel("引擎检查器", "Engine inspector")}>
    <section className="inspector-card" aria-label={uiLabel("锚点", "Pivot")} {...frameEdit}>
      <header>
        <h2><Crosshair />{uiLabel("锚点", "Pivot")}</h2><span className="spacer" />
        {props.onOverlayVisibleChange && <IconAction label={uiLabel("显示标注叠加层", "Show annotation overlay")} pressed={props.overlayVisible !== false}
          action={() => props.onOverlayVisibleChange?.(props.overlayVisible === false)}>
          {props.overlayVisible === false ? <EyeOff /> : <Eye />}
        </IconAction>}
      </header>
      <div style={{ display: "grid", gap: 8, gridTemplateColumns: "auto minmax(0, 1fr)", alignItems: "center" }}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 22px)", gridAutoRows: 21, gap: 2 }} role="group" aria-label={uiLabel("锚点位置", "Pivot preset")}>
          {pivotYAxis.flatMap((y, rowIndex) => pivotXAxis.map((x, column) => {
            const index = rowIndex * 3 + column;
            const label = positionLabels[index];
            return <button key={index} type="button" data-tip={label} aria-label={label}
              aria-pressed={Math.abs(pivot.x - x) < 1e-9 && Math.abs(pivot.y - y) < 1e-9}
              style={{ borderColor: "var(--rule)", padding: 0, display: "grid", placeItems: "center" }}
              onClick={() => movePivot(x, y)}>
              <span aria-hidden="true" style={{ width: 4, height: 4, background: "currentColor", borderRadius: "50%" }} />
            </button>;
          }))}
        </div>
        <div key={frame?.id} style={fieldRow}>
          <Field label={uiLabel("锚点 X", "Pivot X")} value={pivot.x} numeric commit={numeric((x) => movePivot(x, pivot.y))} />
          <Field label={uiLabel("锚点 Y", "Pivot Y")} value={pivot.y} numeric commit={numeric((y) => movePivot(pivot.x, y))} />
        </div>
      </div>
      <div style={{ marginTop: 6 }}>
        <ToggleSwitch
          checked={pivotOverride}
          label={uiLabel("逐帧锚点覆写", "Override pivot on this frame")}
          onChange={(enabled) => {
            edit(setFramePivot(meta, frameIndex, enabled ? effectivePivot : null), enabled ? uiLabel("覆写当前帧锚点", "Override frame pivot") : uiLabel("恢复默认锚点", "Reset frame pivot"));
          }}
        />
      </div>
    </section>

    <section className="inspector-card" data-inspector-section="slice9" aria-label={uiLabel("九宫格", "Nine-slice")}>
      <header><h2><Grid2X2 />{uiLabel("九宫格", "Nine-slice")}</h2><span className="spacer" />
        <ToggleSwitch
          checked={!!slice}
          label={uiLabel("启用", "Enable")}
          onChange={(enabled) => {
            const l = Math.floor(width / 4);
            const t = Math.floor(height / 4);
            edit(setSlice9(meta, enabled ? { l, r: l, t, b: t } : null), uiLabel("切换九宫格", "Toggle nine-slice"));
          }}
        />
      </header>
      {slice && <>
        <div style={fieldRow}>
          {(["l", "r", "t", "b"] as const).map((side) => <Field key={side} label={side.toUpperCase()} numeric value={slice[side]}
            commit={numeric((value) => {
              const next = setSliceMargin(meta, side, value, width, height);
              edit(next, uiLabel("调整九宫格", "Adjust nine-slice"));
              return next.slice9![side];
            })} />)}
        </div>
        {(slice.l + slice.r >= width || slice.t + slice.b >= height) && <p role="alert" className="field-error">
          {uiLabel("九宫格中心至少需要 1×1 像素。预览已临时缩小边距，请在导出前调整。",
            "The nine-slice center needs at least 1×1 pixel. Preview borders were reduced. Adjust them before export.")}
        </p>}
        {props.previewPixels ? <SlicePreviews pixels={props.previewPixels} width={width} height={height} slice={slice} />
          : <p style={quiet}>{uiLabel("当前帧无像素预览", "No pixel preview for this frame")}</p>}
        <button type="button" className="secondary" style={{ width: "100%", marginTop: 6 }}
          disabled={!frame || slice.l + slice.r >= width || slice.t + slice.b >= height}
          onClick={() => { props.onBeginFrameEdit?.(); setCheckingButtons(true); }}>
          <Grid2X2 />{uiLabel("按钮多语言试排…", "Check button labels…")}
        </button>
        {checkingButtons && frame && <OverlayBoundary close={() => setCheckingButtons(false)}>
          <ButtonFitDialog doc={doc} frameIndex={frameIndex} variantId={props.variantId}
            slice={slice} onClose={() => setCheckingButtons(false)} />
        </OverlayBoundary>}
      </>}
    </section>

    <section className="inspector-card" aria-label={uiLabel("判定框", "Boxes")} {...frameEdit}>
      <header><h2><Box />{uiLabel("判定框", "Boxes")}</h2><span className="spacer" />
        <VisualSelect
          size="xs"
          align="right"
          ariaLabel={uiLabel("新判定框类型", "New box type")}
          value={boxKind}
          options={(Object.keys(BOX_LABEL_PAIRS) as BoxKind[]).map((kind): VisualSelectOption<BoxKind> => ({
            value: kind,
            label: boxKindLabel(kind),
            icon: <span style={{ width: 8, height: 8, borderRadius: "50%", background: BOX_COLORS[kind], display: "inline-block" }} />,
          }))}
          onChange={setBoxKind}
        />
        <IconAction label={uiLabel("添加判定框", "Add box")} action={() => {
          const w = Math.max(1, Math.floor(width / 2));
          const h = Math.max(1, Math.floor(height / 2));
          const next = addBox(meta, {
            kind: boxKind, name: boxKind, fromFrame: frameIndex, toFrame: frameIndex,
            rect: { x: Math.floor((width - w) / 2), y: Math.floor((height - h) / 2), w, h }, props: {},
          });
          edit(next, uiLabel("添加判定框", "Add box"));
          onSelectAnnotation?.(next.boxes[next.boxes.length - 1].id, boxKind);
        }}><Plus /></IconAction>
      </header>
      <div style={stack}>
        {!boxes.length && <p style={quiet}>{uiLabel("当前帧无判定框", "No boxes on this frame")}</p>}
        {boxes.map((box, index) => {
          const change = (patch: Partial<Omit<MetadataBox, "id">>) => edit(updateBox(meta, box.id, patch), uiLabel("编辑判定框", "Edit box"));
          const locate = uiLabel("在画布编辑", "Edit on canvas") + " · " + boxKindLabel(box.kind) + " " + (index + 1) + " · " + box.name;
          return <div key={box.id} style={{ ...entry, borderColor: selectedId === box.id ? BOX_COLORS[box.kind] : "var(--rule)" }}>
            <div style={row}>
              <button type="button" data-tip={locate} aria-label={locate} className="pp-panel-btn" aria-current={selectedId === box.id}
                onClick={() => props.onLocateAnnotation(box.id)}>
                <span aria-hidden style={{ width: 7, height: 7, borderRadius: "50%", background: BOX_COLORS[box.kind] }} />
                {boxKindLabel(box.kind)}
              </button>
              <Field label={uiLabel("判定框名称", "Box name")} hint={false} value={box.name} commit={nameChange((name) => change({ name }))} />
              {toggleHidden(box.id, box.name)}
              <IconAction label={uiLabel("删除 " + box.name, "Delete " + box.name)} action={() => edit(removeBox(meta, box.id), uiLabel("删除判定框", "Delete box"))}><Trash2 /></IconAction>
            </div>
            <div style={fieldRow}>
              <Field label={uiLabel("起始帧", "Start frame")} value={box.fromFrame + 1} numeric commit={numeric((raw) => {
                const value = Math.max(1, Math.min(box.toFrame + 1, Math.round(raw)));
                if (value !== box.fromFrame + 1) change({ fromFrame: value - 1 });
                return value;
              })} />
              <Field label={uiLabel("结束帧", "End frame")} value={box.toFrame + 1} numeric commit={numeric((raw) => {
                const value = Math.max(box.fromFrame + 1, Math.min(doc.frames.length, Math.round(raw)));
                if (value !== box.toFrame + 1) change({ toFrame: value - 1 });
                return value;
              })} />
            </div>
            <BoxProperties box={box} change={(next) => change({ props: next })} />
          </div>;
        })}
        {otherCount > 0 && <details style={quiet} open={showOtherBoxes} onToggle={event => setShowOtherBoxes(event.currentTarget.open)}>
          <summary>{uiLabel("其他帧的判定框", "Boxes on other frames")} ({otherCount})</summary>
          {showOtherBoxes && <div style={{ ...stack, marginTop: 4 }}>
            {meta.boxes.map((box, index) => {
              if (frameIndex >= box.fromFrame && frameIndex <= box.toFrame) return null;
              const range = String(box.fromFrame + 1) + (box.toFrame === box.fromFrame ? "" : "–" + (box.toFrame + 1));
              const locate = uiLabel("在画布编辑", "Edit on canvas") + " · " + boxKindLabel(box.kind) + " #" + (index + 1)
                + " · " + box.name + " · " + uiLabel("帧 ", "Frame ") + range;
              return <button type="button" key={box.id} className="pp-panel-btn" data-tip={locate} aria-label={locate}
                style={{ minWidth: 0, justifyContent: "flex-start" }} onClick={() => props.onLocateAnnotation(box.id)}>
                <span>{boxKindLabel(box.kind)}</span>
                <span style={{ flex: 1, textAlign: "left", overflow: "hidden", textOverflow: "ellipsis" }}>{box.name}</span>
                <span className="mono">{range}</span>
              </button>;
            })}
          </div>}
        </details>}
      </div>
    </section>

    <section className="inspector-card" aria-label={uiLabel("挂点", "Sockets")} {...frameEdit}>
      <header><h2><MapPin />{uiLabel("挂点", "Sockets")}</h2><span className="spacer" />
        <IconAction label={uiLabel("添加挂点", "Add socket")} action={() => {
          const next = addSocket(meta, { name: "socket", keyframes: { [frameIndex]: { ...pivot, angle: 0 } } });
          edit(next, uiLabel("添加挂点", "Add socket"));
          onSelectAnnotation?.(next.sockets[next.sockets.length - 1].id, "socket");
        }}><Plus /></IconAction>
      </header>
      <div style={stack}>
        {!meta.sockets.length && <p style={quiet}>{uiLabel("暂无挂点", "No sockets yet")}</p>}
        {meta.sockets.map((socket, index) => {
          const pose = getSocketAtFrame(socket, frameIndex);
          const keyed = Object.hasOwn(socket.keyframes, frameIndex);
          const canLocate = !!pose || Object.keys(socket.keyframes).length > 0;
          const locate = uiLabel("在画布编辑 · 挂点 ", "Edit on canvas · Socket ") + (index + 1) + " · " + socket.name;
          const attachment = meta.socketAttachments?.find(({ socketId }) => socketId === socket.id);
          const setKey = (patch: Partial<{ x: number; y: number; angle: number }>) => edit(
            setSocketKeyframe(meta, socket.id, frameIndex, { ...(pose ?? { ...pivot, angle: 0 }), ...patch }), uiLabel("设置挂点关键帧", "Set socket keyframe"),
          );
          return <div key={socket.id} style={{ ...entry, borderColor: selectedId === socket.id ? "var(--accent)" : "var(--rule)" }}>
            <div style={row}>
              <IconAction label={locate} disabled={!canLocate} action={() => props.onLocateAnnotation(socket.id)}><MapPin /></IconAction>
              <Field label={uiLabel("挂点名称", "Socket name")} hint={false} value={socket.name} commit={nameChange((name) => {
                edit(updateSocket(meta, socket.id, { name }), uiLabel("重命名挂点", "Rename socket"));
              })} />
              {toggleHidden(socket.id, socket.name)}
              <IconAction label={uiLabel("删除 " + socket.name, "Delete " + socket.name)} action={() => edit(removeSocket(meta, socket.id), uiLabel("删除挂点", "Delete socket"))}><Trash2 /></IconAction>
            </div>
            {pose && <div style={fieldRow}>
              <Field key={frame?.id + "x"} label={uiLabel("挂点 X", "Socket X")} numeric value={pose.x} commit={numeric((x) => setKey({ x }))} />
              <Field key={frame?.id + "y"} label={uiLabel("挂点 Y", "Socket Y")} numeric value={pose.y} commit={numeric((y) => setKey({ y }))} />
              <Field key={frame?.id + "a"} label={uiLabel("角度 °", "Angle °")} numeric value={pose.angle} commit={numeric((angle) => {
                const value = normalizeAngle(angle); setKey({ angle: value }); return value;
              })} />
            </div>}
            <div style={row}>
              <span style={quiet}>{keyed ? uiLabel("当前帧关键帧", "Keyed on this frame") : pose ? uiLabel("继承前一关键帧", "Inherited from previous key") : uiLabel("当前帧无位置", "Unpositioned on this frame")}</span>
              <span className="spacer" />
              <button type="button" className="pp-panel-btn" onClick={() => {
                if (keyed) edit(removeSocketKeyframe(meta, socket.id, frameIndex), uiLabel("删除挂点关键帧", "Remove socket keyframe"));
                else setKey({});
              }}>{keyed ? uiLabel("删除关键帧", "Remove key") : uiLabel("设为关键帧", "Set key")}</button>
            </div>
            <AttachmentBinding attachment={attachment} asset={attachment && attachmentAssets.get(attachment.sourcePath)}
              frames={doc.frames} frameIndex={frameIndex} selectedFrameIds={props.selectedFrameIds}
              projectPath={props.projectPath} change={(value) => edit(setSocketAttachment(meta, socket.id, value), uiLabel("编辑挂点预览附件", "Edit socket attachment"))} />
          </div>;
        })}
      </div>
    </section>

    <section className="inspector-card" aria-label={uiLabel("帧事件", "Frame events")} {...frameEdit}>
      <header><h2><Flag />{uiLabel("帧事件", "Frame events")}</h2><span className="spacer" />
        {frame && <IconAction key={frame.id} label={uiLabel("添加帧事件", "Add frame event")} action={() => onFrameEventsChange(frame.id, addFrameEvent(frame.events, { name: "event" }))}>
          <Plus />
        </IconAction>}
      </header>
      <div style={stack} key={frame?.id}>
        {!frame?.events.length && <p style={quiet}>{uiLabel("当前帧无事件", "No events on this frame")}</p>}
        {frame?.events.map((event, index) => <div key={index} style={row}>
          <Field label={uiLabel("事件名", "Event name")} value={event.name} commit={nameChange((name) =>
            onFrameEventsChange(frame.id, updateFrameEvent(frame.events, index, { name })))} />
          <Field label={uiLabel("参数", "Payload")} value={event.payload ?? ""} commit={(payload) =>
            onFrameEventsChange(frame.id, updateFrameEvent(frame.events, index, { payload: payload || undefined }))} />
          <IconAction label={uiLabel("删除事件 " + event.name, "Delete event " + event.name)} action={() =>
            onFrameEventsChange(frame.id, removeFrameEvent(frame.events, index))}><Trash2 /></IconAction>
        </div>)}
      </div>
    </section>

    <section className="inspector-card" aria-label={uiLabel("导出预设与同步", "Export profiles & sync")}>
      <header><h2><Settings2 />{uiLabel("导出预设与同步", "Export profiles & sync")}</h2></header>
      <div style={stack}>
        {!doc.exportProfiles.length && <p style={quiet}>{uiLabel("暂无导出预设", "No export profiles")}</p>}
        {doc.exportProfiles.map((profile) => <div key={profile.id} style={entry}>
          <div className="profile-summary" title={profile.outputDir}>
            <span>{profile.name}</span><span>{profile.target}</span>
          </div>
          <ToggleSwitch
            checked={profile.autoSyncOnSave}
            disabled={!props.onAutoSyncChange}
            label={uiLabel("保存时自动同步", "Auto-sync on save")}
            onChange={(checked) => props.onAutoSyncChange?.(profile.id, checked)}
          />
        </div>)}
        <div style={{ ...row, flexWrap: "wrap" }}>
          {props.onManageProfiles && <button type="button" className="secondary" onClick={props.onManageProfiles}>{uiLabel("管理预设", "Manage profiles")}</button>}
          {props.onSyncProfiles && <button type="button" className="secondary" onClick={props.onSyncProfiles}
            data-tip={syncProfilesLabel()} aria-label={syncProfilesLabel()}
            disabled={props.syncing || !doc.exportProfiles.length}><RefreshCw />{props.syncing ? uiLabel("同步中", "Syncing") : uiLabel("同步全部预设", "Sync all profiles")}</button>}
        </div>
      </div>
    </section>
  </div>;
}
