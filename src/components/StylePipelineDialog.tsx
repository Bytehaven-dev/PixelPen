import { useState } from "react";
import { CheckCircle2, FolderOpen, Play, Sparkles, XCircle } from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import * as bridge from "../core/bridge";
import type { StylePipelineReport } from "../core/bridge";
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
  const [running, setRunning] = useState(false);
  const [report, setReport] = useState<StylePipelineReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function pickPath(directory: boolean, setter: (v: string) => void) {
    if (!runtime) return;
    const picked = await open({
      directory,
      multiple: false,
      filters: directory ? undefined : [{ name: "Images / Projects", extensions: ["png", "gif", "ase", "aseprite", "pxp"] }],
    });
    if (typeof picked === "string") setter(picked);
  }

  async function handleRun() {
    setError(null);
    setReport(null);
    if (!runtime) {
      setError(label("批量磁盘风格管线需在桌面端运行（或通过 CLI `PixelPen --cli unify-assets` / MCP `pixelpen_unify_assets` 调用）。",
        "Batch disk pipeline requires the desktop app (or CLI `PixelPen --cli unify-assets` / MCP `pixelpen_unify_assets`)."));
      return;
    }
    if (!inputPath.trim() || !outputDir.trim()) {
      setError(label("请先选择输入素材目录/文件与输出目录。", "Please select both input path and output directory."));
      return;
    }
    setRunning(true);
    try {
      const res = await bridge.runStylePipeline({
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
      });
      setReport(res);
      onDone?.(label(
        `风格统一完成：成功 ${res.succeeded}/${res.processed} 个素材`,
        `Style pipeline finished: ${res.succeeded}/${res.processed} assets unified`,
      ));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  }

  return (
    <Dialog
      title={label("批量 AI 资产风格统一管线", "Batch AI Asset Style-Unification Pipeline")}
      icon={Sparkles}
      close={onClose}
      className="pp-pipeline-dialog"
    >
      <form
        className="dialog-form pp-fixed-form"
        onSubmit={(e) => {
          e.preventDefault();
          void handleRun();
        }}
      >
        <div className="pp-fixed-body">
          <p className="confirm-message" style={{ margin: 0, paddingBottom: 2 }}>
          {label(
            "将一批外部生图模型产出的高分辨率 PNG 一键完成「智能切帧 → 像素化下采样 → 主调色板量化 + 硬边缘 → 清理孤立杂点 → 统一 1px 描边 → 输出 .pxp 与 PNG」。",
            "Turns raw AI-generated PNGs into cohesive game-ready pixel art in one pass: smart-slice, majority-vote pixelation, palette lock + hard alpha, stray cleanup, unified 1px outline, and .pxp/PNG output.",
          )}
        </p>

        <div className="pp-pipeline-path-row">
          <label className="grow">
            {label("输入素材目录或单个文件", "Input folder or asset file")}
            <input
              type="text"
              value={inputPath}
              placeholder={label("选择含 PNG / GIF / Aseprite 的目录…", "Folder containing PNG / GIF / Aseprite…")}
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
            {label("输出目录（生成 .pxp 与预览 PNG）", "Output directory (.pxp + PNG)")}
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

        {error && <p className="field-error" role="alert">{error}</p>}

        {report && (
          <div className="pp-pipeline-report">
            <div className="pp-pipeline-report-head mono">
              {label(`处理完成：${report.succeeded} 成功 · ${report.failed} 失败`, `Done: ${report.succeeded} ok · ${report.failed} failed`)}
            </div>
            <div className="pp-pipeline-list">
              {report.entries.map((entry, idx) => (
                <div key={idx} className={"pp-pipeline-entry" + (entry.success ? "" : " is-err")}>
                  {entry.success ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                  <span className="pp-pipeline-entry-name">{entry.input.split(/[\\/]/).pop()}</span>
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
          <button type="button" className="secondary" onClick={onClose}>{label("关闭", "Close")}</button>
          <button type="submit" className="primary" disabled={running}>
            <Play size={13} aria-hidden="true" />
            <span>{running ? label("正在批量处理…", "Processing…") : label("开始批量统一风格", "Run style pipeline")}</span>
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export default StylePipelineDialog;
