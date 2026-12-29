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
  const newFiles = (plan?.length ?? 0) * (exportPng ? 2 : 1);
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
      setError(label("请选择输入路径和输出目录。", "Choose an input file or folder and an output folder."));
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
                {label("文件", "File")}
              </button>
            </div>
          )}
        </div>

        <div className="pp-pipeline-path-row">
          <label className="grow">
            {exportPng ? label("输出目录（新建 PXP 和 PNG）", "Output folder (new PXP and PNG files)") : label("输出目录（仅新建 PXP）", "Output folder (new PXP files only)")}
            <input
              type="text"
              value={outputDir}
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
              label={label("限制最长边", "Limit longest side")}
              onChange={setUseTargetSize}
            />
            {useTargetSize && (
              <SegmentedControl
                size="xs"
                ariaLabel={label("最长边上限", "Maximum side length")}
                value={String(targetSide)}
                options={[
                  { value: "16", label: "16 px" },
                  { value: "32", label: "32 px" },
                  { value: "48", label: "48 px" },
                  { value: "64", label: "64 px" },
                  { value: "128", label: "128 px" },
                ]}
                onChange={(v) => setTargetSide(Number(v))}
              />
            )}
          </div>

          <div className="two-fields">
            <ToggleSwitch
              checked={useMasterPalette}
              disabled={!doc?.palette.length}
              label={label(`使用工程色板（${doc?.palette.length ?? 0} 色）`, `Use project palette (${doc?.palette.length ?? 0})`)}
              onChange={setUseMasterPalette}
            />
            <ToggleSwitch
              checked={snapAlpha}
              label={label("去除半透明", "Remove translucency")}
              onChange={setSnapAlpha}
            />
          </div>

          <div className="two-fields">
            <ToggleSwitch
              checked={smartSlice}
              label={label("自动切分精灵表", "Auto-slice sprite sheets")}
              onChange={setSmartSlice}
            />
            <ScrubNumber
              label={label("清理杂点 ≤", "Remove specks ≤")}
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
              label={label("1 px 描边", "1 px outline")}
              onChange={setAddOutline}
            />
            {addOutline && (
              <SegmentedControl
                size="xs"
                ariaLabel={label("描边风格", "Outline style")}
                value={outlineMode}
                options={[
                  { value: "selOut", label: label("自适应", "Adaptive") },
                  { value: "solid", label: label("纯色", "Solid") },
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
              label={label("自动裁边（留 1 px）", "Trim (1 px margin)")}
              onChange={setAutoTrim}
            />
            <ToggleSwitch
              checked={exportPng}
              label={label("导出 PNG（合并图层）", "Export flattened PNG")}
              onChange={setExportPng}
            />
          </div>
        </div>

        {error && <div ref={resultRef} className="field-error" role="alert" style={{ overflowWrap: "anywhere" }}>{error}</div>}

        {plan && (
          <div ref={resultRef} className="pp-pipeline-report">
            <strong className="pp-pipeline-report-head" role="status">
              {label(`${plan.length} 个素材 · 新建 ${newFiles} 个文件`,
                `${plan.length} ${plan.length === 1 ? "asset" : "assets"} · ${newFiles} new ${newFiles === 1 ? "file" : "files"}`)}
            </strong>
            <div className="pp-pipeline-list mono">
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
            <strong className="pp-pipeline-report-head" role="status">
              {label(`${report.succeeded} 成功 · ${report.failed} 失败`, `${report.succeeded} succeeded · ${report.failed} failed`)}
            </strong>
            <div className="pp-pipeline-list">
              {report.entries.map((entry, idx) => (
                <div key={idx} className={"pp-pipeline-entry" + (entry.success ? "" : " is-err")}>
                  {entry.success ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                  <span className="pp-pipeline-entry-name" title={[entry.input, entry.outputPxp, entry.outputPng].filter(Boolean).join("\n")}>{entry.input.split(/[\\/]/).pop()}</span>
                  <span className="pp-pipeline-entry-meta">
                    {entry.success ? `${entry.width} × ${entry.height} · ` + label(`${entry.frameCount} 帧`, `${entry.frameCount} ${entry.frameCount === 1 ? "frame" : "frames"}`)
                      : (entry.error ?? label("处理失败", "Processing failed"))}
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
            {working === "preview" ? label("正在检查…", "Checking…") : label("输出清单", "Output files")}</button>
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
