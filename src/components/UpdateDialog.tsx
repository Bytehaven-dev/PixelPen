import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Download, ExternalLink, RefreshCw, X } from "lucide-react";
import changelogMarkdown from "../../CHANGELOG.md?raw";
import type { InstallInfo } from "../core/bridge";
import { t } from "../core/i18n";
import type { Locale } from "../core/settings";
import {
  extractChangelogNotes,
  formatBytes,
  parseChangelogBlocks,
  parseChangelogEntries,
  parseInlineSpans,
  releaseTagUrl,
} from "../core/updater";
import type { ChangelogBlock, UpdateDialogState } from "../core/updater";
import "./panels.css";

const LOCAL_CHANGELOG = parseChangelogEntries(changelogMarkdown);

type ChangelogItem = {
  key: string;
  version: string;
  title?: string;
  body: string;
  date?: string;
  badge?: "new" | "current";
  isRemote: boolean;
};

function normalizeVersion(version: string): string {
  return version.trim().replace(/^v/i, "");
}

export type UpdateDialogProps = {
  locale: Locale;
  installInfo: InstallInfo | null;
  state: UpdateDialogState;
  onCheck: () => void;
  onInstall: () => void;
  onOpenRelease: (url?: string) => void;
  onClose: () => void;
};

function installKindLabel(kind: InstallInfo["installKind"], english: boolean): string {
  if (kind === "nsis") return english ? "Installer" : "安装版";
  if (kind === "appBundle") return english ? "macOS App" : "macOS 应用";
  if (kind === "portable") return english ? "Portable" : "便携版";
  return english ? "Dev build" : "开发构建";
}

