import { createPlaybackPlan } from "./playback";
import type { PlaybackStep, PlaybackTag } from "./playback";
import type { Frame } from "../types";

type PreviewTag = PlaybackTag & { id?: string };
export type PreviewOccurrence = { slot: number; returning: boolean; tagId?: string; repeat?: number };

/** A single clock for the entire queue. Slots, including equal neighbors and the
 * wrap-around, have independent occurrences. Never publish to timeline audio. */
export function createLivePreviewPlan(frames: readonly Pick<Frame, "durationMs">[], tags: readonly PreviewTag[]) {
  const steps: (PlaybackStep & PreviewOccurrence)[] = [];
  let totalMs = 0;
  const queued = tags.length > 1;
  for (const [slot, tag] of (tags.length ? tags : [null]).entries()) {
    // Removing an earlier Tag shifts slots, but not this Tag's own repeat number.
    const tagId = tag?.id;
    const repeat = tagId === undefined ? undefined : tags.slice(0, slot).filter(t => t.id === tagId).length;
    const part = createPlaybackPlan(frames, queued && tag ? { ...tag, loop: false } : tag);
    for (const [index, { frameIndex, endMs }] of part.steps.entries()) {
      const returning = tag?.direction === "pingpong" && index > tag.to - tag.from;
      steps.push({ slot, tagId, repeat, returning, frameIndex, endMs: totalMs + endMs });
    }
    totalMs += part.totalMs;
  }
  return { steps, totalMs, loop: queued || (tags[0]?.loop ?? true) };
}

/** An ordinal only identifies a step in the same plan. Across edits retain
 * the queue slot and leg, even if the old ordinal still shows the same frame. */
export function previewStepForFrame(
  plan: ReturnType<typeof createLivePreviewPlan>, frameIndex: number, held: number | PreviewOccurrence,
) {
  if (frameIndex < 0) return -1;
  const occurrence = typeof held === "number" ? plan.steps[held] : held;
  let fallback = -1;
  for (let i = 0; i < plan.steps.length; i++) {
    const item = plan.steps[i];
    if (item.frameIndex !== frameIndex) continue;
    if (fallback < 0) fallback = i;
    const sameSlot = occurrence?.tagId === undefined ? item.slot === occurrence?.slot
      : item.tagId === occurrence.tagId && item.repeat === occurrence.repeat;
    if (!sameSlot) continue;
    if (item.returning === occurrence.returning) return i;
    fallback = i; // The same slot may now have a single occurrence at an endpoint.
  }
  return fallback;
}
