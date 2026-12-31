import { useCallback, useMemo, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { initialBrush } from "../core/drawing/brushPresets";
import type { BrushLibrary } from "../core/drawing/brushPresets";
import type { ActiveStamp } from "../core/drawing/stampLibrary";
import { HEART_INK } from "../core/heartPractice";
import type { Tool, ToolFamily } from "../shortcuts";

function useInk() {
  const [tool, setTool] = useState<Tool>("pencil");
  const [rememberedTools, setRememberedTools] = useState<Partial<Record<ToolFamily, Tool>>>({});
  const [fg, setFg] = useState("#26232F");
  const [bg, setBg] = useState("#F4E5C7");
  const [stamp, setStamp] = useState<ActiveStamp | null>(null);
  return { tool, setTool, fg, setFg, bg, setBg, rememberedTools, setRememberedTools, stamp, setStamp };
}

// Keep the lesson's tool, ink and brush settings off the other tabs. Explicit
// preset edits (saving, favoriting, etc.) still use the shared library.
export function usePracticeInk(active: boolean, library: BrushLibrary, save: Dispatch<SetStateAction<BrushLibrary>>) {
  const regular = useInk();
  const practice = useInk();
  const [draft, setDraft] = useState(() => ({ tools: library.tools, customDither: library.customDither }));
  const lesson = useMemo(() => ({ ...library, ...draft }), [library, draft]);
  const edit = useCallback((next: SetStateAction<BrushLibrary>) => {
    setDraft(prev => {
      const { tools, customDither } = typeof next === "function" ? next({ ...library, ...prev }) : next;
      return { tools, customDither };
    });
    // React may run the two updaters in either order. Preserve any shared
    // lists the edit left untouched, including changes queued by another tab.
    save(old => {
      const base = typeof next === "function" ? old : library;
      const updated = typeof next === "function" ? next({ ...old, ...draft }) : next;
      const saved = updated.saved === base.saved ? old.saved : updated.saved;
      const favorites = updated.favorites === base.favorites ? old.favorites : updated.favorites;
      const recent = updated.recent === base.recent ? old.recent : updated.recent;
      if (saved === old.saved && favorites === old.favorites && recent === old.recent) return old;
      return { ...old, saved, favorites, recent };
    });
  }, [draft, library, save]);
  function beginHeart() {
    setDraft({ tools: { ...library.tools, pencil: initialBrush, fill: initialBrush, eraser: initialBrush, stamp: initialBrush },
      customDither: library.customDither });
    practice.setStamp(null);
    practice.setTool("pencil");
    practice.setRememberedTools({});
    practice.setFg(HEART_INK.pencil);
    practice.setBg(HEART_INK.fill);
  }
  return { ...(active ? practice : regular), beginHeart,
    brushLibrary: active ? lesson : library, setBrushLibrary: active ? edit : save };
}
