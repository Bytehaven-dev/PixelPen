import { useCallback, useMemo, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { initialBrush } from "../core/drawing/brushPresets";
import type { BrushLibrary } from "../core/drawing/brushPresets";
import { HEART_INK } from "../core/heartPractice";
import type { Tool, ToolFamily } from "../shortcuts";

function useInk() {
  const [tool, setTool] = useState<Tool>("pencil");
  const [rememberedTools, setRememberedTools] = useState<Partial<Record<ToolFamily, Tool>>>({});
  const [fg, setFg] = useState("#26232F");
  const [bg, setBg] = useState("#F4E5C7");
  return { tool, setTool, fg, setFg, bg, setBg, rememberedTools, setRememberedTools };
}

// Keep the lesson's tool, ink and brush settings off the other tabs. Explicit
// preset edits (saving, favoriting, etc.) still use the shared library.
export function usePracticeInk(active: boolean, library: BrushLibrary, save: Dispatch<SetStateAction<BrushLibrary>>) {
  const regular = useInk();
  const practice = useInk();
  const [draft, setDraft] = useState(library);
  const lesson = useMemo(() => ({ ...library, tools: draft.tools, customDither: draft.customDither }), [library, draft]);
  const edit = useCallback((next: SetStateAction<BrushLibrary>) => {
    setDraft(next);
    if (typeof next !== "function") {
      save(old => ({ ...old, saved: next.saved, favorites: next.favorites, recent: next.recent }));
    }
  }, [save]);
  function beginHeart() {
    setDraft({ ...library, tools: { ...library.tools, pencil: initialBrush, fill: initialBrush, eraser: initialBrush } });
    practice.setTool("pencil");
    practice.setRememberedTools({});
    practice.setFg(HEART_INK.pencil);
    practice.setBg(HEART_INK.fill);
  }
  return { ...(active ? practice : regular), beginHeart,
    brushLibrary: active ? lesson : library, setBrushLibrary: active ? edit : save };
}
