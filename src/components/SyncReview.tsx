import { useMemo, useState } from "react";
import { AlertTriangle, ArrowLeft, CheckCircle2, FileOutput, RefreshCw, Upload } from "lucide-react";
import type { BatchSyncReport, SyncChoice, WorkspaceAsset } from "../core/bridge";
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

export function SyncReview({ assets, paths, dirty, english, busy, onBack, onSync }: Props) {
  const t = (zh: string, en: string) => english ? en : zh;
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
        <span>{t(`共写入 ${results.files} 个文件`, `${results.files} files written`)}</span>
      </div>
      <ul className="pp-hub-list asset-report">
        {report.entries.map((entry) => <li key={entry.path}>
          <div className="asset-report-title" data-state={entry.status}>
            {entry.status === "failed" ? <AlertTriangle size={14} /> : entry.status === "synced" ? <CheckCircle2 size={14} /> : <FileOutput size={14} />}
            <strong>{relative.get(entry.path) ?? entry.path}</strong>
            <span>{entry.status === "failed" ? t("失败", "Failed") : entry.status === "synced" ? t("成功", "Synced") : t("跳过", "Skipped")}</span>
          </div>
          {entry.error && <p className="field-error">{entry.error}</p>}
          {!!entry.files.length && <details>
            <summary>{t(`查看 ${entry.files.length} 个输出文件`, `Show ${entry.files.length} outputs`)}</summary>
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
          `${plan.choices.length} projects · ${plan.count} profiles · ~${plan.files} files`)}</strong>
        <span>{t("使用已保存的工程，同名输出文件会被替换。", "Uses saved projects. Matching output files will be replaced.")}</span>
        {!!plan.manual && <span>{t(`已排除 ${plan.manual} 个手动预设`, `${plan.manual} manual profiles excluded`)}</span>}
        {!!plan.fresh && <span>{t(`${plan.fresh} 个预设已是最新`, `${plan.fresh} profiles up to date`)}</span>}
        {!!plan.unsaved && <span>{t(`跳过 ${plan.unsaved} 个未保存工程`, `${plan.unsaved} unsaved projects excluded`)}</span>}
        {plan.invalid && <span className="field-error" role="alert">{plan.invalid === "profile"
          ? t("工程预设 ID 为空或重复，请修正后重新选择。", "Missing or duplicate profile IDs. Fix the profiles and review again.")
          : t("原同步范围已变化，请返回列表重新预览。", "The original sync selection changed. Go back and review again.")}</span>}
        {retry && <span>{t("仍检查原范围内其他预设的输出冲突。", "Other outputs from the original selection remain protected.")}</span>}
        {plan.duplicate && <span className="field-error" role="alert">{retry
          ? t("与原范围的输出冲突，请取消勾选冲突项或返回列表重新选择。", "An output conflicts with the original selection. Deselect the job or review again.")
          : t("多个预设写入同一文件，请取消勾选冲突项。", "Multiple profiles write the same file. Deselect conflicting profiles.")} {plan.duplicate}</span>}
        {!!skipped && <span>{t(`${skipped} 个工程已移出目录`, `${skipped} projects no longer in folder`)}</span>}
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
              <span>{p.name} · {p.target} · {p.autoSyncOnSave ? t("自动", "Auto") : t("手动", "Manual")}
                {changedOnly && p.fresh && t(" · 已是最新", " · Up to date")}
                {plan.conflicts.has(profileKey(asset.path, p.id)) && <strong className="field-error">{t(" · 路径冲突", " · Path conflict")}</strong>}
              </span>
            </label>
            <p>{p.outputDir || t("未设置输出目录", "No output folder")}</p>
            <p>{p.firstFile ?? t("请检查预设配置", "Check this profile")}{p.fileCount > 1 ? ` +${p.fileCount - 1}` : ""}</p>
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
