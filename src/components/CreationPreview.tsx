import { useEffect, useLayoutEffect, useState } from "react";
import { Artwork } from "../Artwork";
import { compositeFrame } from "../core/compositor";
import type { CompositeFrameOptions } from "../core/compositor";
import { tryUpdateLayer } from "../core/layers/edit";
import { recolorFramePreview } from "../core/palette/ops";
import { tryFilteredDocument } from "../core/fx/rasterJob";
import type { FilterKind, OperationValues } from "../core/fx/rasterJob";
import { tryRunRasterJob } from "../core/fx/rasterRunner";
import { batchTransformCels, tryBatchTransformCels } from "../core/selection/batchTransform";
import type { BatchCelOperation } from "../core/selection/batchTransform";
import type { rasterTargets } from "../core/selection/rasterTargets";
import { writeRasterCels } from "../core/timeline/ops";
import type { LayerId, LiveLayerFx, PixelDocument, Pixels, SelectionMask } from "../core/types";
import { AppError, type Result } from "../core/errors";
import { toUserMessage } from "../core/errorMessages";
import { recordDiagnostic } from "../core/diagnostics";
import { label } from "../ui";
import "./creationPreview.css";

export type PreviewSource = {
  doc: PixelDocument;
  original: Pixels;
  options: CompositeFrameOptions;
  display: (pixels: Pixels | null) => void;
};
type Targets = ReturnType<typeof rasterTargets>;
export type PreviewEdit =
  | { type: "color"; index: number; color: string }
  | { type: "effects"; layerId: LayerId; effects: LiveLayerFx[] }
  | { type: "transform"; targets: Targets; operation: BatchCelOperation }
  | { type: "filter"; targets: Targets | null; kind: FilterKind; values?: OperationValues; mask: SelectionMask };

// Only the displayed frame needs new buffers. Targets still reflect locks on all references.
async function draftFrame(doc: PixelDocument, frameIndex: number, edit: Extract<PreviewEdit, { type: "transform" }>): Promise<PixelDocument>;
async function draftFrame(doc: PixelDocument, frameIndex: number, edit: PreviewEdit, signal: AbortSignal): Promise<Result<PixelDocument>>;
async function draftFrame(doc: PixelDocument, frameIndex: number, edit: PreviewEdit, signal?: AbortSignal): Promise<PixelDocument | Result<PixelDocument>> {
  if (edit.type === "color") return { ok: true, value: recolorFramePreview(doc, edit.index, edit.color, frameIndex) };
  if (edit.type === "effects") return tryUpdateLayer(doc, edit.layerId, { liveFx: edit.effects });
  const frame = doc.frames[frameIndex];
  const visible = new Set(Object.values(frame.cels));
  const ids = edit.targets?.ids.filter(id => visible.has(id)) ?? [];
  if (edit.type === "transform") {
    const included = new Set(ids);
    const cells = Object.entries(frame.cels).filter(([, id]) => included.has(id))
      .map(([layerId]) => ({ frameId: frame.id, layerId }));
    // The direct transform preview API predates cancellable editor previews.
    if (!signal) return batchTransformCels(doc, { kind: "cells", cells }, edit.operation).doc;
    const transformed = tryBatchTransformCels(doc, { kind: "cells", cells }, edit.operation);
    return transformed.ok ? { ok: true, value: transformed.value.doc } : transformed;
  }
  const { kind, values, mask } = edit;
  const { width, height, palette } = doc;
  const create = kind === "isoCube" && !edit.targets;
  if (!create && !ids.length) return { ok: true, value: doc };
  const images = create ? [new Uint8ClampedArray(width * height * 4)] : ids.map(id => doc.celStore.get(id)!);
  const output = await tryRunRasterJob({ width, height, palette, kind, values, mask }, images, signal);
  if (!output.ok) return output;
  if (signal?.aborted) return { ok: false, error: new AppError("CANCELLED", "Preview cancelled.", { cause: signal.reason }) };
  if (create) {
    const preview = writeRasterCels(doc, [{ frameIndex, layerId: doc.layers[doc.activeLayer].id, pixels: output.value[0] }]);
    if (preview === doc) return { ok: false, error: new AppError("EDIT_REJECTED",
      label("无法生成预览，请检查图层锁定和工程像素上限。", "Check layer locks and the project pixel limit.")) };
    return { ok: true, value: preview };
  }
  return tryFilteredDocument(doc, kind, edit.targets!, output.value, ids);
}

export function CreationPreview({ source, edit, frame = source.doc.activeFrame }: {
  source: PreviewSource; edit: PreviewEdit | null; frame?: number;
}) {
  const { doc, original, options, display } = source;
  const [result, setResult] = useState<{ edit: PreviewEdit; source: PreviewSource; frame: number; before: Pixels; after: Pixels | null; error?: string }>();
  useLayoutEffect(() => () => display(null), [display]);
  useEffect(() => {
    if (!edit || frame !== doc.activeFrame) display(null);
    if (!edit) return;
    const controller = new AbortController();
    const { signal } = controller;
    const run = async () => {
      let before = original;
      try {
        if (frame !== doc.activeFrame) before = compositeFrame(doc, frame, options);
        const draft = await draftFrame(doc, frame, edit, signal);
        if (signal.aborted) return;
        if (!draft.ok) {
          display(null);
          setResult({ edit, source, frame, before, after: null, error: toUserMessage(draft.error) });
          return;
        }
        const after = draft.value === doc ? before : compositeFrame(draft.value, frame, options);
        setResult({ edit, source, frame, before, after });
        if (frame === doc.activeFrame) display(after);
      } catch (error) {
        if (!signal.aborted) {
          recordDiagnostic("creation.preview", error, null);
          display(null);
          setResult({ edit, source, frame, before, after: null });
        }
      }
    };
    const timer = doc.width * doc.height >= 65_536 ? window.setTimeout(run, 100) : undefined;
    if (timer === undefined) void run();
    return () => { clearTimeout(timer); controller.abort(); };
  }, [source, frame, edit]);
  const ready = edit && result?.edit === edit && result.source === source && result.frame === frame;
  const before = ready ? result.before : original;
  const after = edit ? (ready ? result.after : undefined) : before;
  function sample(name: string, pixels: Pixels | null | undefined) {
    return <figure>
      <figcaption>{name}</figcaption>
      <div className="checker checker-slate">{pixels
        ? <Artwork label={name} width={doc.width} height={doc.height} pixels={pixels} maxSide={384} />
        : <small>{pixels === null ? result?.error ?? label("无法预览", "Preview unavailable") : label("预览中…", "Rendering…")}</small>}</div>
    </figure>;
  }
  return <aside className="creation-preview">
    {sample(label("原图", "Before"), before)}
    {sample(label(`预览 · 第 ${frame + 1} 帧`, `Preview · Frame ${frame + 1}`), after)}
  </aside>;
}
