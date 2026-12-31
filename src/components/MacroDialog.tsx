import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import type { Ref } from "react";
import { ArrowRight, ChevronLeft, ChevronRight, CircleOff, Download, Folder, FolderOpen, Package, Play, Plus, Power, Save, Trash2, Upload } from "lucide-react";
import { Dialog, SearchField } from "../ui";
import { Artwork, FrameThumbnail } from "../Artwork";
import { tryRunMacro } from "../core/bridge";
import type { FolderMacroEntry, MacroDef, MacroStep } from "../core/bridge";
import { DEFAULT_NORMAL_GENERATION } from "../core/normal/generator";
import type { Result } from "../core/errors";
import { tryGenerateNormalBatch } from "../core/pbr/normalBatch";
import { confirmationEvents } from "./confirmation";
import { FolderMacroResults, FolderMacroReview } from "./FolderMacroReview";
import {
  createMacroDraft, createMacroPreview, installPack, macroFromDraft, tryMacroFileKind,
  generatesNormals, normalMacroReview, tryParseActionPack, tryParseMacroFile, previewAction, trySaveAction, writesFiles,
} from "../core/macros";
import type { actionGroups, ActionPack, FolderMacroReport, MacroDraft, MacroLibrary, MacroPreview, NormalMacroApproval } from "../core/macros";
import type { Locale } from "../core/settings";
import type { PixelDocument } from "../core/types";
import { macroStepNames, MacroSteps } from "./MacroSteps";
import "./panels.css";
import "./macroLibrary.css";

type MacroDialogProps = {
  initial: MacroDef;
  library: MacroLibrary;
  groups: ReturnType<typeof actionGroups>;
  onLibraryChange: (next: MacroLibrary) => Result<void>;
  doc: PixelDocument | null;
  variant: string | null;
  onRunCurrent: (definition: MacroDef, preview?: PixelDocument, approval?: NormalMacroApproval) => Promise<Result<void>>;
  onChooseFolder: () => Promise<string | null>;
  onReviewFolder: (folder: string, definition: MacroDef) => Promise<Result<FolderMacroEntry[]>>;
  onRunFolder: (folder: string, definition: MacroDef, selected: FolderMacroEntry[], signal: AbortSignal) => Promise<Result<FolderMacroReport>>;
  closeRequest?: Ref<() => void>;
  onOrganizeAssets?: () => void;
  onSaveFile: (definition: MacroDef) => Promise<Result<boolean>>;
  onClose: () => void;
  locale: Locale;
};
type Prompt = {
  message: string; confirm: string; accept: () => void; pack?: ActionPack; paths?: string[];
  project?: PixelDocument;
  fill?: { title: string; run: () => void };
};
type Translate = (zh: string, en: string) => string;

function Preview({ doc, variant, after, normals, t }: {
  doc: PixelDocument; variant: string | null; after?: PixelDocument; normals: boolean; t: Translate;
}) {
  const [index, setIndex] = useState(doc.activeFrame);
  const frame = Math.min(index, doc.frames.length - 1);
  const map = normals && after && after.celStore.get(after.normalMap.cels[after.frames[frame].id]);
  const thumbnail = (project: PixelDocument) => <FrameThumbnail doc={project} index={frame} variantId={variant} maxSide={192} />;
  return <section className="macro-preview" data-normals={normals}>
    <figure>
      <div className="checker checker-slate">{thumbnail(doc)}</div>
      <figcaption>{t("原图", "Before")} · {doc.width} × {doc.height}</figcaption>
    </figure>
    {after && <>
      <ArrowRight size={15} />
      <figure>
        <div className="checker checker-slate">{thumbnail(after)}</div>
        <figcaption>{t("效果", "After")} · {after.width} × {after.height}</figcaption>
      </figure>
    </>}
    {map && after && <figure>
      <div className="checker checker-slate"><Artwork width={after.width} height={after.height} pixels={map} maxSide={192} /></div>
      <figcaption>{t("法线", "Normals")}</figcaption>
    </figure>}
    {doc.frames.length > 1 && <div className="macro-frame">
      <button className="pp-icon" aria-label={t("上一帧", "Previous frame")} disabled={!frame} onClick={() => setIndex(frame - 1)}><ChevronLeft /></button>
      <span>{frame + 1} / {doc.frames.length}</span>
      <button className="pp-icon" aria-label={t("下一帧", "Next frame")} disabled={frame === doc.frames.length - 1} onClick={() => setIndex(frame + 1)}><ChevronRight /></button>
    </div>}
  </section>;
}

