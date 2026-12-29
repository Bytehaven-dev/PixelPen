import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowRight, CopyCheck, Shield } from "lucide-react";
import { planTerrainReuse } from "../core/tiles/terrainReuse";
import type { TerrainReusePlan, TerrainReuseRow } from "../core/tiles/terrainReuse";
import type { PixelDocument, TileEntry, Tileset } from "../core/types";
import { Dialog, label } from "../ui";
import { TileThumbnail, tileCollisions } from "./TileThumbnail";
import { SegmentedControl, ToggleSwitch, VisualSelect } from "./ui/Controls";
import "./terrainReuse.css";

type Props = {
  doc: PixelDocument;
  target: Tileset;
  onDocumentChange: (doc: PixelDocument, title: string) => boolean | void;
};

const pageSize = 48;
type Filter = "all" | "changes" | "review";

function issueText(problem: NonNullable<TerrainReusePlan["problem"]>) {
  switch (problem) {
    case "sets": return label("请选择另一套来源瓦片。", "Choose a different source tileset.");
    case "empty": return label("瓦片集为空。", "This tileset is empty.");
    case "size": return label("瓦片宽高不一致，请选择相同像素尺寸的瓦片集。", "Choose tiles with the same pixel width and height.");
    case "mode": return label("16 格与 47 格的地形掩码不能混用。", "16-tile and 47-tile masks are incompatible.");
    case "noTerrain": return label("来源没有可用的地形掩码，请选择已配置地形的瓦片集。", "Choose a source with valid terrain masks.");
    case "incomplete": return label("普通瓦片集将启用来源的地形模式。需确认编号一致，且所有瓦片都能复用。",
      "To enable terrain on a plain set, confirm matching IDs and resolve all tiles first.");
  }
}

function statusText(row: TerrainReuseRow) {
  switch (row.status) {
    case "change": return row.target.terrainMask === undefined ? label("补掩码与碰撞", "Copy mask & collision") : label("复用碰撞", "Copy collision");
    case "same": return label("已一致", "Unchanged");
    case "skip": return label("已跳过", "Skipped");
    case "noMask": return label("缺少掩码", "Missing mask");
    case "invalidMask": return label("掩码无效", "Invalid mask");
    case "missing": return label("来源无此掩码", "No matching mask");
    case "ambiguous": return label("同掩码有多种碰撞", "Multiple source shapes");
    case "invalidRect": return label("来源矩形无效", "Invalid source rectangle");
    case "locked": return label("被锁定图层引用", "Used by a locked layer");
    case "conflict": return label("已有不同碰撞", "Different collision");
    case "replace": return row.source?.collision === "none" ? label("将清除碰撞", "Will clear collision") : label("将替换碰撞", "Will replace collision");
  }
}

function tileLabel(tile: TileEntry) {
  const [, zh, en] = tileCollisions.find(([kind]) => kind === tile.collision)!;
  const r = tile.collisionRect;
  const shape = tile.collision === "customRect" && r ? `(${r.x}, ${r.y}) ${r.w}×${r.h}` : label(zh, en);
  return `#${tile.index} · ${shape}`;
}

function TilePreview({ tile, set, doc }: { tile: TileEntry; set: Tileset; doc: PixelDocument }) {
  const { tileW: w, tileH: h } = set;
  const rect = tile.collisionRect;
  return <div className="tr-sample">
    <span className="tr-art">
      <TileThumbnail pixels={doc.tilePixelStore?.get(tile.celId)} tileW={w} tileH={h} />
      {tile.collision !== "none" && <svg viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
        {tile.collision === "customRect" ? rect && rect.w > 0 && rect.h > 0 &&
          <rect x={rect.x} y={rect.y} width={rect.w} height={rect.h} />
          : tile.collision === "full" ? <rect width={w} height={h} />
          : <polygon points={`0,${h} ${w},${h} ${tile.collision === "slopeL" ? 0 : w},0`} />}
      </svg>}
    </span>
    <span>{tileLabel(tile)}</span>
  </div>;
}

const changed = ({ status }: TerrainReuseRow) => status === "change" || status === "replace";
const review = ({ status }: TerrainReuseRow) => status !== "change" && status !== "same" && status !== "skip";

function toggleTile(previous: ReadonlySet<number>, id: number) {
  const next = new Set(previous);
  if (!next.delete(id)) next.add(id);
  return next;
}

