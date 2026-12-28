import { useEffect, useMemo, useRef, useState } from "react";
import { Download, Type } from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { downloadBlob, downloadPng } from "../Artwork";
import { BMFONT_MAX_SIDE, BMFONT_PRESET_CHARSETS, bmfontAtlasPreview, bmfontDownloadStem, buildBmfontAtlas, renderBmfontSample } from "../core/bmfont";
import * as bridge from "../core/bridge";
import type { PixelDocument } from "../core/types";
import { Dialog, label } from "../ui";
import { ScrubNumber, ToggleSwitch, VisualSelect } from "./ui/Controls";

export type BmfontDialogProps = {
  doc: PixelDocument;
  onClose: () => void;
  onDone?: (message: string) => void;
};

export function BmfontDialog({ doc, onClose, onDone }: BmfontDialogProps) {
  const [fontName, setFontName] = useState(() => {
    const clean = doc.name.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
    return clean || "PixelFont";
  });
  const [preset, setPreset] = useState("digits");
  const [charset, setCharset] = useState(BMFONT_PRESET_CHARSETS[0].charset);
  const [autoAdvance, setAutoAdvance] = useState(true);
  const [letterSpacing, setLetterSpacing] = useState(1);
  const maxSpaceAdvance = doc.width * 2;
  const [customSpaceAdvance, setSpaceAdvance] = useState<number>();
  const spaceAdvance = Math.min(maxSpaceAdvance, customSpaceAdvance ?? Math.max(3, Math.round(doc.width * 0.45)));
  const [padding, setPadding] = useState(1);
  const [sampleText, setSampleText] = useState("+1280! 99.5");
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<bridge.BmfontExportPayload>();
  useEffect(() => { setReview(undefined); }, [doc]);
  const [error, setError] = useState<string | null>(null);
  const sampleCanvasRef = useRef<HTMLCanvasElement>(null);
  const atlasCanvasRef = useRef<HTMLCanvasElement>(null);
  const runtime = isTauri();
  const safeName = runtime ? fontName.trim() || "PixelFont" : bmfontDownloadStem(fontName);

  const built = useMemo(
    () => buildBmfontAtlas(doc, {
      fontName: safeName,
      charset,
      autoAdvance,
      letterSpacing,
      spaceAdvance,
      padding,
      pngFileName: `${safeName}.png`,
    }),
    [doc, safeName, charset, autoAdvance, letterSpacing, spaceAdvance, padding],
  );

  const sample = useMemo(
    () => renderBmfontSample(built, sampleText || charset.slice(0, 12)),
    [built, sampleText, charset],
  );
  const charCount = useMemo(() => {
    let count = 0;
    for (const _ch of charset) count++;
    return count;
  }, [charset]);
  const mappedCount = Math.min(charCount, doc.frames.length);
  const duplicate = built.duplicate;
  const blocked = !!duplicate || !!built.overLimit;
  const repeated = duplicate && (duplicate.char.trim() || "U+" + duplicate.char.codePointAt(0)!.toString(16).padStart(4, "0"));

  useEffect(() => {
    const sc = sampleCanvasRef.current;
    if (sc) {
      sc.width = sample.width;
      sc.height = sample.height;
      sc.getContext("2d")?.putImageData(new ImageData(sample.pixels, sample.width, sample.height), 0, 0);
    }
  }, [sample]);

  useEffect(() => {
    const ac = atlasCanvasRef.current;
    if (ac) {
      const { width, height, pixels } = bmfontAtlasPreview(built);
      ac.width = width;
      ac.height = height;
      ac.getContext("2d")?.putImageData(new ImageData(pixels, width, height), 0, 0);
    }
  }, [built]);

  async function handleExport(confirmed?: bridge.BmfontExportPayload) {
    if (busy || blocked || (review && review !== confirmed)) return;
    setError(null);
    if (!built.glyphs.length) {
      setError(label("请填写至少 1 个字符。", "Enter at least 1 glyph character."));
      return;
    }
    setBusy(true);
    try {
      if (runtime) {
        let payload = confirmed;
        if (!payload) {
          const dir = await open({
            directory: true,
            multiple: false,
            title: label("选择位图字体导出目录", "Choose bitmap font export folder"),
          });
          if (typeof dir !== "string") return;
          const approved = await bridge.previewBmfontOutput(dir, safeName);
          payload = { outputDir: dir, approved,
            options: { fontName: safeName, charset, autoAdvance, letterSpacing, spaceAdvance, padding } };
          if (approved.some((file) => file.version !== null)) {
            setReview(payload);
            return;
          }
        }
        const res = await bridge.exportBmfontPacket(doc, payload);
        setReview(undefined);
        onDone?.(label("已导出位图字体 · ", "Exported BMFont · ") + res.fntPath);
        onClose();
      } else {
        downloadPng(built.atlasPixels, built.atlasWidth, built.atlasHeight, `${safeName}.png`);
        downloadBlob(new Blob([built.fntText], { type: "text/plain;charset=utf-8" }), `${safeName}.fnt`);
        onDone?.(label(`已下载 ${safeName}.fnt 与 ${safeName}.png`, `Downloaded ${safeName}.fnt & ${safeName}.png`));
        onClose();
      }
    } catch (err) {
      setReview(undefined);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={label("位图像素字体导出", "Export Bitmap Pixel Font")}
      icon={Type}
      close={() => { if (!busy) { if (review) setReview(undefined); else onClose(); } }}
      className="pp-bmfont-dialog"
    >
      <form
        className="dialog-form pp-fixed-form"
        onSubmit={(e) => {
          e.preventDefault();
          void handleExport();
        }}
      >
        <div className="pp-fixed-body" inert={busy || !!review}>
          <p className="confirm-message" style={{ margin: 0, paddingBottom: 2 }}>
          {label(
            `将当前工程第 1–${doc.frames.length} 帧按顺序映射为字形，导出标准 AngelCode BMFont（.fnt + .png），可直接导入 Godot FontFile 与 Unity TMP。`,
            `Maps frames 1–${doc.frames.length} in order to glyphs and exports standard AngelCode BMFont (.fnt + .png) for Godot FontFile and Unity TMP.`,
          )}
        </p>

        <div className="two-fields">
          <label>
            {label("字体名称", "Font name")}
            <input type="text" value={fontName} maxLength={64} onChange={(e) => setFontName(e.currentTarget.value)} />
          </label>
          <label>
            {label("字符集预设", "Charset preset")}
            <VisualSelect
              size="md"
              ariaLabel={label("字符集预设", "Charset preset")}
              value={preset}
              options={[
                ...BMFONT_PRESET_CHARSETS.map((p) => ({ value: p.id, label: label(p.labelZh, p.labelEn) })),
                { value: "custom", label: label("自定义字符顺序", "Custom charset") },
              ]}
              onChange={(id) => {
                setPreset(id);
                const found = BMFONT_PRESET_CHARSETS.find((p) => p.id === id);
                if (found) setCharset(found.charset);
              }}
            />
          </label>
        </div>

        <label>
          {label(`字形字符顺序（按帧映射，已匹配 ${mappedCount} / ${charCount} 字）`,
            `Glyph charset order (mapped ${mappedCount} / ${charCount})`)}
          <input
            type="text"
            className="mono"
            value={charset}
            aria-invalid={blocked}
            aria-describedby={duplicate ? "bmfont-repeat" : built.overLimit ? "bmfont-size" : undefined}
            onChange={(e) => {
              setPreset("custom");
              setCharset(e.currentTarget.value);
            }}
          />
        </label>

        {duplicate && <p className="field-error" id="bmfont-repeat" role="alert">{label(
          `字符“${repeated}”重复映射到第 ${duplicate.first + 1}、${duplicate.second + 1} 帧，请为每帧指定不同字符。`,
          `“${repeated}” maps to frames ${duplicate.first + 1} and ${duplicate.second + 1}. Use a different character for each frame.`,
        )}</p>}
        <div className="pp-bmfont-grid-controls">
          <ScrubNumber label={label("字距", "Spacing")} unit="px" value={letterSpacing} min={-4} max={16} onChange={setLetterSpacing} />
          <ScrubNumber label={label("空格宽", "Space")} unit="px" value={spaceAdvance} min={1} max={maxSpaceAdvance} onChange={setSpaceAdvance} />
          <ScrubNumber label={label("图集边距", "Padding")} unit="px" value={padding} min={0} max={8} onChange={setPadding} />
        </div>
        <ToggleSwitch
          checked={autoAdvance}
          label={label("自动裁宽（比例字距；关闭则严格等宽）", "Auto proportional advance (off = fixed monospace)")}
          onChange={setAutoAdvance}
        />

        {built.overLimit ? <p className="field-error" id="bmfont-size" role="alert">{label(
          `图集尺寸 ${built.atlasWidth} × ${built.atlasHeight} 超出单页上限 ${BMFONT_MAX_SIDE} × ${BMFONT_MAX_SIDE}。请减少字符数、边距或画布尺寸。`,
          `The ${built.atlasWidth} × ${built.atlasHeight} atlas exceeds the ${BMFONT_MAX_SIDE} × ${BMFONT_MAX_SIDE} page limit. Use fewer glyphs, less padding or a smaller canvas.`,
        )}</p> : <div className="pp-bmfont-preview-grid">
          <div className="pp-bmfont-preview-box">
            <div className="pp-bmfont-preview-head">
              <span>{label("实时打字试看", "Live typing preview")}</span>
              <input
                type="text"
                className="mono"
                value={sampleText}
                placeholder={label("输入测试文字…", "Type test string…")}
                onChange={(e) => setSampleText(e.currentTarget.value)}
              />
            </div>
            <div className="pp-bmfont-stage checker checker-slate">
              <canvas ref={sampleCanvasRef} style={{ width: sample.width * 3, height: sample.height * 3 }} />
            </div>
          </div>
          <div className="pp-bmfont-preview-box">
            <div className="pp-bmfont-preview-head">
              <span>{label("图集预览", "Atlas")}</span>
              <span className="mono">{built.atlasWidth}×{built.atlasHeight}px</span>
            </div>
            <div className="pp-bmfont-stage checker checker-slate">
              <canvas ref={atlasCanvasRef} className="pp-bmfont-atlas" />
            </div>
          </div>
        </div>}

        {error && <p className="field-error" role="alert">{error}</p>}
        </div>

        {review && <div role="alert" className="confirm-message" style={{ overflowWrap: "anywhere", maxHeight: "8em", overflowY: "auto" }}>
          <strong>{label("将覆盖以下已有文件，是否继续？", "Overwrite the following existing files?")}</strong>
          {review.approved.filter(file => file.version !== null).map(file => <div key={file.path}>{file.path}</div>)}
        </div>}
        <div className="dialog-footer">
          <button type="button" className="secondary" disabled={busy}
            onClick={() => review ? setReview(undefined) : onClose()}>{label("取消", "Cancel")}</button>
          {review ? <button type="button" className="primary" disabled={busy || blocked} onClick={(event) => { event.preventDefault(); void handleExport(review); }}>
            {label("确认覆盖并导出", "Overwrite and export")}
          </button> : <button type="submit" className="primary" disabled={busy || blocked}>
            <Download size={14} aria-hidden="true" />
            <span>{busy ? label("正在导出…", "Exporting…") : label("导出 .fnt + .png", "Export .fnt + .png")}</span>
          </button>}
        </div>
      </form>
    </Dialog>
  );
}

export default BmfontDialog;
