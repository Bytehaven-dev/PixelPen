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
type Work = {
  key: string; slices: Generator<void, Pixels>; listeners: Set<Listener>;
  priority: boolean; current?: () => boolean;
};

/** One small cache per drawing and palette variant. The frame card and its drag
 * ghost share work, and scrolling away cancels the remaining strips/FX tiles. */
export function createAgentThumbnails() {
  const ready = new Map<string, Pixels>();
  const pending = new Map<string, Work>();
  let foreground: Work | undefined, background: Work | undefined;
  let scheduled: number | undefined;

  function remove(work: Work) {
    if (pending.get(work.key) === work) pending.delete(work.key);
    if (foreground === work) foreground = undefined;
    if (background === work) background = undefined;
  }

  // Only one active generator in each lane. Unstarted requests have not built
  // any FX readers or pixel buffers. A visible selection can preempt a strip.
  function next() {
    if (foreground) return foreground;
    for (const work of pending.values()) {
      if (work.priority && work !== background) return foreground = work;
    }
    return background ??= pending.values().next().value!;
  }

  function drain() {
    const end = performance.now() + 4;
    while (pending.size && performance.now() < end) {
      const work = next();
      if (work.current && !work.current()) {
        remove(work);
        continue;
      }
      const step = work.slices.next();
      if (!step.done) continue;
      remove(work);
      if (ready.size >= 32) ready.delete(ready.keys().next().value!);
      ready.set(work.key, step.value);
      for (const notify of work.listeners) notify(step.value);
    }
    scheduled = pending.size ? requestAnimationFrame(drain) : undefined;
  }

  return (key: string, slices: Generator<void, Pixels>, notify: Listener,
    priority = false, current?: () => boolean) => {
    if (current && !current()) return;
    const cached = ready.get(key);
    if (cached) {
      notify(cached);
      return;
    }
    const work = pending.get(key) ?? { key, slices, listeners: new Set<Listener>(), priority, current };
    work.priority ||= priority;
    pending.set(key, work);
    const subscription: Listener = pixels => notify(pixels);
    work.listeners.add(subscription);
    scheduled ??= requestAnimationFrame(drain);
    return () => {
      work.listeners.delete(subscription);
      if (!work.listeners.size) remove(work);
      if (!pending.size && scheduled !== undefined) {
        cancelAnimationFrame(scheduled);
        scheduled = undefined;
      }
    };
  };
}
