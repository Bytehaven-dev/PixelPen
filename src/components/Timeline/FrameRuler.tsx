import { useLayoutEffect, useRef, useState } from "react";
import type { PointerEvent } from "react";
import { Flag, Pencil } from "lucide-react";
import type { Frame } from "../../core/types";
import type { PlaybackTag } from "../../core/timeline/playback";
import { label } from "../../ui";

type Props = {
  frames: readonly Frame[];
  columns: number[];
  frame: number;
  agentFrame?: number;
  column: number;
  gutter: number;
  loop?: PlaybackTag;
  pause(): void;
  seek(index: number): void;
  range(from: number, to: number): void;
  mark(index: number): void;
};

type Scrub = { pointer: number; start: number; x: number; range: boolean; current: number; frames: readonly Frame[] };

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

  // The sticky counter stays at the viewport edge while the ruler scrolls beneath it.
  // Constrain only new gestures; captured drags can still auto-scroll at either edge.
  function hitsTrack(x: number) {
    const ruler = ref.current!;
    const viewport = ruler.closest(".pp-timeline-scroll") ?? ruler;
    return x >= viewport.getBoundingClientRect().left + gutter
      && x < ruler.getBoundingClientRect().left + gutter + frames.length * column;
  }

  function indexAt(x: number) {
    const { frames, column, gutter } = latest.current;
    return Math.min(frames.length - 1, Math.max(0, Math.floor((x - ref.current!.getBoundingClientRect().left - gutter) / column)));
  }

  function move(drag: Scrub) {
    const index = indexAt(drag.x);
    if (index === drag.current) return;
    // Keep a single click animated until the pointer crosses into another frame.
    if (!drag.range && drag.current === drag.start) ref.current?.toggleAttribute("data-scrubbing", true);
    drag.current = index;
    if (drag.range) setSelection({ from: Math.min(drag.start, index), to: Math.max(drag.start, index) });
    else latest.current.seek(index);
  }

  function queueTick() {
    if (gesture.current && !animation.current) animation.current = requestAnimationFrame(tick);
  }

  function tick() {
    animation.current = 0;
    const drag = gesture.current;
    if (!drag || !ref.current) return;
    const scroll = ref.current.closest<HTMLElement>(".pp-timeline-scroll");
    if (scroll) {
      const rect = scroll.getBoundingClientRect();
      const left = scroll.scrollLeft;
      if (drag.x < rect.left + latest.current.gutter + 10) scroll.scrollLeft -= 12;
      else if (drag.x > rect.right - 10) scroll.scrollLeft += 12;
      if (scroll.scrollLeft !== left) queueTick();
    }
    move(drag);
  }

  function resetScrubStyle() {
    animation.current = 0;
    ref.current?.removeAttribute("data-scrubbing");
  }

  function cancelScrub(pendingSeek = false) {
    const drag = gesture.current;
    if (!drag) return;
    gesture.current = null;
    cancelAnimationFrame(animation.current);
    if (pendingSeek) {
      // A release can overtake the last pointermove. Resolve the committed
      // highlight with transitions still off before restoring click feedback.
      animation.current = requestAnimationFrame(() => {
        ref.current?.getBoundingClientRect();
        resetScrubStyle();
      });
    } else resetScrubStyle();
    setSelection(undefined);
    if (ref.current?.hasPointerCapture(drag.pointer)) ref.current.releasePointerCapture(drag.pointer);
  }

  function finish(event: PointerEvent<HTMLDivElement>, cancelled = false) {
    const drag = gesture.current;
    if (!drag || event.pointerId !== drag.pointer) return;
    if (!cancelled) {
      drag.x = event.clientX;
      move(drag);
      if (drag.range) props.range(Math.min(drag.start, drag.current), Math.max(drag.start, drag.current));
    }
    cancelScrub(!cancelled && !drag.range && drag.current !== frame);
  }

  // Focusing the ruler can commit a duration input. Only changes to frame
  // order or column geometry invalidate the indices captured on pointer-down.
  useLayoutEffect(() => {
    const start = gesture.current?.frames;
    if (start && (start.length !== frames.length || start.some((f, i) => f.id !== frames[i].id))) cancelScrub();
  }, [frames]);
  useLayoutEffect(() => { cancelScrub(); }, [column, gutter]);
  useLayoutEffect(() => {
    // A wheel can move the track under a stationary captured pointer.
    const scroll = ref.current?.closest(".pp-timeline-scroll");
    scroll?.addEventListener("scroll", queueTick);
    return () => {
      scroll?.removeEventListener("scroll", queueTick);
      cancelAnimationFrame(animation.current);
    };
  }, []);
  return <div ref={ref} className="pp-frame-ruler" tabIndex={0} role="slider"
    aria-label={label("时间轴播放头", "Timeline playhead")} aria-valuemin={1} aria-valuemax={frames.length}
    aria-valuenow={frame + 1} aria-valuetext={String(frame + 1) + (frames[frame].marker ? " · " + frames[frame].marker : "")}
    onKeyDown={event => {
      if (event.key === "Escape" && gesture.current) {
        event.preventDefault();
        event.stopPropagation();
        cancelScrub();
        return;
      }
      if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        props.seek(event.key === "Home" ? 0 : frames.length - 1);
      }
    }}
    onPointerDown={event => {
      if (event.button !== 0 || gesture.current || !hitsTrack(event.clientX)) return;
      cancelAnimationFrame(animation.current);
      resetScrubStyle();
      props.pause();
      event.currentTarget.focus({ preventScroll: true });
      event.currentTarget.setPointerCapture(event.pointerId);
      const start = indexAt(event.clientX);
      gesture.current = { pointer: event.pointerId, start, x: event.clientX, range: event.shiftKey, current: -1, frames };
      move(gesture.current);
      queueTick();
    }}
    onPointerMove={event => {
      const drag = gesture.current;
      if (!drag || drag.pointer !== event.pointerId || drag.x === event.clientX) return;
      drag.x = event.clientX;
      queueTick();
    }}
    onPointerUp={event => finish(event)}
    onLostPointerCapture={event => finish(event, true)} onPointerCancel={event => finish(event, true)}
    onDoubleClick={event => { if (hitsTrack(event.clientX)) props.mark(indexAt(event.clientX)); }}>
    {span && <div className="pp-loop-span" style={{ left: gutter + span.from * column, width: (span.to - span.from + 1) * column }} />}
    {columns.map(index => {
      const note = frames[index].marker;
      return <div key={frames[index].id} className="pp-frame-tick" data-current={index === frame}
        data-agent-target={index === props.agentFrame || undefined}
        data-narrow={column < 48 || undefined} data-noted={note !== undefined || undefined}
        style={{ left: gutter + index * column, width: column }}
        title={note ?? label("拖动预览 · Shift 拖动循环 · 双击标记", "Drag to scrub · Shift-drag to loop · Double-click to mark")}>
        {note !== undefined && <Flag size={10} fill="currentColor" />}
        <span>{index + 1}</span>
        {index === props.agentFrame && <Pencil className="pp-ruler-pen" aria-hidden="true" size={11} />}
        {note && column > 62 && <small>{note}</small>}
      </div>;
    })}
    {gutter > 0 && <div className="pp-frame-corner" style={{ width: gutter }}>{frame + 1} / {frames.length}</div>}
  </div>;
}