export function MacroDialog({
  initial, library, groups, onLibraryChange, doc, variant, onRunCurrent, onChooseFolder, onRunFolder,
  onOrganizeAssets, onSaveFile, onReviewFolder, onClose, closeRequest, locale,
}: MacroDialogProps) {
  const t: Translate = (zh, en) => locale === "en-US" ? en : zh;
  const fileInput = useRef<HTMLInputElement>(null);
  const batchButton = useRef<HTMLButtonElement>(null);
  const runButton = useRef<HTMLButtonElement>(null);
  const status = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLElement | "batch" | "run" | null>(null);
  const job = useRef(false);
  const folderJob = useRef<AbortController | null>(null);
  const normalJob = useRef<AbortController | null>(null);
  const [stopping, setStopping] = useState(false);
  const [busy, updateBusy] = useState(false);
  const [result, setResult] = useState<{ text: string; error?: boolean; entries?: FolderMacroReport["entries"] } | null>(null);
  const [prompt, updatePrompt] = useState<Prompt | null>(null);
  const [folderReview, setFolderReview] = useState<{ root: string; entries: FolderMacroEntry[] }>();
  const [query, setQuery] = useState("");
  const [source, setSource] = useState(initial);
  const [draft, setDraft] = useState(() => createMacroDraft(initial));
  const [renderer] = useState(() => createMacroPreview(tryRunMacro));
  const [preview, setPreview] = useState<MacroPreview & { before: PixelDocument; steps: MacroDraft["steps"] }>();
  const current = preview?.before === doc && preview.steps === draft.steps ? preview : undefined;
  const definition = macroFromDraft(draft);
  const transforms = previewAction(definition);
  const hasExport = writesFiles(definition);
  const hasNormals = generatesNormals(definition);
  const personal = library.saved.includes(source);
  const dirty = JSON.stringify(definition) !== JSON.stringify(source);
  const canRun = definition.steps.length > 0;
  const closeLabel = t("关闭动作扩展库", "Close action library");
  const names = macroStepNames(t);
  const stepCount = (n: number) => t(`${n} 步`, `${n} ${n === 1 ? "step" : "steps"}`);

  useEffect(() => () => { folderJob.current?.abort(); normalJob.current?.abort(); }, []);

  // Footer buttons remount after review. Editor controls stay mounted but become inert.
  function rememberTrigger() {
    const active = document.activeElement;
    if (trigger.current || !(active instanceof HTMLElement)) return;
    trigger.current = active === batchButton.current ? "batch" : active === runButton.current ? "run" : active;
  }

  function setPrompt(next: Prompt | null) {
    if (next) rememberTrigger();
    updatePrompt(next);
  }

  function setBusy(next: boolean) {
    if (next) rememberTrigger();
    updateBusy(next);
  }

  useLayoutEffect(() => {
    if (prompt || folderReview) return;
    if (busy) {
      status.current?.focus({ preventScroll: true });
      return;
    }
    const previous = trigger.current;
    trigger.current = null;
    const target = previous === "batch" ? batchButton.current : previous === "run" ? runButton.current : previous;
    if (target?.isConnected && (document.activeElement === document.body || document.activeElement === status.current)) {
      target.focus({ preventScroll: true });
    }
  }, [prompt, folderReview, busy]);

  useLayoutEffect(() => {
    const steps = draft.steps;
    setPreview(undefined);
    if (!doc) return;
    // Renaming a preset or switching the displayed frame doesn't change the processed pixels.
    renderer.request(doc, macroFromDraft({ name: "", steps }), (value) => setPreview({ before: doc, steps, ...value }));
    return renderer.cancel;
  }, [renderer, doc, draft.steps]);

  useLayoutEffect(() => {
    if (prompt?.project && prompt.project !== doc) {
      setPrompt(null);
      setResult({ text: t("工程已修改，请重新预览。", "The project changed. Preview again."), error: true });
    }
  }, [doc, prompt]);

  function select(action: MacroDef) {
    setSource(action);
    setDraft(createMacroDraft(action));
    setResult(null);
  }

  function change(next: MacroDraft) {
    setDraft(next);
    setResult(null);
  }

  function leave(accept: () => void) {
    if (busy) return;
    if (!dirty) { accept(); return; }
    setPrompt({ message: t("当前动作的修改尚未保存。放弃修改？", "Discard unsaved changes to this action?"),
      confirm: t("放弃修改", "Discard"), accept });
  }

  function close() {
    if (normalJob.current) normalJob.current.abort();
    else if (folderJob.current) {
      folderJob.current.abort();
      setStopping(true);
    } else if (folderReview) setFolderReview(undefined);
    else if (prompt) setPrompt(null);
    else if (result?.entries) {
      setResult(null);
      requestAnimationFrame(() => batchButton.current?.focus());
    } else leave(onClose);
  }

  useImperativeHandle(closeRequest, () => close);

  async function run(action: () => string | null | Promise<string | null>) {
    if (job.current) return;
    job.current = true;
    setBusy(true);
    setResult(null);
    try {
      const text = await action();
      if (text) setResult({ text });
    } catch (error) {
      setResult({ text: error instanceof Error ? error.message : String(error), error: true });
    } finally {
      job.current = false;
      setBusy(false);
    }
  }

  function showIssue(error: Error) {
    setResult({ text: error.message, error: true });
    return null;
  }

  function saveLocal() {
    void run(() => {
      const result = trySaveAction(library, definition, personal ? source : null, locale);
      if (!result.ok) return showIssue(result.error);
      const next = result.value;
      const stored = onLibraryChange(next);
      if (!stored.ok) return showIssue(stored.error);
      setSource(next.saved.find((item) => item.name === definition.name)!);
      setDraft({ ...draft, name: definition.name });
      setQuery("");
      return t("已保存到我的动作", "Saved to My actions");
    });
  }

  function loadFile(file: File) {
    void run(async () => {
      const kind = tryMacroFileKind(file, locale);
      if (!kind.ok) return showIssue(kind.error);
      const contents = await file.text();
      if (kind.value === "macro") {
        const action = tryParseMacroFile(contents, locale);
        if (!action.ok) return showIssue(action.error);
        select(action.value);
        return t("已载入动作草稿", "Action draft loaded");
      }
      const result = tryParseActionPack(contents, locale);
      if (!result.ok) return showIssue(result.error);
      const pack = result.value;
      const existing = library.packs.find((item) => item.id === pack.id);
      setPrompt({
        pack, message: existing ? t("替换已安装的动作包", "Replace installed pack") + " · " + existing.name + " " + existing.version : t("安装到本机", "Install on this device"),
        confirm: existing ? t("确认替换", "Replace") : t("安装动作包", "Install pack"),
        accept: () => void run(() => {
          const stored = onLibraryChange(installPack(library, pack));
          if (!stored.ok) return showIssue(stored.error);
          setQuery("");
          select(existing?.enabled === false ? groups[1].actions[0] : pack.actions[0]);
          return pack.name + t(" · 已安装", " · Installed");
        }),
      });
      return null;
    });
  }

  function managePack(pack: MacroLibrary["packs"][number], remove: boolean) {
    const active = pack.actions.includes(source);
    const keepDraft = active && remove && dirty;
    const apply = () => void run(() => {
      const stored = onLibraryChange({ ...library, packs: remove ? library.packs.filter((item) => item !== pack)
        : library.packs.map((item) => item === pack ? { ...item, enabled: !item.enabled } : item) });
      if (!stored.ok) return showIssue(stored.error);
      if (keepDraft) {
        // Detach from the removed action. Closing still asks about the unsaved draft.
        setSource({ name: "", steps: [] });
        return t("动作包已移除。当前草稿可保存到本机。", "Pack removed. You can save this draft locally.");
      }
      if (active) select(library.saved[0] ?? groups[1].actions[0]);
      return null;
    });
    if (remove) setPrompt({ message: (keepDraft
      ? t("移除整个动作包？当前修改将保留为未保存的草稿。", "Remove the pack? Your edits will remain as an unsaved draft.")
      : t("移除整个动作包？已单独保存的动作会保留。", "Remove the pack? Saved copies will be kept.")) + " · " + pack.name,
      confirm: t("移除动作包", "Remove pack"), accept: apply });
    else if (active) leave(apply);
    else apply();
  }

  function fillMissing(source: PixelDocument, step: Extract<MacroStep, { kind: "generateNormals" }>) {
    // Use only the last normal step's bevel. Never trim the canvas or sync files when filling gaps.
    void run(async () => {
      const controller = new AbortController();
      normalJob.current = controller;
      const { signal } = controller;
      const name = t("补齐缺帧法线", "Generate missing normals");
      try {
        const generated = await tryGenerateNormalBatch(source, { ...DEFAULT_NORMAL_GENERATION, bevelWidth: step.bevel },
          "missing", signal);
        if (signal.aborted) return null;
        if (!generated.ok) return generated.error.kind === "cancelled" ? null : showIssue(generated.error);
        const next = generated.value;
        if (next === source) return t("没有需要更新的法线", "No normals to update");
        const result = await onRunCurrent({ name, steps: [step] }, next, { source, signal });
        if (!result.ok) return result.error.kind === "cancelled" ? null : showIssue(result.error);
        return t("动作已完成", "Action complete");
      } finally { normalJob.current = null; }
    });
  }

  function runCurrent() {
    if (!doc || current?.error || (transforms.steps.length && !current?.after)) return;
    const review = normalMacroReview(doc, definition);
    const apply = () => void run(async () => {
      const result = await onRunCurrent(definition, hasExport ? undefined : current?.after, review ? { source: doc } : undefined);
      if (!result.ok) return result.error.kind === "cancelled" ? null : showIssue(result.error);
      return t("动作已完成", "Action complete");
    });
    if (!review && !hasExport) { apply(); return; }

    const warnings: string[] = [];
    let fill: Prompt["fill"];
    if (review) {
      const { count, missing, step } = review;
      if (doc.material3d) warnings.push(t("该动作只生成 2D 精灵法线。", "This action generates 2D sprite normals only."));
      if (count) warnings.push(t(`已有 ${count} 帧法线，全部重算会覆盖手绘。`,
        (count === 1 ? "1 frame has normals." : `${count} frames have normals.`) + " Replacing them erases brush edits."));
      if (count && missing > 0) {
        if (definition.steps.length > 1) warnings.push(t("只补缺帧会跳过其他步骤。", "Filling gaps skips other steps."));
        fill = {
          title: t(`只补缺失的 ${missing} 帧`, missing === 1 ? "Fill 1 missing frame" : `Fill ${missing} missing frames`),
          run: () => fillMissing(doc, step),
        };
      }
    }
    if (hasExport) warnings.push(doc.exportProfiles.length
      ? t("同步当前工程的全部导出预设将覆盖同名文件，无法撤销。", "Sync all export profiles for this project? Overwriting matching files can’t be undone.")
      : t("当前工程没有导出预设。", "This project has no export profiles."));
    setPrompt({
      message: warnings.join(t("", " ")), fill, project: doc,
      paths: hasExport ? doc.exportProfiles.map(profile => profile.outputDir) : undefined,
      confirm: review?.count && definition.steps.length === 1 ? t("全部重算", "Replace all") : t("确认运行", "Confirm run"), accept: apply,
    });
  }

  function chooseFolder() {
    void run(async () => {
      const folder = await onChooseFolder();
      if (!folder) return null;
      const entries = await onReviewFolder(folder, definition);
      if (!entries.ok) return showIssue(entries.error);
      setFolderReview({ root: folder, entries: entries.value });
      return null;
    });
  }

  const search = query.trim().toLowerCase();
  function list(name: string, actions: MacroDef[], pack?: MacroLibrary["packs"][number]) {
    const matches = actions.filter((item) => (name + " " + item.name).toLowerCase().includes(search));
    if (!matches.length && (search || !pack)) return null;
    return <section key={pack ? "pack:" + pack.id : name} className="macro-group">
      <div className="macro-group-title">
        {pack && <Package size={13} />}
        <h3 title={pack ? pack.id + " · " + pack.description : name}>{name}</h3>
        {pack && <>
          <button className="pp-icon" title={pack.enabled ? t("停用", "Disable") : t("启用", "Enable")}
            aria-label={(pack.enabled ? t("停用", "Disable") : t("启用", "Enable")) + " · " + name}
            onClick={() => managePack(pack, false)}>{pack.enabled ? <Power /> : <CircleOff />}</button>
          <button className="pp-icon" aria-label={t("移除", "Remove") + " · " + name}
            onClick={() => managePack(pack, true)}><Trash2 /></button>
        </>}
      </div>
      {pack && <small>{pack.version} · {pack.enabled ? t("已启用", "Enabled") : t("已停用", "Disabled")}</small>}
      {pack?.enabled !== false && matches.map((action) => <button key={action.name} className="macro-item"
        aria-pressed={source === action} aria-description={stepCount(action.steps.length)}
        title={[action.name, stepCount(action.steps.length), action.steps.map(step => names[step.kind]).join(" → ")].join(" · ")}
        onClick={() => leave(() => select(action))}>
        <span className="macro-item-title">{action.name}</span>
        {writesFiles(action) && <Upload size={12} aria-label={t("包含导出", "Exports files")} />}
      </button>)}
    </section>;
  }

  return <Dialog className="pp-dialog pp-macro" icon={Package} title={t("动作扩展库", "Action library")}
    close={close} closeDisabled={busy} closeLabel={closeLabel} localShortcuts
    cancelDisabled={busy && !normalJob.current && (!folderJob.current || stopping)}>
    {folderReview ? <FolderMacroReview {...folderReview} t={t} modifies={!!transforms.steps.length} exportsFiles={hasExport} normals={hasNormals}
      onCancel={() => setFolderReview(undefined)} onConfirm={(selected) => {
        setFolderReview(undefined);
        void run(async () => {
          const controller = new AbortController();
          folderJob.current = controller;
          try {
            const report = await onRunFolder(folderReview.root, definition, selected, controller.signal);
            if (!report.ok) return report.error.kind === "cancelled" ? null : showIssue(report.error);
            setResult({ ...report.value, error: report.value.entries.some(item => item.status === "failed") });
            return null;
          } finally {
            folderJob.current = null;
            setStopping(false);
          }
        });
      }} /> : <>
    <div className="macro-layout" inert={busy || !!prompt}>
      <aside className="macro-library">
        <SearchField value={query} onChange={setQuery} placeholder={t("搜索动作", "Search actions")}
          ariaLabel={t("搜索动作或扩展包", "Search actions and packs")} />
        <div className="macro-groups">
          {search && ![...groups, ...library.packs].some((group) => group.actions.some((action) => (group.name + " " + action.name).toLowerCase().includes(search))) && <small>{t("没有匹配的动作", "No matching actions")}</small>}
          {list(groups[0].name, library.saved)}
          {library.packs.map((pack) => list(pack.name, pack.actions, pack))}
          {list(groups[1].name, groups[1].actions)}
        </div>
        {onOrganizeAssets && <button className="pp-button macro-organize" onClick={() => leave(onOrganizeAssets)}>
          <FolderOpen />{t("批量整理素材…", "Process assets…")}
        </button>}
        <div className="macro-tools">
          <button className="pp-button" onClick={() => leave(() => select({ name: "", steps: [] }))}><Plus />{t("新建", "New")}</button>
          <button className="pp-button" title={t("导入动作宏或动作包", "Import a macro or pack")}
            onClick={() => fileInput.current?.click()}><Download />{t("导入…", "Import…")}</button>
          <input ref={fileInput} hidden type="file" accept=".pxmacro.json,.pxpack.json,.json" aria-label={t("动作文件", "Action file")}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (file) leave(() => loadFile(file));
            }} />
        </div>
      </aside>
      {result?.entries ? <FolderMacroResults entries={result.entries} t={t} /> : <div className="macro-editor">
        <div className="macro-name">
          <input type="text" maxLength={100} aria-label={t("动作名称", "Action name")} placeholder={t("输入动作名称", "Action name")}
            value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.currentTarget.value })} />
          <button className="pp-button" disabled={!canRun || !definition.name || (personal && !dirty)} onClick={saveLocal}>
            <Save />{personal ? t("更新动作", "Update") : t("保存到本机", "Save locally")}
          </button>
          <button className="pp-button" disabled={!canRun} onClick={() => void run(async () => {
            const saved = await onSaveFile(definition);
            if (!saved.ok) return showIssue(saved.error);
            return saved.value ? t("动作宏已导出", "Macro exported") : null;
          })}>
            <Upload />{t("导出…", "Export…")}
          </button>
          {personal && <button className="pp-icon" aria-label={t("删除动作", "Delete action")} onClick={() => setPrompt({
            message: t("删除本机动作？", "Delete this local action?") + " · " + source.name,
            confirm: t("删除", "Delete"), accept: () => void run(() => {
              const saved = library.saved.filter((item) => item !== source);
              const stored = onLibraryChange({ ...library, saved });
              if (!stored.ok) return showIssue(stored.error);
              select(saved[0] ?? groups[1].actions[0]);
              return null;
            }),
          })}><Trash2 /></button>}
        </div>
        <div className="macro-subhead">
          <b>{t("执行步骤", "Steps")} · {definition.steps.length}</b>
          <span>{t("整个工程", "Entire project")}</span>
        </div>
        <MacroSteps draft={draft} change={change} t={t} />
        {doc && transforms.steps.length > 0 && <Preview doc={doc} variant={variant} after={current?.after} t={t}
          normals={hasNormals} />}
        {current?.error && <div className="macro-status" role="alert" data-error>
          {t("预览失败", "Preview failed")} · {current.error}
        </div>}
      </div>}
    </div>
    <div className="macro-footer">
      {prompt ? <div className="macro-confirm" role="alertdialog" aria-label={prompt.message}
        aria-describedby={prompt.paths?.length ? "macro-export-dirs" : undefined}>
        {prompt.pack && <div className="macro-pack-summary">
          <strong>{prompt.pack.name} · {prompt.pack.version}</strong> <small>{prompt.pack.id}</small>
          {prompt.pack.description && <p>{prompt.pack.description}</p>}
          <ul>{prompt.pack.actions.map((action) => <li key={action.name}>{action.name} · {stepCount(action.steps.length)}
            {writesFiles(action) && <b> · {t("写入文件", "Writes files")}</b>}</li>)}</ul>
        </div>}
        <div className="macro-confirm-line" {...confirmationEvents}>
          <span>{prompt.message}
            {!!prompt.paths?.length && <small className="mono" id="macro-export-dirs">{prompt.paths.join("\n")}</small>}
          </span>
          <button className="pp-button" autoFocus onClick={() => setPrompt(null)}>{t("取消", "Cancel")}</button>
          {prompt.fill && <button className="primary" onClick={() => { setPrompt(null); prompt.fill?.run(); }}>{prompt.fill.title}</button>}
          <button className={prompt.fill ? "pp-button" : "primary"} onClick={() => { setPrompt(null); prompt.accept(); }}>{prompt.confirm}</button>
        </div>
      </div> : <>
        {(busy || result) && <div className="macro-status" ref={status} tabIndex={-1}
          role={result?.error ? "alert" : "status"} data-error={result?.error}>
          {busy ? t("处理中…", "Working…") : result?.text}
        </div>}
        {result?.entries ? <button type="button" className="primary" autoFocus onClick={close}>{t("完成", "Done")}</button> : <>
          {busy && normalJob.current ? <button className="pp-button" onClick={close}>{t("取消", "Cancel")}</button>
            : busy && folderJob.current
            ? <button className="pp-button" disabled={stopping} onClick={close}>{stopping
              ? t("正在完成当前文件…", "Finishing current file…") : t("停止批处理", "Stop batch")}</button>
            : <button ref={batchButton} className="pp-button" disabled={busy || !canRun} onClick={chooseFolder}><Folder />{t("文件夹批处理…", "Batch folder…")}</button>}
          <button ref={runButton} className="primary" disabled={busy || !canRun || !doc || (!!transforms.steps.length && !current?.after)}
            onClick={runCurrent}><Play size={14} />{t("对当前工程运行", "Run on project")}</button>
        </>}
      </>}
    </div>
    </>}
  </Dialog>;
}

export default MacroDialog;
