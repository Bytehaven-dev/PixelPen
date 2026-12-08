
import type { AnimationTag, Frame } from "../types";

export type PlaybackTag = Pick<AnimationTag, "from" | "to" | "direction" | "loop">;
export type PlaybackStep = { frameIndex: number; endMs: number };
export type PlaybackPlan = { steps: readonly PlaybackStep[]; totalMs: number; loop: boolean };
export type PlaybackPosition = { frameIndex: number; finished: boolean };
export type PlaybackClock = {
  now(): number;
  request(callback: (timestampMs: number) => void): number;
  cancel(id: number): void;
};
export type PlaybackCallbacks = { onFrame(frameIndex: number): void; onFinish?(): void };
type TimedFrames = readonly Pick<Frame, "durationMs">[];
export type PlaybackSession = { plan: PlaybackPlan; elapsedMs(): number };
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

export function normalizeDurationMs(durationMs: number): number {
  return Number.isFinite(durationMs) ? Math.max(10, Math.min(10_000, Math.round(durationMs))) : 125;
}

/** Endpoints repeat only on the return to the start of a one-shot ping-pong. */
export function createPlaybackPlan(
  frames: TimedFrames, tag?: PlaybackTag | null,
): PlaybackPlan {
  const from = tag?.from ?? 0;
  const to = tag?.to ?? frames.length - 1;
  const loop = tag?.loop ?? true;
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
  const plan = { steps, totalMs, loop };
  planSources.set(plan, frames);
  return plan;
}

export function getPlaybackPosition(plan: PlaybackPlan, elapsedMs: number): PlaybackPosition | null {
  const { steps, totalMs, loop } = plan;
  if (!steps.length) return null;
  const elapsed = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
  if (!loop && elapsed >= totalMs) return { frameIndex: steps[steps.length - 1].frameIndex, finished: true };
  const time = loop ? elapsed % totalMs : elapsed;
  let low = 0;
  let high = steps.length - 1;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (time < steps[middle].endMs) high = middle;
    else low = middle + 1;
  }
  return { frameIndex: steps[low].frameIndex, finished: false };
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
  let elapsed = 0;
  let frame = plan.steps[0]?.frameIndex;
  const frames = planSources.get(plan);
  const source = frames && playbackSource(frames);
  const session: PlaybackSession = {
    plan, elapsedMs: () => elapsed + Math.max(0, clock.now() - lastTimestamp),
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
    elapsed += Math.max(0, timestamp - lastTimestamp);
    lastTimestamp = Math.max(lastTimestamp, timestamp);

    const position = getPlaybackPosition(plan, elapsed);
    if (!position) return;
    if (position.frameIndex !== frame) {
      frame = position.frameIndex;
      callbacks.onFrame(frame);
    }
    if (stopped) return;
    if (position.finished) {
      stop();
      callbacks.onFinish?.();
      return;
    }
    requestId = clock.request(tick);
  }

  if (frame !== undefined) {
    if (source) {
      source.current = session;
      for (const listener of source.listeners) listener(session);
    }
    callbacks.onFrame(frame);
    requestId = clock.request(tick);
  }
  return stop;
}
