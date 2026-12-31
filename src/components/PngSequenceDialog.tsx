import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Film, GripVertical, Pause, Play } from "lucide-react";
import { Artwork } from "../Artwork";
import { recordDiagnostic } from "../core/diagnostics";
import { toUserMessage } from "../core/errorMessages";
import { openProject } from "../core/bridge";
import {
  movePngFrame, pngNumberGaps, tryPngSequenceDocument, tryReadPngSequence, sortPngFrames,
  type PngFrame, type PngSequence,
} from "../core/pngSequence";
import { createPlaybackPlan, MAX_DEFAULT_FPS, MIN_FRAME_MS, normalizeDurationMs, startPlayback } from "../core/timeline/playback";
import { MAX_FRAMES, type PixelDocument } from "../core/types";
import { Dialog, IconButton, label as t, usePointerSort } from "../ui";
import { ScrubNumber } from "./ui/Controls";
import "./pngSequence.css";

type Props = {
  paths: readonly string[];
  defaultFps: number;
  cancel: () => void;
  separate: () => void;
  onImport: (doc: PixelDocument) => void;
};

export default function PngSequenceDialog({ paths, defaultFps, cancel, separate, onImport }: Props) {
  const [sequence, setSequence] = useState<PngSequence>();
  const [fps, setFps] = useState(defaultFps);
  const [done, setDone] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  // File names already determine the space needed for the gap notice.
  const gaps = useMemo(() => paths.length <= MAX_FRAMES ? pngNumberGaps(paths) : [], [paths]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setDone(0);
    setError("");
    setSequence(undefined);
    setFps(defaultFps);
    void tryReadPngSequence(paths, defaultFps, openProject, signal, setDone).then(result => {
      if (signal.aborted) return;
      if (result.ok) setSequence(result.value);
      else {
        if (result.error.severity === "error") recordDiagnostic("pngSequence.read", result.error);
        const { code, message, messageKey, params } = result.error;
        const file = messageKey === "png.read" && params?.name;
        // The FILE_MISSING caption refers to a project. Show the source PNG and a localized reason only.
        setError(file ? `${file} · ${toUserMessage({ code: code === "FILE_MISSING" ? "NOT_FOUND" : code })}` : message);
      }
    }).catch(reason => {
      if (signal.aborted) return;
      recordDiagnostic("pngSequence.read", reason);
      setError(t("读取动画预览失败，请重试。", "Could not read the animation preview. Please retry."));
    });
    return () => controller.abort();
  }, [paths, defaultFps, attempt]);

  return <Dialog title={t("打开多张 PNG", "Open multiple PNGs")} icon={Film} close={cancel} className="png-sequence">
    <form className="dialog-form" onSubmit={event => {
      event.preventDefault();
      if (!sequence) return;
      const result = tryPngSequenceDocument(sequence, fps);
      if (!result.ok) return setError(result.error.message);
      try { onImport(result.value); }
      catch (reason) {
        recordDiagnostic("pngSequence.import", reason);
        setError(t("无法创建动画，请检查图片后重试。", "Could not create the animation. Check the images and retry."));
      }
    }}>
      {sequence ? <SequenceEditor sequence={sequence} fps={fps}
        change={(frames, nextFps) => {
          setError("");
          setSequence({ ...sequence, frames });
          if (nextFps !== undefined) setFps(nextFps);
        }} />
        : !error && <div className="png-reading" role="status">
          <progress value={done} max={paths.length} />
          {t("正在读取动画预览", "Reading animation preview")} · {done} / {paths.length}
        </div>}
      {error && <div className="png-read-error">
        <p role="alert" className="field-error">{error}</p>
        {!sequence && <button className="secondary" type="button" onClick={() => setAttempt(value => value + 1)}>
          {t("重试", "Retry")}
        </button>}
      </div>}
      {gaps.length > 0 && <div className="pp-size-warning png-gaps" role="status" title={gaps.join(", ")}
        style={{ visibility: sequence ? undefined : "hidden" }}>
        {t("编号不连续，仅导入所选文件。缺号 ", "Only selected files will be imported. Missing numbers ")}
        {gaps.slice(0, 4).join(", ")}{gaps.length > 4 ? "…" : ""}
      </div>}
      <div className="dialog-footer">
        <button type="button" className="secondary" onClick={cancel}>{t("取消", "Cancel")}</button>
        <button type="button" className="secondary" onClick={separate}>{t("分别打开", "Open separately")}</button>
        <button type="submit" className="primary" disabled={!sequence}>{t("作为动画导入", "Import as animation")}</button>
      </div>
    </form>
  </Dialog>;
}

