import { useRef, useState } from "react";
import { FileImage, History, RotateCcw } from "lucide-react";
import type { RecoverySnapshot } from "../core/bridge";
import { recoveryVersions } from "../core/restorePoints";
import { basename } from "../native";
import { Dialog, label as t } from "../ui";
import { RestorePreview, restoreDate, restoreError, useRestorePreview } from "./RestorePreview";

type Props = {
  snapshots: RecoverySnapshot[];
  cancel: () => void;
  resolve: (ids: string[], discard: boolean, versions: Record<string, number>) => Promise<string[]>;
};

export default function RecoveryDialog({ snapshots, cancel, resolve }: Props) {
  const [chosen, setChosen] = useState(() => new Set(snapshots.map(({ docId }) => docId)));
  const [focus, setFocus] = useState(() => snapshots.find((row) => !row.path)?.docId);
  const [choices, setChoices] = useState(() => new Map<string, number>());
  const [confirm, setConfirm] = useState(false);
  const [working, setWorking] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const lock = useRef(false);
  const blocked = working || confirm;
  const picked = snapshots.filter((item) => chosen.has(item.docId));
  const item = snapshots.find((row) => row.docId === focus) ?? snapshots[0];
  const version = item && (choices.get(item.docId) ?? item.version ?? 0);
  const preview = useRestorePreview(item && !item.path ? item.docId : undefined, version);
  const title = (row: RecoverySnapshot, index: number) => row.path ? basename(row.path)
    : row.name || (row.docId === item?.docId && preview?.doc?.name) || t("恢复快照 ", "Snapshot ") + (index + 1);

  function close() {
    if (lock.current) return;
    if (confirm) setConfirm(false);
    else cancel();
  }

  async function apply(discard: boolean) {
    if (!picked.length || lock.current) return;
    lock.current = true;
    setConfirm(false);
    setWorking(true);
    setErrors([]);
    try {
      setErrors(await resolve(picked.map((row) => row.docId), discard, Object.fromEntries(choices)));
    } catch (error) { setErrors([restoreError(error)]); }
    finally { lock.current = false; setWorking(false); }
  }

  return <Dialog title={t("恢复上次工作区", "Recover workspace")} icon={History} close={close} className="pp-dialog restore-center restore-session">
    <div className="restore-layout">
      <section className="restore-list">
        <div className="restore-heading">
          <b>{t("上次打开", "Last session")} · {snapshots.length}</b>
          <button disabled={blocked} className="pp-button" onClick={() => setChosen(new Set(
            picked.length === snapshots.length ? [] : snapshots.map((row) => row.docId)
          ))}>{picked.length === snapshots.length ? t("取消全选", "Clear") : t("全选", "Select all")}</button>
        </div>
        <div className="restore-rows">{snapshots.map((row, i) => <div className="recovery-project" key={row.docId} data-active={item?.docId === row.docId}>
          <input type="checkbox" checked={chosen.has(row.docId)} disabled={blocked} aria-label={t("选择 ", "Select ") + title(row, i)}
            onChange={() => setChosen((prev) => {
              const next = new Set(prev);
              if (next.has(row.docId)) next.delete(row.docId); else next.add(row.docId);
              return next;
            })} />
          <button disabled={blocked} aria-pressed={item?.docId === row.docId} onClick={() => setFocus(row.docId)}>
            <b>{title(row, i)}</b>
            <span>{row.path ? t("已保存的工程", "Saved project") : (row.docId.startsWith("agent-")
              ? t("Agent 作画草稿", "Agent draft") : t("自动快照", "Autosave")) + " · " + recoveryVersions(row).length}</span>
            <small title={row.path}>{row.path || restoreDate(row.modifiedAtMs)}</small>
          </button>
        </div>)}</div>
      </section>
      {item && <section className="restore-detail">
        <div className="restore-heading"><b>{title(item, snapshots.indexOf(item))}</b></div>
        {item.path ? <div className="restore-empty">
          <FileImage size={28} /><span>{item.path}</span>
          <span>{t("重新打开磁盘上的已保存工程。", "Reopen the saved file from disk.")}</span>
        </div> : <>
          {item.sourcePath && <span className="restore-path" title={item.sourcePath}>{item.sourcePath}</span>}
          <div className="restore-choices">
            {recoveryVersions(item).map((v) => <button key={v.version} aria-pressed={v.version === version} disabled={blocked}
              onClick={() => setChoices((prev) => new Map(prev).set(item.docId, v.version))}>
              <b>{v.version === 0 ? t("最新", "Latest") : t("较早 ", "Earlier ") + v.version}</b>
              <small>{restoreDate(v.modifiedAtMs)}</small>
            </button>)}
          </div>
          {preview?.doc ? <RestorePreview key={item.docId + "." + version} doc={preview.doc} title={t("自动快照", "Autosave")} />
            : <div className="restore-empty">
              {preview?.error ? <>
                <b>{t("这个版本无法读取", "Could not read this version")}</b>
                {item.previous?.length ? <span>{t("可切换到其他版本后恢复。", "Try a different version.")}</span> : null}
                <small>{preview.error}</small>
              </> : t("正在载入预览…", "Loading preview…")}
            </div>}
        </>}
        <p className="restore-hint">{t("自动快照会打开为未保存副本。“稍后”会保留待恢复的工程。", "Autosaves open as unsaved copies. Choose Later to keep pending items.")}</p>
      </section>}
    </div>
    {!!errors.length && <p role="alert" className="restore-error">{errors.join(" / ")}</p>}
    <div className="restore-actions">
      {confirm ? <>
        <strong role="alert" className="restore-error">{t("丢弃所选的 ", "Discard all recovery versions for ") + picked.length
          + t(" 个工程的全部恢复记录？磁盘上的原文件会保留。", " projects? Original files will be kept.")}</strong>
        <button className="pp-button" onClick={close}>{t("取消", "Cancel")}</button>
        <button className="danger" onClick={() => void apply(true)}>{t("确认丢弃", "Confirm discard")}</button>
      </> : <>
        <button className="pp-button" disabled={working || !picked.length} onClick={() => setConfirm(true)}>{t("丢弃所选…", "Discard selected…")}</button>
        <span role="status">{working ? t("处理中…", "Working…") : t("已选 ", "Selected ") + picked.length + " / " + snapshots.length}</span>
        <button className="pp-button" disabled={working} onClick={close}>{t("稍后", "Later")}</button>
        <button className="primary" disabled={working || !picked.length} onClick={() => void apply(false)}><RotateCcw />{t("恢复所选", "Recover selected")}</button>
      </>}
    </div>
  </Dialog>;
}
