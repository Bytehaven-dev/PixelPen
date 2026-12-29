import { compositeFrame } from "../compositor";
import { recordDiagnostic } from "../diagnostics";
import { errorCode, type Result } from "../errors";
import type { FrameCache } from "../frameCache";
import { nextPlaybackFrames } from "../timeline/playback";
import type { PlaybackPlan } from "../timeline/playback";
import type { PixelDocument, Pixels } from "../types";
import { fadeSkinEmission, needsEmissionFade, readMaterialFrame } from "./materialOps";
import type { PbrFrame } from "./materialOps";
import type { PbrScene } from "./multiLight";
import type { PbrPreview } from "./pbrPreview";

type PlaybackRenderer = Pick<PbrPreview, "render"> & Partial<Pick<PbrPreview, "tryRender">>;

/** Keep at most 16 MiB per RGBA plane. With the same capacity for 3D inputs
 * and lit output, showing a cached frame needn't bake its maps again. */
export function lightingFrameLimit(doc: Pick<PixelDocument, "width" | "height">) {
  return Math.min(24, Math.max(2, Math.floor(16 * 1024 * 1024 / (doc.width * doc.height * 4))));
}

/** One immutable document, palette and lighting scene per playback session.
 * Store final RGBA only. The existing preview owns the sole render queue. */
export function createPlaybackLighting(doc: PixelDocument, variant: string | null, scene: PbrScene, frames: FrameCache | null,
  surface?: (index: number) => PbrFrame) {
  const limit = lightingFrameLimit(doc);
  const ready = new Map<number, Pixels>();
  const pending = new Map<number, Promise<Result<void>>>();
  function remember(index: number, pixels: Pixels) {
    ready.delete(index);
    ready.set(index, pixels);
    if (ready.size > limit) ready.delete(ready.keys().next().value!);
  }
  function sprite(index: number) {
    const diffuse = frames?.pixels(index) ?? compositeFrame(doc, index, { forExport: true, variantId: variant });
    const frame = readMaterialFrame(doc, index, diffuse);
    return needsEmissionFade(doc, variant, frame.emission)
      ? fadeSkinEmission(frame, compositeFrame(doc, index, { forExport: true })) : frame;
  }
  async function render(index: number, preview: PlaybackRenderer): Promise<Result<void>> {
    const input = surface ? surface(index) : sprite(index);
    // Older render-only integrations still own their rejection contract.
    const result = preview.tryRender ? await preview.tryRender(input, scene)
      : { ok: true, value: await preview.render(input, scene) } as const;
    if (!result.ok) return result;
    remember(index, result.value);
    return { ok: true, value: undefined };
  }
  function prepare(index: number, preview: PlaybackRenderer) {
    const hit = ready.get(index);
    if (hit) {
      remember(index, hit);
      return;
    }
    let task = pending.get(index);
    if (!task) {
      task = render(index, preview).finally(() => pending.delete(index));
      pending.set(index, task);
    }
    return task;
  }
  return { remember, prepare, get: (index: number) => ready.get(index) };
}

type FramePreparation = ((index: number) => Promise<void | Result<void>> | undefined) | "pending" | null;

function reportPreparationError(error: unknown) {
  // Superseded preview jobs are cancelled as part of normal playback.
  if (errorCode(error) !== "CANCELLED") recordDiagnostic("lighting.playback", error);
}

/** The clock can run ahead of the worker. Keep its latest step even when a
 * scene change invalidates the request or the clock has already stopped. */
export function createPlaybackPresenter(
  plan: PlaybackPlan, present: (index: number, step: number) => void, finish: () => void,
) {
  let target = -1, visible = -1;
  let sequence = 0, shown = 0;
  let stopped = false, ended = false;
  let prepare: FramePreparation = null;

  function onFrame(index: number, step: number) {
    if (stopped) return;
    target = step;
    // Leave the shared worker's waiting slot to the visible frame.
    if (prepare === "pending") return;
    const render = prepare, ticket = ++sequence;
    const show = () => {
      if (stopped || ticket <= shown) return;
      shown = ticket;
      present(index, step);
      if (render && !ended && ticket === sequence) {
        const next = nextPlaybackFrames(plan, step)[0];
        if (next != null) void render(next)?.then(result => {
          if (result && !result.ok) reportPreparationError(result.error);
        }, reportPreparationError);
      }
    };
    const wait = render?.(index);
    const failed = (error: unknown) => {
      reportPreparationError(error);
      // Only the latest clock step may fall back to the unlit frame.
      if (ticket === sequence) show();
    };
    if (wait) void wait.then(result => {
      if (result && !result.ok) failed(result.error);
      else show();
    }, failed);
    else show();
  }

  function finishIfVisible() {
    if (!ended || stopped || prepare === "pending") return;
    // Commit the prefetched pixels to the static preview before releasing
    // the playback cache, even if the last render finished after the clock.
    if (prepare && visible !== plan.steps[target]?.frameIndex) return;
    stopped = true;
    finish();
  }

  function sync(frame: number, next: FramePreparation) {
    visible = frame;
    if (prepare !== next) {
      prepare = next;
      shown = ++sequence; // Invalidate all replies from the previous scene.
      if (target >= 0) onFrame(plan.steps[target].frameIndex, target);
    }
    finishIfVisible();
  }

  return {
    onFrame, sync,
    onFinish() { ended = true; finishIfVisible(); },
    dispose() { stopped = true; },
  };
}
