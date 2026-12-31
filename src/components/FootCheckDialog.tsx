import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, Footprints, MapPin } from "lucide-react";
import { Artwork } from "../Artwork";
import { Dialog, label } from "../ui";
import { VisualSelect } from "./ui/Controls";
import { compositeFrame } from "../core/compositor";
import { getSocketAtFrame } from "../core/metadata/index";
import { emptyFootCheck, measureContacts, validateFootCheck } from "../core/motion/footContact";
import type { Foot, FootCheck } from "../core/motion/footContact";
import type { PixelDocument } from "../core/types";
import "./footCheck.css";

const feet = ["left", "right"] as const;
const footName = (foot: Foot) => foot === "left" ? label("左脚", "Left foot") : label("右脚", "Right foot");
const px = (n: number) => Number(n.toFixed(2)).toString();
const frameName = (i: number) => label(`第 ${i + 1} 帧`, `Frame ${i + 1}`);

type Props = {
  doc: PixelDocument;
  variant: string | null;
  initial?: FootCheck;
  onDone: (settings: FootCheck, target?: "sockets" | number) => void;
};

export default function FootCheckDialog({ doc, variant, initial, onDone }: Props) {
  const sockets = doc.metadata.sockets;
  const [plan, setPlan] = useState(() => initial ? validateFootCheck(doc, initial) : emptyFootCheck());
  const [frame, setFrame] = useState(doc.activeFrame);
  const index = Math.min(frame, doc.frames.length - 1);
  const [onlyIssues, setOnlyIssues] = useState(false);
  const anchor = useRef<Partial<Record<Foot, { id: string; enabled: boolean }>>>({});
  const ruler = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Hovering a result must not scroll the dialog and move the row away from the pointer.
    const strip = ruler.current;
    if (!strip || strip.scrollWidth <= strip.clientWidth) return;
    const current = strip.querySelector('[aria-current="true"]')?.getBoundingClientRect();
    if (!current) return;
    const bounds = strip.getBoundingClientRect();
    const left = bounds.left + (strip.querySelector(".fc-track b")?.getBoundingClientRect().width ?? 0);
    if (current.left < left) strip.scrollLeft += current.left - left;
    else if (current.right > bounds.right) strip.scrollLeft += current.right - bounds.right;
  }, [index]);
  const pixels = useMemo(() => compositeFrame(doc, index, { forExport: true, variantId: variant }), [doc, index, variant]);
  const report = useMemo(() => {
    const tracks = feet.map(foot => {
      const track = plan[foot];
      const socket = sockets.find(s => s.id === track.socketId);
      const { samples, missing } = measureContacts(doc, track, plan.speed, plan.tolerance);
      const positions = new Map(samples.map(s => [s.index, s]));
      const unknown = new Set(missing);
      return { foot, socket, positions, unknown, samples };
    });
    const rows = tracks.flatMap(({ foot, samples }) => samples.filter(s => s.index > s.start).map(s => ({ ...s, foot })))
      .sort((a, b) => a.index - b.index);
    const issues = rows.filter(r => r.exceeds);
    return { tracks, rows, issues, missing: tracks.reduce((sum, t) => sum + t.unknown.size, 0) };
  }, [doc, plan, sockets]);
  function mark(foot: Foot, at: number, shift: boolean) {
    const track = plan[foot];
    const ids = new Set(track.frames);
    const prev = shift ? anchor.current[foot] : null;
    const start = prev ? doc.frames.findIndex(f => f.id === prev.id) : -1;
    const id = doc.frames[at].id;
    const enabled = prev && start >= 0 ? prev.enabled : !ids.has(id);
    if (start < 0) anchor.current[foot] = { id, enabled };
    const from = start < 0 ? at : Math.min(start, at), to = Math.max(start, at);
    for (let i = from; i <= to; i++) {
      if (enabled) ids.add(doc.frames[i].id);
      else ids.delete(doc.frames[i].id);
    }
    setFrame(at);
    setPlan({ ...plan, [foot]: { ...track, frames: [...ids] } });
  }
  const rows = onlyIssues ? report.issues : report.rows;
  const max = Math.max(1, plan.tolerance, ...report.rows.map(r => r.distance));
  const close = () => onDone(plan);
  return <Dialog title={label("支撑脚滑移检查", "Foot slide check")} icon={Footprints} className="foot-check" close={close}>
    <div className="fc-content">
      <div className="fc-settings">
        {feet.map(foot => <label key={foot} className={`fc-${foot}`}><span>{footName(foot)}</span>
          <VisualSelect ariaLabel={footName(foot)} size="xs" value={plan[foot].socketId} disabled={!sockets.length}
            onChange={socketId => {
              delete anchor.current[foot];
              setPlan({ ...plan, [foot]: { socketId, frames: [] } });
            }}
            options={[
              { value: "", label: label("选择挂点", "Socket…") },
              ...sockets.map(s => ({
                value: s.id,
                label: s.name,
                disabled: plan[foot === "left" ? "right" : "left"].socketId === s.id,
              })),
            ]} />
        </label>)}
        <label title={label("向右为正，向左为负", "Positive to the right, negative to the left")}>
          {label("水平速度 (px/s)", "Speed X (px/s)")}
          <input type="number" step="any" defaultValue={plan.speed}
            onChange={e => { if (Number.isFinite(e.target.valueAsNumber)) setPlan({ ...plan, speed: e.target.valueAsNumber }); }}
            onBlur={e => { e.currentTarget.value = String(plan.speed); }} />
        </label>
        <label>{label("容差 (px)", "Tolerance (px)")}
          <input type="number" min="0" step="0.1" defaultValue={plan.tolerance}
            onChange={e => { if (e.target.valueAsNumber >= 0) setPlan({ ...plan, tolerance: e.target.valueAsNumber }); }}
            onBlur={e => { e.currentTarget.value = String(plan.tolerance); }} />
        </label>
      </div>
      <div className="fc-body">
        <div className="fc-stage checker checker-slate">
          <div className="fc-image" style={{ aspectRatio: `${doc.width} / ${doc.height}`, width: `min(90cqw, ${84 * doc.width / doc.height}cqh)` }}>
            <Artwork width={doc.width} height={doc.height} pixels={pixels} maxSide={330} />
            {report.tracks.map(({ socket, foot }) => {
              const point = socket && getSocketAtFrame(socket, index);
              return point && <i key={foot} className={`fc-mark fc-${foot}`} title={footName(foot)}
                style={{ left: point.x * 100 / doc.width + "%", top: point.y * 100 / doc.height + "%" }} />;
            })}
          </div>
          <small>{frameName(index)} · {doc.frames[index].durationMs} ms</small>
        </div>
        <section className="fc-report">
          <div className="fc-summary">
            <strong>{label(`超差 ${report.issues.length} / ${report.rows.length}`, `Over limit ${report.issues.length} / ${report.rows.length}`)}</strong>
            {report.missing > 0 && <span>{label(`${report.missing} 处缺少挂点位置`, `${report.missing} missing positions`)}</span>}
            <label><input type="checkbox" checked={onlyIssues} onChange={e => setOnlyIssues(e.target.checked)} />{label("只看超差", "Issues only")}</label>
          </div>
          {rows.length ? <div className="fc-results">
            {rows.map(row => <button type="button" key={row.foot + row.index} className={`fc-row fc-${row.foot}`}
              data-issue={row.exceeds} onFocus={() => setFrame(row.index)} onMouseEnter={() => setFrame(row.index)}
              title={label(`从第 ${row.start + 1} 帧起 · 点击定位`, `From frame ${row.start + 1} · Locate`)}
              onClick={() => onDone(plan, row.index)}>
              <b>{footName(row.foot)}</b><span>{frameName(row.index)}</span>
              <span className="fc-vector">X {px(row.dx)} · Y {px(row.dy)}</span>
              <span className="fc-meter"><i style={{ width: row.distance / max * 100 + "%" }} /></span>
              <strong>{px(row.distance)} px</strong><ArrowUpRight size={14} />
            </button>)}
          </div> : <p>{!sockets.length ? label("请添加脚底挂点，设置各帧位置。", "Add foot sockets and set their positions for each frame.")
            : !report.tracks.some(t => t.socket) ? label("请选择左脚或右脚挂点。", "Choose a socket for either foot.")
            : !report.rows.length ? label("请标记至少两个连续接地帧。", "Mark at least two consecutive contact frames.")
            : label("所有接地段都在容差内。", "All contacts are within tolerance.")}</p>}
        </section>
      </div>
      <div className="fc-heading"><b>{label("接地帧", "Contact frames")}</b>
        <button type="button" className="pp-button" onClick={() => onDone(plan, "sockets")}><MapPin size={13}/>{label("管理挂点", "Manage sockets")}</button>
      </div>
      <div className="fc-scroll" ref={ruler}>
        <div className="fc-grid" style={{ gridTemplateColumns: `max-content repeat(${doc.frames.length}, 34px)` }}>
          <span />
          {doc.frames.map((f, i) => <button key={f.id} className="fc-number" aria-label={frameName(i)}
            aria-current={i === index} onClick={() => setFrame(i)}>{i+1}</button>)}
          {report.tracks.map(({ foot, socket, positions, unknown }) => <div key={foot} className={`fc-track fc-${foot}`}>
            <b>{footName(foot)}</b>
            {doc.frames.map((f, i) => {
              const sample = positions.get(i);
              return <button type="button" key={f.id} disabled={!socket} data-issue={sample?.exceeds}
                title={socket ? label("点击切换接地状态，按住 Shift 连选", "Click to toggle contact. Shift-click for a range.") : undefined}
                aria-label={footName(foot) + " · " + frameName(i)} aria-pressed={!!sample || unknown.has(i)}
                onClick={e => mark(foot, i, e.shiftKey)}>{unknown.has(i) ? "?" : sample?.exceeds ? "!" : sample ? "●" : "·"}</button>;
            })}
          </div>)}
        </div>
      </div>
    </div>
    <div className="dialog-footer"><button type="button" className="secondary" onClick={close}>{label("关闭", "Close")}</button>
      <button type="button" className="primary" onClick={() => onDone(plan, index)}>{label("定位到当前帧", "Go to frame")}</button>
    </div>
  </Dialog>;
}
