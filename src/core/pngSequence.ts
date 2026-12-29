import { isErrorCode } from "./errorCodes";
import { toAppError } from "./errors";
import { asserting, assertValid, invalid, valid, type ValidationResult } from "./validation";
import { getLocale } from "./i18n";
import { pathKey } from "./projectAssets";
import { normalizeDurationMs, MAX_DEFAULT_FPS } from "./timeline/playback";
import { MAX_FRAMES, MAX_SIDE, MAX_UNIQUE_CEL_PIXELS } from "./types";
import type { PixelDocument, Pixels } from "./types";

export type PngFrame = {
  path: string;
  name: string;
  original: number;
  pixels: Pixels | null;
  transparent: boolean;
  durationMs: number;
};

export type PngSequence = { base: PixelDocument; frames: PngFrame[] };

/** Match the regular import queue's path semantics. Never infer siblings from a single file. */
export function pngSequencePaths(paths: readonly string[]) {
  if (paths.length < 2 || !paths.every(path => /\.png$/i.test(path))) return;
  const seen = new Set<string>();
  const unique = paths.filter(path => {
    const key = pathKey(path);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return unique.length > 1 ? unique : undefined;
}

export function sortPngFrames(frames: readonly PngFrame[], order: "natural" | "original") {
  const collator = new Intl.Collator(getLocale(), { numeric: true, sensitivity: "base" });
  return [...frames].sort((a, b) =>
    (order === "natural" ? collator.compare(a.name, b.name) : 0) || a.original - b.original);
}

/** Report ranges, never expand missing frames or compare numbers from unrelated files. */
export function pngNumberGaps(paths: readonly string[]) {
  const groups = new Map<string, { stem: string; numbers: number[] }>();
  for (const path of paths) {
    const stem = path.slice(0, -4);
    const suffix = /\d+$/.exec(stem);
    if (!suffix || !Number.isSafeInteger(Number(suffix[0]))) continue;
    const prefix = stem.slice(0, suffix.index);
    const key = pathKey(prefix);
    const group = groups.get(key) ?? { stem: prefix.split(/[\\/]/).at(-1)!, numbers: [] };
    group.numbers.push(Number(suffix[0]));
    groups.set(key, group);
  }
  const gaps: string[] = [];
  for (const { stem, numbers } of groups.values()) {
    numbers.sort((a, b) => a - b);
    for (let i = 1; i < numbers.length; i++) {
      const first = numbers[i - 1] + 1, last = numbers[i] - 1;
      if (first <= last) gaps.push(stem + first + (first === last ? "" : "–" + last));
    }
  }
  return gaps;
}

export function movePngFrame(frames: readonly PngFrame[], from: number, to: number) {
  const result = [...frames];
  if (result[from] && result[to]) result.splice(to, 0, result.splice(from, 1)[0]);
  return result;
}

function countIssue(count: number) {
  if (count < 2 || count > MAX_FRAMES) {
    return invalid(count > MAX_FRAMES ? "LIMIT_EXCEEDED" : "INVALID_INPUT", "png.count", "frames", { count, limit: MAX_FRAMES });
  }
}

function sizeIssue(width: number, height: number, count: number) {
  if (![width, height].every(side => Number.isInteger(side) && side >= 1 && side <= MAX_SIDE)) {
    return invalid(width > MAX_SIDE || height > MAX_SIDE ? "LIMIT_EXCEEDED" : "INVALID_INPUT",
      "png.side", "dimensions", { width, height, limit: MAX_SIDE }, 1);
  }
  if (width * height * count > MAX_UNIQUE_CEL_PIXELS) {
    const limit = Math.floor(MAX_UNIQUE_CEL_PIXELS / (width * height));
    return invalid("LIMIT_EXCEEDED", "png.limit", "frames", { count, limit }, 1);
  }
}

function fpsIssue(fps: number) {
  if (!Number.isInteger(fps) || fps < 1 || fps > MAX_DEFAULT_FPS) {
    return invalid("INVALID_INPUT", "png.fps", "fps", { limit: MAX_DEFAULT_FPS });
  }
}

function isTransparent(pixels: Pixels | null) {
  if (pixels) for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) return false;
  return true;
}

/** Decode one native PNG at a time. Only the complete, validated batch leaves this function. */
export async function tryReadPngSequence(
  paths: readonly string[], fps: number, read: (path: string) => Promise<PixelDocument>,
  signal: AbortSignal, progress: (done: number) => void,
): Promise<ValidationResult<PngSequence>> {
  const issue = countIssue(paths.length) ?? fpsIssue(fps);
  if (issue) return issue;
  const cancelled = () => invalid("CANCELLED", "import.cancelled", "paths", {}, undefined, { cause: signal.reason });
  let base: PixelDocument | undefined;
  const frames: PngFrame[] = [];
  for (const path of paths) {
    if (signal.aborted) return cancelled();
    const name = path.split(/[\\/]/).at(-1)!;
    const row = frames.length + 1;
    let doc: PixelDocument;
    try {
      doc = await read(path);
    } catch (cause) {
      const { code } = toAppError(cause, "IO");
      if (signal.aborted || code === "CANCELLED") return cancelled();
      return invalid(isErrorCode(code) ? code : "IO", "png.read", "paths", { name }, row, { cause });
    }
    if (signal.aborted) return cancelled();
    const { width, height } = doc;
    if (!base) {
      const size = sizeIssue(width, height, paths.length);
      if (size) return size;
      base = doc;
    }
    if (base.width !== width || base.height !== height) {
      return invalid("INVALID_INPUT", "png.mismatch", "dimensions",
        { name, width, height, expectedWidth: base.width, expectedHeight: base.height }, row);
    }
    const id = doc.frames[0]?.cels[doc.layers[0]?.id];
    const pixels = id ? doc.celStore.get(id) : null;
    if (doc.frames.length !== 1 || doc.layers.length !== 1 || doc.layers[0].kind !== "raster"
      || pixels === undefined || (pixels && pixels.length !== width * height * 4)) {
      return invalid("INPUT_CORRUPT", "png.frame", "pixels", { name }, row);
    }
    frames.push({ path, name, original: frames.length, pixels, transparent: isTransparent(pixels),
      durationMs: normalizeDurationMs(1000 / fps) });
    progress(frames.length);
  }
  return valid({ base: base!, frames: sortPngFrames(frames, "natural") });
}

/** Keep RGB under zero alpha, and keep a frame even for an entirely empty native Cel. */
export function tryPngSequenceDocument({ base, frames }: PngSequence, fps: number): ValidationResult<PixelDocument> {
  const issue = countIssue(frames.length) ?? sizeIssue(base.width, base.height, frames.length) ?? fpsIssue(fps);
  if (issue) return issue;
  const malformed = frames.findIndex(frame => frame.pixels !== null && frame.pixels.length !== base.width * base.height * 4);
  if (malformed >= 0) return invalid("INPUT_CORRUPT", "png.frame", "pixels", { name: frames[malformed].name }, malformed + 1);
  const celStore = new Map<string, Pixels>();
  const layerId = base.layers[0].id;
  const timeline = frames.map(({ pixels, durationMs }, index) => {
    const cels: Record<string, string> = {};
    if (pixels) {
      const id = `cel_${index}_0`;
      celStore.set(id, pixels);
      cels[layerId] = id;
    }
    return { id: `frm_${index}`, cels, durationMs: normalizeDurationMs(durationMs), events: [] };
  });
  return valid({ ...base, fps, frames: timeline, celStore, activeFrame: 0, activeLayer: 0 });
}

export const pngSequenceDocument = asserting(tryPngSequenceDocument);

export async function readPngSequence(...args: Parameters<typeof tryReadPngSequence>): Promise<PngSequence> {
  const result = await tryReadPngSequence(...args);
  if (!result.ok && result.error.code === "CANCELLED") args[3].throwIfAborted();
  return assertValid(result);
}
