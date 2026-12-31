import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { zipSync } from "fflate";
import { Download, FolderOpen } from "lucide-react";
import { Artwork, downloadBlob } from "../Artwork";
import { Dialog, label } from "../ui";
import { SegmentedControl } from "./ui/Controls";
import { confirmationEvents, useConfirmationGuard, useConfirmFocus } from "./confirmation";
import { materialNameIssue, tryMaterialOutput, outputKinds } from "../core/material3d/workspace";
import { prepareMaterial } from "../core/material3d/preparation";
import { toAppError } from "../core/errors";
import type { MaterialTarget } from "../core/material3d/workspace";
import type { Material3DMaps, Material3DSettings } from "../core/material3d/types";
import { tryMakeMaterial3DMaps } from "../core/material3d/maps";
import { toUserMessage } from "../core/errorMessages";
import { reportError } from "../core/statusBar";
import { rgbaPng } from "../core/material3d/png";
import type { PixelDocument } from "../core/types";
import { previewExportProfile, type PlannedOutput } from "../core/bridge";
import { reviewSyncProfiles, type SyncReview } from "../core/profileSync";

const names = { base: "BaseColor", normal: "Normal", orm: "ORM", emission: "Emission" };
function downloadMaps(maps: Material3DMaps, name: string) {
  const files: Record<string, Uint8Array> = {};
  for (const key of outputKinds) {
    files[name + "_" + names[key] + ".png"] = rgbaPng(maps.width, maps.height, maps[key]);
  }
  downloadBlob(new Blob([new Uint8Array(zipSync(files, { level: 0 }))], { type: "application/zip" }), name + ".zip");
}

function syncWarnings({ automatic, manual }: SyncReview) {
  const warnings: string[] = [];
  for (const [file, profiles] of automatic.matches) {
    warnings.push(label("保存时自动同步可能覆盖", "Sync on save may overwrite") + " · " + profiles.join(", ") + " · " + file);
  }
  for (const [file, profiles] of manual.matches) {
    warnings.push(label("手动同步可能覆盖", "Manual sync may overwrite") + " · " + profiles.join(", ") + " · " + file);
  }
  if (automatic.unverified.length) warnings.push(label("无法核对自动同步预设", "Could not check sync profiles") + " · " + automatic.unverified.join(", "));
  if (manual.unverified.length) warnings.push(label("无法核对手动同步预设", "Could not check manual sync profiles") + " · " + manual.unverified.join(", "));
  return warnings;
}

type Props = {
  doc: PixelDocument;
  path: string | null;
  isCurrent: () => boolean;
  settings: Material3DSettings;
  chooseDirectory: (title: string) => Promise<string | null>;
  close: () => void;
  onImages: () => void;
  onDone: (message: string) => void;
};

