
import type { AnimationTag, Frame } from "../types";

export type PlaybackTag = Pick<AnimationTag, "from" | "to" | "direction" | "loop">;
export type PlaybackStep = { frameIndex: number; endMs: number };
export type PlaybackPlan = { steps: readonly PlaybackStep[]; totalMs: number; loop: boolean; plays?: number };
export type PlaybackPosition = { frameIndex: number; finished: boolean };
export type PlaybackClock = {
  now(): number;
  request(callback: (timestampMs: number) => void): number;
  cancel(id: number): void;
};
export type PlaybackCallbacks = {
  /** Resume at the beginning of a particular occurrence, including a ping-pong return. */
  startStep?: number;
  onFrame(frameIndex: number, step: number): void;
  onFinish?(): void;
  rate?(): number;
  onDrop?(count: number): void;
};
export type PreviewLoop = readonly [string, string];

/** Anchor preview-only ranges to frame IDs so insertions and moves cannot
 * silently redirect an endpoint. A deleted endpoint invalidates the loop. */
export function resolvePreviewLoop(frames: readonly Pick<Frame, "id">[], loop?: PreviewLoop): PlaybackTag | undefined {
  if (!loop) return;
  const a = frames.findIndex(f => f.id === loop[0]), b = frames.findIndex(f => f.id === loop[1]);
  if (a < 0 || b < 0) return;
  return { from: Math.min(a, b), to: Math.max(a, b), loop: true, direction: "forward" };
}

/** Follow the full exposure when its last frame is split, including undo/redo.
 * Ordinary inserts, moves and deletions still follow the original frame IDs. */
export function retainPreviewLoop(before: readonly Frame[], after: readonly Frame[], loop?: PreviewLoop): PreviewLoop | undefined {
  if (!loop) return;
  const delta = after.length - before.length;
  const range = Math.abs(delta) === 1 && resolvePreviewLoop(before, loop);
  if (range) {
    const [whole, split] = delta > 0 ? [before, after] : [after, before];
    const index = delta > 0 ? range.to : range.to - 1;
    const source = whole[index];
    if (index >= range.from && source.id === split[index].id
      && split[index].durationMs === Math.ceil(source.durationMs / 2)
      && split[index + 1].durationMs === Math.floor(source.durationMs / 2)
      && whole.every((frame, i) => i === index || frame === split[i > index ? i + 1 : i])) {
      return [after[range.from].id, after[range.to + delta].id];
    }
  }
  return resolvePreviewLoop(after, loop) ? loop : undefined;
}

export function nextPlaybackFrames(plan: PlaybackPlan, step: number): number[] {
  const ahead = new Set<number>();
  const count = plan.steps.length;
  for (let i = 1; i < count && ahead.size < 6; i++) {
    if (!plan.loop && step + i >= count) break;
    const frame = plan.steps[(step + i) % count].frameIndex;
    if (frame !== plan.steps[step]?.frameIndex) ahead.add(frame);
  }
  return [...ahead];
}
type TimedFrames = readonly Pick<Frame, "durationMs">[];
export type PlaybackSession = { plan: PlaybackPlan; rate?: number; elapsedMs(): number };
type PlaybackListener = (session: PlaybackSession | null) => void;
type PlaybackSource = { current: PlaybackSession | null; listeners: Set<PlaybackListener> };
const planSources = new WeakMap<PlaybackPlan, TimedFrames>();
const sources = new WeakMap<TimedFrames, PlaybackSource>();

function playbackSource(frames: TimedFrames): PlaybackSource {
  let source = sources.get(frames);
  if (!source) sources.set(frames, source = { current: null, listeners: new Set() });
  return source;
}

/** Observe the editor's transport, including its exact clock origin and stop notification. */
export function observePlayback(frames: TimedFrames, listener: PlaybackListener): () => void {
  const source = playbackSource(frames);
  source.listeners.add(listener);
  listener(source.current);
  return () => { source.listeners.delete(listener); };
}

export const MIN_FRAME_MS = 10;
export const MAX_DEFAULT_FPS = 1000 / MIN_FRAME_MS;

/** Match the last cumulative boundary in the GIF encoder's centisecond clock. */
export function gifDurationMs(totalMs: number): number {
  return Math.floor((totalMs + 5) / 10) * 10;
}

export function normalizeDurationMs(durationMs: number): number {
  return Number.isFinite(durationMs) ? Math.max(MIN_FRAME_MS, Math.min(10_000, Math.round(durationMs))) : 125;
}

