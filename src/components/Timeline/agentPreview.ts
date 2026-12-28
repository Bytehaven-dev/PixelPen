import type { AgentDisplay } from "../AgentDrawing";
import type { Frame, Pixels } from "../../core/types";

// A transparent cel can still be linked. Playback mutates its own buffers in place.
const coverage = new WeakMap<Pixels, { version: number; filled: boolean }>();

export function celHasInk(pixels: Pixels | undefined, version = 0) {
  if (!pixels) return false;
  const cached = coverage.get(pixels);
  if (cached?.version === version) return cached.filled;
  let offset = 3;
  while (offset < pixels.length && !pixels[offset]) offset += 4;
  const filled = offset < pixels.length;
  coverage.set(pixels, { version, filled });
  return filled;
}

/** Only project newly created and detached cels, keeping the editor's frame order.
 * A playback draft already contains future assignments before the first pixel arrives. */
export function createCelProjection(frames: Frame[], draft: AgentDisplay | null) {
  const changes: { index: number; layer: string; id: string }[] = [];
  if (draft && draft.doc.frames !== frames) {
    frames.forEach((frame, index) => {
      const preview = draft.doc.frames[draft.frame(index)];
      if (!preview || preview.cels === frame.cels) return;
      for (const [layer, id] of Object.entries(preview.cels)) {
        if (frame.cels[layer] !== id) changes.push({ index, layer, id });
      }
    });
  }
  // Reuse reference counts and gap geometry while only pixel values change.
  let previous: typeof changes = [];
  let result = frames;
  return (display: AgentDisplay | null) => {
    if (!display || !changes.length) return frames;
    const current = changes.filter(change => display.celVersion(change.id) > 0);
    if (current.length === previous.length && current.every((change, i) => change === previous[i])) return result;
    previous = current;
    result = frames.slice();
    for (const { index, layer, id } of current) {
      const frame = result[index];
      result[index] = { ...frame, cels: { ...frame.cels, [layer]: id } };
    }
    return result;
  };
}

/** Coordinates exclude the sticky layer column or ruler. */
export function revealOffset(scroll: number, room: number, start: number, size: number) {
  return Math.min(start, Math.max(scroll, start + size - room));
}

type Listener = (pixels: Pixels) => void;

/** One small cache per drawing and palette variant. The frame card and its drag
 * ghost share work, and scrolling away cancels the remaining strips/FX tiles. */
export function createAgentThumbnails() {
  const ready = new Map<string, Pixels>();
  const pending = new Map<string, { slices: Generator<void, Pixels>; listeners: Set<Listener> }>();
  let scheduled: number | undefined;

  function drain() {
    const end = performance.now() + 4;
    while (pending.size && performance.now() < end) {
      const [key, work] = pending.entries().next().value!;
      pending.delete(key);
      const step = work.slices.next();
      if (!step.done) {
        pending.set(key, work);
        continue;
      }
      if (ready.size >= 32) ready.delete(ready.keys().next().value!);
      ready.set(key, step.value);
      for (const notify of work.listeners) notify(step.value);
    }
    scheduled = pending.size ? requestAnimationFrame(drain) : undefined;
  }

  return (key: string, slices: Generator<void, Pixels>, notify: Listener) => {
    const cached = ready.get(key);
    if (cached) {
      notify(cached);
      return;
    }
    const work = pending.get(key) ?? { slices, listeners: new Set<Listener>() };
    pending.set(key, work);
    work.listeners.add(notify);
    scheduled ??= requestAnimationFrame(drain);
    return () => {
      work.listeners.delete(notify);
      if (!work.listeners.size && pending.get(key) === work) pending.delete(key);
      if (!pending.size && scheduled !== undefined) {
        cancelAnimationFrame(scheduled);
        scheduled = undefined;
      }
    };
  };
}
