import { useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import type { Ref } from "react";
import { ArrowRight, ChevronLeft, ChevronRight, CircleOff, Download, Folder, FolderOpen, Package, Play, Plus, Power, Save, Trash2, Upload, X } from "lucide-react";
import { SearchField } from "../ui";
import { Artwork, FrameThumbnail } from "../Artwork";
import { runMacro } from "../core/bridge";
import type { FolderMacroEntry, MacroDef } from "../core/bridge";
import { FolderMacroResults, FolderMacroReview } from "./FolderMacroReview";
import {
  createMacroDraft, createMacroPreview, installPack, macroFromDraft, MACRO_FILE_SUFFIX, MAX_IMPORT_BYTES, PACK_FILE_SUFFIX,
  parseActionPack, parseMacroFile, previewAction, saveAction, writesFiles,
} from "../core/macros";
import type { actionGroups, ActionPack, FolderMacroReport, MacroDraft, MacroLibrary, MacroPreview } from "../core/macros";
import type { Locale } from "../core/settings";
import type { PixelDocument } from "../core/types";
import { macroStepNames, MacroSteps } from "./MacroSteps";
import "./panels.css";
import "./macroLibrary.css";

type MacroDialogProps = {
  initial: MacroDef;
  library: MacroLibrary;
  groups: ReturnType<typeof actionGroups>;
  onLibraryChange: (next: MacroLibrary) => void;
  doc: PixelDocument | null;
  variant: string | null;
  onRunCurrent: (definition: MacroDef, preview?: PixelDocument) => Promise<void>;
  onChooseFolder: () => Promise<string | null>;
  onReviewFolder: (folder: string, definition: MacroDef) => Promise<FolderMacroEntry[]>;
  onRunFolder: (folder: string, definition: MacroDef, selected: FolderMacroEntry[], signal: AbortSignal,
    onReport: (report: FolderMacroReport) => void) => Promise<string>;
  closeRequest?: Ref<() => void>;
  onOrganizeAssets?: () => void;
  onSaveFile: (definition: MacroDef) => Promise<boolean>;
  onClose: () => void;
  locale: Locale;
};
type Prompt = { message: string; confirm: string; accept: () => void; pack?: ActionPack };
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
  const dialog = useRef<HTMLDialogElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const batchButton = useRef<HTMLButtonElement>(null);
  const job = useRef(false);
  const folderJob = useRef<AbortController | null>(null);
  const [stopping, setStopping] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ text: string; error?: boolean; entries?: FolderMacroReport["entries"] } | null>(null);
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [folderReview, setFolderReview] = useState<{ root: string; entries: FolderMacroEntry[] }>();
  const [query, setQuery] = useState("");
  const [source, setSource] = useState(initial);
  const [draft, setDraft] = useState(() => createMacroDraft(initial));
  const [renderer] = useState(() => createMacroPreview(runMacro));
  const [preview, setPreview] = useState<MacroPreview & { before: PixelDocument; steps: MacroDraft["steps"] }>();
  const current = preview?.before === doc && preview.steps === draft.steps ? preview : undefined;
  const definition = macroFromDraft(draft);
  const transforms = previewAction(definition);
  const hasExport = writesFiles(definition);
  const personal = library.saved.includes(source);
  const dirty = JSON.stringify(definition) !== JSON.stringify(source);
  const canRun = definition.steps.length > 0;
  const closeLabel = t("关闭动作扩展库", "Close action library");
  const names = macroStepNames(t);

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => { folderJob.current?.abort(); element.close(); };
  }, []);

  useLayoutEffect(() => {
    const steps = draft.steps;
    setPreview(undefined);
    if (!doc) return;
    // Renaming a preset or switching the displayed frame doesn't change the processed pixels.
    renderer.request(doc, macroFromDraft({ name: "", steps }), (value) => setPreview({ before: doc, steps, ...value }));
    return renderer.cancel;
  }, [renderer, doc, draft.steps]);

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
    if (folderJob.current) {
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

  function saveLocal() {
    void run(() => {
      const next = saveAction(library, definition, personal ? source : null, locale);
      onLibraryChange(next);
      setSource(next.saved.find((item) => item.name === definition.name)!);
      setDraft({ ...draft, name: definition.name });
      setQuery("");
      return t("已保存到我的动作", "Saved to My actions");
    });
  }

  function loadFile(file: File) {
    void run(async () => {
      const filename = file.name.toLowerCase();
      if (file.size > MAX_IMPORT_BYTES) throw new Error(t("导入文件不能超过 512 KB。", "Import files up to 512 KB."));
      if (filename.endsWith(MACRO_FILE_SUFFIX)) {
        const action = parseMacroFile(await file.text(), locale);
        select(action);
        return t("已载入草稿，保存到本机后可在命令面板运行。", "Draft loaded. Save locally to use it in the command palette.");
      }
      if (!filename.endsWith(PACK_FILE_SUFFIX)) throw new Error(t("请选择 .pxmacro.json 或 .pxpack.json 文件。", "Select a .pxmacro.json or .pxpack.json file."));
      const pack = parseActionPack(await file.text(), locale);
      const existing = library.packs.find((item) => item.id === pack.id);
      setPrompt({
        pack, message: existing ? t("替换已安装的动作包", "Replace installed pack") + " · " + existing.name + " " + existing.version : t("安装到本机", "Install on this device"),
        confirm: existing ? t("确认替换", "Replace") : t("安装动作包", "Install pack"),
        accept: () => void run(() => {
          onLibraryChange(installPack(library, pack));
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
    const apply = () => void run(() => {
      onLibraryChange({ ...library, packs: remove ? library.packs.filter((item) => item !== pack)
        : library.packs.map((item) => item === pack ? { ...item, enabled: !item.enabled } : item) });
      if (active) select(library.saved[0] ?? groups[1].actions[0]);
      return null;
    });
    if (remove) setPrompt({ message: t("移除整个动作包？已单独保存的动作会保留。", "Remove the pack? Saved copies will be kept.") + " · " + pack.name,
      confirm: t("移除动作包", "Remove pack"), accept: apply });
    else if (active) leave(apply);
    else apply();
  }

  function runCurrent() {
    if (current?.error || (transforms.steps.length && !current?.after)) return;
    const apply = () => void run(async () => {
      await onRunCurrent(definition, hasExport ? undefined : current?.after);
      return t("动作已完成", "Action complete");
    });
    if (hasExport) setPrompt({
      message: t("将同步当前工程的全部导出预设，同名文件会被覆盖。撤销无法恢复导出文件。", "Sync all export profiles? Replaced files cannot be restored with Undo.")
        + " " + (doc?.exportProfiles.map((profile) => profile.outputDir).join(" · ") || t("当前工程没有导出预设。", "This project has no export profiles.")),
      confirm: t("确认运行", "Confirm run"), accept: apply,
    });
    else apply();
  }

  function chooseFolder() {
    void run(async () => {
      const folder = await onChooseFolder();
      if (!folder) return null;
      const entries = await onReviewFolder(folder, definition);
      setFolderReview({ root: folder, entries });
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
        aria-pressed={source === action} title={action.steps.map((step) => names[step.kind]).join(" → ")} onClick={() => leave(() => select(action))}>
        <span className="macro-item-title"><span>{action.name}</span>
          {actions === groups[1].actions && <small aria-hidden="true" className="macro-recipe">{action.steps.map(step => names[step.kind]).join(" → ")}</small>}
        </span>{writesFiles(action) && <Upload size={12} aria-label={t("包含导出", "Exports files")} />}
        <small>{action.steps.length}</small>
      </button>)}
    </section>;
  }

  return <dialog ref={dialog} className="dialog pp-dialog pp-macro" aria-labelledby="macro-title" data-shortcuts-local
    onCancel={(event) => { event.preventDefault(); close(); }}>
    <div className="pp-panel-head">
      <h2 id="macro-title"><Package size={17} />{t("动作扩展库", "Action library")}</h2>
      <button type="button" className="pp-icon" disabled={busy} aria-label={closeLabel} onClick={close}><X /></button>
    </div>
    {folderReview ? <FolderMacroReview {...folderReview} t={t} modifies={!!transforms.steps.length} exportsFiles={hasExport}
      onCancel={() => setFolderReview(undefined)} onConfirm={(selected) => {
        setFolderReview(undefined);
        void run(async () => {
          const controller = new AbortController();
          folderJob.current = controller;
          setStopping(false);
          try {
            await onRunFolder(folderReview.root, definition, selected, controller.signal, setResult);
            return null;
          } finally { folderJob.current = null; }
        });
      }} /> : <>
    <div className="macro-layout" inert={busy || !!prompt}>
      <aside className="macro-library">
        <SearchField value={query} onChange={setQuery} placeholder={t("搜索动作或扩展包", "Search actions and packs")} />
        <div className="macro-groups">
          {search && ![...groups, ...library.packs].some((group) => group.actions.some((action) => (group.name + " " + action.name).toLowerCase().includes(search))) && <small>{t("没有匹配的动作", "No matching actions")}</small>}
          {list(groups[0].name, library.saved)}
          {library.packs.map((pack) => list(pack.name, pack.actions, pack))}
          {list(groups[1].name, groups[1].actions)}
        </div>
        {onOrganizeAssets && <button className="pp-button macro-organize" onClick={() => leave(onOrganizeAssets)}>
          <FolderOpen />{t("批量整理素材…", "Batch process assets…")}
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
          <button className="pp-button" disabled={!canRun} onClick={() => void run(async () =>
            await onSaveFile(definition) ? t("动作宏已导出", "Macro exported") : null)}>
            <Upload />{t("导出…", "Export…")}
          </button>
          {personal && <button className="pp-icon" aria-label={t("删除动作", "Delete action")} onClick={() => setPrompt({
            message: t("删除本机动作？", "Delete this local action?") + " · " + source.name,
            confirm: t("删除", "Delete"), accept: () => void run(() => {
              const saved = library.saved.filter((item) => item !== source);
              onLibraryChange({ ...library, saved });
              select(saved[0] ?? groups[1].actions[0]);
              return null;
            }),
          })}><Trash2 /></button>}
        </div>
        <div className="macro-subhead">
          <b>{t("执行步骤", "Steps")} · {definition.steps.length}</b>
          <span>{t("范围 · 整个工程", "Scope · Entire project")}</span>
        </div>
        <MacroSteps draft={draft} change={change} t={t} />
        {doc && transforms.steps.length > 0 && <Preview doc={doc} variant={variant} after={current?.after} t={t}
          normals={transforms.steps.some((step) => step.kind === "generateNormals")} />}
        {current?.error && <div className="macro-status" role="alert" data-error>
          {t("预览失败", "Preview failed")} · {current.error}
        </div>}
      </div>}
    </div>
    <div className="macro-footer">
      {prompt ? <div className="macro-confirm" role="alertdialog" aria-label={prompt.message}>
        {prompt.pack && <div className="macro-pack-summary">
          <strong>{prompt.pack.name} · {prompt.pack.version}</strong> <small>{prompt.pack.id}</small>
          {prompt.pack.description && <p>{prompt.pack.description}</p>}
          <ul>{prompt.pack.actions.map((action) => <li key={action.name}>{action.name} · {action.steps.length} {t("步", "steps")}
            {writesFiles(action) && <b> · {t("包含文件导出", "Writes exports")}</b>}</li>)}</ul>
        </div>}
        <div className="macro-confirm-line">
          <span>{prompt.message}</span>
          <button className="pp-button" autoFocus onClick={() => setPrompt(null)}>{t("取消", "Cancel")}</button>
          <button className="primary" onClick={() => { setPrompt(null); prompt.accept(); }}>{prompt.confirm}</button>
        </div>
      </div> : <>
        {(busy || result) && <div className="macro-status" role={result?.error ? "alert" : "status"} data-error={result?.error}>
          {busy ? t("处理中…", "Working…") : result?.text}
        </div>}
        {result?.entries ? <button type="button" className="primary" autoFocus onClick={close}>{t("完成", "Done")}</button> : <>
          {busy && folderJob.current
            ? <button className="pp-button" disabled={stopping} onClick={close}>{stopping
              ? t("正在完成当前文件…", "Finishing current file…") : t("停止批处理", "Stop batch")}</button>
            : <button ref={batchButton} className="pp-button" disabled={busy || !canRun} onClick={chooseFolder}><Folder />{t("文件夹批处理…", "Batch folder…")}</button>}
          <button className="primary" disabled={busy || !canRun || !doc || (!!transforms.steps.length && !current?.after)}
            onClick={runCurrent}><Play size={14} />{t("对当前工程运行", "Run on project")}</button>
        </>}
      </>}
    </div>
    </>}
  </dialog>;
}

export default MacroDialog;
