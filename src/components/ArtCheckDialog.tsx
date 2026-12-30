import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Crosshair, Scan, Sun, X } from "lucide-react";
import { compositeFrame } from "../core/compositor";
import { checkPreview, inspectionPalette, inspectPixels, issues, nextIssueFrame } from "../core/artCheck";
import type { CheckView, FrameIssues, Highlight, Issue } from "../core/artCheck";
import { scanArtwork } from "../core/artScan";
import { recordDiagnostic } from "../core/diagnostics";
import type { PixelDocument, Point } from "../core/types";
import { formatColor, readColor } from "../core/palette/color";
import { Dialog, label } from "../ui";
import { SegmentedControl } from "./ui/Controls";
import "./artCheck.css";

type Props = {
  doc: PixelDocument;
  initialFrame: number;
  variant: string | null;
  onClose: () => void;
  onLocate: (frame: number, point: Point) => void;
};

function IssueNavigator({ doc, variant, frame, issue, jump }: Pick<Props, "doc" | "variant"> & {
  frame: number; issue: Issue | null; jump: (frame: number) => void;
}) {
  const job = useRef<AbortController | null>(null);
  const [summary, setSummary] = useState<FrameIssues[]>();
  const [status, setStatus] = useState<number | "cancelled" | "error">();
  const scanning = typeof status === "number";
  useLayoutEffect(() => { setSummary(undefined); }, [doc, variant]);
  useLayoutEffect(() => {
    setStatus(undefined);
    return () => { job.current?.abort(); job.current = null; };
  }, [doc, variant, issue, frame]);

  const hitsFor = (rows: FrameIssues[]) => rows.flatMap((row, index) => issue && row[issue] ? [index] : []);
  const hits = summary && issue ? hitsFor(summary) : undefined;
  function advance(indices: number[]) {
    const next = nextIssueFrame(indices, frame);
    if (next !== undefined) jump(next);
  }
  async function next() {
    if (job.current) {
      job.current.abort();
      job.current = null;
      setStatus("cancelled");
      return;
    }
    if (!issue) return;
    if (hits) return advance(hits);
    const controller = new AbortController();
    job.current = controller;
    setStatus(0);
    try {
      const rows = await scanArtwork(doc, variant, controller.signal, setStatus);
      if (!rows || controller.signal.aborted) return;
      setSummary(rows);
      setStatus(undefined);
      advance(hitsFor(rows));
    } catch (error) {
      if (controller.signal.aborted) return;
      recordDiagnostic("artwork.scan", error);
      setStatus("error");
    } finally {
      if (job.current === controller) job.current = null;
    }
  }
  const count = doc.frames.length;
  return <div className="ac-scan">
    {hits?.length ? <select aria-label={label("问题帧", "Frames with issues")} value={hits.includes(frame) ? frame : ""}
      onChange={event => jump(Number(event.currentTarget.value))}>
      {!hits.includes(frame) && <option value="" disabled>{label(`命中 ${hits.length} 帧`, `${hits.length} matching`)}</option>}
      {hits.map((index, i) => <option key={index} value={index}>
        {label(`第 ${index + 1} 帧`, `Frame ${index + 1}`)} · {i + 1}/{hits.length}
      </option>)}
    </select> : <span role="status">
      {!issue ? label("先选检查项", "Select a check")
        : scanning ? label(`已查 ${status}/${count} 帧`, `Scanned ${status}/${count}`)
        : status === "cancelled" ? label("已取消扫描", "Scan cancelled")
        : status === "error" ? label("扫描失败，请重试", "Scan failed. Retry.")
        : hits ? label("没有匹配帧", "No matching frames")
        : label(`共 ${count} 帧`, `${count} frames`)}
    </span>}
    <button type="button" className="secondary" disabled={!issue || (!!hits && nextIssueFrame(hits, frame) === undefined)}
      onClick={() => void next()} data-tip={scanning ? undefined : label("按选中的检查项查找，末帧后从头继续", "Find the selected issue and wrap after the last frame")}>
      {scanning ? label("取消扫描", "Cancel scan") : label("下一问题帧", "Next issue frame")}
    </button>
  </div>;
}