function formatDate(raw: string | undefined, english: boolean): string | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  return parsed.toLocaleDateString(english ? "en-US" : "zh-CN", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function InlineMarkdown({ text }: { text: string }) {
  return <>{parseInlineSpans(text).map((span, index) => {
    if (span.kind === "strong") return <strong key={index}>{span.text}</strong>;
    if (span.kind === "code") return <code key={index}>{span.text}</code>;
    return <span key={index}>{span.text}</span>;
  })}</>;
}

function ChangelogNotes({ body, emptyLabel }: { body?: string; emptyLabel: string }) {
  const extracted = extractChangelogNotes(body);
  const blocks = extracted ? parseChangelogBlocks(extracted) : [];
  if (!blocks.length) {
    return <div className="pp-update-notes"><p className="pp-update-notes-empty">{emptyLabel}</p></div>;
  }

  const groups: Array<{ kind: "list"; items: string[] } | Exclude<ChangelogBlock, { kind: "bullet" }>> = [];
  for (const block of blocks) {
    if (block.kind === "bullet") {
      const last = groups.at(-1);
      if (last?.kind === "list") last.items.push(block.text);
      else groups.push({ kind: "list", items: [block.text] });
    } else {
      groups.push(block);
    }
  }

  return <div className="pp-update-notes">
    {groups.map((group, index) => {
      if (group.kind === "list") {
        return <ul key={index} className="pp-update-list">
          {group.items.map((item, itemIndex) => <li key={itemIndex}><InlineMarkdown text={item} /></li>)}
        </ul>;
      }
      if (group.kind === "heading") {
        return <h4 key={index} className="pp-update-subheading"><InlineMarkdown text={group.text} /></h4>;
      }
      return <p key={index} className="pp-update-paragraph"><InlineMarkdown text={group.text} /></p>;
    })}
  </div>;
}

export function UpdateDialog({
  locale,
  installInfo,
  state,
  onCheck,
  onInstall,
  onOpenRelease,
  onClose,
}: UpdateDialogProps) {
  const english = locale === "en-US";
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const locked = state.kind === "downloading" || state.kind === "installing";
  const [selection, setSelection] = useState<{ scope: string; key: string } | null>(null);

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  const fallbackVersion = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "0.0.0";
  const currentVersion = installInfo?.currentVersion ?? (state.kind === "available" ? state.currentVersion : fallbackVersion);
  const currentNorm = normalizeVersion(currentVersion);
  const releaseUrl = state.kind === "available"
    ? releaseTagUrl(state.version, installInfo?.releasesUrl)
    : installInfo?.releasesUrl;

  const availableVersion = state.kind === "available" ? state.version : undefined;
  const availableDate = state.kind === "available" ? state.date : undefined;
  const availableBody = state.kind === "available" ? state.body : undefined;
  const scope = availableVersion ? `available:${availableVersion}` : "local";

  const changelogItems = useMemo<ChangelogItem[]>(() => {
    const items: ChangelogItem[] = [];
    const availableNorm = availableVersion ? normalizeVersion(availableVersion) : null;
    if (availableNorm) {
      items.push({
        key: `remote:${availableNorm}`,
        version: availableNorm,
        body: availableBody ?? "",
        date: availableDate,
        badge: "new",
        isRemote: true,
      });
    }
    for (const entry of LOCAL_CHANGELOG) {
      const norm = normalizeVersion(entry.version);
      if (availableNorm && norm === availableNorm) continue;
      items.push({
        key: `local:${norm}`,
        version: norm,
        title: entry.title,
        body: entry.body,
        badge: norm === currentNorm ? "current" : undefined,
        isRemote: false,
      });
    }
    return items;
  }, [availableVersion, availableBody, availableDate, currentNorm]);

  const defaultKey = availableVersion
    ? changelogItems[0]?.key
    : (changelogItems.find((item) => item.badge === "current")?.key ?? changelogItems[0]?.key);
  const activeKey = selection?.scope === scope && changelogItems.some((item) => item.key === selection.key)
    ? selection.key
    : defaultKey;
  const selectedItem = changelogItems.find((item) => item.key === activeKey) ?? null;

  return <dialog ref={dialog} className="dialog pp-dialog pp-update-dialog" aria-labelledby={id + "-title"}
    onCancel={(event) => {
      event.preventDefault();
      if (!locked) onClose();
    }}>
    <div className="pp-panel-head">
      <h2 id={id + "-title"}><RefreshCw size={16} aria-hidden="true" />{t("update.title")}</h2>
      <button type="button" className="pp-icon" aria-label={t("common.close")} title={t("common.close")}
        disabled={locked} onClick={onClose}>
        <X aria-hidden="true" />
      </button>
    </div>

    <div className="pp-update-layout">
      <div className="pp-update-main">
        <div className="pp-update-meta">
          <span>{t("update.currentVersion")} · <strong>v{currentVersion}</strong></span>
          {installInfo && <span className="pp-update-badge">{installKindLabel(installInfo.installKind, english)}</span>}
        </div>

        <div className="pp-update-body">
          {state.kind === "checking" && <p className="pp-update-status" role="status">{t("update.checking")}</p>}

          {state.kind === "upToDate" && <p className="pp-update-status" role="status">{t("update.upToDate")}</p>}

          {state.kind === "available" && <>
            <div className="pp-update-version-row">
              <strong>{t("update.available")} · v{state.currentVersion} → v{state.version}</strong>
              {formatDate(state.date, english) && <span className="pp-muted">{formatDate(state.date, english)}</span>}
            </div>
            {installInfo && !installInfo.canSelfUpdate && <p className="pp-update-callout">
              {installInfo.installKind === "portable" ? t("update.portableNotice") : t("update.devNotice")}
            </p>}
          </>}

          {state.kind === "downloading" && <div className="pp-update-progress" role="status">
            <div className="pp-update-version-row">
              <span>{t("update.downloading")} (v{state.version})</span>
              <span className="mono">
                {formatBytes(state.progress.downloaded)}
                {state.progress.total ? ` / ${formatBytes(state.progress.total)}` : ""}
                {state.progress.percent !== null ? ` · ${state.progress.percent}%` : ""}
              </span>
            </div>
            <progress className="pp-progress-bar" max={100} value={state.progress.percent ?? undefined} />
          </div>}

          {state.kind === "installing" && <div className="pp-update-progress" role="status">
            <span>{t("update.installing")} (v{state.version})</span>
            <progress className="pp-progress-bar" />
          </div>}

          {state.kind === "error" && <p className="pp-error pp-update-error" role="alert">{state.message}</p>}
        </div>

        {changelogItems.length > 0 && <div className="pp-update-versions">
          <div className="pp-update-section-label">{t("update.versions")}</div>
          <div className="pp-update-version-list" aria-label={t("update.versions")}>
            {changelogItems.map((item) => {
              const active = item.key === selectedItem?.key;
              return <button key={item.key} type="button"
                className={`pp-update-version-item${active ? " is-active" : ""}`}
                aria-pressed={active}
                onClick={() => setSelection({ scope, key: item.key })}>
                <span className="mono">v{item.version}</span>
                {item.badge === "new" && <span className="pp-update-badge is-new">{t("update.newBadge")}</span>}
                {item.badge === "current" && <span className="pp-update-badge is-current">{t("update.currentBadge")}</span>}
              </button>;
            })}
          </div>
        </div>}
      </div>

      <section className="pp-update-changelog" aria-label={t("update.changelog")}>
        <div className="pp-update-changelog-head">
          <div className="pp-update-changelog-title">
            {selectedItem ? <>
              <strong className="mono">v{selectedItem.version}</strong>
              {selectedItem.title && <span className="pp-muted">· {selectedItem.title}</span>}
              <span className="pp-muted">{t("update.changelog")}</span>
            </> : <strong>{t("update.changelog")}</strong>}
          </div>
          {selectedItem?.badge === "new" && <span className="pp-update-badge is-new">{t("update.newBadge")}</span>}
          {selectedItem?.badge === "current" && <span className="pp-update-badge is-current">{t("update.currentBadge")}</span>}
          {selectedItem?.date && formatDate(selectedItem.date, english) && (
            <span className="pp-muted pp-update-changelog-date">{formatDate(selectedItem.date, english)}</span>
          )}
        </div>
        <ChangelogNotes
          body={selectedItem?.body}
          emptyLabel={selectedItem?.isRemote ? t("update.noNotes") : t("update.noLocalNotes")}
        />
      </section>
    </div>

    <div className="pp-dialog-actions">
      <button type="button" className="pp-button" disabled={locked} onClick={() => onOpenRelease(releaseUrl)}>
        <ExternalLink size={13} aria-hidden="true" /> {t("update.openRelease")}
      </button>

      {(state.kind === "upToDate" || state.kind === "error") && <button type="button" className="pp-button" onClick={onCheck}>
        <RefreshCw size={13} aria-hidden="true" /> {state.kind === "error" ? t("update.retry") : t("update.check")}
      </button>}

      <button type="button" className="pp-button" disabled={locked} onClick={onClose}>
        {state.kind === "available" ? t("update.later") : t("common.close")}
      </button>

      {state.kind === "available" && installInfo?.canSelfUpdate && <button type="button" className="primary" onClick={onInstall}>
        <Download size={13} aria-hidden="true" /> {t("update.installNow")}
      </button>}
    </div>
  </dialog>;
}

export default UpdateDialog;
