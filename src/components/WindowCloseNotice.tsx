import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle } from "lucide-react";
import { label } from "../ui";

// showModal makes the custom window controls inert. A click on the visible
// window X lands on the top dialog's backdrop or its padding at small sizes.
// Never intercept controls inside the dialog, including its own close button.
export function hitsWindowClose(event: MouseEvent) {
  const target = event.target;
  if (!(target instanceof Element) || event.button !== 0
    || !target.matches("dialog[open], .pp-tour-scrim, .pp-tour-spotlight")) return false;
  const rect = document.querySelector(".win-close")?.getBoundingClientRect();
  return !!rect && event.clientX >= rect.left && event.clientX < rect.right
    && event.clientY >= rect.top && event.clientY < rect.bottom;
}

export function useWindowCloseNotice() {
  const [notice, setNotice] = useState<{ dialog: HTMLDialogElement | null; text: string }>();
  const alert = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!notice) return;
    const { dialog } = notice;
    if (alert.current?.isConnected) alert.current.showPopover?.();
    // A neutral focus target never selects a destructive answer. Preserve
    // ongoing text edits when the field still has focus in this dialog.
    if (dialog?.open && !(dialog.contains(document.activeElement)
      && document.activeElement?.matches("input, textarea, [contenteditable=true]"))) {
      dialog.focus({ preventScroll: true });
    }
    const dismiss = () => setNotice(undefined);
    const timer = window.setTimeout(dismiss, 4500);
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("keydown", dismiss, true);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("keydown", dismiss, true);
    };
  }, [notice]);

  function blockedByDialog(pending: boolean, native: boolean, macro: boolean) {
    // Focus identifies the top layer even when dialogs mount out of DOM order.
    // After focus loss, hit-test the active backdrop instead.
    const dialog = document.activeElement?.closest<HTMLDialogElement>("dialog[open]")
      ?? document.elementFromPoint(0, 0)?.closest<HTMLDialogElement>("dialog[open]")
      ?? document.querySelector<HTMLDialogElement>("dialog[open]");
    // Let the macro editor request a stop or ask about unsaved edits. A second
    // close request must leave its unanswered prompt in place.
    const macroHandlesClose = macro && dialog?.classList.contains("pp-macro") && !dialog.querySelector("[role=alertdialog]");
    if (!pending && !native && (!dialog || macroHandlesClose)) return false;
    const text = native ? label("请先处理系统对话框，再退出 PixelPen。", "Finish the system dialog before quitting PixelPen.")
      : dialog?.matches(".restore-session") && dialog.querySelector(".restore-actions [role=status]")
        ? label("如需保留待恢复的工程，请选择「稍后」，再退出 PixelPen。", "Choose Later to keep pending projects, then quit PixelPen.")
        : label("请先处理当前对话框，再退出 PixelPen。", "Finish or close this dialog before quitting PixelPen.");
    setNotice({ dialog, text });
    return true;
  }
  const quitNotice = notice && createPortal(
    <div ref={alert} className="pp-quit-notice" popover="manual" role="alert">
      <AlertTriangle size={16} aria-hidden />{notice.text}
    </div>, notice.dialog ?? document.body);
  return { blockedByDialog, quitNotice };
}