export default function ArtCheckDialog({ doc, initialFrame, variant, onClose, onLocate }: Props) {
  const [position, setPosition] = useState(initialFrame);
  const frame = Math.min(doc.frames.length - 1, position);
  const [view, setView] = useState<CheckView>("color");
  const [zoom, setZoom] = useState(0);
  const [dark, setDark] = useState(true);
  const [filter, setFilter] = useState<Highlight>(null);
  const [index, setIndex] = useState(0);
  const [budget, setBudget] = useState("32");
  const [list, setList] = useState<"used" | "unused">("used");
  const [page, setPage] = useState(0);
  const [fit, setFit] = useState(1);
  const canvas = useRef<HTMLCanvasElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const { width, height } = doc;
  const report = useMemo(() => {
    const palette = inspectionPalette(doc, variant);
    return inspectPixels(compositeFrame(doc, frame, { forExport: true, variantId: variant }), width, height, palette);
  }, [doc, frame, variant, width, height]);
  const limit = Math.max(1, Math.min(4096, Math.round(Number(budget) || 32)));
  const { totals, counts, colors, unused, allowed } = report;
  const { image, matches } = useMemo(() => checkPreview(report, view, filter, dark), [report, view, filter, dark]);
  const scale = zoom || fit;
  const selected = matches.length ? index % matches.length : -1;
  const target = selected < 0 ? null : matches[selected];
  const column = target === null ? 0 : target % width;
  const row = target === null ? 0 : Math.floor(target / width);
  const entries = list === "used" ? colors : unused;
  const perPage = 24;
  const pages = Math.max(1, Math.ceil(entries.length / perPage));
  const current = Math.min(page, pages - 1);
  const names = {
    suspect: label("四邻疑点", "4-way suspects"),
    isolated: label("八邻孤点", "8-way isolated"),
    translucent: label("半透明", "Translucent"),
    outside: label("色板外", "Off palette"),
  };
  const hints = {
    suspect: label("上下左右四格都为空的像素", "Pixels with no neighbors above, below, left or right"),
    isolated: label("周围八格都为空的像素，已计入四邻疑点", "Pixels with all eight neighbors empty, also counted as 4-way suspects"),
    translucent: undefined,
    outside: label("当前色板中没有的颜色", "Colors missing from the current palette"),
  };
  function focus(next: Highlight) {
    setFilter(next === filter ? null : next);
    setIndex(0);
  }
  function step(next: number) {
    setPosition(next); setIndex(0); setPage(0);
    if (typeof filter === "number") setFilter(null);
  }
  useLayoutEffect(() => {
    const el = stage.current!;
    const measure = () => {
      const size = Math.min((el.clientWidth - 24) / width, (el.clientHeight - 24) / height);
      setFit(Math.max(0.01, size < 1 ? size : Math.floor(size)));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, [width, height]);
  useLayoutEffect(() => {
    canvas.current!.getContext("2d")!.putImageData(new ImageData(image, width, height), 0, 0);
  }, [image, width, height]);
  useLayoutEffect(() => {
    const el = stage.current!;
    el.scrollLeft = target === null ? (el.scrollWidth - el.clientWidth) / 2 : (column + .5) * scale - el.clientWidth / 2;
    el.scrollTop = target === null ? (el.scrollHeight - el.clientHeight) / 2 : (row + .5) * scale - el.clientHeight / 2;
  }, [target, scale, column, row]);

  return <Dialog className="art-check" icon={Scan} title={label("作品检查", "Artwork inspection")} close={onClose}>
    <div className="ac-body">
      <section className="ac-main">
        <div className="ac-tools">
          <SegmentedControl<CheckView> value={view} ariaLabel={label("检查模式", "Inspection view")}
            options={[{ value: "color", label: label("原色", "Color") }, { value: "silhouette", label: label("剪影", "Silhouette") },
              { value: "gray", label: label("灰度", "Grayscale") }]} onChange={setView} />
          <button type="button" className="pp-icon" aria-label={label("切换深浅背景", "Toggle background")} onClick={() => setDark(!dark)}><Sun size={15} /></button>
          <select aria-label={label("检查缩放", "Inspection zoom")} value={zoom} onChange={event => setZoom(Number(event.target.value))}>
            <option value={0}>{label("适应", "Fit")}</option>
            {[1, 2, 4, 8, 16, 32].map(n => <option key={n} value={n}>{n}×</option>)}
          </select>
        </div>
        <div ref={stage} className={"ac-stage" + (dark ? " dark" : "")}>
          <div className="ac-image" style={{ width: width * scale, height: height * scale }}>
            <canvas ref={canvas} width={width} height={height} onClick={e => {
              const rect = e.currentTarget.getBoundingClientRect();
              const x = Math.floor((e.clientX - rect.left) * width / rect.width);
              const y = Math.floor((e.clientY - rect.top) * height / rect.height);
              const offset = y * width + x;
              const key = readColor(report.pixels, offset * 4);
              if (!(key & 255)) { focus(null); return; }
              setFilter(key);
              let at = 0;
              for (let i = 0; i < offset; i++) if (readColor(report.pixels, i * 4) === key) at++;
              setIndex(at); setList("used"); setPage(Math.floor(colors.indexOf(key) / perPage));
            }} />
            {target !== null && <i className="ac-marker" style={{ left: (column + .5) * scale, top: (row + .5) * scale,
              width: Math.max(scale + 4, 12), height: Math.max(scale + 4, 12) }} />}
          </div>
        </div>
        <div className="ac-status">
          <span className="mono">{width} × {height}</span>
          <button className="pp-icon" disabled={frame === 0} aria-label={label("上一帧", "Previous frame")} onClick={() => step(frame - 1)}><ChevronLeft /></button>
          <span>{label(`第 ${frame + 1} / ${doc.frames.length} 帧`, `Frame ${frame + 1} / ${doc.frames.length}`)}</span>
          <button className="pp-icon" disabled={frame === doc.frames.length - 1} aria-label={label("下一帧", "Next frame")} onClick={() => step(frame + 1)}><ChevronRight /></button>
          <span className="mono">{totals.visible.toLocaleString()} px</span>
        </div>
      </section>
      <aside className="ac-report">
        <div className="ac-budget">
          <div data-tip={label("只统计画面中的可见像素，不同透明度分别计色。",
            "Counts visible colors in this frame. Different opacities count separately.")}>
            <span>{label("本帧用色", "Frame colors")}</span><strong>{colors.length.toLocaleString()}</strong>
          </div>
          <label>{label("参考上限", "Color target")}<input type="number" min={1} max={4096} value={budget}
            onChange={e => setBudget(e.target.value)}
            onBlur={() => setBudget(String(limit))} /></label>
        </div>
        <div className="ac-meter"><i className={colors.length > limit ? "over" : ""}
          style={{ width: Math.min(100, 100 * colors.length / limit) + "%" }} /></div>
        {colors.length > limit && <small className="ac-over">{label(`超出参考上限 ${colors.length - limit} 色，不影响绘制和导出。`,
          `${colors.length - limit} over target. You can still draw and export.`)}</small>}
        <div className="ac-checks">
          {issues.map(key => <button type="button" key={key} aria-pressed={key === filter}
            disabled={doc.frames.length === 1 && !totals[key] && key !== filter}
            data-tip={hints[key]} aria-description={hints[key]} onClick={() => focus(key)}>
            <span>{names[key]}</span><b>{totals[key].toLocaleString()}</b></button>)}
        </div>
        {doc.frames.length > 1 && <IssueNavigator doc={doc} variant={variant} frame={frame}
          issue={typeof filter === "string" ? filter : null} jump={step} />}
        <SegmentedControl<"used" | "unused"> ariaLabel={label("色板分析", "Palette analysis")} value={list} fullWidth
          onChange={value => { setPage(0); setList(value); focus(null); }}
          options={[{ value: "used", label: label("用色占比", "Color usage") }, { value: "unused", label: label(`未用色 ${unused.length}`, `Unused ${unused.length}`) }]} />
        <div className="ac-colors" key={current + "-" + frame + "-" + list}>
          {!entries.length && <p>{list === "used" ? label("这一帧是空白的", "Empty frame") : label("没有未使用的颜色", "No unused colors")}</p>}
          {entries.slice(current * perPage, (current + 1) * perPage).map(color => {
            const count = counts.get(color) ?? 0;
            const pct = count / Math.max(totals.visible, 1) * 100;
            const hex = formatColor(color);
            return <button type="button" key={color} disabled={!count} aria-pressed={filter === color} onClick={() => focus(color)}>
              <i style={{ background: hex }} /><code>{hex}</code>
              {!!allowed.size && !allowed.has(color) && <em aria-label={names.outside} data-tip={hints.outside}>*</em>}
              <span>{count.toLocaleString()} px</span><b>{pct > 0 && pct < .1 ? "<0.1" : pct.toFixed(1)}%</b>
              <u style={{ width: pct + "%" }} />
            </button>;
          })}
        </div>
        {pages > 1 && <div className="ac-pages">
          <button className="pp-icon" disabled={!current} onClick={() => setPage(current - 1)} aria-label={label("上一页", "Previous page")}><ChevronLeft /></button>
          {current + 1} / {pages}
          <button className="pp-icon" disabled={current === pages - 1} onClick={() => setPage(current + 1)} aria-label={label("下一页", "Next page")}><ChevronRight /></button>
        </div>}
      </aside>
    </div>
    <div className="dialog-footer">
      {filter !== null && <div className="ac-locator">
        <strong>{typeof filter === "number" ? formatColor(filter) : names[filter]}</strong>
        {target !== null ? <><span className="mono">X {column} · Y {row}</span>
          <button className="pp-icon" disabled={matches.length < 2} aria-label={label("上一个像素", "Previous pixel")} onClick={() => setIndex((selected + matches.length - 1) % matches.length)}><ChevronLeft /></button>
          <span>{selected + 1} / {matches.length}</span>
          <button className="pp-icon" disabled={matches.length < 2} aria-label={label("下一个像素", "Next pixel")} onClick={() => setIndex(selected + 1)}><ChevronRight /></button>
        </> : <span>{label("本帧没有匹配像素", "No matches in this frame")}</span>}
        <button className="pp-icon" aria-label={label("清除高亮", "Clear highlight")} onClick={() => focus(null)}><X /></button>
      </div>}
      <button type="button" className="secondary" onClick={onClose}>{label("关闭", "Close")}</button>
      <button type="button" className="primary" disabled={target === null}
        data-tip={filter === null ? label("先选择检查项或预览中的颜色", "Select a check or a color in the preview first") : undefined}
        onClick={() => onLocate(frame, { x: column, y: row })}><Crosshair size={14} />{label("在画布中定位", "Locate on canvas")}</button>
    </div>
  </Dialog>;
}