/** Endpoints repeat only on the return to the start of a one-shot ping-pong. */
export function createPlaybackPlan(
  frames: TimedFrames, tag?: PlaybackTag | null, plays?: number,
): PlaybackPlan {
  const from = tag?.from ?? 0;
  const to = tag?.to ?? frames.length - 1;
  const loop = (tag?.loop ?? true) && plays !== 1;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to >= frames.length || from > to) {
    return { steps: [], totalMs: 0, loop };
  }

  const indices = Array.from({ length: to - from + 1 }, (_, offset) => from + offset);
  if (tag?.direction === "reverse") indices.reverse();
  if (tag?.direction === "pingpong") {
    for (let index = to - 1; index >= (loop ? from + 1 : from); index--) {
      indices.push(index);
    }
  }
  let totalMs = 0;
  const steps = indices.map((frameIndex) => {
    totalMs += normalizeDurationMs(frames[frameIndex].durationMs);
    return { frameIndex, endMs: totalMs };
  });
  // Keep a single cycle even for GIFs with 65,536 plays.
  const plan: PlaybackPlan = { steps, totalMs, loop };
  if (loop && plays !== undefined && Number.isInteger(plays) && plays > 1) plan.plays = plays;
  planSources.set(plan, frames);
  return plan;
}

function stepAtTime({ steps, totalMs, loop }: PlaybackPlan, elapsed: number) {
  const time = loop ? elapsed % totalMs : elapsed;
  let low = 0, high = steps.length - 1;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (time < steps[middle].endMs) high = middle;
    else low = middle + 1;
  }
  return low;
}

function playbackEnd(plan: PlaybackPlan) {
  return plan.totalMs * (plan.loop ? plan.plays ?? Infinity : 1);
}

export function getPlaybackPosition(plan: PlaybackPlan, elapsedMs: number): PlaybackPosition | null {
  if (!plan.steps.length) return null;
  const elapsed = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
  const finished = elapsed >= playbackEnd(plan);
  const step = finished ? plan.steps.length - 1 : stepAtTime(plan, elapsed);
  return { frameIndex: plan.steps[step].frameIndex, finished };
}

const animationClock: PlaybackClock = {
  now: () => performance.now(),
  request: (callback) => requestAnimationFrame(callback),
  cancel: (id) => cancelAnimationFrame(id),
};

/** Samples elapsed wall time. A late animation tick can skip intervening visual frames. */
export function startPlayback(
  plan: PlaybackPlan, callbacks: PlaybackCallbacks, clock: PlaybackClock = animationClock,
): () => void {
  let requestId: number | undefined;
  let stopped = false;
  let lastTimestamp = clock.now();
  const start = callbacks.startStep ?? 0;
  let stepIndex = plan.steps[start] ? start : 0;
  let elapsed = stepIndex ? plan.steps[stepIndex - 1].endMs : 0;
  const frames = planSources.get(plan);
  const source = frames && playbackSource(frames);
  let ordinal = stepIndex;
  function speed() {
    const value = callbacks.rate?.() ?? 1;
    return [0.25, 0.5, 1, 2].includes(value) ? value : 1;
  }
  let rate = speed();
  const session: PlaybackSession = {
    plan, get rate() { return rate; },
    elapsedMs: () => elapsed + Math.max(0, clock.now() - lastTimestamp) * rate,
  };

  function stop() {
    stopped = true;
    if (requestId !== undefined) clock.cancel(requestId);
    requestId = undefined;
    if (source?.current === session) {
      source.current = null;
      for (const listener of source.listeners) listener(null);
    }
  }

  function tick(timestamp: number) {
    requestId = undefined;
    if (stopped) return;
    elapsed += Math.max(0, timestamp - lastTimestamp) * rate;
    lastTimestamp = Math.max(lastTimestamp, timestamp);
    const nextRate = speed();
    if (rate !== nextRate) {
      rate = nextRate;
      if (source?.current === session) for (const listener of source.listeners) listener(session);
    }
    const finished = elapsed >= playbackEnd(plan);
    const step = finished ? plan.steps.length - 1 : stepAtTime(plan, elapsed);
    const cycle = finished ? (plan.plays ?? 1) - 1 : Math.floor(elapsed / plan.totalMs);
    const next = step + cycle * plan.steps.length;
    if (plan.steps.length > 1 && next > ordinal + 1) callbacks.onDrop?.(next - ordinal - 1);
    ordinal = next;
    if (step !== stepIndex) {
      stepIndex = step;
      callbacks.onFrame(plan.steps[step].frameIndex, step);
    }
    if (stopped) return;
    if (finished) {
      stop();
      callbacks.onFinish?.();
      return;
    }
    requestId = clock.request(tick);
  }

  if (plan.steps.length) {
    if (source) {
      source.current = session;
      for (const listener of source.listeners) listener(session);
    }
    callbacks.onFrame(plan.steps[stepIndex].frameIndex, stepIndex);
    requestId = clock.request(tick);
  }
  return stop;
}
