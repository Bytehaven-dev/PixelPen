import { useEffect, useRef, useState } from "react";
import { CheckCircle2, FolderOpen, Images, Play, XCircle } from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import * as bridge from "../core/bridge";
import type { AssetOutput, StylePipelineOptions, StylePipelineReport } from "../core/bridge";
import type { OutlineMode, PixelDocument } from "../core/types";
import { Dialog, label } from "../ui";
import { ColorChipInput, ScrubNumber, SegmentedControl, ToggleSwitch } from "./ui/Controls";

export type StylePipelineDialogProps = {
  doc?: PixelDocument | null;
  onClose: () => void;
  onDone?: (message: string) => void;
};

export function StylePipelineDialog({ doc, onClose, onDone }: StylePipelineDialogProps) {
  const runtime = isTauri();
  const [inputPath, setInputPath] = useState("");
  const [outputDir, setOutputDir] = useState("");
  const [useTargetSize, setUseTargetSize] = useState(true);
  const [targetSide, setTargetSide] = useState(32);
  const [smartSlice, setSmartSlice] = useState(false);
  const [useMasterPalette, setUseMasterPalette] = useState(Boolean(doc?.palette.length));
  const [snapAlpha, setSnapAlpha] = useState(true);
  const [cleanupSize, setCleanupSize] = useState(1);
  const [addOutline, setAddOutline] = useState(true);
  const [outlineMode, setOutlineMode] = useState<OutlineMode>("selOut");
  const [outlineColor, setOutlineColor] = useState("#181425");
  const [autoTrim, setAutoTrim] = useState(false);
  const [exportPng, setExportPng] = useState(true);
  const [working, setWorking] = useState<"preview" | "run">();
  const running = Boolean(working);
  const [plan, setPlan] = useState<AssetOutput[]>();
  const [report, setReport] = useState<StylePipelineReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const resultRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setPlan(undefined);
    setReport(null);
    setError(null);
  }, [inputPath, outputDir, exportPng]);
  useEffect(() => {
    if (plan || report || error) resultRef.current?.scrollIntoView({ block: "nearest" });
  }, [plan, report, error]);

  async function pickPath(directory: boolean, setter: (v: string) => void) {
    if (!runtime) return;
    setError(null);
    try {
      const picked = await open({
        directory,
        multiple: false,
        filters: directory ? undefined : [{ name: "Images / Projects", extensions: ["png", "gif", "ase", "aseprite", "pxp"] }],
      });
      if (typeof picked === "string") setter(picked);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      setError(label("无法打开选择器，请重试或手动输入路径。", "Couldn't open the picker. Retry or enter the path manually.") + " " + reason);
    }
  }

  async function handleRun(preview = false) {
    if (running) return;
    setError(null);
    setReport(null);
    if (preview) setPlan(undefined);
    if (!runtime) {
      setError(label("请在桌面端批量整理素材。", "Open the desktop app to batch process assets."));
      return;
    }
    if (!inputPath.trim() || !outputDir.trim()) {
      setError(label("请先选择输入素材目录/文件与输出目录。", "Please select both input path and output directory."));
      return;
    }
    setWorking(preview ? "preview" : "run");
    try {
      const options: StylePipelineOptions = {
        inputPath: inputPath.trim(),
        outputDir: outputDir.trim(),
        targetSide: useTargetSize ? targetSide : null,
        smartSlice,
        palette: useMasterPalette && doc?.palette.length ? [...doc.palette] : [],
        snapAlpha,
        cleanupMaxIsland: cleanupSize,
        outlineColor: addOutline ? outlineColor : null,
        outlineMode,
        autoTrimMargin: autoTrim ? 1 : null,
        exportPng,
      };
      if (preview) {
        setPlan(await bridge.previewStylePipeline(options));
        return;
      }
      const res = await bridge.runStylePipeline(options, plan);
      setPlan(undefined);
      setReport(res);
      onDone?.(label(
        `批量整理素材 · ${res.succeeded} 成功 · ${res.failed} 失败`,
        `Batch process assets · ${res.succeeded} succeeded · ${res.failed} failed`,
      ));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setWorking(undefined);
    }
  }

  return (
    <Dialog
      title={label("批量整理素材", "Batch process assets")}
      icon={Images}
      close={() => { if (!running) onClose(); }}
      className="pp-pipeline-dialog"
    >
      <form
        className="dialog-form pp-fixed-form"
        onSubmit={(e) => {
          e.preventDefault();
          void handleRun();
        }}
      >
        <div className="pp-fixed-body" inert={running}>

        <div className="pp-pipeline-path-row">
          <label className="grow">
            {label("输入文件或目录（不含子目录）", "Input file or folder (no subfolders)")}
            <input
              type="text"
              value={inputPath}
              placeholder="PNG / GIF / Aseprite / PXP"
              onChange={(e) => setInputPath(e.currentTarget.value)}
            />
          </label>
          {runtime && (
            <div className="pp-pipeline-pickers">
              <button type="button" className="pp-panel-btn" onClick={() => void pickPath(true, setInputPath)}>
                <FolderOpen size={13} />{label("目录", "Folder")}
              </button>
              <button type="button" className="pp-panel-btn" onClick={() => void pickPath(false, setInputPath)}>
                {label("单文件", "File")}
              </button>
            </div>
          )}
        </div>

        <div className="pp-pipeline-path-row">
          <label className="grow">
            {exportPng ? label("输出目录（新建 PXP 和 PNG 副本）", "Output folder (new PXP and PNG copies)") : label("输出目录（仅新建 PXP 副本）", "Output folder (new PXP copies only)")}
            <input
              type="text"
              value={outputDir}
              placeholder={label("选择输出目录…", "Choose output directory…")}
              onChange={(e) => setOutputDir(e.currentTarget.value)}
            />
          </label>
          {runtime && (
            <div className="pp-pipeline-pickers">
              <button type="button" className="pp-panel-btn" onClick={() => void pickPath(true, setOutputDir)}>
                <FolderOpen size={13} />{label("选择", "Browse")}
              </button>
            </div>
          )}
        </div>

        <div className="pp-pipeline-options">
          <div className="pp-pipeline-opt-row">
            <ToggleSwitch
              checked={useTargetSize}
              label={label("像素化下采样到统一最长边", "Pixelate downsample max side")}
              onChange={setUseTargetSize}
            />
            {useTargetSize && (
              <SegmentedControl
                size="xs"
                ariaLabel={label("目标像素边长", "Target pixel side")}
                value={String(targetSide)}
                options={[
                  { value: "16", label: "16px" },
                  { value: "32", label: "32px" },
                  { value: "48", label: "48px" },
                  { value: "64", label: "64px" },
                  { value: "128", label: "128px" },
                ]}
                onChange={(v) => setTargetSide(Number(v))}
              />
            )}
          </div>

          <div className="two-fields">
            <ToggleSwitch
              checked={useMasterPalette}
              disabled={!doc?.palette.length}
              label={label(`锁定当前工程色板（${doc?.palette.length ?? 0} 色）`, `Lock to project palette (${doc?.palette.length ?? 0})`)}
              onChange={setUseMasterPalette}
            />
            <ToggleSwitch
              checked={snapAlpha}
              label={label("消除半透明虚边（硬边缘）", "Snap semi-transparent edges")}
              onChange={setSnapAlpha}
            />
          </div>

          <div className="two-fields">
            <ToggleSwitch
              checked={smartSlice}
              label={label("自动智能切分精灵表", "Smart-slice sprite sheets")}
              onChange={setSmartSlice}
            />
            <ScrubNumber
              label={label("清理孤立杂点", "Cleanup islands")}
              unit="px"
              value={cleanupSize}
              min={0}
              max={6}
              onChange={setCleanupSize}
            />
          </div>

          <div className="pp-pipeline-opt-row">
            <ToggleSwitch
              checked={addOutline}
              label={label("统一 1px 描边", "Unified 1px outline")}
              onChange={setAddOutline}
            />
            {addOutline && (
              <SegmentedControl
                size="xs"
                ariaLabel={label("描边风格", "Outline style")}
                value={outlineMode}
                options={[
                  { value: "selOut", label: label("自适应变暗", "Sel-Out") },
                  { value: "solid", label: label("纯色描边", "Solid") },
                ]}
                onChange={(v) => setOutlineMode(v as OutlineMode)}
              />
            )}
          </div>
          {addOutline && outlineMode === "solid" && (
            <ColorChipInput label={label("描边颜色", "Outline color")} value={outlineColor} onChange={setOutlineColor} />
          )}

          <div className="two-fields">
            <ToggleSwitch
              checked={autoTrim}
              label={label("自动裁切透明边（留 1px）", "Auto-trim margins (1px)")}
              onChange={setAutoTrim}
            />
            <ToggleSwitch
              checked={exportPng}
              label={label("同步导出扁平 PNG 预览", "Also export flattened PNG")}
              onChange={setExportPng}
            />
          </div>
        </div>

        {error && <div ref={resultRef} className="field-error" role="alert" style={{ overflowWrap: "anywhere" }}>{error}</div>}

        {plan && (
          <div ref={resultRef} className="pp-pipeline-report">
            <strong className="pp-pipeline-report-head" role="status">
              {label(`${plan.length} 个素材 · 新建 ${plan.length * (exportPng ? 2 : 1)} 个文件`, `${plan.length} assets · ${plan.length * (exportPng ? 2 : 1)} new files`)}
            </strong>
            <div className="pp-pipeline-list mono" style={{ overflowWrap: "anywhere", userSelect: "text", fontSize: 11 }}>
              {plan.map(({ input, outputPxp, outputPng }) => <div key={input}>
                <strong>{input.split(/[\\/]/).pop()}</strong>
                <div>{outputPxp}</div>
                {outputPng && <div>{outputPng}</div>}
              </div>)}
            </div>
          </div>
        )}
        {report && (
          <div ref={resultRef} className="pp-pipeline-report">
            <div className="pp-pipeline-report-head mono">
              {label(`处理完成：${report.succeeded} 成功 · ${report.failed} 失败`, `Done: ${report.succeeded} ok · ${report.failed} failed`)}
            </div>
            <div className="pp-pipeline-list">
              {report.entries.map((entry, idx) => (
                <div key={idx} className={"pp-pipeline-entry" + (entry.success ? "" : " is-err")}>
                  {entry.success ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                  <span className="pp-pipeline-entry-name" title={[entry.input, entry.outputPxp, entry.outputPng].filter(Boolean).join("\n")}>{entry.input.split(/[\\/]/).pop()}</span>
                  <span className="mono pp-pipeline-entry-meta">
                    {entry.success ? `${entry.width}×${entry.height} · ${entry.frameCount}f` : (entry.error ?? "Error")}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
        </div>

        <div className="dialog-footer">
          <button type="button" className="secondary" disabled={running} onClick={onClose}>{label("关闭", "Close")}</button>
          <button type="button" className="secondary" disabled={running} onClick={() => void handleRun(true)}>
            {working === "preview" ? label("正在预览…", "Previewing…") : label("预览输出", "Preview output")}</button>
          <button type="submit" className="primary" disabled={running}>
            <Play size={13} aria-hidden="true" />
            <span>{working === "run" ? label("正在处理…", "Processing…") : label("开始整理", "Process assets")}</span>
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export default StylePipelineDialog;
