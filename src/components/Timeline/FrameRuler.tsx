import { useEffect, useRef, useState } from "react";
import type { PointerEvent } from "react";
import { Flag } from "lucide-react";
import type { Frame } from "../../core/types";
import type { PlaybackTag } from "../../core/timeline/playback";
import { label } from "../../ui";

type Props = {
  frames: readonly Frame[];
  columns: number[];
  frame: number;
  column: number;
  gutter: number;
  loop?: PlaybackTag;
  pause(): void;
  seek(index: number): void;
  range(from: number, to: number): void;
  mark(index: number): void;
};

type Scrub = { pointer: number; start: number; x: number; range: boolean; current: number };

/** One captured pointer on the ruler, independent of the frame reorder handles.
 * Coalesce motion to one seek per repaint, including during edge scrolling. */
export function FrameRuler(props: Props) {
  const { frames, columns, frame, column, gutter, loop } = props;
  const ref = useRef<HTMLDivElement>(null);
  const gesture = useRef<Scrub | null>(null);
  const animation = useRef(0);
  const latest = useRef(props);
  latest.current = props;
  const [selection, setSelection] = useState<{ from: number; to: number }>();
  const span = selection ?? loop;

  function indexAt(x: number) {
    const { frames, column, gutter } = latest.current;
    return Math.min(frames.length - 1, Math.max(0, Math.floor((x - ref.current!.getBoundingClientRect().left - gutter) / column)));
  }

  function move(drag: Scrub) {
    const index = indexAt(drag.x);
    if (index === drag.current) return;
    drag.current = index;
    if (drag.range) setSelection({ from: Math.min(drag.start, index), to: Math.max(drag.start, index) });
    else latest.current.seek(index);
  }

  function tick() {
    const drag = gesture.current;
    if (!drag || !ref.current) return;
    const scroll = ref.current.closest<HTMLElement>(".pp-timeline-scroll");
    if (scroll) {
      const rect = scroll.getBoundingClientRect();
      if (drag.x < rect.left + latest.current.gutter + 10) scroll.scrollLeft -= 12;
      else if (drag.x > rect.right - 10) scroll.scrollLeft += 12;
    }
    move(drag);
    animation.current = requestAnimationFrame(tick);
  }

  function finish(event: PointerEvent<HTMLDivElement>, cancelled = false) {
    const drag = gesture.current;
    if (!drag || event.pointerId !== drag.pointer) return;
    gesture.current = null;
    cancelAnimationFrame(animation.current);
    if (!cancelled) {
      drag.x = event.clientX;
      move(drag);
      if (drag.range) props.range(Math.min(drag.start, drag.current), Math.max(drag.start, drag.current));
    }
    setSelection(undefined);
  }

  useEffect(() => () => cancelAnimationFrame(animation.current), []);
  return <div ref={ref} className="pp-frame-ruler" tabIndex={0} role="slider"
    aria-label={label("时间轴播放头", "Timeline playhead")} aria-valuemin={1} aria-valuemax={frames.length}
    aria-valuenow={frame + 1} aria-valuetext={String(frame + 1) + (frames[frame].marker ? " · " + frames[frame].marker : "")}
    onKeyDown={event => {
      if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        props.seek(event.key === "Home" ? 0 : frames.length - 1);
      }
    }}
    onPointerDown={event => {
      if (event.button !== 0 || gesture.current || event.clientX < event.currentTarget.getBoundingClientRect().left + gutter) return;
      props.pause();
      event.currentTarget.setPointerCapture(event.pointerId);
      const start = indexAt(event.clientX);
      gesture.current = { pointer: event.pointerId, start, x: event.clientX, range: event.shiftKey, current: -1 };
      move(gesture.current);
      animation.current = requestAnimationFrame(tick);
    }}
    onPointerMove={event => { if (gesture.current?.pointer === event.pointerId) gesture.current.x = event.clientX; }}
    onPointerUp={event => finish(event)}
    onLostPointerCapture={event => finish(event, true)} onPointerCancel={event => finish(event, true)}
    onDoubleClick={event => props.mark(indexAt(event.clientX))}>
    {span && <div className="pp-loop-span" style={{ left: gutter + span.from * column, width: (span.to - span.from + 1) * column }} />}
    {columns.map(index => {
      const note = frames[index].marker;
      return <div key={frames[index].id} className="pp-frame-tick" data-current={index === frame}
        style={{ left: gutter + index * column, width: column }}
        title={note ?? label("拖动预览 · Shift 拖动循环 · 双击标记", "Drag to scrub · Shift-drag to loop · Double-click to mark")}>
        {note !== undefined && <Flag size={10} fill="currentColor" />}
        <span>{index + 1}</span>
        {note && column > 62 && <small>{note}</small>}
      </div>;
    })}
    {gutter > 0 && <div className="pp-frame-corner" style={{ width: gutter }}>{frame + 1} / {frames.length}</div>}
  </div>;
}