function SequenceEditor({ sequence, fps, change }: {
  sequence: PngSequence;
  fps: number;
  change: (frames: PngFrame[], fps?: number) => void;
}) {
  const { base: { width, height }, frames } = sequence;
  const [selected, select] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const empty = frames.filter(frame => frame.transparent).length;
  const duration = frames.reduce((sum, frame) => sum + frame.durationMs, 0);
  const reorder = (from: number, to: number) => {
    if (from === to || !frames[from] || !frames[to]) return;
    change(movePngFrame(frames, from, to));
    select(to);
  };
  const drag = usePointerSort("y", (source, { key }) => reorder(Number(source), Number(key)));
  useLayoutEffect(() => {
    const queue = list.current;
    const row = queue?.children[selected];
    if (!queue || !row) return;
    const box = queue.getBoundingClientRect(), target = row.getBoundingClientRect();
    if (target.top < box.top) queue.scrollTop += target.top - box.top;
    else if (target.bottom > box.bottom) queue.scrollTop += target.bottom - box.bottom;
  }, [selected, frames]);

  return <>
    <div className="png-summary">
      <strong>{t(`${frames.length} 帧`, `${frames.length} frames`)}</strong>
      <span>{width} × {height} px</span>
      <span>{duration} ms</span>
      {empty > 0 && <span className="png-transparent">{t(`保留 ${empty} 张透明帧`,
        empty === 1 ? "1 transparent frame kept" : `${empty} transparent frames kept`)}</span>}
    </div>
    <div className="png-editor">
      <div className="png-order">
        <div className="png-tools">
          <button type="button" className="secondary" onClick={() => { change(sortPngFrames(frames, "natural")); select(0); }}>
            {t("自然排序", "Natural sort")}
          </button>
          <button type="button" className="secondary" onClick={() => { change(sortPngFrames(frames, "original")); select(0); }}>
            {t("原始顺序", "Original order")}
          </button>
          <IconButton icon={ArrowUp} title={t("帧上移", "Move frame up")} disabled={!selected}
            click={() => reorder(selected, selected - 1)} />
          <IconButton icon={ArrowDown} title={t("帧下移", "Move frame down")} disabled={selected === frames.length - 1}
            click={() => reorder(selected, selected + 1)} />
        </div>
        <div ref={list} className="png-queue" data-sort-list onClickCapture={drag.guardClick}
          role="group" aria-label={t("拖动调整帧序", "Drag to reorder frames")}>
          {frames.map((frame, index) => <button type="button" key={frame.path} title={frame.path}
            tabIndex={selected === index ? 0 : -1}
            onKeyDown={event => {
              if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
              event.preventDefault();
              const to = index + (event.key === "ArrowUp" ? -1 : 1);
              if (!frames[to]) return;
              if (event.altKey) reorder(index, to);
              else {
                select(to);
                list.current?.querySelector<HTMLButtonElement>(`[data-sort-key="${to}"]`)?.focus({ preventScroll: true });
              }
            }}
            data-sort-key={index} data-dragging={drag.active?.key === String(index) || undefined}
            data-drop={drag.active?.target === String(index) && drag.active.key !== String(index)
              ? (Number(drag.active.key) < index ? "after" : "before") : undefined}
            className="png-entry" aria-pressed={selected === index}
            onClick={() => select(index)} onPointerDown={event => drag.start(event, String(index))}>
            <GripVertical size={14} aria-hidden />
            <span className="mono">{index + 1}</span>
            <span className="checker checker-slate png-thumb">
              <Artwork pixels={frame.pixels} width={width} height={height} maxSide={32} />
            </span>
            <span className="png-filename" dir="auto">{frame.name}</span>
            {frame.transparent && <small>{t("透明", "Empty")}</small>}
            <span className="mono">{frame.durationMs} ms</span>
          </button>)}
        </div>
        <div className="png-hint">{t("拖动缩略图调整顺序，点击单帧可修改时长。", "Drag to reorder. Select a frame to edit its duration.")}</div>
      </div>
      <div className="png-options">
        <SequencePreview sequence={sequence} selected={selected} select={select} />
        <ScrubNumber label={t("全部帧", "All frames")} ariaLabel={t("全部帧的帧率", "Frame rate for all frames")}
          min={1} max={MAX_DEFAULT_FPS} value={fps} unit="FPS"
          onChange={value => change(frames.map(frame => ({ ...frame, durationMs: normalizeDurationMs(1000 / value) })), value)} />
        <ScrubNumber label={t(`第 ${selected + 1} 帧`, `Frame ${selected + 1}`)} ariaLabel={t("所选帧时长", "Selected frame duration")}
          min={MIN_FRAME_MS} max={10_000} value={frames[selected].durationMs} unit="ms"
          onChange={durationMs => change(frames.map((frame, i) => i === selected ? { ...frame, durationMs } : frame))} />
      </div>
    </div>
  </>;
}

/** Keep playback ticks local so a 512-row reorder list doesn't rerender at animation speed. */
function SequencePreview({ sequence, selected, select }: {
  sequence: PngSequence; selected: number; select: (index: number) => void;
}) {
  const { base: { width, height }, frames } = sequence;
  const [cursor, setCursor] = useState<number | null>(null);
  const playing = cursor !== null;
  const index = cursor ?? selected;
  const plan = useMemo(() => createPlaybackPlan(frames), [frames]);
  useEffect(() => { setCursor(null); }, [plan, selected]);
  useEffect(() => {
    if (playing) return startPlayback(plan, { startStep: selected, onFrame: frame => setCursor(frame), onFinish: () => setCursor(null) });
  }, [plan, playing, selected]);
  function seek(value: number) {
    setCursor(null);
    select(value);
  }
  return <>
    <div className="png-stage checker checker-slate">
      <Artwork pixels={frames[index].pixels} width={width} height={height} maxSide={320}
        label={frames[index].name} />
    </div>
    <div className="png-playback">
      <IconButton icon={playing ? Pause : Play} title={playing ? t("暂停", "Pause") : t("播放预览", "Play preview")}
        click={() => playing ? seek(index) : setCursor(selected)} />
      <input type="range" min={0} max={frames.length - 1} value={index} aria-label={t("预览帧", "Preview frame")}
        onChange={event => seek(event.currentTarget.valueAsNumber)} />
      <span className="mono">{index + 1} / {frames.length}</span>
    </div>
  </>;
}
