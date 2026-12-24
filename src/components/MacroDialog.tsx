import { useLayoutEffect, useRef, useState } from "react";
import { ArrowRight, ChevronLeft, ChevronRight, CircleOff, Download, Eye, Folder, Package, Play, Plus, Power, Save, Search, Trash2, Upload, X } from "lucide-react";
import { Artwork, FrameThumbnail } from "../Artwork";
import { runMacro } from "../core/bridge";
import type { MacroDef } from "../core/bridge";
import {
  createMacroDraft, installPack, macroFromDraft, MACRO_FILE_SUFFIX, MAX_IMPORT_BYTES, PACK_FILE_SUFFIX,
  parseActionPack, parseMacroFile, previewAction, saveAction, writesFiles,
} from "../core/macros";
import type { actionGroups, ActionPack, MacroDraft, MacroLibrary } from "../core/macros";
import type { Locale } from "../core/settings";
import type { PixelDocument } from "../core/types";
import { MacroSteps } from "./MacroSteps";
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
  onRunFolder: (folder: string, definition: MacroDef) => Promise<string>;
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
  return <section className="macro-preview">
    <figure>
      <div className="checker checker-slate">{thumbnail(doc)}</div>
      <figcaption>{t("原图", "Before")} · {doc.width} × {doc.height}</figcaption>
    </figure>
    <ArrowRight size={15} />
    <figure>
      <div className="checker checker-slate">{after ? thumbnail(after) : <Eye size={20} />}</div>
      <figcaption>{after ? t("效果", "After") + " · " + after.width + " × " + after.height : t("等待预览", "Preview")}</figcaption>
    </figure>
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
  onSaveFile, onClose, locale,
}: MacroDialogProps) {
  const t: Translate = (zh, en) => locale === "en-US" ? en : zh;
  const dialog = useRef<HTMLDialogElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const job = useRef(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ text: string; error?: boolean } | null>(null);
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [query, setQuery] = useState("");
  const [source, setSource] = useState(initial);
  const [draft, setDraft] = useState(() => createMacroDraft(initial));
  const [preview, setPreview] = useState<{ before: PixelDocument; after: PixelDocument }>();
  const after = preview?.before === doc ? preview.after : undefined;
  const definition = macroFromDraft(draft);
  const transforms = previewAction(definition);
  const hasExport = writesFiles(definition);
  const personal = library.saved.includes(source);
  const dirty = JSON.stringify(definition) !== JSON.stringify(source);
  const canRun = definition.steps.length > 0;
  const closeLabel = t("关闭动作扩展库", "Close action library");

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  function select(action: MacroDef) {
    setSource(action);
    setDraft(createMacroDraft(action));
    setPreview(undefined);
    setResult(null);
  }

  function change(next: MacroDraft) {
    setDraft(next);
    setPreview(undefined);
    setResult(null);
  }

  function leave(accept: () => void) {
    if (busy) return;
    if (!dirty) { accept(); return; }
    setPrompt({ message: t("当前动作的修改尚未保存。放弃修改？", "Discard unsaved changes to this action?"),
      confirm: t("放弃修改", "Discard"), accept });
  }

  function close() {
    if (prompt) setPrompt(null);
    else leave(onClose);
  }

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
    const apply = () => void run(async () => {
      await onRunCurrent(definition, hasExport ? undefined : after);
      setPreview(undefined);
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
      const warning = (transforms.steps.length ? t("将改写目录中的 PXP 工程，请先备份。", "Project files will be overwritten. Back up this folder first. ") : "")
        + (hasExport ? t("将同步全部预设并覆盖同名导出文件。", "All export profiles will run and matching files will be overwritten.") : "");
      setPrompt({ message: folder + " · " + warning, confirm: t("确认批处理", "Confirm batch"),
        accept: () => void run(() => onRunFolder(folder, definition)) });
      return null;
    });
  }

  const search = query.trim().toLowerCase();
  function list(name: string, actions: MacroDef[], pack?: MacroLibrary["packs"][number]) {
    const matches = actions.filter((item) => (name + " " + item.name).toLowerCase().includes(search));
    if (search && !matches.length) return null;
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
      {!matches.length && <small>{t("保存后可用 Ctrl+K 搜索", "Save to search via Ctrl+K")}</small>}
      {pack?.enabled !== false && matches.map((action) => <button key={action.name} className="macro-item"
        aria-pressed={source === action} title={action.name} onClick={() => leave(() => select(action))}>
        <span>{action.name}</span>{writesFiles(action) && <Upload size={12} aria-label={t("包含导出", "Exports files")} />}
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
    <div className="macro-layout" inert={busy || !!prompt}>
      <aside className="macro-library">
        <label className="macro-search">
          <Search size={14} />
          <input type="search" placeholder={t("搜索动作或扩展包", "Search actions and packs")}
            value={query} onChange={(event) => setQuery(event.target.value)} />
        </label>
        <div className="macro-groups">
          {search && ![...groups, ...library.packs].some((group) => group.actions.some((action) => (group.name + " " + action.name).toLowerCase().includes(search))) && <small>{t("没有匹配的动作", "No matching actions")}</small>}
          {list(groups[0].name, library.saved)}
          {library.packs.map((pack) => list(pack.name, pack.actions, pack))}
          {list(groups[1].name, groups[1].actions)}
        </div>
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
      <div className="macro-editor">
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
          <span>{t("自上而下处理整个工程", "Runs top to bottom across the project")}</span>
        </div>
        <MacroSteps draft={draft} change={change} t={t} />
        {doc && <Preview doc={doc} variant={variant} after={after} t={t}
          normals={definition.steps.some((step) => step.kind === "generateNormals")} />}
      </div>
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
        <div className="macro-status" role={result?.error ? "alert" : "status"} data-error={result?.error}>
          {busy ? t("处理中…", "Working…") : result?.text ?? (hasExport ? t("预览会跳过文件导出", "Preview skips exports") : t("预览不会修改工程", "Preview leaves your project unchanged"))}
        </div>
        <button className="pp-button" disabled={busy || !doc || !transforms.steps.length} onClick={() => void run(async () => {
          if (!doc) return null;
          setPreview({ before: doc, after: await runMacro(doc, transforms) });
          return hasExport ? t("预览已跳过文件导出", "Exports skipped in preview") : t("预览完成，工程未修改", "Preview ready. Project unchanged.");
        })}><Eye />{t("预览", "Preview")}</button>
        <button className="pp-button" disabled={busy || !canRun} onClick={chooseFolder}><Folder />{t("文件夹批处理…", "Batch folder…")}</button>
        <button className="primary" disabled={busy || !canRun || !doc} onClick={runCurrent}><Play size={14} />{t("对当前工程运行", "Run on project")}</button>
      </>}
    </div>
  </dialog>;
}

export default MacroDialog;
