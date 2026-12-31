import type { Result } from "../core/errors";
import { useLayoutEffect, useRef, useState } from "react";
import { FileImage, History, RotateCcw } from "lucide-react";
import type { RecoverySnapshot } from "../core/bridge";
import { recoveryVersions } from "../core/restorePoints";
import { agentDraftRecord } from "../core/agentRecovery";
import { basename } from "../native";
import { Dialog, label as t } from "../ui";
import { confirmationEvents, useConfirmFocus } from "./confirmation";
import { RestorePreview, restoreDate, restoreError, useRestorePreview } from "./RestorePreview";

type Props = {
  snapshots: RecoverySnapshot[];
  initialId?: string;
  cancel: () => void;
  refresh: (rows: RecoverySnapshot[]) => Promise<boolean>;
  resume?: (row: RecoverySnapshot, version: number) => Promise<Result<void>>;
  readOnly?: boolean;
  resolve: (ids: string[], discard: boolean, versions: Record<string, number>) => Promise<Map<string, string>>;
};

export default function RecoveryDialog({ snapshots, initialId, cancel, refresh, resolve, resume, readOnly }: Props) {
  const [chosen, setChosen] = useState(() => new Set(initialId ? [initialId] : snapshots.map(({ docId }) => docId)));
  const [focus, setFocus] = useState(() => initialId ?? snapshots.find((row) => !row.path)?.docId);
  // A rotation can reuse a slot number for a different file. Keep selections
  // and the discard review attached to the rows actually shown.
  const [choices, setChoices] = useState(() => new Map<RecoverySnapshot, number>());
  const [review, setReview] = useState<RecoverySnapshot[]>();
  const confirm = !!review;
  const buttons = useConfirmFocus(confirm);
  const [working, setWorking] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const lock = useRef(false);
  const blocked = working || confirm;
  const picked = snapshots.filter((item) => chosen.has(item.docId));
  const unverified = picked.filter(row => row.unverified);
  const rows = review ?? snapshots;
  const item = rows.find((row) => row.docId === focus) ?? rows[0];
  const activeRow = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (initialId && !confirm) activeRow.current?.scrollIntoView({ block: "nearest" });
  }, [initialId, focus, confirm]);
  const version = item && (choices.get(item) ?? item.version ?? 0);
  const earlier = item && !item.path && version !== (item.version ?? 0);
  const preview = useRestorePreview(item && !item.path ? item.docId : undefined, version, item);
  const agentDraft = item && !item.path && item.docId.startsWith("agent-");
  const digest = agentDraft ? [item, ...(item.previous ?? [])].find(v => (v.version ?? 0) === version)?.fingerprint : undefined;
  const last = digest ? agentDraftRecord(item.docId, version, digest) : undefined;
  const title = (row: RecoverySnapshot, index: number) => row.path ? basename(row.path)
    : row.name || (row.docId === item?.docId && preview?.doc?.name) || t("恢复快照 ", "Snapshot ") + (index + 1);
  const itemTitle = item ? title(item, snapshots.indexOf(item)) : "";

  function close() {
    if (lock.current) return;
    if (confirm) setReview(undefined);
    else cancel();
  }

  async function retry() {
    if (!unverified.length || lock.current) return;
    lock.current = true;
    setWorking(true);
    setErrors([]);
    try { await refresh(unverified); }
    catch (error) { setErrors([restoreError(error)]); }
    finally { lock.current = false; setWorking(false); }
  }
  useLayoutEffect(() => { void retry(); }, []);
  useLayoutEffect(() => {
    if (!working && !snapshots.length && !errors.length) cancel();
  }, [working, snapshots.length, errors.length, cancel]);

  async function beginReview() {
    if (!picked.length || lock.current || unverified.length) return;
    lock.current = true;
    setWorking(true);
    setErrors([]);
    try {
      // Bind all slots, including the earlier versions outside the active preview,
      // to the exact contents present before showing the irreversible prompt.
      if (await refresh(picked)) setReview(picked);
      else setErrors([t("恢复清单已变化或无法核实，请重新核对。",
        "Recovery versions changed or could not be verified. Please review again.")]);
    } catch (error) { setErrors([restoreError(error)]); }
    finally { lock.current = false; setWorking(false); }
  }

  async function apply(discard: boolean) {
    if (!picked.length || lock.current) return;
    lock.current = true;
    setReview(undefined);
    setWorking(true);
    setErrors([]);
    try {
      if (discard && (!review || review.length !== picked.length || review.some(row => !picked.includes(row))
        || !await refresh(review))) {
        setErrors([t("恢复清单已变化或无法核实，未丢弃。请重新核对。",
          "Recovery versions changed or could not be verified. Nothing was discarded. Please review again.")]);
        return;
      }
      const versions = Object.fromEntries(picked.map(row => [row.docId, choices.get(row) ?? row.version ?? 0]));
      const failed = await resolve(picked.map((row) => row.docId), discard, versions);
      if (failed.size) {
        // Earlier versions open as copies and their source stays in this list.
        // Retry only failures, never a copy that was already opened.
        setErrors([...new Set(failed.values())]);
        setChosen(new Set(failed.keys()));
        setFocus(failed.keys().next().value);
        await refresh(picked.filter(row => failed.has(row.docId)));
      }
    } catch (error) { setErrors([restoreError(error)]); }
    finally { lock.current = false; setWorking(false); }
  }

  async function resumeSelected() {
    if (!resume || !agentDraft || !preview?.doc || item.unverified || readOnly || lock.current || confirm) return;
    lock.current = true;
    setWorking(true);
    setErrors([]);
    try {
      const result = await resume(item, version);
      if (!result.ok) setErrors([restoreError(result.error)]);
    }
    catch (error) { setErrors([restoreError(error)]); }
    finally { lock.current = false; setWorking(false); }
  }

  const heading = initialId ? t("恢复 Agent 草稿", "Recover Agent draft") : t("恢复上次工作区", "Recover workspace");
  if (!working && !snapshots.length && errors.length) {
    return <Dialog title={heading} icon={History} close={close} className="pp-dialog">
      <div className="restore-empty">
        <b>{t("恢复清单中已没有可用记录。", "No recovery entries remain.")}</b>
        <p role="alert" className="restore-error">{errors.join(" / ")}</p>
      </div>
      <div className="restore-actions" {...confirmationEvents}>
        <button className="primary" autoFocus onClick={close}>{t("关闭", "Close")}</button>
      </div>
    </Dialog>;
  }
  return <Dialog title={heading} icon={History} close={close} closeDisabled={working} className="pp-dialog restore-center restore-session">
    <div className="restore-layout">
      <section className="restore-list">
        <div className="restore-heading">
          <b>{confirm ? t("将丢弃", "To discard") : initialId ? t("待恢复", "Pending recovery") : t("上次打开", "Last session")} · {rows.length}</b>
          {!confirm && <button disabled={blocked} className="pp-button" onClick={() => setChosen(new Set(
            picked.length === snapshots.length ? [] : snapshots.map((row) => row.docId)
          ))}>{picked.length === snapshots.length ? t("取消全选", "Clear") : t("全选", "Select all")}</button>}
        </div>
        <div className="restore-rows" key={confirm ? "discard" : "select"}>{rows.map((row, i) => confirm
          ? <div className="recovery-discard" key={row.docId}>
            <b>{title(row, snapshots.indexOf(row))}</b>
            <span>{row.path || row.sourcePath || restoreDate(row.modifiedAtMs)}</span>
            <strong>{row.path ? t("仅移除记录", "Remove entry only")
              : t("恢复版本", "Recovery versions") + " · " + recoveryVersions(row).length}</strong>
          </div>
          : <div className="recovery-project" key={row.docId} data-active={item?.docId === row.docId}
            ref={item?.docId === row.docId ? activeRow : undefined}>
          <input type="checkbox" checked={chosen.has(row.docId)} disabled={blocked}
            aria-label={t("选择 ", "Select ") + (row.path || row.sourcePath || title(row, i))}
            onChange={() => setChosen((prev) => {
              const next = new Set(prev);
              if (next.has(row.docId)) next.delete(row.docId); else next.add(row.docId);
              return next;
            })} />
          <button disabled={blocked} aria-pressed={item?.docId === row.docId} onClick={() => {
            if (row === item) preview?.retry?.();
            setFocus(row.docId);
          }}>
            <b>{title(row, i)}</b>
            <span>{row.path ? t("已保存的工程", "Saved project") : row.unverified ? t("版本待核实", "Versions unverified") : (row.docId.startsWith("agent-")
              ? t("Agent 作画草稿", "Agent draft") : t("自动快照", "Autosave")) + " · " + recoveryVersions(row).length}</span>
            <small title={row.path || row.sourcePath}><bdi dir="ltr">{row.path || row.sourcePath || restoreDate(row.modifiedAtMs)}</bdi></small>
          </button>
        </div>)}</div>
      </section>
      {item && <section className="restore-detail">
        <div className="restore-heading"><b title={itemTitle}>{itemTitle}</b></div>
        {item.path ? <div className="restore-empty">
          <FileImage size={28} /><span>{item.path}</span>
          {!confirm && <span>{t("从磁盘重新打开工程。", "Reopens the file from disk.")}</span>}
        </div> : <>
          {item.sourcePath && <span className="restore-path" title={item.sourcePath}>{item.sourcePath}</span>}
          {!item.unverified && <div className="restore-choices">
            {recoveryVersions(item).map((v) => <button key={v.version} aria-pressed={v.version === version} disabled={blocked}
              onClick={() => {
                if (v.version === version) preview?.retry?.();
                setChoices((prev) => new Map(prev).set(item, v.version));
              }}>
              <b>{v.version === (item.version ?? 0) ? t("最新", "Latest") : t("较早 ", "Earlier ") + v.version}</b>
              <small>{restoreDate(v.modifiedAtMs)}</small>
            </button>)}
          </div>}
          {preview?.doc ? <RestorePreview key={item.docId + "." + version} doc={preview.doc}
            title={item.docId.startsWith("agent-") ? t("Agent 作画草稿", "Agent draft") : t("自动快照", "Autosave")} />
            : <div className="restore-empty">
              {preview?.error ? <>
                <b>{t("这个版本无法读取", "Could not read this version")}</b>
                {!confirm && item.previous?.length ? <span>{t("请尝试其他版本。", "Try another version.")}</span> : null}
                <small>{preview.error}</small>
              </> : t("正在载入预览…", "Loading preview…")}
            </div>}
        </>}
        {!confirm && agentDraft && resume && !preview?.error && <div className="pp-agent-resume">
          <button type="button" className="pp-button" disabled={blocked || !preview?.doc || item.unverified || readOnly}
            onClick={() => void resumeSelected()}>{t("从此草稿续画", "Continue from this draft")}</button>
          <small>{readOnly ? t("本次会话只读", "Read-only session") : last?.fingerprint
            ? t(`基线 r${last.baseRevision} · 已接收 ${last.opCount} 笔`, `Base r${last.baseRevision} · ${last.opCount} accepted ops`)
            : t("仅以已保存的画面为准", "Uses the archived image only")}</small>
          <p className="restore-hint">{t("另开未保存副本，保留原档案。下一次作画需要重新授权。",
            "Open an unsaved copy, keep the archive and authorize a new drawing.")}</p>
        </div>}
        {!confirm && !item.path && !preview?.error && !(agentDraft && resume) && <p className="restore-hint">{earlier
          ? t("较早版本将另开为未保存副本，原快照留在“待恢复”。", "Opens an unsaved copy. The original snapshot stays in Pending recovery.")
          : t("恢复为未保存副本，原工程不变。", "Opens an unsaved copy. The original stays unchanged.")}</p>}
      </section>}
    </div>
    {!confirm && !!unverified.length && <p role="alert" className="restore-error">
      {t("部分版本未核实，暂时无法丢弃所选记录。", "Some versions are unverified. Discard is unavailable.")}
      <button className="pp-button" disabled={working} onClick={() => void retry()}>{t("重新读取", "Retry")}</button>
    </p>}
    {!!errors.length && <p role="alert" className="restore-error">{errors.join(" / ")}</p>}
    <div className="restore-actions" {...confirmationEvents}>
      {confirm ? <>
        <strong role="alert" className="restore-error">{picked.some(row => !row.path)
          ? t("永久丢弃所列工程的全部恢复记录？磁盘原文件不变。", "Permanently discard all recovery records for the listed projects? Files on disk stay intact.")
          : t("移除所列记录？磁盘原文件不变。", "Remove the listed entries? Files on disk stay intact.")}</strong>
        <button ref={buttons.cancel} className="pp-button" onClick={close}>{t("取消", "Cancel")}</button>
        <button className="danger" onClick={() => void apply(true)}>{t("确认丢弃", "Confirm discard")}</button>
      </> : <>
        <button ref={buttons.trigger} className="pp-button" disabled={working || !picked.length || !!unverified.length}
          onClick={() => void beginReview()}>{t("丢弃所选…", "Discard selected…")}</button>
        <span role="status">{working ? t("处理中…", "Working…") : t("已选 ", "Selected ") + picked.length + " / " + snapshots.length}</span>
        <button className="pp-button" disabled={working} onClick={close}
          title={t("稍后可从主页的“待恢复”继续。", "Resume from Pending recovery on Home.")}>{t("稍后", "Later")}</button>
        <button className="primary" disabled={working || !picked.length} onClick={() => void apply(false)}><RotateCcw />{t("恢复所选", "Recover selected")}</button>
      </>}
    </div>
  </Dialog>;
}
