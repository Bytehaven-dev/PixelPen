import { useId, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import type { MacroDef, MacroStep } from "../core/bridge";
import type { Locale } from "../core/settings";
import "./panels.css";

export const MACRO_FILE_SUFFIX = ".pxmacro.json";

export type MacroDraftStep = { id: number; definition: MacroStep; enabled: boolean };
export type MacroDraft = { name: string; steps: readonly MacroDraftStep[] };

export type MacroDialogProps = {
  draft: MacroDraft;
  onDraftChange: (draft: MacroDraft) => void;
  canRunCurrent: boolean;
  onRunCurrent: (definition: MacroDef) => void | Promise<void>;
  onChooseFolder: () => Promise<string | null>;
  onRunFolder: (folder: string, definition: MacroDef) => void | Promise<void>;
  /** Return false when the user dismisses the save dialog. */
  onSaveFile?: (suggestedName: string, contents: string) => boolean | void | Promise<boolean | void>;
  onClose: () => void;
  locale?: Locale;
};

const BUILT_IN_STEPS: readonly MacroStep[] = [
  { kind: "outline", mode: "selOut", connectivity: 8, inner: false, thickness: 1, color: "#000000" },
  { kind: "cleanup", maxIslandSize: 1 },
  { kind: "generateNormals", bevel: 3 },
  { kind: "autoTrim", margin: 1 },
  { kind: "syncAllProfiles" },
];

export function createMacroDraft(definition?: MacroDef): MacroDraft {
  const enabled = definition?.steps ?? [];
  const included = new Set(enabled.map((step) => step.kind));
  const steps = [
    ...enabled.map((step) => ({ definition: step, enabled: true })),
    ...BUILT_IN_STEPS.filter((step) => !included.has(step.kind)).map((step) => ({ definition: step, enabled: false })),
  ];
  return { name: definition?.name ?? "", steps: steps.map((step, id) => ({ ...step, id })) };
}

export function macroFromDraft(draft: MacroDraft): MacroDef {
  return { name: draft.name.trim(), steps: draft.steps.filter((step) => step.enabled).map((step) => step.definition) };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isU32(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

function isMacroStep(value: unknown): value is MacroStep {
  if (!isObject(value)) return false;
  switch (value.kind) {
    case "outline": return (value.mode === "selOut" || value.mode === "solid")
      && (value.connectivity === 4 || value.connectivity === 8)
      && typeof value.inner === "boolean" && (value.thickness === 1 || value.thickness === 2)
      && typeof value.color === "string" && /^#?(?:[\da-f]{6}|[\da-f]{8})$/i.test(value.color);
    case "cleanup": return isU32(value.maxIslandSize);
    case "autoTrim": return isU32(value.margin);
    case "generateNormals": return isU32(value.bevel);
    case "syncAllProfiles": return true;
    default: return false;
  }
}

export function parseMacroFile(contents: string, locale: Locale = "zh-CN"): MacroDef {
  const english = locale === "en-US";
  let raw: unknown;
  try {
    raw = JSON.parse(contents.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error(english ? "The macro file is not valid JSON." : "动作宏文件的 JSON 格式无效。");
  }
  if (!isObject(raw) || typeof raw.name !== "string" || !Array.isArray(raw.steps)) {
    throw new Error(english ? "The macro file needs a name and a steps array." : "动作宏文件需要名称和步骤数组。");
  }
  const steps: MacroStep[] = [];
  for (const [index, step] of raw.steps.entries()) {
    if (!isMacroStep(step)) {
      throw new Error(english ? "Invalid macro step " + (index + 1) + "." : "动作宏第 " + (index + 1) + " 步无效。");
    }
    steps.push(step);
  }
  return { name: raw.name, steps };
}

function downloadMacro(name: string, contents: string) {
  const blob = new Blob([contents], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function stepDetails(step: MacroStep, english: boolean) {
  switch (step.kind) {
    case "outline": return [step.thickness + "px", step.mode === "selOut" ? "Sel-out" : step.color,
      step.inner ? (english ? "Inner" : "内侧") : (english ? "Outer" : "外侧")].join(" · ");
    case "cleanup": return "≤ " + step.maxIslandSize + " px";
    case "autoTrim": return (english ? "Margin " : "边距 ") + step.margin + "px";
    case "generateNormals": return (english ? "Bevel " : "斜面 ") + step.bevel;
    case "syncAllProfiles": return null;
  }
}

export function MacroDialog({
  draft, onDraftChange, canRunCurrent, onRunCurrent, onChooseFolder, onRunFolder,
  onSaveFile, onClose, locale = "zh-CN",
}: MacroDialogProps) {
  const english = locale === "en-US";
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const job = useRef(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ text: string; error?: boolean } | null>(null);
  const definition = macroFromDraft(draft);
  const title = english ? "Action macros" : "动作宏";
  const closeLabel = english ? "Close action macros" : "关闭动作宏";
  const names: Record<MacroStep["kind"], string> = english
    ? { outline: "Outline", cleanup: "Clean isolated pixels", generateNormals: "Generate normals for all frames", autoTrim: "Auto-Trim", syncAllProfiles: "Sync all export profiles" }
    : { outline: "自动描边", cleanup: "清理孤立噪点", generateNormals: "全帧生成法线", autoTrim: "Auto-Trim", syncAllProfiles: "同步全部导出预设" };

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  function move(index: number, delta: -1 | 1) {
    const entries = [...draft.steps];
    const other = index + delta;
    if (!entries[other]) return;
    [entries[index], entries[other]] = [entries[other], entries[index]];
    onDraftChange({ ...draft, steps: entries });
  }

  async function run(action: () => Promise<string | null>) {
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

  function save() {
    return run(async () => {
      const name = (definition.name.replace(/\.pxmacro\.json$/i, "").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
        .replace(/[.\s]+$/, "") || "PixelPen") + MACRO_FILE_SUFFIX;
      const contents = JSON.stringify(definition, null, 2) + "\n";
      if (!onSaveFile) {
        downloadMacro(name, contents);
        return null;
      }
      const saved = await onSaveFile(name, contents);
      return saved === false ? null : (english ? "Macro saved" : "动作宏已保存");
    });
  }

  return <dialog ref={dialog} className="dialog pp-dialog pp-macro" aria-labelledby={id}
    onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <div className="pp-panel-head">
      <h2 id={id}>{title}</h2>
      <button type="button" className="pp-icon" aria-label={closeLabel} title={closeLabel} onClick={onClose}>
        <X aria-hidden="true" />
      </button>
    </div>
    <label className="pp-field">{english ? "Macro name" : "宏名称"}
      <input type="text" value={draft.name} disabled={busy} onChange={(event) => onDraftChange({ ...draft, name: event.currentTarget.value })} />
    </label>
    <ol className="pp-macro-steps" aria-label={english ? "Steps in execution order" : "执行步骤顺序"}>
      {draft.steps.map(({ id, definition: step, enabled }, index) => {
        const label = names[step.kind];
        const details = stepDetails(step, english);
        return <li key={id} className="pp-macro-step">
          <label>
            <input type="checkbox" checked={enabled} disabled={busy}
              onChange={(event) => {
                const enabled = event.currentTarget.checked;
                onDraftChange({ ...draft, steps: draft.steps.map((row) => row.id === id ? { ...row, enabled } : row) });
              }} />
            <span>{label}{details && <small>{details}</small>}</span>
          </label>
          <button type="button" className="pp-icon" disabled={busy || index === 0} onClick={() => move(index, -1)}
            aria-label={(english ? "Move step up, " : "上移步骤 · ") + label}><ChevronUp aria-hidden="true" /></button>
          <button type="button" className="pp-icon" disabled={busy || index === draft.steps.length - 1} onClick={() => move(index, 1)}
            aria-label={(english ? "Move step down, " : "下移步骤 · ") + label}><ChevronDown aria-hidden="true" /></button>
        </li>;
      })}
    </ol>
    <input ref={fileInput} hidden type="file" accept=".pxmacro.json,.json" aria-label={english ? "Macro file" : "动作宏文件"}
      onChange={(event) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (!file) return;
        void run(async () => {
          if (!file.name.toLowerCase().endsWith(MACRO_FILE_SUFFIX)) {
            throw new Error(english ? "Choose a .pxmacro.json file." : "请选择 .pxmacro.json 文件。");
          }
          onDraftChange(createMacroDraft(parseMacroFile(await file.text(), locale)));
          return english ? "Macro loaded" : "动作宏已加载";
        });
      }} />
    {busy && <p className="pp-macro-status" role="status">{english ? "Working…" : "处理中…"}</p>}
    {result && <p className={"pp-macro-status" + (result.error ? " pp-error" : "")} role={result.error ? "alert" : "status"}>{result.text}</p>}
    <div className="pp-dialog-actions pp-macro-actions">
      <button type="button" className="pp-button" disabled={busy} onClick={() => fileInput.current?.click()}>{english ? "Load macro" : "加载动作宏"}</button>
      <button type="button" className="pp-button" disabled={busy} onClick={() => void save()}>{english ? "Save macro" : "保存动作宏"}</button>
      <button type="button" className="pp-button" disabled={busy || !definition.steps.length}
        onClick={() => void run(async () => {
          const folder = await onChooseFolder();
          if (!folder) return null;
          await onRunFolder(folder, definition);
          return english ? "Folder batch complete" : "文件夹批处理完成";
        })}>{english ? "Run on a folder…" : "选择文件夹批量执行"}</button>
      <button type="button" className="primary" disabled={busy || !canRunCurrent || !definition.steps.length}
        onClick={() => void run(async () => {
          await onRunCurrent(definition);
          return english ? "Macro complete" : "动作宏运行完成";
        })}>{english ? "Run on current project" : "对当前工程运行"}</button>
    </div>
  </dialog>;
}

export default MacroDialog;
