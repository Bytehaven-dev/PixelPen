import { Sparkles, X } from "lucide-react";
import type { Locale } from "../core/settings";

export type UpdateToastProps = {
  version: string;
  currentVersion: string;
  locale: Locale;
  onView: () => void;
  onDismiss: () => void;
};

function retainUpdateFocus(toast: HTMLElement | null) {
  if (!toast) return;
  return () => {
    if (!toast.contains(document.activeElement)) return;
    const version = document.querySelector<HTMLButtonElement>(".titlebar-version-pill.has-update");
    // The compact title bar hides the version. Tab reaches the toast from the language button.
    const target = version?.getClientRects().length ? version : document.querySelector<HTMLButtonElement>(".language-button");
    target?.focus({ preventScroll: true });
  };
}

export function UpdateToast({ version, currentVersion, locale, onView, onDismiss }: UpdateToastProps) {
  const english = locale === "en-US";
  return (
    <aside
      ref={retainUpdateFocus}
      data-shortcuts-local
      className="pp-update-toast"
      role="status"
      aria-live="polite"
      aria-label={english ? `Update v${version} available` : `发现新版本 v${version}`}
    >
      <div className="pp-update-toast-head">
        <span className="pp-update-toast-icon" aria-hidden="true">
          <Sparkles size={15} />
        </span>
        <div className="pp-update-toast-copy">
          <strong>{english ? `PixelPen v${version} available` : `发现新版本 v${version}`}</strong>
          <span className="mono">{english ? `Current v${currentVersion}` : `当前 v${currentVersion}`}</span>
        </div>
        <button
          type="button"
          className="icon-button pp-update-toast-close"
          aria-label={english ? "Dismiss" : "关闭提示"}
          data-tip={english ? "Dismiss" : "关闭提示"}
          onClick={onDismiss}
        >
          <X aria-hidden="true" />
        </button>
      </div>
      <div className="pp-update-toast-actions">
        <button type="button" className="primary pp-update-toast-view" onClick={onView}>
          {english ? "View update" : "查看更新"}
        </button>
      </div>
    </aside>
  );
}

export default UpdateToast;
