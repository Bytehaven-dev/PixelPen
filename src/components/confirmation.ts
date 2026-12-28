import { useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent, PointerEvent } from "react";

// A second click can land on a different button or even the next project's dialog.
function ignoreExtraClick(event: MouseEvent) {
  if (event.detail <= 1) return;
  event.preventDefault();
  event.stopPropagation();
}

export const confirmationEvents = {
  onMouseDownCapture: ignoreExtraClick,
  onClickCapture: ignoreExtraClick,
  onKeyDownCapture(event: KeyboardEvent) {
    if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
  },
};

// A new action can appear under the pointer. Some devices report two taps as
// independent clicks, so event.detail alone cannot guard the second action.
export function useConfirmationGuard(active: boolean) {
  const [waiting, setWaiting] = useState(active);
  useLayoutEffect(() => {
    if (!active) return;
    setWaiting(true);
    const timer = window.setTimeout(() => setWaiting(false), 400);
    return () => window.clearTimeout(timer);
  }, [active]);
  const guarded = active && waiting;
  return {
    guarded,
    onPointerDownCapture(event: PointerEvent) { if (guarded) event.preventDefault(); },
    onCancelKeyDown(event: KeyboardEvent) { if (event.key === "Tab") setWaiting(false); },
  };
}

/** Inline confirmations replace their trigger. Return focus when it remounts. */
export function useConfirmFocus(confirming: boolean) {
  const trigger = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const previous = useRef(false);
  useLayoutEffect(() => {
    if (confirming) cancel.current?.focus();
    else if (previous.current && trigger.current) {
      // Editing export options also invalidates a review. Keep focus on the edited field.
      const button = trigger.current;
      const active = document.activeElement;
      if (!button.form?.contains(active) || button.parentElement?.contains(active)) button.focus();
    }
    previous.current = confirming;
  }, [confirming]);
  return { trigger, cancel };
}
