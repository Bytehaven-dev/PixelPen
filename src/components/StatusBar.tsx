import { forwardRef, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import type { Ref } from "react";
import { AlertCircle, Ellipsis, History, X } from "lucide-react";
import { formatColor, packRgba } from "../core/palette/color";
import { orderedIssues } from "../core/statusBar";
import type { FileStatus, OpenRequest, StatusIssue } from "../core/statusBar";
import type { Point, Pixels } from "../core/types";
import type { DocTab } from "../core/workspace";
import type { Locale } from "../core/settings";
import { basename, tabTitle } from "../native";
import { label } from "../ui";
import { t } from "../core/i18n";
import { DiagnosticExport } from "./DiagnosticExport";
import { usePopupPresence } from "./ui/anchoredPanel";
import "./statusBar.css";

export type ShowCursor = (point: Point | null, sample?: string) => void;

type CursorProps = { width: number; pixels: Pixels; pixelLabel?: string };

const CursorStatus = forwardRef<ShowCursor, CursorProps>(
  function CursorStatus({ width, pixels, pixelLabel }, ref) {
    // The pointer can move every frame. Keep these updates out of App and the live region.
    const [point, setPoint] = useState<(Point & { sample?: string }) | null>(null);
    useImperativeHandle(ref, () => (next, sample) => {
      setPoint(last => last?.x === next?.x && last?.y === next?.y && last?.sample === sample ? last
        : next && sample ? { ...next, sample } : next);
    }, []);
    const offset = point ? (point.y * width + point.x) * 4 : -1;
    const color = point?.sample ?? (offset >= 0 && offset + 3 < pixels.length
      ? formatColor(packRgba(pixels[offset], pixels[offset + 1], pixels[offset + 2], pixels[offset + 3])) : "");
    return <div className="status-readout mono">
      <span className="coordinates">{point ? "X " + point.x + " Y " + point.y : "X — Y —"}</span>
      <span className="status-color" aria-label={point?.sample ? label("采样色", "Sample") : pixelLabel ?? label("基础色", "Base color")}>
        <span className="status-chip" hidden={!color}><span style={{ backgroundColor: color }} /></span>
        <span className="status-rgba">{color}</span>
      </span>
    </div>;
  });

export type StatusAction = {
  title: string;
  hints?: string[];
  detail?: string;
  kind?: "transform" | "selection" | "agent" | "notice";
  blocked?: boolean;
};

type StatusProps = CursorProps & {
  active?: DocTab;
  tabs: readonly DocTab[];
  locale: Locale;
  focus: boolean;
  file: FileStatus;
  fileDetail?: string;
  action: StatusAction;
  agentDraft?: { name: string; count: number; open: () => void };
  diff?: { text: string; detail: string };
  wrap?: { text: string; detail: string };
  issues: StatusIssue[];
  busy: boolean;
  cursorRef: Ref<ShowCursor>;
  switchLanguage: () => void;
  onReview: () => void;
  onSelect: (id: string) => void;
  onRetrySync: (profileId: string) => void;
  onManage: (profileId?: string) => void;
  onRetrySave: (id: string, as: boolean, path?: string) => void;
  openActions: (request: OpenRequest) => { text: string; action: () => void }[];
  onDismiss: (issue: StatusIssue) => void;
};

const fileLabels = {
  review: ["待核对", "Review"], saving: ["保存中", "Saving"], backup: ["已暂存", "Backup"],
  dirty: ["未保存", "Unsaved"], saved: ["已保存", "Saved"], draft: ["草稿", "Draft"], ready: ["就绪", "Ready"],
} as const;

function issueName(issue: StatusIssue) {
  switch (issue.source) {
    case "open": return label("打开失败", "Open failed");
    case "sync": return label("同步失败", "Sync failed");
    case "reload": return label("重载失败", "Reload failed");
    case "save": return label("保存失败", "Save failed");
    case "filter": return label("滤镜未应用", "Filter not applied");
    case "recovery": return label("恢复副本异常", "Recovery error");
    case "recoveryCleanup": return label("恢复副本清理失败", "Recovery cleanup failed");
    case "agent": return label("草稿异常", "Draft error");
    case "settings": return label("设置未保存", "Preferences not saved");
    case "release": return label("发布页打开失败", "Could not open releases");
    default: return label("操作失败", "Error");
  }
}

function syncFeedback(issue: StatusIssue) {
  if (issue.source !== "sync") return;
  const text = issue.text;
  if (/^输出路径冲突|^Output conflict \(Duplicate\)/i.test(text)) {
    return {
      reason: label("输出重名", "Duplicate output"),
      action: label("请为冲突的预设设置不同的文件名或输出目录。", "Choose a different file name or output folder for one of the conflicting profiles."),
    };
  }
  if (/^A relative output directory requires/i.test(text)) {
    return {
      reason: label("相对路径缺少工程位置", "No project location"),
      action: label("请先保存工程，或将输出目录改为绝对路径。", "Save the project first or choose an absolute output path."),
    };
  }
  if (/^无法(?:访问|解析)输出目录|^Could not create |^An output directory is required/i.test(text)) {
    return {
      reason: label("输出目录不可用", "Output folder unavailable"),
      action: label("请在预设中选择可写的文件夹。", "Choose a writable folder in the export profile."),
    };
  }
  if (/^Output conflict \(ReadOnly\)|^Could not (stage|flush|publish|back up) /i.test(text)) {
    return {
      reason: label("无法写入文件", "Cannot write file"),
      action: label("请检查文件是否只读或正被其他程序占用。", "Check whether the file is read-only or in use."),
    };
  }
}

// Asynchronous failures can prepend a row while its neighbor's Retry or Remove button has focus.
function issueKey(issue: StatusIssue) {
  return JSON.stringify([issue.tabId, issue.source, issue.profileId, issue.open?.relocatedFrom, issue.open?.path,
    issue.save?.as, issue.save?.path, issue.source === "general" && issue.text]);
}

// The final dismissal or a successful retry removes the button that close() focused.
function retainIssueFocus(button: HTMLButtonElement | null) {
  if (!button) return;
  return () => {
    const bar = button.closest(".status");
    if (document.activeElement !== button && !(button.ariaExpanded === "true" && bar?.querySelector(".status-detail:focus-within"))) return;
    bar?.querySelector<HTMLButtonElement>(".status-action, .language-button")?.focus({ preventScroll: true });
  };
}

function IssueDetails({ props, issue, close }: { props: StatusProps; issue: StatusIssue; close: () => void }) {
  const owner = props.tabs.find(tab => tab.id === issue.tabId);
  const current = owner && owner.id === props.active?.id;
  const profile = owner?.doc.exportProfiles.find(item => item.id === issue.profileId);
  const feedback = syncFeedback(issue);
  return <section className="status-issue-details" data-severity={issue.severity}>
    <div className="status-issue-message">
      <strong>{[issueName(issue), issue.open ? basename(issue.open.path) : owner ? tabTitle(owner) : "PixelPen", issue.profileName].filter(Boolean).join(" · ")}</strong>
      {feedback && <p>{feedback.action}</p>}
      {issue.text && <p>{issue.text}</p>}
      {issue.open && <p className="status-path">{issue.open.path}</p>}
      {issue.open?.relocatedFrom && <p className="status-path">{label("原位置 · ", "Original · ")}{issue.open.relocatedFrom}</p>}
      {issue.save?.as && issue.save.path
        ? <p className="status-path">{label("另存到 · ", "Save as · ")}{issue.save.path}</p>
        : owner?.path && <p className="status-path">{owner.path}</p>}
      {issue.outputDir && <p className="status-path">{issue.outputDir}</p>}
    </div>
    <div className="status-buttons">
      {issue.open && props.openActions(issue.open).map(({ text, action }) =>
        <button key={text} onClick={() => { close(); action(); }}>{text}</button>)}
      {owner && !current && <button onClick={() => { close(); props.onSelect(owner.id); }}>{label("切换到该工程", "Go to project")}</button>}
      {current && issue.source === "sync" && <>
        {profile && <button disabled={props.busy} onClick={() => { close(); props.onRetrySync(profile.id); }}>
          {label("重试此预设", "Retry profile")}</button>}
        <button onClick={() => { close(); props.onManage(issue.profileId); }}>{label("导出预设…", "Export profiles…")}</button>
      </>}
      {current && owner.diskConflict && <button onClick={() => { close(); props.onReview(); }}>{label("核对版本", "Review versions")}</button>}
      {current && (!owner.diskConflict || issue.save?.as) && issue.source === "save" && <button disabled={props.file === "saving"}
        onClick={() => { close(); props.onRetrySave(owner.id, !!issue.save?.as, issue.save?.path); }}>
        {issue.save?.as ? label("重新另存为…", "Retry Save As…") : label("重新保存", "Retry save")}</button>}
      <button onClick={() => { close(); props.onDismiss(issue); }}>{label("已知晓", "Dismiss")}</button>
    </div>
  </section>;
}

export function StatusBar(props: StatusProps) {
  const { active, action, diff, wrap, file, fileDetail, issues, locale } = props;
  const [panel, setPanel] = useState<"action" | "issues" | "file" | null>(null);
  const { ref, displayed, closing } = usePopupPresence(panel);
  const bar = useRef<HTMLElement>(null);
  const origin = useRef<HTMLButtonElement | null>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const id = useId();
  const list = orderedIssues(issues, active?.id ?? null);
  const issue = list[0];
  const owner = issue && props.tabs.find(item => item.id === issue.tabId);
  const background = owner && owner.id !== active?.id;
  const ownerName = issue?.open ? basename(issue.open.path) : owner ? tabTitle(owner) : "PixelPen";
  // Count unresolved paths, not attempts. The existing list retains each file's retry and relocate actions.
  const openCount = issue?.open ? list.filter(item => item.open).length : 0;
  const multiple = openCount > 1;
  const summary = multiple ? label(`${openCount} 个文件未能打开`, `${openCount} files could not be opened`) : undefined;
  const issueTitle = summary ?? (issue && [ownerName, issueName(issue), issue.profileName].filter(Boolean).join(" · "));
  const fileLabel = label(fileLabels[file][0], fileLabels[file][1]);
  const detail = action.detail ?? [action.title, ...(action.hints ?? [])].join(" · ");
  const actionTitle = label("操作说明", "Action details");
  const draft = props.agentDraft;
  const viewDraft = label("查看草稿", "View draft");
  const draftTitle = draft && [viewDraft, draft.name, draft.count > 1 && `+${draft.count - 1}`].filter(Boolean).join(" · ");
  const hasAction = !!active || action.kind === "notice";
  const available = displayed === "issues" ? !!issue : displayed === "action" ? hasAction : !!active;
  const urgent = action.kind === "transform" || action.kind === "selection" || action.kind === "agent";
  const reason = issue && syncFeedback(issue)?.reason;
  const showReason = issue && !background && !urgent && action.kind !== "notice" && (issue.profileName || reason || issue.text);
  const close = () => {
    setPanel(null);
    origin.current?.focus({ preventScroll: true });
  };
  function trigger(kind: NonNullable<typeof panel>) {
    return {
      "aria-expanded": panel === kind, "aria-controls": panel === kind ? id : undefined,
      onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
        origin.current = event.currentTarget;
        setPanel(panel === kind ? null : kind);
      },
    };
  }
  useLayoutEffect(() => {
    if (panel) closeButton.current?.focus({ preventScroll: true });
  }, [panel]);
  useLayoutEffect(() => {
    const focused = document.activeElement;
    if (panel === "issues" && focused instanceof HTMLElement && bar.current?.contains(focused)
      && focused.closest(".status-issue-details")) {
      focused.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [panel, issues]);
  useLayoutEffect(() => {
    if (!panel) return;
    if (!available) {
      setPanel(null);
      return;
    }
    const outside = (event: Event) => {
      if (!bar.current?.contains(event.target as Node)) setPanel(null);
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
    };
  }, [panel, available]);

  return <footer ref={bar} className={"status" + (props.focus ? " focus-mode" : "")}
    onKeyDown={event => {
      if (panel && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
      if (event.key === "Enter") event.stopPropagation();
    }}>
    {active && <div className="status-cell status-save">
      <button type="button" className={"save-status " + file} data-tip={panel ? undefined : fileDetail}
        {...(file === "review" ? { onClick: () => { setPanel(null); props.onReview(); } } : trigger("file"))}>
        <span className="status-label">{fileLabel}</span>
      </button>
    </div>}
    <div className={"status-cell status-main status-hint" + (issue ? " field-error" : "")}
      role="status" aria-live={action.kind === "agent" && !issue ? "off" : "polite"}
      data-mode={action.kind} data-issues={issue ? "true" : undefined} data-diff={diff ? "true" : undefined}>
      {issue && <button type="button" ref={retainIssueFocus} className="status-problem" {...trigger("issues")}
        aria-label={issueTitle} data-tip={panel ? undefined : issueTitle}>
        <span className="status-error-badge" data-severity={issue.severity}>
          <AlertCircle size={14} aria-hidden />
          {!multiple && (background || !owner) && <span className="status-owner">{ownerName}</span>}
          <span className="status-error-label">{summary ?? issueName(issue)}</span>
          {list.length > (openCount || 1) && <span>+{list.length - (openCount || 1)}</span>}
        </span>
        {showReason && <span className="status-context">{multiple ? label("点此逐项重试或重新定位", "Click to retry or locate files") : showReason}
          {issue.profileName && reason && <span className="status-wide">　{reason}</span>}</span>}
      </button>}
      {hasAction ? <button type="button" className="status-action" {...trigger("action")}
        aria-label={[actionTitle, wrap?.text, detail].filter(Boolean).join(" · ")} data-tip={panel ? undefined : detail}>
        {wrap && <span className="status-wrap">{wrap.text}</span>}
        {diff && <span className="status-diff">{diff.text}</span>}
        <span className="status-operation" data-blocked={action.blocked || undefined}>
          {action.title && <strong>{action.title}</strong>}
          {action.hints?.map((hint, index) => <span className={index === 0 ? "status-primary" : index === 1 ? "status-mid" : "status-wide"}
            key={index}>{hint}</span>)}
        </span>
        <Ellipsis size={16} className="status-expand" aria-hidden />
      </button> : !issue && <span className="status-welcome status-label">{fileLabel}</span>}
      {draft && <button type="button" className="status-agent-draft" aria-haspopup="dialog"
        aria-label={draftTitle} data-tip={panel ? undefined : draftTitle}
        onClick={() => { setPanel(null); draft.open(); }}>
        <History size={14} aria-hidden />
        <span>{viewDraft}</span>
        <span className="status-owner">{draft.name}</span>
        {draft.count > 1 && <span>+{draft.count - 1}</span>}
      </button>}
    </div>
    <div className="status-cell status-meta">
      {active && <CursorStatus ref={props.cursorRef} width={props.width} pixels={props.pixels} pixelLabel={props.pixelLabel} />}
      <button type="button" className="language-button" aria-label={t("settings.language")} data-tip={t("settings.language")}
        onClick={() => { setPanel(null); props.switchLanguage(); }}>
        {locale === "zh-CN" ? "简体中文 / EN" : "EN / 简体中文"}
      </button>
    </div>
    {displayed && available && <div ref={ref} id={id} className="status-detail" role="dialog" data-shortcuts-local
      inert={closing} aria-hidden={closing || undefined} aria-labelledby={id + "-title"}>
      <header>
        <h2 id={id + "-title"}>{displayed === "issues" ? label("错误详情", "Error details") : displayed === "file" ? fileLabel : actionTitle}</h2>
        <button className="status-close" ref={closeButton} aria-label={t("common.close")} onClick={close}><X size={15} /></button>
      </header>
      <div className="status-detail-body">
        {displayed === "issues" ? <>
          {list.map(item => <IssueDetails key={issueKey(item)} props={props} issue={item} close={close} />)}
          <DiagnosticExport />
        </>
          : displayed === "file" ? <>{active && !active.path && <strong>{tabTitle(active)}</strong>}
            {fileDetail && fileDetail !== active?.path && (file !== "dirty" || active?.recovery?.sourcePath) && <p>{fileDetail}</p>}
            {active?.path && <p className="status-path">{active.path}</p>}</>
          : <><p>{detail}</p>{wrap && <p>{wrap.detail}</p>}{diff && <p>{diff.detail}</p>}</>}
      </div>
    </div>}
  </footer>;
}
