import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Grid2X2, Upload } from "lucide-react";
import { Dialog, label } from "../ui";
import { compositeFrame } from "../core/compositor";
import { builtinButtonFont, tryReadButtonFont } from "../core/buttonFont";
import { AppError, toAppError, type Result } from "../core/errors";
import { checkButtonFit, describeMissing, measureButtonLine } from "../core/buttonFit";
import type { ButtonLine, ButtonFont } from "../core/buttonFit";
import type { PixelFontId } from "../core/drawing/pixelFonts";
import { layoutSlice9 } from "../core/metadata/slice9";
import { MAX_SIDE } from "../core/types";
import type { PixelDocument, Pixels, Slice9 } from "../core/types";
import { ScrubNumber, SegmentedControl, VisualSelect } from "./ui/Controls";
import "./buttonFit.css";

type Props = {
  doc: PixelDocument;
  slice: Slice9;
  frameIndex: number;
  variantId?: string | null;
  onClose(): void;
};
type FontSource = { font: ButtonFont; atlas: HTMLCanvasElement; name: string };
type Fit = ReturnType<typeof checkButtonFit>;
const sides = ["l", "r", "t", "b"] as const;
const states = ["normal", "hover", "pressed", "disabled"] as const;

async function loadAtlas(files: readonly File[], signal: AbortSignal): Promise<Result<FontSource>> {
  const read = await tryReadButtonFont(files);
  if (!read.ok) return read;
  const cancelled = () => ({ ok: false as const, error: new AppError("CANCELLED", "Font import cancelled.") });
  if (signal.aborted) return cancelled();
  const { png, width, height, name, font } = read.value;
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await createImageBitmap(png);
    if (signal.aborted) return cancelled();
    if (bitmap.width !== width || bitmap.height !== height) {
      return { ok: false, error: new AppError("INPUT_CORRUPT",
        label("图集解码尺寸不符。", "Decoded atlas dimensions do not match.")) };
    }
    // Only the canvas is used for previews. Avoid a second full RGBA allocation.
    const atlas = document.createElement("canvas");
    atlas.width = width;
    atlas.height = height;
    const ctx = atlas.getContext("2d");
    if (!ctx) return { ok: false, error: new AppError("IO",
      label("无法创建字体预览，请重试。", "Could not create the font preview. Please retry.")) };
    ctx.drawImage(bitmap, 0, 0);
    return { ok: true, value: { font, name, atlas } };
  } catch (cause) {
    if (signal.aborted || toAppError(cause).kind === "cancelled") return cancelled();
    return { ok: false, error: new AppError("INPUT_CORRUPT",
      label("无法解码字体图集，请检查 PNG 文件。", "Could not decode the atlas. Check the PNG file."), { cause }) };
  } finally {
    bitmap?.close();
  }
}

function surface(width: number, height: number, pixels: Pixels) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d")!.putImageData(new ImageData(pixels, width, height), 0, 0);
  return canvas;
}

function caption(size: Fit["size"]) {
  if (!size) return label("缺字", "Missing");
  const { overflowX: x, overflowY: y } = size;
  if (!x && !y) return label("合适", "Fits");
  return [x ? label("宽", "W") + " +" + x : "", y ? label("高", "H") + " +" + y : ""].filter(Boolean).join(" · ") + " px";
}

