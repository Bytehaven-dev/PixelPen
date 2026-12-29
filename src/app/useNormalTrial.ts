import { useLayoutEffect, useMemo, useState } from "react";
import type { PbrLightingView } from "../core/pbr/lightingView";
import { tryPreviewNormal, type NormalPreview } from "../core/pbr/normalBatch";
import { toUserMessage } from "../core/errorMessages";
import type { PixelDocument } from "../core/types";

/** Keep the draft outside both the project and its export settings. A change
 * of owner, frame, document or tool ends the trial before the next paint. */
export function useNormalTrial(
  tabId: string, revision: number | undefined, doc: PixelDocument | null, generation?: PbrLightingView["generation"],
) {
  const available = !!doc && !!generation;
  const owner = useMemo(() => Symbol(), [tabId, revision, doc, available]);
  const [selected, select] = useState<symbol | null>(null);
  const [result, setResult] = useState<{ key: symbol; preview?: NormalPreview; error?: string } | null>(null);
  const active = available && owner === selected;
  const request = useMemo(() => active && doc && generation
    ? { key: Symbol(), doc, frameId: doc.frames[doc.activeFrame].id, options: generation } : null,
    [active, owner, doc, generation]);

  useLayoutEffect(() => {
    if (!request) { setResult(null); return; }
    const controller = new AbortController();
    const { signal } = controller;
    // Scrubbing several adjacent values shouldn't spin up a worker for each.
    const timer = window.setTimeout(() => {
      const { key, ...source } = request;
      void tryPreviewNormal(source.doc, source.options, signal).then(result => {
        if (signal.aborted) return;
        if (result.ok) setResult({ key, preview: { ...source, pixels: result.value } });
        else setResult({ key, error: toUserMessage(result.error) });
      }, cause => {
        if (!signal.aborted) setResult({ key, error: toUserMessage(cause) });
      });
    }, 60);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [request]);

  const current = request && result?.key === request.key ? result : null;
  return {
    active, available, pending: active && !current, pixels: current?.preview?.pixels, error: current?.error,
    completed: current?.preview,
    setActive: (on: boolean) => select(on && available ? owner : null),
  };
}
