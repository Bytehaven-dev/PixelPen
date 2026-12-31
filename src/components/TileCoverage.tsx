import { useId, useLayoutEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Crosshair } from "lucide-react";
import { CollapseChevron, CollapsibleSection } from "./ui/Controls";
import { coverageNeighborhood, type CoverageRow, type TerrainCoverage } from "../core/tiles/coverage";
import { label } from "../ui";
import "./tileCoverage.css";

type Props = {
  report: TerrainCoverage;
  atlas?: boolean;
  locate: (row: CoverageRow, index: number) => void;
  locateUnassigned?: (index: number) => void;
};

function Neighborhood({ report, row, variant }: Pick<Props, "report"> & { row: CoverageRow; variant: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { tileW, tileH } = report;
  const scale = 32 / Math.max(tileW, tileH);
  const w = Math.max(1, Math.round(tileW * scale)), h = Math.max(1, Math.round(tileH * scale));
  const cells = coverageNeighborhood(report, row, variant);
  useLayoutEffect(() => {
    const ctx = canvas.current?.getContext("2d");
    if (!ctx) return;
    const preview = ctx.createImageData(w * 3, h * 3);
    cells.forEach((cell, i) => {
      const src = cell?.source;
      if (!src || src.empty) return;
      for (let y = 0; y < h; y++) {
        const sy = src.y + Math.floor((y + 0.5) * tileH / h);
        for (let x = 0; x < w; x++) {
          const sx = src.x + Math.floor((x + 0.5) * tileW / w);
          const offset = (sy * src.stride + sx) * 4;
          const dest = ((Math.floor(i / 3) * h + y) * w * 3 + (i % 3) * w + x) * 4;
          preview.data.set(src.pixels.subarray(offset, offset + 4), dest);
        }
      }
    });
    ctx.putImageData(preview, 0, 0);
  }, [report, row, variant, w, h]);
  return <div className="tc-sample" role="img" aria-label={label("3×3 邻接示意", "3×3 neighborhood")}
    style={{ width: 3 * w, height: 3 * h }}>
    <canvas ref={canvas} width={3 * w} height={3 * h} />
    {cells.map((cell, i) => <span key={i} data-center={i === 4 || undefined}
      data-state={!cell ? undefined : !cell.source ? "missing" : cell.source.empty ? "empty" : "painted"}
      title={cell ? label("掩码 ", "Mask ") + cell.slot.mask : undefined}>
      {cell && (!cell.source ? "?" : cell.source.empty ? "○" : "")}
    </span>)}
  </div>;
}

function problem(row: CoverageRow) {
  return !row.sources.length || row.sources.some(s => s.empty);
}

const filters = {
  missing: (row: CoverageRow) => !row.sources.length,
  empty: (row: CoverageRow) => row.sources.some(source => source.empty),
  variants: (row: CoverageRow) => row.sources.length > 1,
};

export function TileCoverage({ report, atlas, locate, locateUnassigned }: Props) {
  const id = useId();
  const [phase, setPhase] = useState<"closed" | "open" | "closing">("closed");
  const open = phase === "open";
  // Keep the preview for the collapse, then stop redrawing it during canvas edits.
  useLayoutEffect(() => {
    if (phase !== "closing") return;
    const animations = document.getElementById(id)?.getAnimations() ?? [];
    if (!animations.length) return setPhase("closed");
    let cancelled = false;
    void Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
      if (!cancelled) setPhase("closed");
    });
    return () => { cancelled = true; };
  }, [id, phase]);
  const [picked, setPicked] = useState<{ mask: number; index?: number }>();
  const [unassigned, setUnassigned] = useState(0);
  const [filter, setFilter] = useState<keyof typeof filters>();
  const { rows, painted } = report;
  const active = filter && report[filter] ? filter : undefined;
  const visible = active ? rows.filter(filters[active]) : rows;
  const row = visible.find(r => r.slot.mask === picked?.mask) ?? visible.find(problem) ?? visible[0];
  const { slot, sources } = row;
  const selected = sources.findIndex(s => s.index === picked?.index);
  const variant = selected >= 0 ? selected : Math.max(0, sources.findIndex(s => s.empty));
  const source = sources[variant];
  const issues = rows.filter(problem).length;
  const noMask = report.unassigned[unassigned % Math.max(1, report.unassigned.length)];
  function chip(id: keyof typeof filters, name: string) {
    return <button type="button" className="pp-chip-btn" aria-pressed={active === id} disabled={!report[id]}
      onClick={() => setFilter(active === id ? undefined : id)}>{name} {report[id]}</button>;
  }
  function select(target: CoverageRow, pos = 0) {
    const index = target.sources[pos]?.index;
    setPicked({ mask: target.slot.mask, index });
    if (index !== undefined) locate(target, index);
  }
  const content = phase !== "closed" && (
    <div className="tc-body">
      <div className="tc-counts" role="group" aria-label={label("筛选组合", "Filter patterns")}>
        {!atlas && chip("missing", label("? 缺掩码", "? Missing"))}
        {chip("empty", label("○ 全透明", "○ Transparent"))}
        {!atlas && chip("variants", label("+ 变体", "+ Variants"))}
      </div>
      <div className="tc-grid" key={active ?? "all"} role="group" aria-label={label("地形组合", "Terrain patterns")}>
        {visible.map(r => {
          const counts = r.sources.length;
          const empty = r.sources.some(s => s.empty);
          const info = [label("掩码 ", "Mask ") + r.slot.mask,
            !counts ? label("缺掩码", "Missing mask") : empty ? label("全透明", "Transparent") : "",
            counts > 1 ? label("变体 ", "Variants ") + (counts - 1) : ""].filter(Boolean).join(" · ");
          return <button type="button" key={r.slot.mask} aria-pressed={r === row} title={info} aria-label={info}
            className="mono" data-issue={problem(r) || undefined} onClick={() => select(r, Math.max(0, r.sources.findIndex(s => s.empty)))}>
            {r.slot.mask}<span aria-hidden>{!counts ? "?" : empty ? "○" : counts > 1 ? "+" : ""}</span>
          </button>;
        })}
      </div>
      <div className="tc-detail">
        <Neighborhood report={report} row={row} variant={variant} />
        <div>
          <span>{label("掩码 ", "Mask ")}{slot.mask} · 3×3</span>
          <span className={(!source || source.empty) ? "tc-warn" : undefined}>
            {!source ? label("缺掩码", "Missing mask") : source.empty ? label("全透明", "Transparent")
              : !atlas && variant === 0 ? label("地形刷默认", "Brush default") : label("已绘制", "Painted")}
          </span>
          {source && <button type="button" className="pp-chip-btn" onClick={() => select(row, variant)}>
            <Crosshair size={13} />{atlas ? label(`第 ${slot.y + 1} 行 ${slot.x + 1} 列`, `R${slot.y + 1} C${slot.x + 1}`)
              : label("瓦片 #", "Tile #") + source.index}
          </button>}
          {sources.length > 1 && <div className="tc-pages">
            <button type="button" className="pp-chip-btn is-icon" aria-label={label("上一块", "Previous tile")}
              onClick={() => select(row, (variant + sources.length - 1) % sources.length)}><ChevronLeft /></button>
            <span className="mono">{variant + 1}/{sources.length}</span>
            <button type="button" className="pp-chip-btn is-icon" aria-label={label("下一块", "Next tile")}
              onClick={() => select(row, (variant + 1) % sources.length)}><ChevronRight /></button>
          </div>}
        </div>
      </div>
      {noMask !== undefined && locateUnassigned && <button type="button" className="pp-panel-btn" onClick={() => {
        locateUnassigned(noMask);
        setUnassigned((unassigned + 1) % report.unassigned.length);
      }}><Crosshair />{label("未设掩码", "Unassigned")} ({report.unassigned.length}) · #{noMask}</button>}
    </div>
  );
  return <div className="tile-coverage">
    <button type="button" className="pp-panel-btn tc-toggle" aria-expanded={open} aria-controls={id}
      onClick={() => setPhase(open ? "closing" : "open")}>
      <CollapseChevron open={open} />
      {label("组合检查", "Coverage")} <span className="mono">{painted}/{rows.length}</span>
      {issues > 0 && <span className="tc-warn">{label("待查 ", "Review ")}{issues}</span>}
    </button>
    <CollapsibleSection id={id} open={open}>{content}</CollapsibleSection>
  </div>;
}