function TerrainReuseDialog({ doc, target, onDocumentChange, close }: Props & { close: () => void }) {
  const sets = doc.tilesets ?? [];
  const sources = sets.filter(set => set !== target);
  const [sourceId, setSourceId] = useState(() => (sources.find(set => set.tileW === target.tileW && set.tileH === target.tileH &&
    set.autoTileMode !== "none" && (target.autoTileMode === "none" || set.autoTileMode === target.autoTileMode)
    && set.tiles.some(tile => tile.terrainMask !== undefined)) ?? sources[0])?.id ?? "");
  const [fill, setFill] = useState(false);
  const [replace, setReplace] = useState<Set<number>>(() => new Set());
  const [skip, setSkip] = useState<Set<number>>(() => new Set());
  const [filter, setFilter] = useState<Filter>("all");
  const [page, setPage] = useState(0);
  const [failed, setFailed] = useState(false);
  const plan = useMemo(() => planTerrainReuse(doc, sourceId, target.id, { fillMissingMasks: fill, replace, skip }),
    [doc, sourceId, target.id, fill, replace, skip]);
  const source = sets.find(set => set.id === sourceId);
  const names = new Map(sets.map((set, i) => {
    const mode = set.autoTileMode === "none" ? label("普通", "Plain") : set.autoTileMode === "blob16" ? "Blob16" : "Blob47";
    return [set.id, `#${i + 1} ${set.name} · ${set.tileW}×${set.tileH} · ${mode}`];
  }));
  const needsMasks = target.autoTileMode === "none" || target.tiles.some(tile => tile.terrainMask === undefined);
  const changes = plan.rows.filter(changed);
  const issues = plan.rows.filter(review);
  const rows = filter === "all" ? plan.rows : filter === "changes" ? changes : issues;
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  const current = Math.min(page, pages - 1);
  function resetPreview() {
    setFailed(false);
    setFilter("all");
    setPage(0);
  }
  function apply() {
    if (plan.next === doc) return;
    const ok = onDocumentChange(plan.next, label("复用地形掩码与碰撞", "Reuse terrain masks and collisions"));
    if (ok === false) setFailed(true);
    else close();
  }

  return <Dialog title={label("复用地形与碰撞", "Reuse terrain & collisions")} icon={CopyCheck} className="pp-terrain-reuse" close={close}>
    <div className="dialog-form pp-fixed-form">
      <div className="tr-body">
        <div className="tr-pair">
          <div>
            <span>{label("来源瓦片集", "Source tileset")}</span>
            <VisualSelect size="md" ariaLabel={label("来源瓦片集", "Source tileset")} value={sourceId}
              options={sources.map(set => ({ value: set.id, label: names.get(set.id)! }))}
              onChange={id => {
                setSourceId(id);
                setFill(false);
                setReplace(new Set());
                setSkip(new Set());
                resetPreview();
              }} />
          </div>
          <ArrowRight size={16} aria-hidden="true" />
          <div>
            <span>{label("当前目标", "Current target")}</span>
            <strong>{names.get(target.id)}</strong>
          </div>
        </div>
        <p>{label("按地形掩码匹配，保留目标图像和自定义属性。请核对轮廓，跳过形状不同的瓦片。",
          "Match by terrain mask and keep target art and custom properties. Check the outlines and skip tiles with different shapes.")}</p>
        {!!plan.rows.length && needsMasks && <ToggleSwitch checked={fill} disabled={!plan.canFillMasks}
          onChange={value => { setFill(value); resetPreview(); }}
          label={label("确认两套编号对应，按同编号补齐缺失掩码", "IDs correspond. Fill missing masks by tile ID.")}
          hint={plan.canFillMasks ? undefined : label("瓦片编号、数量或已填掩码不对应。", "Tile IDs, counts or assigned masks differ.")} />}
        {plan.problem && <div className="tr-warning" role="alert">{issueText(plan.problem)}</div>}
        {!!plan.rows.length && source && <>
          <SegmentedControl<Filter> fullWidth ariaLabel={label("复用预览", "Reuse preview")} value={filter}
            onChange={value => { setFilter(value); setPage(0); }}
            options={[
              { value: "all", label: label("全部", "All") + " " + plan.rows.length },
              { value: "changes", label: label("待应用", "Changes") + " " + changes.length },
              { value: "review", label: label("检查冲突", "Review") + " " + issues.length },
            ]} />
          <div className="tr-list" tabIndex={0} key={sourceId + ":" + filter + ":" + current}
            role="region" aria-label={label("瓦片匹配结果", "Tile matches")}>
            <div className="tr-row tr-heading">
              <span>{label("掩码", "Mask")}</span><span>{label("来源碰撞", "Source collision")}</span>
              <span>{label("目标原值", "Current collision")}</span><span>{label("处理方式", "Action")}</span>
            </div>
            {!rows.length && <p className="tr-empty">{label("此分类没有瓦片", "No tiles in this view")}</p>}
            {rows.slice(current * pageSize, (current + 1) * pageSize).map(row => {
              const id = row.target.index;
              const replacing = row.status === "replace";
              const skipped = row.status === "skip";
              return <div key={id} className="tr-row" data-status={row.status}>
                <span className="mono">{row.mask ?? "—"}</span>
                <div>
                  {row.source ? <TilePreview tile={row.source} set={source} doc={doc} /> : "—"}
                  {row.alternative && <TilePreview tile={row.alternative} set={source} doc={doc} />}
                </div>
                <TilePreview tile={row.target} set={target} doc={doc} />
                <div className="tr-action">
                  <span className={review(row) ? "tr-warning" : changed(row) ? "tr-ready" : ""}>{statusText(row)}</span>
                  {target.autoTileMode !== "none" && (row.status === "change" || skipped) &&
                    <button type="button" className="pp-panel-btn"
                      aria-label={label(`${skipped ? "恢复" : "跳过"} #${id}`, `${skipped ? "Include" : "Skip"} #${id}`)}
                      onClick={() => setSkip(previous => toggleTile(previous, id))}>
                      {skipped ? label("恢复", "Include") : label("跳过", "Skip")}
                    </button>}
                  {(row.status === "conflict" || replacing) && <button type="button" className="pp-panel-btn"
                    aria-label={label(`${replacing ? "保留目标" : "使用来源"} #${id}`, `${replacing ? "Keep target" : "Use source"} #${id}`)}
                    onClick={() => setReplace(previous => toggleTile(previous, id))}>
                    {replacing ? label("保留目标", "Keep target") : label("使用来源", "Use source")}
                  </button>}
                </div>
              </div>;
            })}
          </div>
          {pages > 1 && <div className="tr-pages">
            <button type="button" className="pp-panel-btn" disabled={current === 0} onClick={() => setPage(current - 1)}>{label("上一页", "Prev")}</button>
            <output className="mono">{current + 1} / {pages}</output>
            <button type="button" className="pp-panel-btn" disabled={current === pages - 1} onClick={() => setPage(current + 1)}>{label("下一页", "Next")}</button>
          </div>}
        </>}
      </div>
      <div className="dialog-footer">
        {failed ? <span role="alert" className="tr-warning">{label("应用失败，请检查工程状态。", "Could not apply. Check the project.")}</span>
          : <span role="status">{label("跳过未解决的冲突，整批可一次撤销", "Unresolved conflicts are skipped. Undo in one step.")}</span>}
        <button type="button" className="secondary" onClick={close}>{label("取消", "Cancel")}</button>
        <button type="button" className="primary" disabled={plan.next === doc} onClick={apply}>
          {label(`应用 ${plan.changes} 块`, `Apply to ${plan.changes} ${plan.changes === 1 ? "tile" : "tiles"}`)}
        </button>
      </div>
    </div>
  </Dialog>;
}

export function TerrainReuseButton(props: Props) {
  const [open, setOpen] = useState(false);
  const enabled = (props.doc.tilesets?.length ?? 0) > 1;
  return <>
    <button type="button" className="pp-panel-btn" disabled={!enabled} aria-haspopup="dialog"
      data-tip={enabled ? label("从另一套地形复用掩码和碰撞", "Copy masks and collisions from another terrain set")
        : label("请先在本工程导入另一套地形瓦片", "Import another terrain set in this project first")}
      onClick={() => setOpen(true)}>
      <Shield aria-hidden="true" />{label("复用地形与碰撞…", "Reuse terrain & collisions…")}
    </button>
    {enabled && open && createPortal(<TerrainReuseDialog {...props} close={() => setOpen(false)} />, document.body)}
  </>;
}
