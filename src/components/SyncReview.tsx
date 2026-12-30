import { useMemo, useState } from "react";
import { AlertTriangle, ArrowLeft, CheckCircle2, FileOutput, RefreshCw, Upload } from "lucide-react";
import type { BatchSyncReport, SyncChoice, WorkspaceAsset, WorkspaceProfile } from "../core/bridge";
import { localizeSyncConflicts } from "../core/errorMessages";
import { failedSyncScope, planSync, profileKey, summarizeSync, type RetryScope } from "../core/projectAssets";
import { ToggleChip } from "./ui/Controls";

type Props = {
  assets: readonly WorkspaceAsset[];
  paths: Set<string>;
  dirty: ReadonlySet<string>;
  english: boolean;
  busy: boolean;
  onBack: () => void;
  onSync: (choices: SyncChoice[], changedOnly: boolean) => Promise<BatchSyncReport | undefined>;
};

function countLabel(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function outputSeparator(folder: string, file: string | null) {
  if (!folder || !file) return " · ";
  if (/[\\/]$/.test(folder)) return "";
  return folder.includes("\\") ? "\\" : "/";
}

export function SyncReview({ assets, paths, dirty, english, busy, onBack, onSync }: Props) {
  const t = (zh: string, en: string) => english ? en : zh;
  const targets: Record<WorkspaceProfile["target"], string> = {
    "png-sheet": t("PNG 图集", "PNG sprite sheet"), "png-sequence": t("PNG 序列", "PNG sequence"),
    gif: t("GIF 动画", "GIF animation"), apng: t("APNG 动画", "APNG animation"), webp: t("WebP 动画", "WebP animation"),
    "aseprite-json": "Aseprite JSON",
    "unity-2d": "Unity 2D", "unreal-paper2d": "Unreal Paper2D", "godot-spriteframes": "Godot SpriteFrames",
    "godot-tileset": "Godot TileSet", "godot-tilemap": "Godot TileMapLayer",
    "tiled-tsx": "Tiled TSX", "tiled-tmx": "Tiled TMX", "ldtk-json": "LDtk JSON",
  };
  const [changedOnly, setChangedOnly] = useState(true);
  const [manual, setManual] = useState(false);
  const [excluded, setExcluded] = useState(new Set<string>());
  const [report, setReport] = useState<BatchSyncReport & { retry: RetryScope }>();
  const [retry, setRetry] = useState<RetryScope>();
  const selected = retry ?? paths;
  const projects = useMemo(() => assets.filter((a) => selected.has(a.path)), [assets, selected]);
  const plan = useMemo(() => planSync(projects, dirty, changedOnly, manual, excluded, retry), [projects, dirty, changedOnly, manual, excluded, retry]);
  const results = report && summarizeSync(report);
  const relative = new Map(projects.map((a) => [a.path, a.relativePath]));
  const skipped = selected.size - projects.length;
  const exclusions = [
    plan.manual && t(`已排除 ${plan.manual} 个手动预设`, `${countLabel(plan.manual, "manual profile")} excluded`),
    plan.fresh && t(`${plan.fresh} 个预设已是最新`, `${plan.fresh} up to date`),
    plan.unsaved && t(`跳过 ${plan.unsaved} 个未保存工程`, `${countLabel(plan.unsaved, "unsaved project")} skipped`),
    skipped && t(`${skipped} 个工程已移出目录`, `${skipped} no longer in folder`),
  ].filter(Boolean).join(" · ");
  const submit = async () => {
    if (busy || plan.invalid || plan.duplicate || !plan.choices.length) return;
    const submitted = [...plan.choices, ...plan.checks];
    const result = await onSync(submitted, changedOnly);
    if (result) {
      // A successful project from an earlier attempt still reserves its
      // outputs, but is not a skipped job in the new attempt's summary.
      const guards = new Set(plan.checks.map(choice => choice.path));
      const entries = result.entries.filter(entry =>
        entry.status !== "skipped" || entry.files.length > 0 || !guards.has(entry.path));
      setReport({ entries, retry: failedSyncScope(result, submitted) });
    }
  };
  return <>
    <div className="asset-review-heading">
      <button type="button" className="pp-icon" disabled={busy} onClick={onBack} aria-label={t("返回资产列表", "Back to assets")}>
        <ArrowLeft size={15} />
      </button>
      <strong>{report ? t("同步结果", "Sync results") : retry ? t("重试失败工程", "Retry failed projects") : t("同步预览", "Review sync")}</strong>
    </div>
    {report && results ? <>
      <div role="status" className="asset-summary">
        <strong>{t(`成功 ${results.synced} · 跳过 ${results.skipped} · 失败 ${results.failed.size}`,
          `${results.synced} synced · ${results.skipped} skipped · ${results.failed.size} failed`)}</strong>
        <span>{t(`已写入 ${results.files} 个文件`, `${countLabel(results.files, "file")} written`)}</span>
      </div>
      <ul className="pp-hub-list asset-report">
        {report.entries.map((entry) => <li key={entry.path}>
          <div className="asset-report-title" data-state={entry.status}>
            {entry.status === "failed" ? <AlertTriangle size={14} /> : entry.status === "synced" ? <CheckCircle2 size={14} /> : <FileOutput size={14} />}
            <strong>{relative.get(entry.path) ?? entry.path}</strong>
            <span>{entry.status === "failed" ? t("失败", "Failed") : entry.status === "synced" ? t("成功", "Synced") : t("跳过", "Skipped")}</span>
          </div>
          {entry.error && <p className="field-error">{localizeSyncConflicts(entry.error)}</p>}
          {!!entry.files.length && <details>
            <summary>{t(`输出文件 · ${entry.files.length}`, `Output files · ${entry.files.length}`)}</summary>
            {entry.files.map((file, i) => <p key={i}>{file}</p>)}
          </details>}
        </li>)}
      </ul>
      <div className="asset-footer">
        <button type="button" className="pp-button" onClick={onBack}>{t("完成", "Done")}</button>
        {!!report.retry.size && <button type="button" className="primary" onClick={() => {
          setRetry(report.retry); setReport(undefined);
        }}><RefreshCw size={12} />{t("仅重试失败项", "Retry failed")}</button>}
      </div>
    </> : <>
      <div className="asset-scope">
        <ToggleChip label={t("只同步变更", "Changed only")} checked={changedOnly} disabled={busy} onChange={setChangedOnly} />
        <ToggleChip label={t("包含手动预设", "Include manual")} checked={manual} disabled={busy} onChange={setManual} />
      </div>
      <div className="asset-summary">
        <strong>{t(`${plan.choices.length} 个工程 · ${plan.count} 个预设 · 预计 ${plan.files} 个文件`,
          `${countLabel(plan.choices.length, "project")} · ${countLabel(plan.count, "profile")} · ~${countLabel(plan.files, "file")}`)}</strong>
        <span>{t("按已保存的工程同步，将覆盖同名输出文件。", "Sync uses saved projects and overwrites matching files.")}</span>
        {plan.invalid && <span className="field-error" role="alert">{plan.invalid === "profile"
          ? t("预设 ID 缺失或重复，请修正后重选。", "Fix missing or duplicate profile IDs and review again.")
          : t("同步范围已变，请返回列表重新预览。", "Selection changed. Go back and review again.")}</span>}
        {plan.duplicate && <span className="field-error" role="alert">{retry
          ? t("与原输出冲突，请取消勾选冲突项或返回重选。", "Conflict with original outputs. Deselect the profile or review again.")
          : t("多个预设写入同一文件，请取消勾选冲突项。", "Deselect profiles that write to the same file.")} {plan.duplicate}</span>}
        {retry && <span>{t("仍检查原范围内其他预设的输出冲突。", "Other outputs in the original selection stay protected.")}</span>}
        {exclusions && <span>{exclusions}</span>}
      </div>
      <ul className="pp-hub-list asset-report" aria-label={t("待同步工程", "Projects to sync")}>
        {plan.jobs.map(({ asset, profiles }) => <li key={asset.path}>
          <strong>{asset.relativePath}</strong>
          {profiles.map((p) => <div key={p.id} className="asset-profile">
            <label>
              <input type="checkbox" checked={!excluded.has(profileKey(asset.path, p.id))} disabled={busy}
                aria-label={asset.relativePath + " · " + p.name} onChange={() => setExcluded((old) => {
                  const next = new Set(old), key = profileKey(asset.path, p.id);
                  if (next.has(key)) next.delete(key); else next.add(key);
                  return next;
                })} />
              <span>{p.name}{p.name !== targets[p.target] && ` · ${targets[p.target]}`} · {p.autoSyncOnSave ? t("自动", "Auto") : t("手动", "Manual")}
                {changedOnly && p.fresh && t(" · 已是最新", " · Up to date")}
                {plan.conflicts.has(profileKey(asset.path, p.id)) && <strong className="field-error">{t(" · 路径冲突", " · Path conflict")}</strong>}
              </span>
            </label>
            <p>{p.outputDir || t("未设置输出目录", "No output folder")}
              {outputSeparator(p.outputDir, p.firstFile)}
              {p.firstFile ?? t("请检查预设配置", "Check this profile")}{p.fileCount > 1 ? ` +${p.fileCount - 1}` : ""}</p>
          </div>)}
        </li>)}
        {!plan.jobs.length && <li>{t("当前范围没有可同步的预设。", "No profiles to sync in this scope.")}</li>}
      </ul>
      <div className="asset-footer">
        <button type="button" className="pp-button" disabled={busy} onClick={onBack}>{t("取消", "Cancel")}</button>
        <button type="button" className="primary" disabled={busy || !plan.count || !!plan.duplicate} onClick={() => void submit()}>
          <Upload size={13} />{t("开始同步", "Start sync")}</button>
      </div>
    </>}
  </>;
}