export function MaterialExportDialog({ doc, path, isCurrent, settings, chooseDirectory, close, onImages, onDone }: Props) {
  const desktop = isTauri();
  const [target, setTarget] = useState<MaterialTarget>(desktop ? "godot" : "png");
  const [directory, setDirectory] = useState("");
  const [name, setName] = useState(doc.name.replace(/[<>:"/\\|?*#%]/g, "_"));
  const [review, setReview] = useState<{ files: PlannedOutput[]; warnings: string[] }>();
  const overwrite = review?.files.some(p => p.version != null);
  const focus = useConfirmFocus(!!review);
  const guard = useConfirmationGuard(!!review);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const running = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    setReview(undefined);
    return () => running.current?.abort();
  }, [doc, path, settings]);
  const result = useMemo(() => tryMakeMaterial3DMaps(doc, settings), [doc, settings]);
  // Match material3d/unity.rs for display only. The native packet always carries ORM.
  const unityMask = useMemo(() => {
    if (target !== "unity" || !result.ok) return;
    const { orm } = result.value;
    const mask = new Uint8ClampedArray(orm.length);
    for (let i = 0; i < orm.length; i += 4) {
      mask[i] = orm[i + 2];
      mask[i + 1] = orm[i];
      mask[i + 3] = 255 - orm[i + 1];
    }
    return mask;
  }, [result, target]);
  if (!result.ok) return <Dialog className="mat3d-export" title={label("导出 3D 材质", "Export 3D material")} close={close} icon={Download}>
    <p className="field-error" role="alert">{toUserMessage(result.error)}</p>
    <button type="button" className="secondary" onClick={close}>{label("关闭", "Close")}</button>
  </Dialog>;
  const maps = result.value;
  const fail = (cause: unknown) => {
    if (toAppError(cause).kind !== "cancelled") reportError(cause, { scope: "inline", source: "save", inline: setError });
  };
  const reset = () => { setReview(undefined); setError(""); };
  const browse = async () => {
    const dir = await chooseDirectory(label("选择材质输出目录", "Choose material folder"));
    if (dir && isCurrent() && !running.current?.signal.aborted) { setDirectory(dir); reset(); }
    return dir;
  };
  const execute = async (browseOnly = false) => {
    if (running.current || (!browseOnly && (guard.guarded || !name.trim()))) return;
    const job = running.current = new AbortController();
    const current = () => !job.signal.aborted && isCurrent();
    const changed = () => {
      if (current()) return false;
      setReview(undefined);
      setError(label("工程已修改，请重新预览。", "The project changed. Preview again."));
      return true;
    };
    setBusy(true);
    setError("");
    try {
      if (changed()) return;
      if (browseOnly) { await browse(); return; }
      const stem = name.trim();
      const issue = materialNameIssue(stem, target);
      if (issue) return fail(issue);
      if (!desktop) {
        downloadMaps(maps, stem);
        onDone(label("已请求下载材质贴图", "Material map download requested")); return;
      }
      const dir = directory || await browse();
      if (!dir || changed()) return;
      const preview = review ? { ok: true as const, value: review.files }
        : await prepareMaterial(job.signal, () => tryMaterialOutput(maps, dir, stem, target, settings.atlas));
      if (!preview.ok) return fail(preview.error);
      if (changed()) return;
      const plan = preview.value;
      const conflict = plan.find(p => p.conflict);
      if (conflict) {
        setReview(undefined);
        setError(label("无法写入 ", "Cannot write ") + conflict.path);
        return;
      }
      // A saved profile can claim a path even before its first sync. Review
      // sprite outputs separately, keeping only the 3D plan for publication.
      let warnings: string[] = [];
      if (!review && doc.exportProfiles.length) {
        const checked = await prepareMaterial(job.signal, async () => ({ ok: true, value:
          await reviewSyncProfiles(doc, path, plan, undefined, previewExportProfile, current) }));
        if (!checked.ok) return fail(checked.error);
        warnings = syncWarnings(checked.value);
      }
      if (changed()) return;
      if (!review && (warnings.length || plan.some(p => p.version != null))) {
        setReview({ files: plan, warnings });
        return;
      }
      const files = await tryMaterialOutput(maps, dir, stem, target, settings.atlas, plan);
      if (!files.ok) { setReview(undefined); return fail(files.error); }
      onDone(label("材质已导出 · ", "Material exported · ") + files.value.length + label(" 个文件", " files"));
    } catch (e) {
      setReview(undefined);
      fail(e);
    } finally {
      job.abort();
      setBusy(false);
      running.current = null;
    }
  };
  return <Dialog className="mat3d-export" title={label("导出 3D 材质", "Export 3D material")}
    close={() => { if (!busy) close(); }} closeDisabled={busy} icon={Download}>
    <form className="dialog-form" onKeyDownCapture={event => { if (event.repeat && event.key === "Enter") event.preventDefault(); }}
      onSubmit={event => { event.preventDefault(); if (!review) void execute(); }}>
      {desktop && <SegmentedControl fullWidth disabled={busy} value={target} ariaLabel={label("输出格式", "Output format")}
        options={[{ value: "godot", label: "Godot 4" }, { value: "unity", label: "Unity URP" },
          { value: "png", label: label("PNG 贴图", "PNG maps") }]}
        onChange={t => { setTarget(t); reset(); }} />}
      <label>{label("材质名称", "Material name")}
        <input data-initial-focus maxLength={128} disabled={busy} value={name}
          onChange={e => { setName(e.target.value); reset(); }} />
      </label>
      {desktop && <label>{label("输出目录", "Output folder")}
        <span className="mat3d-row"><input value={directory} disabled={busy}
          placeholder={label("选择项目内目录", "Choose a project folder")}
          onChange={e => { setDirectory(e.target.value); reset(); }} />
          <button type="button" className="secondary" disabled={busy}
            onClick={() => void execute(true)}><FolderOpen size={15} />{label("浏览", "Browse")}</button>
        </span></label>}
      <div className="mat3d-previews">{outputKinds.map(key =>
        <div key={key} title={key === "orm" && unityMask
          ? label("R 金属度 · G 环境光遮蔽 · A 光滑度", "R Metallic · G Occlusion · A Smoothness") : undefined}>
          <div className="checker checker-slate"><Artwork pixels={key === "orm" && unityMask ? unityMask : maps[key]}
            width={maps.width} height={maps.height} maxSide={100} /></div>
          <span>{key === "orm" && unityMask ? label("遮罩贴图", "Mask") :
            { base: label("底色", "Base"), normal: label("法线", "Normal"), orm: "ORM", emission: label("自发光", "Emission") }[key]}</span></div>
      )}</div>
      <div className="mat3d-row"><span className="mono">{maps.width} × {maps.height}</span><span className="mat3d-spacer" />
        {target === "godot" ? "ORMMaterial3D · .tres" : target === "unity" ? "URP Lit · .mat" : desktop ? "4 × PNG" : "4 × PNG · ZIP"}</div>
      {review && <div className="mat3d-review" role="alert">
        {!!review.warnings.length && <>
          <strong>{label("请核对同步预设或更改名称", "Check sync profiles or change the name")}</strong>
          {review.warnings.map((warning, index) => <div key={index}>{warning}</div>)}
        </>}
        {overwrite && <strong>{label("将覆盖同名文件", "Replace existing files")}</strong>}
        {review.files.filter(p => p.version != null).map(p => <div key={p.path}>{p.path}</div>)}
      </div>}
      {error && <div className="field-error" role="alert">{error}</div>}
      <div className="dialog-footer" {...confirmationEvents} onPointerDownCapture={guard.onPointerDownCapture}>
        <button className="secondary" type="button" onClick={onImages} disabled={busy}>{label("其他格式", "Other formats")}</button>
        <span className="mat3d-spacer" />
        <button ref={focus.cancel} type="button" className="secondary" disabled={busy} onClick={close}
          onKeyDown={guard.onCancelKeyDown}>{label("取消", "Cancel")}</button>
        {review ? <button type="button" className="danger" disabled={busy || guard.guarded || !name.trim()} onClick={() => void execute()}>
          {busy ? label("处理中…", "Working…") : overwrite ? label("确认覆盖", "Replace") : label("仍用此名称导出", "Export with this name")}
        </button> : <button ref={focus.trigger} type="submit" className="primary" disabled={busy || !name.trim()}>
          {busy ? label("处理中…", "Working…") : label("导出", "Export")}
        </button>}
      </div>
    </form>
  </Dialog>;
}