function StatePreview({ name, source, slice, width, height, zoom, padding, line, fit, font }: {
  name: string; source: HTMLCanvasElement; slice: Slice9; width: number; height: number;
  zoom: number; padding: Slice9; line: ButtonLine; fit: Fit; font: FontSource;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const canvas = ref.current!;
    const ctx = canvas.getContext("2d")!;
    ctx.clearRect(0, 0, width, height);
    ctx.imageSmoothingEnabled = false;
    for (const { source: s, target: t } of layoutSlice9(slice, source.width, source.height, width, height)) {
      ctx.drawImage(source, s.x, s.y, s.w, s.h, t.x, t.y, t.w, t.h);
    }
    ctx.strokeStyle = getComputedStyle(canvas).getPropertyValue("--warning");
    for (const { glyph: g, x, y, advance } of line.placements) {
      const dx = fit.x + x, dy = fit.y + y;
      if (g) ctx.drawImage(font.atlas, g.x, g.y, g.width, g.height, dx, dy, g.width, g.height);
      else ctx.strokeRect(dx + .5, dy + .5, Math.max(1, advance - 2), Math.max(1, font.font.lineHeight - 1));
    }
  }, [source, slice, width, height, line, fit, font]);
  const issue = !fit.size ? "missing" : fit.size.overflowX || fit.size.overflowY ? "overflow" : "fit";
  return <figure className="bf-preview" data-result={issue}>
    <figcaption>{name}<strong>{caption(fit.size)}</strong></figcaption>
    <div className="bf-stage checker checker-slate">
      <div className="bf-art" style={{ width: width * zoom, height: height * zoom }}>
        <canvas ref={ref} width={width} height={height} role="img" aria-label={name + " · " + line.text} />
        {padding.l + padding.r < width && padding.t + padding.b < height &&
          <span style={{ left: padding.l * zoom, right: padding.r * zoom, top: padding.t * zoom, bottom: padding.b * zoom }} />}
      </div>
    </div>
  </figure>;
}

