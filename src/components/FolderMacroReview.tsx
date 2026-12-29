import { useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, ChevronRight, CircleMinus, FolderOpen } from "lucide-react";
import type { FolderMacroEntry } from "../core/bridge";
import type { FolderMacroReport } from "../core/macros";
import { planFolderMacro } from "../core/projectAssets";
import { basename } from "../native";
import "./folderMacroReview.css";

type Props = {
  root: string;
  entries: FolderMacroEntry[];
  modifies: boolean;
  exportsFiles: boolean;
  normals: boolean;
  onCancel: () => void;
  onConfirm: (selected: FolderMacroEntry[]) => void;
  t: (zh: string, en: string) => string;
};

export function FolderMacroResults({ entries, t }: Pick<FolderMacroReport, "entries"> & Pick<Props, "t">) {
  const succeeded = entries.filter(item => item.status === "success").length;
  const failed = entries.filter(item => item.status === "failed").length;
  const pending = entries.length - succeeded - failed;
  const states = {
    success: { icon: CheckCircle2, title: t("成功", "Succeeded") },
    failed: { icon: AlertTriangle, title: t("失败", "Failed") },
    notRun: { icon: CircleMinus, title: t("未执行", "Not run") },
  };
  const originalState = {
    saved: t("原稿已保存", "Original saved"),
    unchanged: t("原稿未改写", "Original unchanged"),
    unknown: t("原稿状态待核对", "Check original on disk"),
  };
  return <section className="macro-editor folder-results" aria-labelledby="folder-results-title">
    <h3 id="folder-results-title">{t("批处理结果", "Batch results")}</h3>
    <strong role="status" className="folder-review-summary">
      {t(`成功 ${succeeded} · 失败 ${failed} · 未执行 ${pending}`,
        `${succeeded} succeeded · ${failed} failed · ${pending} not run`)}
    </strong>
    <ul className="folder-review-list">
      {entries.map(item => {
        const { icon: StatusIcon, title } = states[item.status];
        const name = basename(item.relativePath);
        const folder = item.relativePath.slice(0, -name.length);
        return <li key={item.path} data-state={item.status}>
          <details>
            <summary>
              <ChevronRight size={13} aria-hidden="true" />
              <strong>{folder && <span>{folder}</span>}<span>{name}</span></strong>
              <span>{originalState[item.original]}</span>
              <b><StatusIcon size={14} aria-hidden="true" />{title}</b>
            </summary>
            <div className="mono">{item.path}</div>
          </details>
          {item.error && <p className="field-error">{item.error}</p>}
        </li>;
      })}
    </ul>
  </section>;
}

export function FolderMacroReview({ root, entries, modifies, exportsFiles, normals, onCancel, onConfirm, t }: Props) {
  const [excluded, setExcluded] = useState(new Set<string>());
  const [expanded, setExpanded] = useState(new Set<string>());
  const plan = useMemo(() => planFolderMacro(entries, excluded), [entries, excluded]);
  const available = entries.filter(item => !item.error);
  const count = plan.selected.length, skipped = entries.length - count;
  const all = count === available.length;
  return <section className="folder-review" aria-labelledby="folder-review-title">
    <h3 id="folder-review-title"><FolderOpen size={15} />{t("文件夹批处理 · 含子目录", "Batch folder · Includes subfolders")}</h3>
    <div className="folder-review-path mono">{root}</div>
    <div className="folder-review-summary">
      <strong>{t(`已选 ${count} 个工程 · 排除 ${skipped} 个`, `${count} ${count === 1 ? "project" : "projects"} selected · ${skipped} excluded`)}
        {exportsFiles && t(` · ${plan.files} 个输出文件`, ` · ${plan.files} output ${plan.files === 1 ? "file" : "files"}`)}</strong>
      <button type="button" className="pp-button" disabled={!available.length}
        onClick={() => setExcluded(new Set(all ? available.map(item => item.path) : []))}>
        {all ? t("取消全选", "Clear all") : t("全选可用", "Select all available")}
      </button>
    </div>
    <div className="folder-review-warning">
      {modifies ? t("将改写所选 PXP 原稿，请先备份。", "Back up selected PXP originals. They will be overwritten.")
        : t("保留 PXP 原稿。", "PXP originals will be kept.")}
      {normals && t("重算会覆盖已有 2D 法线。", " Regeneration overwrites existing 2D normals.")}
      {exportsFiles && t("同步全部预设将覆盖同名输出文件。", " Syncing all profiles overwrites matching files.")}
    </div>
    {plan.duplicate && <div role="alert" aria-description={plan.duplicate} className="folder-review-conflict">
      <AlertTriangle size={14} />{t("输出路径冲突，请取消勾选冲突工程。", "Output paths conflict. Deselect conflicting projects.")}
    </div>}
    <ul className="folder-review-list">
      {!entries.length && <li>{t("此目录下没有 PXP 工程。", "No PXP projects in this folder.")}</li>}
      {entries.map(entry => {
        const checked = !entry.error && !excluded.has(entry.path);
        const conflict = plan.conflicts.has(entry.path);
        return <li key={entry.path} data-excluded={!checked}>
          <label><input type="checkbox" aria-label={entry.relativePath} disabled={!!entry.error} checked={checked}
            onChange={() => setExcluded(previous => {
              const next = new Set(previous);
              if (checked) next.add(entry.path); else next.delete(entry.path);
              return next;
            })} />
            <strong>{entry.relativePath}</strong>
            <span>{entry.error || (!checked ? t("已排除", "Excluded") : modifies ? t("改写原稿", "Rewrite original") : t("仅同步", "Sync only"))}</span>
          </label>
          {!!entry.outputs.length && <details onToggle={event => {
            const open = event.currentTarget.open;
            setExpanded(previous => {
              const next = new Set(previous);
              if (open) next.add(entry.path); else next.delete(entry.path);
              return next;
            });
          }}>
            <summary>{t("输出文件", "Output files")} · {entry.outputs.length}</summary>
            {expanded.has(entry.path) && entry.outputs.map((output, index) => {
              const duplicate = checked && plan.duplicateKeys.has(output.key);
              return <div key={index} className={duplicate ? "folder-review-conflict" : ""}>
                {duplicate && t("路径冲突 · ", "Path conflict · ")}{output.profile} · {output.path}
              </div>;
            })}
          </details>}
          {conflict && !expanded.has(entry.path) && <div className="folder-review-conflict">
            {t("路径冲突", "Path conflict")} · {entry.outputs.find(o => plan.duplicateKeys.has(o.key))?.path}
          </div>}
        </li>;
      })}
    </ul>
    <div className="macro-footer">
      <button type="button" autoFocus className="pp-button" onClick={onCancel}>{t("取消", "Cancel")}</button>
      <button type="button" className="primary" disabled={!count || !!plan.duplicate}
        onClick={() => onConfirm(plan.selected)}>{t("确认批处理", "Confirm batch")}</button>
    </div>
  </section>;
}
