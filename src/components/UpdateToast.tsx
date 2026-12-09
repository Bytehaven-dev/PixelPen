import { Sparkles, X } from "lucide-react";
import type { Locale } from "../core/settings";

export type UpdateToastProps = {
  version: string;
  currentVersion: string;
  locale: Locale;
  onView: () => void;
  onDismiss: () => void;
};

export function UpdateToast({ version, currentVersion, locale, onView, onDismiss }: UpdateToastProps) {
  const english = locale === "en-US";
  return (
    <aside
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
          <span className="mono">
            {english ? `Current v${currentVersion} · Ready to view` : `当前 v${currentVersion} · 可查看更新内容`}
          </span>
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
        <button type="button" className="pp-update-toast-later" onClick={onDismiss}>
          {english ? "Later" : "稍后再说"}
        </button>
        <button type="button" className="primary pp-update-toast-view" onClick={onView}>
          {english ? "View update" : "查看更新"}
        </button>
      </div>
    </aside>
  );
}

export default UpdateToast;
