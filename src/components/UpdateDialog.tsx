import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Download, RefreshCw } from "lucide-react";
import { Dialog } from "../ui";
import { ReleaseButton } from "./ReleaseButton";
import type { ReleaseOpener } from "./ReleaseButton";
import type { InstallInfo } from "../core/bridge";
import { recordDiagnostic } from "../core/diagnostics";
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
import type { ChangelogBlock, ChangelogEntry, UpdateDialogState } from "../core/updater";
import "./panels.css";

let cachedLocalChangelog: ChangelogEntry[] | null = null;
async function loadLocalChangelog(): Promise<ChangelogEntry[]> {
  if (cachedLocalChangelog) return cachedLocalChangelog;
  const raw = (await import("../../CHANGELOG.md?raw")).default;
  cachedLocalChangelog = parseChangelogEntries(raw);
  return cachedLocalChangelog;
}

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
  onOpenRelease: ReleaseOpener;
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
  const locked = state.kind === "downloading" || state.kind === "installing";
  const status = useRef<HTMLDivElement>(null);
  const checkButton = useRef<HTMLButtonElement>(null);
  const checkResult = state.kind === "upToDate" || state.kind === "error" ? state : null;
  // Installing removes the focused button. Move focus once, not on every progress update.
  useLayoutEffect(() => {
    if (locked) status.current?.focus({ preventScroll: true });
    else if (checkResult && document.activeElement === status.current) checkButton.current?.focus({ preventScroll: true });
  }, [locked, checkResult]);
  const [selection, setSelection] = useState<{ scope: string; key: string } | null>(null);
  const [localChangelog, setLocalChangelog] = useState<ChangelogEntry[] | "loading" | "failed">(
    () => cachedLocalChangelog ?? "loading",
  );
  useEffect(() => {
    if (localChangelog !== "loading") return;
    let alive = true;
    void loadLocalChangelog().then(entries => {
      if (alive) setLocalChangelog(entries);
    }).catch(error => {
      recordDiagnostic("update.localChangelog", error, null);
      if (alive) setLocalChangelog("failed");
    });
    return () => { alive = false; };
  }, [localChangelog]);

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
    if (!Array.isArray(localChangelog)) return items;
    for (const entry of localChangelog) {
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
  }, [availableVersion, availableBody, availableDate, currentNorm, localChangelog]);

  const defaultKey = availableVersion
    ? changelogItems[0]?.key
    : (changelogItems.find((item) => item.badge === "current")?.key ?? changelogItems[0]?.key);
  const activeKey = selection?.scope === scope && changelogItems.some((item) => item.key === selection.key)
    ? selection.key
    : defaultKey;
  const selectedItem = changelogItems.find((item) => item.key === activeKey) ?? null;

  return <Dialog title={t("update.title")} icon={RefreshCw} className="pp-dialog pp-update-dialog"
    heading={!locked} closeDisabled={locked} close={onClose}>
    {locked && <div className="dialog-head"><h2><RefreshCw size={16} aria-hidden />{t("update.title")}</h2></div>}

    <div className="pp-update-layout">
      <div className="pp-update-main">
        <div className="pp-update-meta">
          <span>{t("update.currentVersion")} <strong>v{currentVersion}</strong></span>
          {installInfo && <span className="pp-update-badge">{installKindLabel(installInfo.installKind, english)}</span>}
        </div>

        <div className="pp-update-body" ref={status} tabIndex={-1}>
          {state.kind === "checking" && <p className="pp-update-status" role="status">{t("update.checking")}</p>}

          {state.kind === "upToDate" && <p className="pp-update-status" role="status">{t("update.upToDate")}</p>}

          {state.kind === "available" && <>
            <strong className="pp-update-version-row">{t("update.available")} · v{state.version}</strong>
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

          {localChangelog === "loading" && !selectedItem && <p className="pp-update-status" role="status">
            {english ? "Loading local changelog…" : "正在加载本地更新日志…"}
          </p>}
          {localChangelog === "failed" && <div className="pp-update-callout">
            <span role="alert">{english ? "Could not load the local changelog." : "无法加载本地更新日志。"}</span>{" "}
            <button type="button" className="pp-button" onClick={() => setLocalChangelog("loading")}>
              {english ? "Retry changelog" : "重新加载日志"}
            </button>
          </div>}
        </div>

        {changelogItems.length > 0 && <div className="pp-update-versions">
          <div className="pp-update-section-label">{t("update.versions")}</div>
          <div className="pp-update-version-list" role="group" aria-label={t("update.versions")}>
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

      {(selectedItem || Array.isArray(localChangelog)) && <section className="pp-update-changelog" aria-label={t("update.changelog")}>
        <div className="pp-update-changelog-head">
          <strong>{t("update.changelog")}</strong>
          {selectedItem && <span className="mono">v{selectedItem.version}</span>}
          {selectedItem?.title && <span>· {selectedItem.title}</span>}
          {selectedItem?.date && <span className="pp-update-changelog-date">{formatDate(selectedItem.date, english)}</span>}
        </div>
        <ChangelogNotes
          key={selectedItem?.key}
          body={selectedItem?.body}
          emptyLabel={selectedItem?.isRemote ? t("update.noNotes") : t("update.noLocalNotes")}
        />
      </section>}
    </div>

    <div className="pp-dialog-actions">
      <ReleaseButton key={releaseUrl} className="pp-button" disabled={locked} open={onOpenRelease}
        url={releaseUrl} text={t("update.openRelease")} />

      {checkResult && <button type="button" className="pp-button" ref={checkButton}
        onClick={() => {
          status.current?.focus({ preventScroll: true });
          onCheck();
        }}>
        <RefreshCw size={13} aria-hidden="true" /> {checkResult.kind === "error" ? t("update.retry") : t("update.check")}
      </button>}

      <button type="button" className="pp-button" disabled={locked} onClick={onClose}>
        {state.kind === "available" ? t("update.later") : t("common.close")}
      </button>

      {state.kind === "available" && installInfo?.canSelfUpdate && <button type="button" className="primary" onClick={onInstall}>
        <Download size={13} aria-hidden="true" /> {t("update.installNow")}
      </button>}
    </div>
  </Dialog>;
}

export default UpdateDialog;
