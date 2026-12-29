import { useLayoutEffect, useState } from "react";
import type { RefObject } from "react";

/** Sample on focus entry. Space can change :focus-visible in the middle of a pan. */
export function useViewportFocus(viewport: RefObject<HTMLElement | null>, enabled = true) {
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!enabled || !element) return;
    // Dialog and palette cleanup can restore native focus during a React commit,
    // when the delegated onFocus handler does not receive the event.
    const sync = () => setKeyboardFocus(element.matches(":focus-visible"));
    element.addEventListener("focus", sync);
    if (element === document.activeElement) sync();
    return () => element.removeEventListener("focus", sync);
  }, [viewport, enabled]);
  return [keyboardFocus, setKeyboardFocus] as const;
}
