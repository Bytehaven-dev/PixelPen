import { normalizeDurationMs } from "../timeline/playback";
import type { PlaybackPlan, PlaybackSession } from "../timeline/playback";
import type { AudioTrackRef, Frame } from "../types";

type TimedFrames = readonly Pick<Frame, "durationMs">[];
type PCM = Pick<AudioBuffer, "length" | "numberOfChannels" | "sampleRate" | "getChannelData">;
type AudioSettings = Pick<AudioTrackRef, "offsetMs" | "volume" | "muted">;
export type WaveformFrame = { startMs: number; endMs: number; peaks: Uint8Array };
export type AudioSpan = { startMs: number; sourceMs: number; lengthMs: number };
export const SCRUB_DURATION_MS = 40;

export function getFrameStartTimes(frames: TimedFrames): number[] {
  const starts = [0];
  for (const { durationMs } of frames) starts.push(starts[starts.length - 1] + normalizeDurationMs(durationMs));
  return starts;
}

export function decodeAudio(bytes: ArrayBuffer): Promise<AudioBuffer> {
  const decoder = new OfflineAudioContext(1, 1, 48000);
  // decodeAudioData takes ownership of its buffer.
  return decoder.decodeAudioData(bytes.slice(0));
}

/** Each column samples exactly its frame's duration, even when visual columns have equal widths. */
export function sampleWaveformPeaks(
  audio: PCM, frames: TimedFrames, offsetMs = 0, binsPerFrame = 14,
): WaveformFrame[] {
  const starts = getFrameStartTimes(frames);
  const channels = Array.from({ length: audio.numberOfChannels }, (_, index) => audio.getChannelData(index));
  const bins = Math.max(1, Math.min(128, Math.round(binsPerFrame) || 1));
  const samplesPerMs = audio.sampleRate / 1000;
  return frames.map((_, index) => {
    const startMs = starts[index], endMs = starts[index + 1];
    const widthMs = (endMs - startMs) / bins;
    const peaks = new Uint8Array(bins);
    for (let bin = 0; bin < bins; bin++) {
      const left = startMs + offsetMs + bin * widthMs;
      const from = Math.max(0, Math.floor(left * samplesPerMs));
      const to = Math.min(audio.length, Math.ceil((left + widthMs) * samplesPerMs));
      let peak = 0;
      for (const data of channels) {
        for (let sample = from; sample < to; sample++) peak = Math.max(peak, Math.abs(data[sample]));
      }
      peaks[bin] = Math.round(Math.min(1, peak) * 255);
    }
    return { startMs, endMs, peaks };
  });
}

/** Project time plus offset is the position in the audio file. Out-of-file time is silence. */
function clipSpan(startMs: number, sourceMs: number, lengthMs: number, audioLengthMs: number): AudioSpan | null {
  const silenceMs = Math.max(0, -sourceMs);
  const start = sourceMs + silenceMs;
  const length = Math.min(lengthMs - silenceMs, audioLengthMs - start);
  return length > 0 ? { startMs: startMs + silenceMs, sourceMs: start, lengthMs: length } : null;
}

export function planAudioSpans(
  plan: PlaybackPlan, starts: readonly number[], offsetMs: number, audioLengthMs: number,
): AudioSpan[] {
  const spans: AudioSpan[] = [];
  let stepStart = 0;
  for (const { frameIndex, endMs } of plan.steps) {
    const next = clipSpan(stepStart, starts[frameIndex] + offsetMs, endMs - stepStart, audioLengthMs);
    stepStart = endMs;
    if (!next) continue;
    const previous = spans.at(-1);
    if (previous && Math.abs(previous.startMs + previous.lengthMs - next.startMs) < 1e-6
      && Math.abs(previous.sourceMs + previous.lengthMs - next.sourceMs) < 1e-6) previous.lengthMs += next.lengthMs;
    else spans.push(next);
  }
  return spans;
}

function playWhenReady(context: AudioContext, start: () => () => void, onError?: (error: unknown) => void): () => void {
  let cancelled = false;
  let stop: (() => void) | undefined;
  const activate = () => { if (!cancelled) stop = start(); };
  if (context.state === "running") {
    try { activate(); } catch (error) { onError?.(error); }
  } else void context.resume().then(activate).catch((error) => { if (!cancelled) onError?.(error); });
  return () => { cancelled = true; stop?.(); };
}