export default function ButtonFitDialog({ doc, slice, frameIndex, variantId, onClose }: Props) {
  const stateNames = [label("普通", "Normal"), label("悬停", "Hover"), label("按下", "Pressed"), label("禁用", "Disabled")];
  const sideNames = [label("左", "Left"), label("右", "Right"), label("上", "Top"), label("下", "Bottom")];
  const [width, setWidth] = useState(Math.max(40, doc.width));
  const [height, setHeight] = useState(Math.max(16, doc.height));
  const [zoom, setZoom] = useState(doc.width <= 80 && doc.height <= 48 ? "2" : "1");
  const [frames, setFrames] = useState(() => states.map((state, i) => {
    const tag = doc.tags.find(t => [state, stateNames[i]].includes(t.name.trim().toLowerCase()));
    const fallback = state === "pressed" && doc.frames.length === 2 ? 1 : i;
    return doc.frames[tag?.from ?? (i ? fallback : frameIndex)]?.id ?? doc.frames[frameIndex].id;
  }));
  const [padding, setPadding] = useState(() => states.map(() => ({ ...slice })));
  const [text, setText] = useState("PLAY");
  const [selected, setSelected] = useState(0);
  const [kind, setKind] = useState<PixelFontId | "custom">("arcade8x8");
  const [custom, setCustom] = useState<FontSource>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const pendingFont = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pendingFont.current?.abort(), []);
  const picker = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const font = useMemo<FontSource>(() => {
    if (kind === "custom") return custom!;
    const { image, font } = builtinButtonFont(kind);
    return { font, atlas: surface(image.w, image.h, image.pixels), name: kind };
  }, [kind, custom]);

  async function loadFont(files: File[]) {
    if (!files.length) return;
    pendingFont.current?.abort();
    const request = new AbortController();
    pendingFont.current = request;
    setLoading(true);
    setError("");
    try {
      const result = await loadAtlas(files, request.signal);
      if (request.signal.aborted) return;
      if (!result.ok) {
        if (result.error.kind !== "cancelled") setError(result.error.message);
        return;
      }
      setCustom(result.value);
      setKind("custom");
    } finally {
      if (!request.signal.aborted) {
        pendingFont.current = null;
        setLoading(false);
      }
    }
  }

  const frameOptions = doc.frames.map((f, index) => ({ value: f.id, label: "#" + (index + 1), description: f.marker }));
  const sources = useMemo(() => {
    const cache = new Map<number, HTMLCanvasElement>();
    return frames.map(id => {
      const index = Math.max(0, doc.frames.findIndex(f => f.id === id));
      let image = cache.get(index);
      if (!image) {
        image = surface(doc.width, doc.height, compositeFrame(doc, index, { forExport: true, variantId }));
        cache.set(index, image);
      }
      return image;
    });
  }, [doc, frames, variantId]);
  const lines = useMemo(() => text.split(/\r\n?|\n/).filter(Boolean).map(str => measureButtonLine(font.font, str)), [font, text]);
  const rows = lines.map(line => ({ line, fits: padding.map(p => checkButtonFit(line, p, width, height)) }));
  const index = Math.min(selected, rows.length - 1);
  const active = rows[index];
  useLayoutEffect(() => {
    const view = list.current;
    const row = view?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!view || !row) return;
    const bounds = view.getBoundingClientRect(), item = row.getBoundingClientRect();
    const top = bounds.top + (view.firstElementChild?.clientHeight ?? 0);
    if (item.top < top) view.scrollTop += item.top - top;
    else if (item.bottom > bounds.bottom) view.scrollTop += item.bottom - bounds.bottom;
  }, [index, lines]);
  const missing = [...new Set(lines.flatMap(line => line.missing))];
  const minW = slice.l + slice.r + 1, minH = slice.t + slice.b + 1;
  const maxW = Math.max(MAX_SIDE, doc.width), maxH = Math.max(MAX_SIDE, doc.height);
  let needW = minW, needH = minH, overflow = 0;
  for (const row of rows) for (const { size } of row.fits) {
    if (!size) continue;
    if (size.overflowX || size.overflowY) overflow++;
    needW = Math.max(needW, size.minWidth);
    needH = Math.max(needH, size.minHeight);
  }
  const canFit = !!overflow && needW <= maxW && needH <= maxH;

  return createPortal(<Dialog title={label("按钮多语言试排", "Check button labels")} icon={Grid2X2} className="bf-dialog" close={onClose}>
    <div className="dialog-form pp-fixed-form" onKeyDown={e => e.stopPropagation()}>
      <div className="bf-body">
        <div className="bf-settings">
          <div className="bf-size">
            <ScrubNumber label={label("宽度", "Width")} unit="px" min={minW} max={maxW} value={width} onChange={setWidth} />
            <ScrubNumber label={label("高度", "Height")} unit="px" min={minH} max={maxH} value={height} onChange={setHeight} />
          </div>
          <div className="bf-controls">
            <VisualSelect<PixelFontId | "custom"> ariaLabel={label("试排字体", "Preview font")} size="md"
              value={kind} disabled={loading} options={[
                { value: "arcade8x8", label: "Arcade 8×8" }, { value: "mini5x7", label: "Mini 5×7" },
                ...(custom ? [{ value: "custom" as const, label: custom.name }] : []),
              ]} onChange={v => { setKind(v); setError(""); }} />
            <input hidden ref={picker} type="file" accept=".fnt,.png" multiple onChange={e => {
              const files = Array.from(e.currentTarget.files ?? []);
              e.currentTarget.value = "";
              void loadFont(files);
            }} />
            <button type="button" className="secondary" disabled={loading} onClick={() => picker.current?.click()}>
              <Upload />{loading ? label("载入中…", "Loading…") : label("载入 BMFont…", "Load BMFont…")}
            </button>
          </div>
          {error ? <small role="alert" className="bf-error">{error}</small> :
            <small>{kind === "custom" ? font.font.glyphs.size + label(" 个字形", " glyphs") + " · " + font.font.lineHeight + " px" :
              label("载入时同时选择单页 .fnt 和对应的 .png。", "Select the single-page .fnt and its .png together.")}</small>}
          <label>{label("多语言标签，每行一条", "Labels, one per line")}
            <textarea data-initial-focus value={text} maxLength={4096} spellCheck={false} rows={3} onChange={e => {
              setText(e.currentTarget.value);
              const beforeCaret = e.currentTarget.value.slice(0, e.currentTarget.selectionStart);
              setSelected(Math.max(0, beforeCaret.split("\n").filter(Boolean).length - 1));
            }} />
          </label>
          {!!missing.length && <small className="bf-missing bf-codes" role="status">
            {label("缺字行暂不计入溢出检查", "Missing glyphs (rows skipped)")} · {describeMissing(missing)}
          </small>}
          <strong>{label("状态帧与文字内边距", "State frames and text padding")} · px</strong>
          <div className="bf-padding">
            <small>{label("状态", "State")}</small><small>{label("帧", "Frame")}</small>
            {sideNames.map(name => <small key={name}>{name}</small>)}
            {states.map((state, i) => <div key={state} className="bf-state">
              <span>{stateNames[i]}</span>
              <VisualSelect size="xs" ariaLabel={stateNames[i] + label("帧", " frame")} options={frameOptions}
                value={doc.frames.some(f => f.id === frames[i]) ? frames[i] : doc.frames[0].id}
                onChange={v => setFrames(old => old.map((id, at) => at === i ? v : id))} />
              {sides.map((side, j) => <ScrubNumber compact key={side} value={padding[i][side]}
                ariaLabel={stateNames[i] + " " + sideNames[j] + label("内边距", " padding")}
                min={0} max={j < 2 ? maxW : maxH}
                onChange={v => setPadding(old => old.map((p, at) => at === i ? { ...p, [side]: v } : p))} />)}
            </div>)}
          </div>
          <small>{label("虚线标示文字区域。试排不会改动工程。", "Dashes mark text bounds. Previews do not edit the project.")}</small>
        </div>
        <div className="bf-report">
          <div className="bf-head">
            <strong title={active?.line.text}>{active?.line.text || label("预览", "Preview")}</strong>
            {active && !active.line.missing.length && <small>{active.line.width}×{active.line.height} px</small>}
            <SegmentedControl size="xs" ariaLabel={label("预览倍率", "Preview zoom")}
              options={["1", "2", "4"].map(v => ({ value: v, label: v + "×" }))} value={zoom} onChange={setZoom} />
          </div>
          {active ? <>
            <div className="bf-previews">
              {states.map((state, i) => <StatePreview key={state} name={stateNames[i]} source={sources[i]} slice={slice}
                width={width} height={height} zoom={Number(zoom)} padding={padding[i]} line={active.line} fit={active.fits[i]} font={font} />)}
            </div>
            <div className="bf-list" ref={list} role="group" aria-label={label("标签与溢出量", "Labels and overflow")}>
              <div className="bf-row bf-heading"><span>{label("标签", "Label")}</span>
                {stateNames.map(name => <span key={name}>{name}</span>)}
              </div>
              {rows.map(({ line, fits }, i) => <button type="button" className="bf-row" key={i}
                aria-pressed={i === index} onClick={() => setSelected(i)}>
                <span title={line.text}>{line.text}</span>
                {fits.map(({ size }, k) => <span key={k} className={!size ? "bf-missing" : size.overflowX || size.overflowY ? "bf-error" : ""}>
                  {caption(size)}
                </span>)}
              </button>)}
            </div>
          </> : <p>{label("请输入至少一条标签。", "Enter a label to preview.")}</p>}
        </div>
      </div>
      <div className="dialog-footer">
        <span className="bf-summary" role="status">{rows.some(r => !r.line.missing.length)
          ? label("溢出 " + overflow + " 项 · 至少 ", overflow + " overflows · Minimum ") + needW + "×" + needH + " px"
          : label("暂无可测标签", "No measurable labels")}</span>
        <button type="button" className="secondary" disabled={!canFit} onClick={() => {
          setWidth(Math.max(width, needW));
          setHeight(Math.max(height, needH));
        }}>{label("扩至所需尺寸", "Expand to fit")}</button>
        <button type="button" className="primary" onClick={onClose}>{label("关闭", "Close")}</button>
      </div>
    </div>
  </Dialog>, document.body);
}