function audioOutput(context: AudioContext, audio: AudioBuffer, volume: number) {
  const gain = context.createGain();
  gain.gain.value = Math.max(0, Math.min(1, volume));
  gain.connect(context.destination);
  const sources = new Set<AudioBufferSourceNode>();
  function makeSource() {
    const source = context.createBufferSource();
    source.buffer = audio;
    source.connect(gain);
    source.onended = () => { sources.delete(source); source.disconnect(); };
    sources.add(source);
    return source;
  }
  function stop() {
    for (const source of sources) {
      source.onended = null;
      source.stop();
      source.disconnect();
    }
    sources.clear();
    gain.disconnect();
  }
  return { makeSource, stop };
}

/** Use one looped node for a continuous range and schedule short windows across other Tag directions. */
export function playSyncedAudio(
  context: AudioContext, audio: AudioBuffer, frames: TimedFrames, session: PlaybackSession, settings: AudioSettings,
  onError?: (error: unknown) => void,
): () => void {
  const { plan } = session;
  const spans = planAudioSpans(plan, getFrameStartTimes(frames), settings.offsetMs, audio.duration * 1000);
  if (!spans.length || settings.muted || settings.volume <= 0) return () => {};
  return playWhenReady(context, () => {
    const now = context.currentTime;
    const elapsed = session.elapsedMs();
    // Audio can resume or run ahead while animation frames are throttled.
    const cycles = plan.loop ? plan.plays ?? Infinity : 1;
    const remainingMs = cycles * plan.totalMs - elapsed;
    if (remainingMs <= 0) return () => {};
    const output = audioOutput(context, audio, settings.volume);
    const rate = session.rate ?? 1;
    const origin = now - elapsed / (1000 * rate);
    const first = spans[0];
    if (plan.loop && spans.length === 1 && first.startMs === 0 && first.lengthMs === plan.totalMs) {
      const source = output.makeSource();
      if (rate !== 1) source.playbackRate.value = rate;
      source.loop = true;
      source.loopStart = first.sourceMs / 1000;
      source.loopEnd = (first.sourceMs + first.lengthMs) / 1000;
      source.start(now, source.loopStart + (elapsed % plan.totalMs) / 1000);
      if (Number.isFinite(remainingMs)) source.stop(now + remainingMs / (1000 * rate));
      return output.stop;
    }

    const period = plan.totalMs / (1000 * rate);
    let cycle = plan.loop ? Math.max(0, Math.floor(elapsed / plan.totalMs)) : 0;
    let index = 0;
    function schedule() {
      const head = context.currentTime;
      const horizon = head + 0.12;
      if (plan.loop && origin + (cycle + 1) * period < head) {
        cycle = Math.floor((head - origin) / period);
        index = 0;
      }
      while (cycle < cycles) {
        const span = spans[index];
        const at = origin + cycle * period + span.startMs / (1000 * rate);
        if (at > horizon) break;
        const skipped = Math.max(0, head - at) * rate;
        const duration = span.lengthMs / 1000 - skipped;
        if (duration > 0) {
          const source = output.makeSource();
          if (rate !== 1) source.playbackRate.value = rate;
          source.start(Math.max(head, at), span.sourceMs / 1000 + skipped, duration);
        }
        index++;
        if (index === spans.length) { cycle++; index = 0; }
      }
    }
    schedule();
    const timer = setInterval(schedule, 40);
    return () => { clearInterval(timer); output.stop(); };
  }, onError);
}

export function playAudioScrub(
  context: AudioContext, audio: AudioBuffer, frameStartMs: number, settings: AudioSettings,
  onError?: (error: unknown) => void,
): () => void {
  const span = clipSpan(0, frameStartMs + settings.offsetMs, SCRUB_DURATION_MS, audio.duration * 1000);
  if (!span || settings.muted || settings.volume <= 0) return () => {};
  return playWhenReady(context, () => {
    const output = audioOutput(context, audio, settings.volume);
    output.makeSource().start(context.currentTime + span.startMs / 1000, span.sourceMs / 1000, span.lengthMs / 1000);
    return output.stop;
  }, onError);
}
