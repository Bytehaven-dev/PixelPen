import { useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent, ReactNode } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import {
  AlignCenter, AlignLeft, AlignRight, ArrowDown, ArrowDownLeft, ArrowDownRight, ArrowLeft, ArrowLeftRight,
  ArrowRight, ArrowUp, ArrowUpLeft, ArrowUpRight, Box, Boxes, CircleDot, Download, Film, FolderOpen, Gamepad2,
  Grid2X2, Image, Layers, Lock, Maximize2, Palette, Plus, Repeat2, Scissors, SlidersHorizontal, Sparkles,
  SunMedium, Type, Unlock, Wand2,
} from "lucide-react";
import { Dialog, label, templateOptions } from "./ui";
import type { TemplateKind } from "./ui";
import {
  ColorChipInput, FillSlider, ScrubNumber, SegmentedControl, ToggleChip, ToggleSwitch, VisualSelect,
} from "./components/ui/Controls";
import type { VisualSelectOption } from "./components/ui/Controls";
import {
  AspectPreview, NeighborGlyph, OutlinePlacementGlyph, PackingLayoutGlyph, TemplateGlyph,
} from "./components/ui/PixelGlyphs";
import { Artwork, decodeLocalImage } from "./Artwork";
import { clamp, normalizeColor, rgba, colorHex } from "./model";
import { shortcutCommands, shortcutLabel } from "./shortcuts";
import type { ShortcutId } from "./shortcuts";
import { rasterizePixelText } from "./core/drawing/pixelText";
import type { PixelTextOptions } from "./core/drawing/pixelText";
import { runRasterJob } from "./core/fx/rasterRunner";
import type { OperationKind, OperationValues } from "./core/fx/rasterJob";
import { applyOutline } from "./core/fx/outline";
import { removeIsolatedPixels } from "./core/fx/cleanup";
import { replaceColor } from "./core/fx/colorAdjust";
import { parseColor, unpackRgba } from "./core/palette/color";
import type { BatchCelOperation, BatchCelScope } from "./core/selection/batchTransform";
import type { SelectionStrokePlacement } from "./core/selection/modify";
import { getLocale, t } from "./core/i18n";
import type { DefaultCanvas } from "./core/settings";
import { MAX_CUSTOM_BRUSHES, MAX_SIDE } from "./core/types";
import type { ExportProfile, ExportTarget, LiveLayerFx, PackingOptions, PixelDocument, Pixels, Point } from "./core/types";
import { buildAtlasPreview } from "./core/atlasPreview";
import { detectSheetGridRects, detectSmartSheetRects, sliceSheetToDocument } from "./core/sheetSlicer";
import type { RecoverySnapshot } from "./core/bridge";

type Buttons = { cancel: () => void };
const anchorNames: readonly (readonly [string, string])[] = [
  ["左上", "Top left"], ["上方居中", "Top center"], ["右上", "Top right"],
  ["左侧居中", "Middle left"], ["中心", "Center"], ["右侧居中", "Middle right"],
  ["左下", "Bottom left"], ["下方居中", "Bottom center"], ["右下", "Bottom right"],
];
const anchorIcons = [ArrowUpLeft, ArrowUp, ArrowUpRight, ArrowLeft, CircleDot, ArrowRight, ArrowDownLeft, ArrowDown, ArrowDownRight];

function FormFooter({ cancel, label: submit = label("应用", "Apply"), disabled }: Buttons & { label?: string; disabled?: boolean }) {
  return <div className="dialog-footer"><button type="button" onClick={cancel}>{t("common.cancel")}</button>
    <button type="submit" className="primary" disabled={disabled}>{submit}</button></div>;
}

const templateSpecs: Record<TemplateKind, readonly [string, string]> = {
  sprite: ["32×32 · 角色单帧起步", "32×32 · Character starter"],
  autotile: ["16×16 · Blob 47 地形", "16×16 · Blob47 terrain"],
  dungeon: ["192×128 · 含地板瓦片集", "192×128 · Tileset included"],
  ui: ["64×64 · 预设九宫格边距", "64×64 · Nine-slice margins"],
};

export function SizeDialog({ doc, defaults, initialName, chooseTemplate, cancel, apply }: Buttons & {
  doc?: Pick<PixelDocument, "width" | "height">;
  defaults?: DefaultCanvas;
  initialName?: string;
  chooseTemplate?: (template: TemplateKind) => void;
  apply: (width: number, height: number, name: string, anchor: Point) => void;
}) {
  const [name, setName] = useState(initialName ?? t("document.untitled"));
  const [w, setW] = useState(doc?.width ?? defaults?.width ?? 32);
  const [h, setH] = useState(doc?.height ?? defaults?.height ?? 32);
  const [locked, setLocked] = useState(false);
  const [anchor, setAnchor] = useState(4);
  const aspectRef = useRef((doc?.width ?? defaults?.width ?? 32) / Math.max(1, doc?.height ?? defaults?.height ?? 32));

  function toggleLock() {
    if (!locked && w > 0 && h > 0) aspectRef.current = w / h;
    setLocked((prev) => !prev);
  }
  function updateWidth(nextW: number) {
    setW(nextW);
    if (locked && nextW > 0) setH(clamp(Math.round(nextW / aspectRef.current), 1, MAX_SIDE));
  }
  function updateHeight(nextH: number) {
    setH(nextH);
    if (locked && nextH > 0) setW(clamp(Math.round(nextH * aspectRef.current), 1, MAX_SIDE));
  }
  function swapDims() {
    const nextW = h, nextH = w;
    setW(nextW);
    setH(nextH);
    if (nextW > 0 && nextH > 0) aspectRef.current = nextW / nextH;
  }

  return <Dialog title={doc ? label("调整画布尺寸", "Resize canvas") : t("document.new")} icon={doc ? Maximize2 : Sparkles} close={cancel}>
    <form className="dialog-form" onSubmit={(event) => {
      event.preventDefault();
      apply(w, h, name.trim() || t("document.untitled"), { x: anchor % 3, y: Math.floor(anchor / 3) });
    }}>
      {!doc && <label>{label("工程名称", "Project name")}<input autoFocus value={name} maxLength={128} onChange={(e) => setName(e.currentTarget.value)} /></label>}
      <div className="pp-size-hero">
        <div className="pp-size-left">
          <span className="pp-section-caption">{label("画布尺寸", "Canvas dimensions")}</span>
          <div className="pp-dim-row">
            <ScrubNumber label="W" ariaLabel={label("宽度（px）", "Width (px)")} unit="px" min={1} max={MAX_SIDE} value={w} onChange={updateWidth} />
            <div className="pp-dim-tools">
              <button type="button" className="pp-dim-btn" aria-label={label("锁定比例", "Lock aspect ratio")}
                data-tip={label("锁定宽高比", "Lock aspect ratio")} aria-pressed={locked} onClick={toggleLock}>
                {locked ? <Lock size={12} aria-hidden="true" /> : <Unlock size={12} aria-hidden="true" />}
              </button>
              <button type="button" className="pp-dim-btn" aria-label={label("交换宽高", "Swap width and height")}
                data-tip={label("交换宽高", "Swap width & height")} onClick={swapDims}>
                <ArrowLeftRight size={12} aria-hidden="true" />
              </button>
            </div>
            <ScrubNumber label="H" ariaLabel={label("高度（px）", "Height (px)")} unit="px" min={1} max={MAX_SIDE} value={h} onChange={updateHeight} />
          </div>
          {!doc && <div className="presets" aria-label={label("画布尺寸预设", "Canvas size presets")}>{[16, 32, 48, 64, 128].map((n) =>
            <button key={n} type="button" aria-pressed={n === w && n === h} onClick={() => { setW(n); setH(n); aspectRef.current = 1; }}>{n}²</button>)}</div>}
        </div>
        <AspectPreview width={w} height={h} />
      </div>
      {doc && <div className="anchor-row">
        <div className="anchors" aria-label={label("画布锚点", "Canvas anchor")}>{anchorIcons.map((Icon, i) =>
          <button key={i} type="button" aria-label={label(...anchorNames[i])} data-tip={label(...anchorNames[i])} aria-pressed={i === anchor}
            onClick={() => setAnchor(i)}><Icon size={15} /></button>)}</div>
        <p>{label("锚点 · ", "Anchor · ")}{label(...anchorNames[anchor])}<br /><span>{label("尺寸会应用到所有帧和图层。", "Applies to all frames and layers.")}</span></p>
      </div>}
      {!doc && chooseTemplate && <>
        <span className="pp-section-caption">{label("从游戏模板快速开始", "Start from a game template")}</span>
        <div className="pp-template-grid" aria-label={label("游戏模板", "Game templates")}>
          {templateOptions().map(([kind, titleText]) => (
            <button key={kind} type="button" className="pp-template-card" onClick={() => chooseTemplate(kind)}>
              <span className="pp-template-icon"><TemplateGlyph kind={kind} /></span>
              <span className="pp-template-copy">
                <strong>{titleText.replace(/^\d+×\d+\s*·?\s*/, "")}</strong>
                <small>{label(...templateSpecs[kind])}</small>
              </span>
            </button>
          ))}
        </div>
      </>}
      <FormFooter cancel={cancel} label={doc ? label("应用尺寸", "Apply size") : label("创建画布", "Create canvas")} />
    </form>
  </Dialog>;
}

export function TextDialog({ title, label, value, cancel, apply, allowEmpty = false }: Buttons & {
  title: string; label: string; value: string; apply: (value: string) => void; allowEmpty?: boolean;
}) {
  const [text, setText] = useState(value);
  return <Dialog title={title} close={cancel}><form className="dialog-form" onSubmit={(event) => {
    event.preventDefault();
    if (allowEmpty || text.trim()) apply(text.trim());
  }}><label>{label}<input autoFocus value={text} maxLength={allowEmpty ? 1024 : 128} required={!allowEmpty}
    onChange={(event) => setText(event.currentTarget.value)} /></label>
    <FormFooter cancel={cancel} disabled={!allowEmpty && !text.trim()} /></form></Dialog>;
}

function NumberField({ label: text, value, change, min, max, step = 1, unit }: {
  label: string; value: number; change: (value: number) => void; min: number; max: number; step?: number; unit?: string;
}) {
  return <label>{text}<ScrubNumber ariaLabel={text} unit={unit} min={min} max={max} step={step} value={value} onChange={change} /></label>;
}

function Check({ label: text, checked, change }: { label: string; checked: boolean; change: (value: boolean) => void }) {
  return <ToggleSwitch label={text} checked={checked} onChange={change} />;
}

const TARGET_PAIR_LABELS: Record<ExportTarget, readonly [string, string]> = {
  "png-sheet": ["PNG 图集", "PNG sprite sheet"],
  "png-sequence": ["PNG 序列", "PNG sequence"],
  gif: ["GIF 动画", "GIF animation"],
  "godot-spriteframes": ["Godot SpriteFrames", "Godot SpriteFrames"],
  "godot-tileset": ["Godot TileSet", "Godot TileSet"],
  "unity-2d": ["Unity 2D", "Unity 2D"],
  "unreal-paper2d": ["Unreal Paper2D", "Unreal Paper2D"],
  "aseprite-json": ["Aseprite JSON", "Aseprite JSON"],
  "tiled-tsx": ["Tiled TSX", "Tiled TSX"],
  "tiled-tmx": ["Tiled TMX", "Tiled TMX"],
  "godot-tilemap": ["Godot TileMapLayer", "Godot TileMapLayer"],
  "ldtk-json": ["LDtk JSON", "LDtk JSON"],
  apng: ["APNG 动画", "APNG animation"],
  webp: ["WebP 动画", "WebP animation"],
};
function targetLabel(target: ExportTarget) {
  return label(...TARGET_PAIR_LABELS[target]);
}

export type OneOffExport = { paletteMode?: "diffuse" | "variants" | "lut"; variantId?: string; asepriteFormat?: "hash" | "array"; frame?: number };

function defaultProfile(path: string | null): ExportProfile {
  return {
    id: crypto.randomUUID(), name: targetLabel("png-sheet"), target: "png-sheet", outputDir: path ? "." : "", baseName: "",
    packingOptions: { layout: "packed", trim: true, padding: 1, extrude: 0, dedup: true, pot: false, layerSplit: "merged", scale: 1 },
    engineOptions: {}, autoSyncOnSave: false,
  };
}

export function ExportDialog({ doc, path, frame, slotItems, cancel, saveProfile, deleteProfile, run }: Buttons & {
  doc: PixelDocument; path: string | null; frame: number;
  slotItems?: boolean;
  saveProfile: (profile: ExportProfile) => void;
  deleteProfile: (id: string) => void;
  run: (profile: ExportProfile, options?: OneOffExport) => Promise<string>;
}) {
  function initialProfile() {
    if (!slotItems) return doc.exportProfiles[0] ?? defaultProfile(path);
    const base = defaultProfile(path);
    return { ...base, packingOptions: { ...base.packingOptions, layerSplit: "bySlotItem" as const } };
  }
  const [profile, setProfile] = useState<ExportProfile>(initialProfile);
  const [scope, setScope] = useState("all");
  const [oneOff, setOneOff] = useState<OneOffExport>({ paletteMode: "diffuse" });
  const [previewZoom, setPreviewZoom] = useState<"fit" | "1" | "2">("fit");
  const [showBounds, setShowBounds] = useState(true);
  const [status, setStatus] = useState<{ text: string; error: boolean }>();
  const [busy, setBusy] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const patch = (change: Partial<ExportProfile>) => setProfile((previous) => ({ ...previous, ...change }));
  const packing = (change: Partial<PackingOptions>) =>
    setProfile((previous) => ({ ...previous, packingOptions: { ...previous.packingOptions, ...change } }));
  const saved = doc.exportProfiles.some(({ id }) => id === profile.id);
  const p = profile.packingOptions;
  const mapTarget = ["tiled-tmx", "godot-tilemap", "ldtk-json"].includes(profile.target);
  const animationTarget = ["gif", "apng", "webp"].includes(profile.target);
  const absolute = /^(?:[a-z]:[\\/]|[\\/]{2}|\/)/i.test(profile.outputDir.trim());
  const canRun = profile.name.trim() && profile.outputDir.trim() && (path || absolute)
    && (!mapTarget || doc.layers.some(({ kind }) => kind === "tilemap"))
    && (p.layerSplit !== "bySlotItem" || doc.layers.some(({ groupMode }) => groupMode === "slot"))
    && [p.padding, p.extrude, p.scale, p.columns ?? 1, profile.engineOptions.ppu ?? 1].every(Number.isFinite)
    && p.padding >= 0 && p.padding <= 8 && p.extrude >= 0 && p.extrude <= 2 && p.scale >= 1 && p.scale <= 8
    && (p.columns === undefined || p.columns >= 1 && p.columns <= 512)
    && (profile.engineOptions.ppu === undefined || profile.engineOptions.ppu > 0);
  const cleaned = () => ({ ...profile, name: profile.name.trim(), outputDir: profile.outputDir.trim(), baseName: profile.baseName.trim() });
  async function execute(test: boolean) {
    if (!canRun || busy) return;
    setBusy(true);
    setStatus(undefined);
    try {
      const options = test ? undefined : { ...oneOff, frame: !mapTarget && scope === "current" ? frame : undefined };
      setStatus({ text: await run(cleaned(), options), error: false });
    } catch (error) { setStatus({ text: error instanceof Error ? error.message : String(error), error: true }); }
    finally { setBusy(false); }
  }
  async function browse() {
    setChoosing(true);
    try {
      const target = await open({ directory: true, title: label("选择导出目录", "Choose an export folder"), defaultPath: absolute ? profile.outputDir : undefined });
      if (typeof target === "string") patch({ outputDir: target });
    } catch (error) { setStatus({ text: String(error), error: true }); }
    finally { setChoosing(false); }
  }
  function changeTarget(target: ExportTarget) {
    const tile = ["godot-tileset", "tiled-tsx", "tiled-tmx", "godot-tilemap", "ldtk-json"].includes(target);
    const merged = tile || ["gif", "apng", "webp"].includes(target);
    patch({
      target,
      name: saved || (profile.name !== TARGET_PAIR_LABELS[profile.target][0] && profile.name !== TARGET_PAIR_LABELS[profile.target][1])
        ? profile.name : targetLabel(target),
      packingOptions: { ...p, ...(tile ? { layout: "grid" as const, trim: false, dedup: false, extrude: 1 } : {}),
        layerSplit: merged ? "merged" : p.layerSplit },
    });
    if (merged) setOneOff({ paletteMode: "diffuse" });
  }
  const targetOptions: VisualSelectOption<ExportTarget>[] = [
    { value: "png-sheet", label: targetLabel("png-sheet"), group: label("图像与动画", "Images & animation"), icon: <Image size={14} /> },
    { value: "png-sequence", label: targetLabel("png-sequence"), group: label("图像与动画", "Images & animation"), icon: <Boxes size={14} /> },
    { value: "gif", label: targetLabel("gif"), group: label("图像与动画", "Images & animation"), icon: <Film size={14} /> },
    { value: "apng", label: targetLabel("apng"), group: label("图像与动画", "Images & animation"), icon: <Film size={14} /> },
    { value: "webp", label: targetLabel("webp"), group: label("图像与动画", "Images & animation"), icon: <Film size={14} /> },
    { value: "aseprite-json", label: targetLabel("aseprite-json"), group: label("游戏引擎与生态", "Game engines & tools"), icon: <Box size={14} /> },
    { value: "godot-spriteframes", label: targetLabel("godot-spriteframes"), group: label("游戏引擎与生态", "Game engines & tools"), icon: <Gamepad2 size={14} /> },
    { value: "godot-tileset", label: targetLabel("godot-tileset"), group: label("游戏引擎与生态", "Game engines & tools"), icon: <Grid2X2 size={14} /> },
    { value: "godot-tilemap", label: targetLabel("godot-tilemap"), group: label("游戏引擎与生态", "Game engines & tools"), icon: <Grid2X2 size={14} /> },
    { value: "unity-2d", label: targetLabel("unity-2d"), group: label("游戏引擎与生态", "Game engines & tools"), icon: <Gamepad2 size={14} /> },
    { value: "unreal-paper2d", label: targetLabel("unreal-paper2d"), group: label("游戏引擎与生态", "Game engines & tools"), icon: <Gamepad2 size={14} /> },
    { value: "tiled-tsx", label: targetLabel("tiled-tsx"), group: label("游戏引擎与生态", "Game engines & tools"), icon: <Grid2X2 size={14} /> },
    { value: "tiled-tmx", label: targetLabel("tiled-tmx"), group: label("游戏引擎与生态", "Game engines & tools"), icon: <Grid2X2 size={14} /> },
    { value: "ldtk-json", label: targetLabel("ldtk-json"), group: label("游戏引擎与生态", "Game engines & tools"), icon: <Grid2X2 size={14} /> },
  ];
  const profileOptions: VisualSelectOption<string>[] = [
    { value: "", label: label("新预设 / 单次导出", "New profile / one-off export"), icon: <Plus size={14} /> },
    ...doc.exportProfiles.map(({ id, name }) => ({ value: id, label: name, icon: <Download size={14} /> })),
  ];
  const splitOptions: VisualSelectOption<PackingOptions["layerSplit"]>[] = [
    { value: "merged", label: label("合并可见层", "Merge visible"), icon: <Layers size={14} /> },
    { value: "byTopLevelLayer", label: label("按顶层图层", "By top-level layer"), icon: <Layers size={14} /> },
    { value: "byTag", label: label("按动画标签", "By tag"), icon: <Film size={14} /> },
    { value: "bySlotItem", label: label("按槽位部件", "By slot item"), icon: <Boxes size={14} /> },
  ];
  const layoutCards: Array<{ value: PackingOptions["layout"]; label: string }> = [
    { value: "packed", label: label("紧密打包", "Packed") },
    { value: "grid", label: label("固定网格", "Grid") },
    { value: "stripH", label: label("横向条带", "H-Strip") },
    { value: "stripV", label: label("纵向条带", "V-Strip") },
  ];
  const atlasPreview = useMemo(
    () => buildAtlasPreview(doc, p, {
      frame: !mapTarget && scope === "current" ? frame : undefined,
      variantId: oneOff.paletteMode === "diffuse" ? oneOff.variantId ?? null : null,
    }),
    [doc, p, mapTarget, scope, frame, oneOff.paletteMode, oneOff.variantId],
  );
  const atlasCanvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = atlasCanvasRef.current;
    if (!canvas) return;
    canvas.width = atlasPreview.width;
    canvas.height = atlasPreview.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.putImageData(new ImageData(new Uint8ClampedArray(atlasPreview.pixels), atlasPreview.width, atlasPreview.height), 0, 0);
  }, [atlasPreview]);
  const dedupSlots = useMemo(() => {
    const counts = new Map<number, number>();
    for (const r of atlasPreview.rects) counts.set(r.slot, (counts.get(r.slot) ?? 0) + 1);
    return counts;
  }, [atlasPreview.rects]);
  const previewScaleStyle = previewZoom === "fit"
    ? undefined
    : { width: atlasPreview.width * Number(previewZoom), height: atlasPreview.height * Number(previewZoom) };
  const vramLabel = atlasPreview.vramBytes >= 1024 * 1024
    ? `${(atlasPreview.vramBytes / (1024 * 1024)).toFixed(2)} MB`
    : `${(atlasPreview.vramBytes / 1024).toFixed(1)} KB`;

  return <Dialog title={label("导出与引擎预设", "Export and engine profiles")} icon={Download} close={cancel} className="export-dialog">
    <form className="dialog-form" onSubmit={(event) => { event.preventDefault(); void execute(false); }}>
      <div className="export-body">
      <div className="dialog-scroll" aria-busy={busy}>
        <fieldset className="export-fields" disabled={busy || choosing}>
          <div className="two-fields">
            <label>{label("工程预设", "Project profile")}<VisualSelect size="md" ariaLabel={label("工程预设", "Project profile")}
              value={saved ? profile.id : ""} options={profileOptions} onChange={(nextId) => {
                setProfile(doc.exportProfiles.find(({ id }) => id === nextId) ?? defaultProfile(path)); setStatus(undefined);
              }} /></label>
            <label>{label("预设名称", "Profile name")}<input value={profile.name} required maxLength={128} onChange={(e) => patch({ name: e.currentTarget.value })} /></label>
          </div>
          <div className="two-fields">
            <label>{label("导出目标", "Export target")}<VisualSelect size="md" ariaLabel={label("导出目标", "Export target")}
              value={profile.target} options={targetOptions} onChange={changeTarget} /></label>
            <label>{label("文件名基础", "Base filename")}<input value={profile.baseName} placeholder={doc.name} maxLength={120}
              onChange={(e) => patch({ baseName: e.currentTarget.value })} /></label>
          </div>
          <label>{label("输出目录", "Output folder")}<span className="inline-field"><input required value={profile.outputDir}
            placeholder={path ? label("输入绝对路径或相对工程目录", "Enter an absolute or project-relative path") : label("选择绝对目录", "Choose an absolute folder")}
            onChange={(e) => patch({ outputDir: e.currentTarget.value })} /><button type="button" onClick={() => void browse()}>
              <FolderOpen size={13} aria-hidden="true" /> {label("浏览", "Browse")}</button></span></label>
          {!path && profile.outputDir && !absolute && <p className="field-error">{label("请为未保存的工程选择绝对目录。", "Choose an absolute path for an unsaved project.")}</p>}
          <div className="dialog-form" style={{ gap: 6 }}>
            <span className="pp-section-caption">{label("打包布局", "Packing layout")}</span>
            <div className="pp-layout-grid" role="group" aria-label={label("打包布局", "Packing layout")}>
              {layoutCards.map((card) => (
                <button key={card.value} type="button" className="pp-layout-card" aria-pressed={p.layout === card.value}
                  onClick={() => packing({ layout: card.value })}>
                  <PackingLayoutGlyph layout={card.value} />
                  <span>{card.label}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="two-fields">
            <label>{label("尺寸约束", "Size constraint")}<SegmentedControl fullWidth size="md" ariaLabel={label("尺寸约束", "Size constraint")}
              value={p.square ? "square" : p.pot ? "pot" : "free"}
              options={[
                { value: "free", label: label("自由", "Free") },
                { value: "pot", label: "2ⁿ" },
                { value: "square", label: "1:1" },
              ]}
              onChange={(val) => packing({ pot: val === "pot", square: val === "square" })} /></label>
            <label>{label("图层拆分", "Layer split")}<VisualSelect size="md" ariaLabel={label("图层拆分", "Layer split")}
              value={p.layerSplit} disabled={mapTarget || animationTarget} options={splitOptions}
              onChange={(layerSplit) => packing({ layerSplit })} /></label>
          </div>
          <div className="export-columns">
            <NumberField label={label("间距", "Padding")} unit="px" value={p.padding} change={(padding) => packing({ padding })} min={0} max={8} />
            <NumberField label={label("边缘外扩", "Extrude")} unit="px" value={p.extrude} change={(extrude) => packing({ extrude })} min={0} max={2} />
            <NumberField label={label("放大倍数", "Scale")} unit="×" value={p.scale} change={(scale) => packing({ scale })} min={1} max={8} />
          </div>
          {p.layout === "grid" && <label>{label("网格列数", "Grid columns")}<input type="number" min={1} max={512} placeholder={label("自动", "Auto")} value={p.columns ?? ""}
            onChange={(e) => packing({ columns: e.currentTarget.value ? e.currentTarget.valueAsNumber : undefined })} /></label>}
          <div className="check-row">
            <Check label={label("裁切透明边缘", "Trim transparent edges")} checked={p.trim} change={(trim) => packing({ trim })} />
            <Check label={label("重复帧去重", "Deduplicate frames")} checked={p.dedup} change={(dedup) => packing({ dedup })} />
            <Check label={label("保存时自动同步", "Sync on save")} checked={profile.autoSyncOnSave} change={(autoSyncOnSave) => patch({ autoSyncOnSave })} />
          </div>
          {profile.target === "unity-2d" && <NumberField label={label("Unity 每单位像素（PPU）", "Unity pixels per unit (PPU)")} value={profile.engineOptions.ppu ?? 32}
            change={(ppu) => patch({ engineOptions: { ...profile.engineOptions, ppu } })} min={0.01} max={1000000} step={0.01} />}
          {profile.target.startsWith("godot-") && <label>{label("Godot 资源目录", "Godot resource folder")}<input placeholder={label("例如 res://assets/sprites", "For example, res://assets/sprites")}
            value={profile.engineOptions.resPrefix ?? ""} onChange={(e) => patch({ engineOptions: { ...profile.engineOptions,
              resPrefix: e.currentTarget.value || undefined } })} /></label>}
          <details className="export-options"><summary>{label("单次导出选项", "One-off export options")}</summary><div className="two-fields">
            <label>{label("帧范围", "Frame range")}<SegmentedControl fullWidth size="sm" ariaLabel={label("帧范围", "Frame range")}
              value={mapTarget ? "all" : scope} disabled={mapTarget}
              options={[
                { value: "all", label: label("全部帧", "All") },
                { value: "current", label: label("当前帧", "Current") },
              ]}
              onChange={setScope} /></label>
            <label>{label("配色输出", "Palette output")}<SegmentedControl fullWidth size="sm" ariaLabel={label("配色输出", "Palette output")}
              value={oneOff.paletteMode ?? "diffuse"} disabled={animationTarget || mapTarget}
              options={[
                { value: "diffuse", label: label("单套", "Single") },
                { value: "variants", label: label("全皮肤", "Skins") },
                { value: "lut", label: "LUT" },
              ]}
              onChange={(paletteMode) => setOneOff({ ...oneOff, paletteMode })} /></label>
            {doc.paletteVariants.length > 0 && oneOff.paletteMode === "diffuse" && <label>{label("皮肤", "Skin")}<VisualSelect size="md"
              ariaLabel={label("皮肤", "Skin")} value={oneOff.variantId ?? ""}
              options={[
                { value: "", label: label("主调色板", "Main palette"), icon: <Palette size={14} /> },
                ...doc.paletteVariants.map(({ id, name }) => ({ value: id, label: name, icon: <Palette size={14} /> })),
              ]}
              onChange={(val) => setOneOff({ ...oneOff, variantId: val || undefined })} /></label>}
            {profile.target === "aseprite-json" && <label>{label("Aseprite 结构", "Aseprite format")}<SegmentedControl fullWidth size="sm"
              ariaLabel={label("Aseprite 结构", "Aseprite format")} value={oneOff.asepriteFormat ?? "hash"}
              options={[{ value: "hash", label: "Hash" }, { value: "array", label: "Array" }]}
              onChange={(asepriteFormat) => setOneOff({ ...oneOff, asepriteFormat })} /></label>}
          </div></details>
          {mapTarget && !doc.layers.some(({ kind }) => kind === "tilemap") &&
            <p className="field-error">{label("工程需要瓦片地图图层。", "This export needs a tilemap layer.")}</p>}
          {p.layerSplit === "bySlotItem" && !doc.layers.some(({ groupMode }) => groupMode === "slot") &&
            <p className="field-error">{label("工程需要装备槽图层组。", "This export needs a slot group.")}</p>}
          <div className="export-profile-actions">
            {saved && <button type="button" onClick={() => { deleteProfile(profile.id); setProfile(defaultProfile(path)); setStatus(undefined); }}>{label("删除预设", "Delete profile")}</button>}
            <button type="button" disabled={!canRun} onClick={() => {
              saveProfile(cleaned()); setStatus({ text: label("已更新工程预设。保存工程即可写入文件。", "Profile updated. Save the project to write it to disk."), error: false });
            }}>{label("保存预设", "Save profile")}</button>
            <button type="button" disabled={!canRun} onClick={() => void execute(true)}>{label("测试同步", "Test sync")}</button>
          </div>
        </fieldset>
        {status && <output className={status.error ? "export-result field-error" : "export-result"} role={status.error ? "alert" : "status"}>{status.text}</output>}
      </div>
      <aside className="export-preview-pane" aria-label={label("实时图集预览", "Live atlas preview")}>
        <div className="export-preview-head">
          <strong>{label("图集打包预览", "Atlas preview")}</strong>
          <div className="export-preview-tools">
            <SegmentedControl size="xs" ariaLabel={label("预览缩放", "Preview zoom")} value={previewZoom}
              options={[
                { value: "fit", label: "Fit" },
                { value: "1", label: "1×" },
                { value: "2", label: "2×" },
              ]}
              onChange={setPreviewZoom} />
            <ToggleChip label={label("框线", "Boxes")} checked={showBounds} onChange={setShowBounds} />
          </div>
        </div>
        <div className={"export-preview-stage checker checker-slate" + (previewZoom === "fit" ? " is-fit" : "")}>
          <div className="export-preview-frame" style={previewScaleStyle ?? { aspectRatio: `${atlasPreview.width} / ${atlasPreview.height}` }}>
            <canvas ref={atlasCanvasRef} className="export-preview-canvas" />
            {showBounds && (
              <svg className="export-preview-boxes" viewBox={`0 0 ${atlasPreview.width} ${atlasPreview.height}`} preserveAspectRatio="none" aria-hidden="true">
                {atlasPreview.rects.filter((r) => r.duplicateOf === undefined).map((rect) => {
                  const shared = (dedupSlots.get(rect.slot) ?? 1) > 1;
                  return <g key={rect.slot}>
                    <rect
                      x={rect.x + 0.25}
                      y={rect.y + 0.25}
                      width={Math.max(0.5, rect.w - 0.5)}
                      height={Math.max(0.5, rect.h - 0.5)}
                      className={shared ? "atlas-box is-shared" : "atlas-box"}
                    />
                  </g>;
                })}
              </svg>
            )}
          </div>
        </div>
        <div className="export-preview-stats">
          <div>
            <span>{label("图集尺寸", "Atlas size")}</span>
            <strong className="mono">{atlasPreview.width}×{atlasPreview.height}</strong>
          </div>
          <div>
            <span>{label("空间利用率", "Occupancy")}</span>
            <strong className="mono">{atlasPreview.occupancyPct}%</strong>
          </div>
          <div>
            <span>{label("有效槽位", "Packed slots")}</span>
            <strong className="mono">
              {atlasPreview.uniqueSlots}/{atlasPreview.totalFrames}
              {atlasPreview.deduplicatedCount > 0 && ` (-${atlasPreview.deduplicatedCount})`}
            </strong>
          </div>
          <div>
            <span>{label("预计显存", "Est. VRAM")}</span>
            <strong className="mono">{vramLabel}</strong>
          </div>
        </div>
        {atlasPreview.deduplicatedCount > 0 && (
          <p className="export-preview-note">
            {label(`琥珀色框线表示去重复用槽位（节省 ${atlasPreview.deduplicatedCount} 帧空间）`,
              `Amber outlines mark deduplicated slots (${atlasPreview.deduplicatedCount} duplicate frame(s) merged)`)}
          </p>
        )}
      </aside>
      </div>
      <div className="dialog-footer"><button type="button" onClick={cancel}>{label("关闭", "Close")}</button>
        <button type="submit" className="primary" disabled={!canRun || busy || choosing}>{busy ? label("正在导出…", "Exporting…") : label("立即导出", "Export now")}</button></div>
    </form>
  </Dialog>;
}

const operationLabels: Record<OperationKind, readonly [string, string]> = {
  outline: ["自动描边", "Outline"],
  dropShadow: ["像素投影", "Drop shadow"],
  quantize: ["颜色量化到调色板", "Quantize to palette"],
  shear: ["像素错切变形", "Pixel shear / skew"],
  isoCube: ["2:1 等距立方体 / 菱形模板", "2:1 Isometric cube / diamond"],
  hsv: ["HSV 色彩调整", "Adjust HSV"],
  contrast: ["亮度与对比度", "Brightness & contrast"],
  replace: ["颜色替换", "Replace color"],
  offset: ["画布循环偏移", "Wrap offset"],
  trim: ["自动裁切透明边缘", "Trim transparent edges"],
  scale: ["整图缩放", "Scale image"],
  template: ["新建 Auto-Tile 模板", "New autotile template"],
  slice: ["PNG 图集切分导入", "Import PNG sprite sheet"],
};
function Options({ label: text, value, options, change }: {
  label: string; value: string; options: [string, string][]; change: (value: string) => void;
}) {
  if (options.length <= 3) {
    return <label>{text}<SegmentedControl fullWidth size="md" ariaLabel={text} value={value}
      options={options.map(([id, name]) => ({ value: id, label: name }))} onChange={change} /></label>;
  }
  return <label>{text}<VisualSelect size="md" ariaLabel={text} value={value}
    options={options.map(([id, name]) => ({ value: id, label: name }))} onChange={change} /></label>;
}

export function OperationDialog({ kind, doc, fg, bg, cancel, apply }: Buttons & {
  kind: OperationKind; doc?: Pick<PixelDocument, "width" | "height" | "palette">; fg: string; bg: string; apply: (operation: OperationValues) => void;
}) {
  const [values, setValues] = useState<OperationValues>(() => ({
    a: kind === "scale" ? (doc?.width ?? 32)
      : kind === "slice" || kind === "template" ? 16
      : kind === "isoCube" ? Math.min(doc?.width ?? 32, Math.max(8, Math.floor((doc?.width ?? 32) * 0.75 / 2) * 2))
      : kind === "shear" ? 4
      : kind === "outline" ? 4
      : kind === "dropShadow" ? 1
      : kind === "quantize" ? 64
      : 0,
    b: kind === "scale" ? (doc?.height ?? 32)
      : kind === "slice" ? 16
      : kind === "isoCube" ? Math.max(0, Math.min(64, Math.floor((doc?.height ?? 32) * 0.35)))
      : kind === "dropShadow" ? 1
      : 0,
    c: kind === "dropShadow" ? 55 : kind === "isoCube" ? 1 : 0,
    mode: kind === "template" ? "blob16"
      : kind === "outline" ? "outer"
      : kind === "quantize" ? "bayer4"
      : kind === "shear" ? "bottom"
      : "nearest",
    scope: "cel",
    source: fg,
    color: kind === "dropShadow" ? "#141020" : bg,
  }));
  const patch = (fields: Partial<OperationValues>) => setValues((previous) => ({ ...previous, ...fields }));
  const number = (fieldLabel: string, field: "a" | "b" | "c", min: number, max: number, unit?: string) =>
    <NumberField label={fieldLabel} unit={unit} value={values[field]} change={(value) => patch({ [field]: value })} min={min} max={max} />;
  const quickSwatches = [
    { label: label("前景色", "Foreground"), color: fg },
    { label: label("背景色", "Background"), color: bg },
  ];
  const scopes: [string, string][] = [
    ["cel", label("当前 Cel", "Current cel")],
    ["layer", label("当前图层全帧", "Layer frames")],
    ["doc", label("整个工程", "Whole project")],
  ];
  const scopeControl = (list = scopes) => (
    <label>{label("作用范围", "Scope")}<SegmentedControl fullWidth size="sm" ariaLabel={label("作用范围", "Scope")}
      value={values.scope} options={list.map(([id, text]) => ({ value: id, label: text }))} onChange={(scope) => patch({ scope })} /></label>
  );
  const opIcons: Record<OperationKind, typeof Sparkles> = {
    outline: Sparkles, dropShadow: Layers, quantize: Palette, shear: SlidersHorizontal, isoCube: Grid2X2,
    hsv: SlidersHorizontal, contrast: SunMedium, replace: Palette,
    offset: Repeat2, trim: Scissors, scale: Maximize2, template: Grid2X2, slice: Scissors,
  };
  const shadowDirs: readonly (readonly [number, number, typeof ArrowUpLeft, string])[] = [
    [-1, -1, ArrowUpLeft, label("左上 (-1, -1)", "Top-left (-1, -1)")],
    [0, -1, ArrowUp, label("正上 (0, -1)", "Top (0, -1)")],
    [1, -1, ArrowUpRight, label("右上 (1, -1)", "Top-right (1, -1)")],
    [-1, 0, ArrowLeft, label("正左 (-1, 0)", "Left (-1, 0)")],
    [0, 0, CircleDot, label("居中 (0, 0)", "Center (0, 0)")],
    [1, 0, ArrowRight, label("正右 (1, 0)", "Right (1, 0)")],
    [-1, 1, ArrowDownLeft, label("左下 (-1, 1)", "Bottom-left (-1, 1)")],
    [0, 1, ArrowDown, label("正下 (0, 1)", "Bottom (0, 1)")],
    [1, 1, ArrowDownRight, label("右下 (1, 1)", "Bottom-right (1, 1)")],
  ];
  let content: ReactNode;
  switch (kind) {
    case "dropShadow":
      content = <>
        <div className="shadow-dir-row">
          <div className="shadow-dir-grid" role="group" aria-label={label("快速方向偏移", "Quick shadow direction")}>
            {shadowDirs.map(([dx, dy, Icon, tip], idx) => (
              <button
                key={idx}
                type="button"
                aria-label={tip}
                data-tip={tip}
                aria-pressed={values.a === dx && values.b === dy}
                onClick={() => patch({ a: dx, b: dy })}
              >
                <Icon size={13} aria-hidden="true" />
              </button>
            ))}
          </div>
          <div className="two-fields">
            {number(label("X 偏移", "Offset X"), "a", -16, 16, "px")}
            {number(label("Y 偏移", "Offset Y"), "b", -16, 16, "px")}
          </div>
        </div>
        <ColorChipInput label={label("阴影颜色", "Shadow color")} value={values.color}
          quickColors={[{ label: label("深墨色", "Ink shadow"), color: "#141020" }, ...quickSwatches]}
          onChange={(color) => patch({ color })} />
        <FillSlider label={label("阴影不透明度", "Shadow opacity")} min={5} max={100} value={values.c}
          displayValue={`${values.c}%`} onChange={(c) => patch({ c })} />
        {scopeControl()}
      </>;
      break;
    case "shear":
      content = <>
        <p className="confirm-message" style={{ margin: 0 }}>
          {label("纯整数最近邻像素错切（零抗锯齿模糊），适合奔跑前倾、受击后仰、摆动草丛与斜投影。",
            "Integer nearest-neighbor pixel shear with zero blur — ideal for running leans, hit recoil, swaying foliage, and cast shadows.")}
        </p>
        <div className="two-fields">
          {number(label("水平错切 X", "Skew X"), "a", -64, 64, "px")}
          {number(label("垂直错切 Y", "Skew Y"), "b", -64, 64, "px")}
        </div>
        <label>{label("固定锚点", "Stationary anchor")}<SegmentedControl fullWidth size="sm" ariaLabel={label("固定锚点", "Stationary anchor")}
          value={values.mode}
          options={[
            { value: "bottom", label: label("脚底固定", "Bottom") },
            { value: "center", label: label("居中对称", "Center") },
            { value: "top", label: label("顶部固定", "Top") },
          ]}
          onChange={(mode) => patch({ mode })} /></label>
        {scopeControl()}
      </>;
      break;
    case "isoCube":
      content = <>
        <p className="confirm-message" style={{ margin: 0 }}>
          {label("在当前图层绘制标准 2:1 像素等距立方体；将「挤出高度」设为 0 即生成纯平面等距菱形地砖。",
            "Draws a crisp pixel-art 2:1 isometric cube on the active layer; set Height to 0 for a flat diamond tile.")}
        </p>
        <div className="two-fields">
          {number(label("菱形宽（偶数）", "Tile width"), "a", 8, doc?.width ?? 256, "px")}
          {number(label("挤出高度（0=平面）", "Height (0=flat)"), "b", 0, doc?.height ?? 128, "px")}
        </div>
        <ColorChipInput label={label("基色（自动生成顶/左/右明暗面）", "Base color (auto-shades faces)")} value={values.source}
          quickColors={quickSwatches} onChange={(source) => patch({ source })} />
        <Check label={label("自动绘制 1px 深色轮廓线", "Draw 1px dark pixel outline")} checked={values.c !== 0}
          change={(checked) => patch({ c: checked ? 1 : 0 })} />
      </>;
      break;
    case "quantize":
      content = <>
        <p className="confirm-message" style={{ margin: 0 }}>
          {label(`将像素量化映射到当前调色板（共 ${doc?.palette.length ?? 0} 色）。`,
            `Map pixels to the active palette (${doc?.palette.length ?? 0} colors).`)}
        </p>
        <label>{label("抖动算法", "Dithering")}<SegmentedControl fullWidth size="sm" ariaLabel={label("抖动算法", "Dithering")}
          value={values.mode}
          options={[
            { value: "none", label: label("无抖动", "None") },
            { value: "bayer2", label: "Bayer 2×2" },
            { value: "bayer4", label: "Bayer 4×4" },
            { value: "floydSteinberg", label: label("误差扩散", "Floyd-S") },
          ]}
          onChange={(mode) => patch({ mode })} /></label>
        {values.mode !== "none" && (
          <FillSlider label={label("抖动强度", "Dither strength")} min={0} max={128} value={values.a}
            displayValue={`${Math.round(values.a * 100 / 128)}%`} onChange={(a) => patch({ a })} />
        )}
        {scopeControl()}
      </>;
      break;
    case "outline":
      content = <>
        <label>{label("描边位置", "Placement")}<SegmentedControl fullWidth size="md" ariaLabel={label("描边位置", "Placement")}
          value={values.mode}
          options={[
            { value: "outer", label: label("外描边", "Outer"), icon: <OutlinePlacementGlyph mode="outer" /> },
            { value: "inner", label: label("内描边", "Inner"), icon: <OutlinePlacementGlyph mode="inner" /> },
            { value: "selective-outer", label: label("自适应外", "Sel-Out"), icon: <OutlinePlacementGlyph mode="selective-outer" /> },
            { value: "selective-inner", label: label("自适应内", "Sel-In"), icon: <OutlinePlacementGlyph mode="selective-inner" /> },
          ]}
          onChange={(mode) => patch({ mode })} /></label>
        <label>{label("邻域连接", "Connectivity")}<SegmentedControl fullWidth size="md" ariaLabel={label("邻域连接", "Connectivity")}
          value={String(values.a)}
          options={[
            { value: "4", label: label("4 邻域（十字）", "4-neighbor"), icon: <NeighborGlyph count={4} /> },
            { value: "8", label: label("8 邻域（含斜角）", "8-neighbor"), icon: <NeighborGlyph count={8} /> },
          ]}
          onChange={(val) => patch({ a: Number(val) })} /></label>
        {!values.mode.startsWith("selective") && <ColorChipInput label={label("描边颜色", "Outline color")} value={values.color}
          quickColors={quickSwatches} onChange={(color) => patch({ color })} />}
        {scopeControl(scopes.slice(0, 2))}
      </>;
      break;
    case "hsv":
      content = <>
        <FillSlider label={label("色相", "Hue")} trackStyle="hue" min={-360} max={360} value={values.a}
          displayValue={`${values.a > 0 ? "+" : ""}${values.a}°`} onChange={(a) => patch({ a })} />
        <FillSlider label={label("饱和度", "Saturation")} trackStyle="saturation" min={-100} max={100} value={values.b}
          displayValue={`${values.b > 0 ? "+" : ""}${values.b}%`} onChange={(b) => patch({ b })} />
        <FillSlider label={label("明度", "Value")} trackStyle="value" min={-100} max={100} value={values.c}
          displayValue={`${values.c > 0 ? "+" : ""}${values.c}%`} onChange={(c) => patch({ c })} />
        {scopeControl()}
      </>;
      break;
    case "contrast":
      content = <>
        <FillSlider label={label("亮度", "Brightness")} trackStyle="value" min={-255} max={255} value={values.a}
          displayValue={`${values.a > 0 ? "+" : ""}${values.a}`} onChange={(a) => patch({ a })} />
        <FillSlider label={label("对比度", "Contrast")} trackStyle="contrast" min={-255} max={255} value={values.b}
          displayValue={`${values.b > 0 ? "+" : ""}${values.b}`} onChange={(b) => patch({ b })} />
        {scopeControl()}
      </>;
      break;
    case "replace":
      content = <>
        <div className="two-fields">
          <ColorChipInput label={label("源色", "Source color")} value={values.source} quickColors={quickSwatches} onChange={(source) => patch({ source })} />
          <ColorChipInput label={label("目标色", "Target color")} value={values.color} quickColors={quickSwatches} onChange={(color) => patch({ color })} />
        </div>
        <FillSlider label={label("色差容差", "Tolerance")} min={0} max={255} value={values.a}
          displayValue={String(values.a)} onChange={(a) => patch({ a })} />
        {scopeControl()}
      </>;
      break;
    case "offset":
      content = <><div className="two-fields">
        {number(label("横向偏移", "Horizontal offset"), "a", -MAX_SIDE, MAX_SIDE, "px")}
        {number(label("纵向偏移", "Vertical offset"), "b", -MAX_SIDE, MAX_SIDE, "px")}
      </div>{scopeControl()}</>;
      break;
    case "trim":
      content = number(label("保留边距", "Keep margin"), "a", 0, MAX_SIDE, "px");
      break;
    case "scale":
      content = <>
        <label>{label("缩放算法", "Algorithm")}<SegmentedControl fullWidth size="md" ariaLabel={label("缩放算法", "Algorithm")}
          value={values.mode}
          options={[{ value: "nearest", label: label("最近邻", "Nearest") }, { value: "e2x", label: "Scale2x (EPX)" }]}
          onChange={(mode) => patch({ mode })} /></label>
        {values.mode !== "e2x" && <div className="two-fields">
          {number(label("宽度", "Width"), "a", 1, MAX_SIDE, "px")}
          {number(label("高度", "Height"), "b", 1, MAX_SIDE, "px")}
        </div>}
        {values.mode === "e2x" && doc && <AspectPreview width={doc.width * 2} height={doc.height * 2} />}
      </>;
      break;
    case "template":
      content = <>
        <label>{label("地形规格", "Autotile layout")}<SegmentedControl fullWidth size="md" ariaLabel={label("地形规格", "Autotile layout")}
          value={values.mode}
          options={[
            { value: "blob16", label: label("4×4 · 16 格", "4×4 · 16 tiles") },
            { value: "blob47", label: label("3×3 · 47 格", "3×3 · 47 tiles") },
          ]}
          onChange={(mode) => patch({ mode })} /></label>
        {number(label("瓦片边长", "Tile size"), "a", 1, values.mode === "blob47" ? 128 : 256, "px")}
      </>;
      break;
    case "slice":
      content = <div className="two-fields">
        {number(label("单格宽度", "Cell width"), "a", 1, MAX_SIDE, "px")}
        {number(label("单格高度", "Cell height"), "b", 1, MAX_SIDE, "px")}
      </div>;
      break;
  }
  return <Dialog title={label(...operationLabels[kind])} icon={opIcons[kind]} close={cancel}><form className="dialog-form" onSubmit={(event) => {
    event.preventDefault(); apply(values);
  }}>{content}<FormFooter cancel={cancel} label={kind === "slice" ? label("选择 PNG", "Choose PNG") : kind === "template" ? label("创建模板", "Create template") : label("应用", "Apply")} /></form></Dialog>;
}

export function SheetSliceDialog({ defaultFps, cancel, onImport }: Buttons & {
  defaultFps: number;
  onImport: (doc: PixelDocument) => void;
}) {
  const [source, setSource] = useState<{ name: string; width: number; height: number; pixels: Pixels } | null>(null);
  const [mode, setMode] = useState<"grid" | "smart">("grid");
  const [cellW, setCellW] = useState(16);
  const [cellH, setCellH] = useState(16);
  const [offsetX, setOffsetX] = useState(0);
  const [offsetY, setOffsetY] = useState(0);
  const [spacingX, setSpacingX] = useState(0);
  const [spacingY, setSpacingY] = useState(0);
  const [skipEmpty, setSkipEmpty] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const rects = useMemo(() => {
    if (!source) return [];
    return mode === "smart"
      ? detectSmartSheetRects(source.pixels, source.width, source.height)
      : detectSheetGridRects(source.pixels, source.width, source.height, {
        cellW, cellH, offsetX, offsetY, spacingX, spacingY, skipEmpty,
      });
  }, [source, mode, cellW, cellH, offsetX, offsetY, spacingX, spacingY, skipEmpty]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !source) return;
    canvas.width = source.width;
    canvas.height = source.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.putImageData(new ImageData(new Uint8ClampedArray(source.pixels), source.width, source.height), 0, 0);
  }, [source]);

  async function loadFile(file: File) {
    setError(null);
    try {
      const decoded = await decodeLocalImage(file);
      const name = file.name.replace(/\.[^.]+$/, "") || "SpriteSheet";
      setSource({ name, ...decoded });
      setCellW(Math.min(MAX_SIDE, Math.max(1, decoded.height <= 64 ? decoded.height : 16)));
      setCellH(Math.min(MAX_SIDE, Math.max(1, decoded.height <= 64 ? decoded.height : 16)));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const maxW = rects.length ? Math.max(...rects.map((r) => r.w)) : 0;
  const maxH = rects.length ? Math.max(...rects.map((r) => r.h)) : 0;

  return <Dialog title={label("精灵表可视化切片导入", "Visual sprite sheet slicer")} icon={Scissors} close={cancel} className="sheet-slice-dialog">
    <form className="dialog-form" onSubmit={(event) => {
      event.preventDefault();
      if (!source || !rects.length) return;
      try {
        onImport(sliceSheetToDocument(source.name, source.pixels, source.width, source.height, rects, defaultFps));
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }}>
      <input
        ref={fileRef}
        type="file"
        accept="image/png,image/webp,image/gif"
        hidden
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void loadFile(file);
        }}
      />
      <div className="sheet-slice-body">
        <div className="sheet-slice-controls">
          <button type="button" className="secondary sheet-pick-btn" onClick={() => fileRef.current?.click()}>
            <FolderOpen size={14} aria-hidden="true" />
            <span>{source ? `${source.name} (${source.width}×${source.height})` : label("选择精灵表图片 (PNG / WebP)", "Choose sprite sheet (PNG / WebP)")}</span>
          </button>
          <label>{label("切分模式", "Slice mode")}
            <SegmentedControl fullWidth size="md" ariaLabel={label("切分模式", "Slice mode")} value={mode}
              options={[
                { value: "grid", label: label("固定网格", "Grid") },
                { value: "smart", label: label("智能识别", "Smart detect") },
              ]}
              onChange={setMode} />
          </label>
          {mode === "grid" && <>
            <div className="two-fields">
              <NumberField label={label("单格宽", "Cell W")} unit="px" value={cellW} min={1} max={MAX_SIDE} change={setCellW} />
              <NumberField label={label("单格高", "Cell H")} unit="px" value={cellH} min={1} max={MAX_SIDE} change={setCellH} />
            </div>
            <div className="two-fields">
              <NumberField label={label("X 偏移", "Offset X")} unit="px" value={offsetX} min={0} max={MAX_SIDE} change={setOffsetX} />
              <NumberField label={label("Y 偏移", "Offset Y")} unit="px" value={offsetY} min={0} max={MAX_SIDE} change={setOffsetY} />
            </div>
            <div className="two-fields">
              <NumberField label={label("横向间距", "Space X")} unit="px" value={spacingX} min={0} max={128} change={setSpacingX} />
              <NumberField label={label("纵向间距", "Space Y")} unit="px" value={spacingY} min={0} max={128} change={setSpacingY} />
            </div>
            <Check label={label("跳过空白格", "Skip empty cells")} checked={skipEmpty} change={setSkipEmpty} />
          </>}
          {source && (
            <div className="sheet-slice-summary mono">
              {rects.length
                ? label(`检测到 ${rects.length} 帧 · 输出画布 ${maxW}×${maxH}px`, `${rects.length} frame(s) detected · ${maxW}×${maxH}px`)
                : label("未检测到有效切片，请调整格宽/偏移", "No slices found — adjust cell size or offset")}
            </div>
          )}
          {error && <p className="field-error" role="alert">{error}</p>}
        </div>
        <div className="sheet-slice-preview checker checker-slate">
          {source ? (
            <div className="export-preview-frame" style={{ aspectRatio: `${source.width} / ${source.height}` }}>
              <canvas ref={canvasRef} className="export-preview-canvas" />
              <svg className="export-preview-boxes" viewBox={`0 0 ${source.width} ${source.height}`} preserveAspectRatio="none" aria-hidden="true">
                {rects.map((rect) => (
                  <rect
                    key={rect.index}
                    x={rect.x + 0.25}
                    y={rect.y + 0.25}
                    width={Math.max(0.5, rect.w - 0.5)}
                    height={Math.max(0.5, rect.h - 0.5)}
                    className={rect.empty ? "atlas-box is-shared" : "atlas-box"}
                  />
                ))}
              </svg>
            </div>
          ) : (
            <button type="button" className="sheet-empty-trigger" onClick={() => fileRef.current?.click()}>
              <Image size={24} aria-hidden="true" />
              <span>{label("点击选择 PNG 精灵表以实时预览切片网格", "Click to pick a PNG sprite sheet for live slice preview")}</span>
            </button>
          )}
        </div>
      </div>
      <FormFooter cancel={cancel} disabled={!source || !rects.length} label={label(`导入 ${rects.length} 帧`, `Import ${rects.length} frame(s)`)} />
    </form>
  </Dialog>;
}

export function DitherDialog({ cancel, apply, initial }: Buttons & {
  initial?: readonly (readonly boolean[])[]; apply: (matrix: boolean[][]) => void;
}) {
  const makeMatrix = (size: number) => Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) => (x + y) % 2 === 0));
  const [matrix, setMatrix] = useState(() => initial?.map((row) => [...row]) ?? makeMatrix(4));
  return <Dialog title={label("自定义抖动矩阵", "Custom dither matrix")} icon={Grid2X2} close={cancel}><form className="dialog-form" onSubmit={(event) => { event.preventDefault(); apply(matrix); }}>
    <label>{label("矩阵尺寸", "Matrix size")}<SegmentedControl fullWidth size="md" ariaLabel={label("矩阵尺寸", "Matrix size")}
      value={String(matrix.length)}
      options={[{ value: "4", label: "4 × 4" }, { value: "8", label: "8 × 8" }]}
      onChange={(val) => setMatrix(makeMatrix(Number(val)))} /></label>
    <div className="dither-matrix" style={{ gridTemplateColumns: "repeat(" + matrix.length + ", 1fr)" }}>
      {matrix.flatMap((row, y) => row.map((value, x) => <button key={x + ":" + y} type="button"
        aria-label={label("第 " + (y + 1) + " 行第 " + (x + 1) + " 列", `Row ${y + 1}, column ${x + 1}`)} aria-pressed={value}
        onClick={() => setMatrix(matrix.map((cells, i) => i === y ? cells.map((cell, j) => j === x ? !cell : cell) : cells))} />))}
    </div><FormFooter cancel={cancel} /></form></Dialog>;
}

export function ConfirmDialog({ title, cancel, answer }: Buttons & { title: string; answer: (save: boolean) => void }) {
  return <Dialog title={label("保存更改？", "Save changes?")} close={cancel}>
    <p className="confirm-message">{label(`“${title}” 有未保存的更改。`, `"${title}" has unsaved changes.`)}</p>
    <div className="dialog-footer">
      <button type="button" onClick={cancel}>{label("取消", "Cancel")}</button>
      <button type="button" className="danger" onClick={() => answer(false)}>{label("放弃更改", "Discard changes")}</button>
      <button type="button" autoFocus className="primary" onClick={() => answer(true)}>{label("保存", "Save")}</button>
    </div>
  </Dialog>;
}

export function RecoveryDialog({ snapshots, cancel, resolve }: Buttons & {
  snapshots: RecoverySnapshot[]; resolve: (ids: string[], discard: boolean, versions: Record<string, number>) => void;
}) {
  const [selected, setSelected] = useState(() => new Set(snapshots.map(({ docId }) => docId)));
  const [versions, setVersions] = useState<Record<string, number>>({});
  const locale = getLocale();
  const date = (time: number) => new Date(time).toLocaleString(locale);
  return <Dialog title={label("恢复上次工作区", "Recover workspace")} close={cancel}>
    <p className="confirm-message">{label("快照将作为未保存副本打开。丢弃会移除所选工程的全部恢复版本，不会删除原文件。",
      "Snapshots open as unsaved copies. Discard removes all recovery versions for the selected projects. Original files are kept.")}</p>
    <div className="recovery-list">{snapshots.map(({ docId, name, path, modifiedAtMs, previous }, index) =>
      <div className="recovery-project" key={docId}>
      <Check checked={selected.has(docId)} label={name || t("history.snapshot", { slot: index + 1 })}
        change={(checked) => setSelected((previous) => {
          const next = new Set(previous);
          if (checked) next.add(docId); else next.delete(docId);
          return next;
        })} />
      {previous?.length ? <VisualSelect size="xs" ariaLabel={label("恢复版本", "Recovery version")}
        value={String(versions[docId] ?? 0)}
        options={[{ value: "0", label: label("最新 · ", "Latest · ") + date(modifiedAtMs) },
          ...previous.map(v => ({ value: String(v.version), label: label("较早 · ", "Earlier · ") + date(v.modifiedAtMs) }))]}
        onChange={value => setVersions(old => ({ ...old, [docId]: Number(value) }))} />
        : <small>{path ?? date(modifiedAtMs)}</small>}
      </div>)}</div>
    <div className="dialog-footer"><button type="button" onClick={cancel}>{label("稍后", "Later")}</button>
      <button type="button" disabled={!selected.size} onClick={() => resolve([...selected], true, versions)}>{label("丢弃所选", "Discard selected")}</button>
      <button type="button" autoFocus className="primary" disabled={!selected.size} onClick={() => resolve([...selected], false, versions)}>{label("恢复所选", "Recover selected")}</button></div>
  </Dialog>;
}

export function KeysDialog({ cancel, bindings }: Buttons & { bindings: ReadonlyMap<string, ShortcutId> }) {
  return <Dialog title={t("settings.shortcuts")} close={cancel}><div className="key-list">
    {shortcutCommands().map(({ id, label }) => {
      const keys = shortcutLabel(bindings, id);
      return keys && <div key={id}><kbd>{keys}</kbd><span>{label}</span></div>;
    })}
  </div><div className="dialog-footer"><button type="button" className="primary" onClick={cancel}>{t("common.close")}</button></div></Dialog>;
}

type PickerValue = { hue: number; saturation: number; brightness: number; alpha: number };

function pickerFromHex(color: string, fallbackHue = 0): PickerValue {
  const [red, green, blue, alpha] = rgba(color);
  const high = Math.max(red, green, blue), low = Math.min(red, green, blue);
  const spread = high - low;
  let hue = fallbackHue;
  if (spread > 0) {
    const sector = high === red ? (green - blue) / spread : high === green
      ? (blue - red) / spread + 2 : (red - green) / spread + 4;
    hue = (sector * 60 + 360) % 360;
  }
  return { hue, saturation: high === 0 ? 0 : spread / high, brightness: high / 255, alpha };
}

function hexFromPicker({ hue, saturation, brightness, alpha }: PickerValue) {
  const chroma = brightness * saturation;
  const sector = hue / 60;
  const second = chroma * (1 - Math.abs(sector % 2 - 1));
  const [red, green, blue] = [
    [chroma, second, 0], [second, chroma, 0], [0, chroma, second],
    [0, second, chroma], [second, 0, chroma], [chroma, 0, second],
  ][Math.floor(sector) % 6];
  const offset = brightness - chroma;
  const byte = (channel: number) => Math.round((channel + offset) * 255);
  return colorHex([byte(red), byte(green), byte(blue), alpha]);
}

export function ColorDialog({
  value, title, submitLabel, cancel, apply,
  allowRemap = false, initialRemap = false, matchCounts, onLivePreview,
}: Buttons & {
  value: string;
  title: string;
  submitLabel: string;
  allowRemap?: boolean;
  initialRemap?: boolean;
  matchCounts?: { project: number; frame: number };
  onLivePreview?: (preview: { color: string; scope: "project" | "frame" } | null) => void;
  apply: (color: string, remapOptions?: { remap: boolean; scope: "project" | "frame" }) => void;
}) {
  const [picker, setPicker] = useState(() => pickerFromHex(value));
  const [input, setInput] = useState(normalizeColor(value));
  const [remap, setRemap] = useState(initialRemap);
  const [remapScope, setRemapScope] = useState<"project" | "frame">("project");
  const onPreviewRef = useRef(onLivePreview);
  onPreviewRef.current = onLivePreview;
  let canonical: string | null = null;
  try { canonical = normalizeColor(input); } catch { /* Preserve the partial text while typing. */ }
  const currentColor = canonical ?? hexFromPicker(picker);

  useEffect(() => {
    if (!allowRemap) return;
    if (remap && canonical && canonical !== normalizeColor(value)) {
      onPreviewRef.current?.({ color: canonical, scope: remapScope });
    } else {
      onPreviewRef.current?.(null);
    }
  }, [allowRemap, remap, canonical, remapScope, value]);

  useEffect(() => () => { onPreviewRef.current?.(null); }, []);

  function updateColor(change: Partial<PickerValue>) {
    const next = { ...picker, ...change };
    setPicker(next);
    setInput(hexFromPicker(next));
  }

  function pickPosition(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    updateColor({
      saturation: clamp((event.clientX - rect.x) / rect.width, 0, 1),
      brightness: clamp(1 - (event.clientY - rect.y) / rect.height, 0, 1),
    });
  }

  const matched = matchCounts ? (remapScope === "project" ? matchCounts.project : matchCounts.frame) : 0;

  return <Dialog title={title} close={cancel}><form className="dialog-form" onSubmit={(e) => {
    e.preventDefault();
    if (canonical) apply(canonical, allowRemap ? { remap, scope: remapScope } : undefined);
  }}>
    <div className="color-plane" role="group" aria-label={label("饱和度与明度", "Saturation and value")} tabIndex={0}
      style={{ backgroundColor: `hsl(${picker.hue} 100% 50%)` }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        pickPosition(event);
      }}
      onPointerMove={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) pickPosition(event); }}
      onKeyDown={(event) => {
        const step = event.shiftKey ? 0.05 : 0.01;
        const offsets: Partial<Record<string, [number, number]>> = {
          ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowDown: [0, -step], ArrowUp: [0, step],
        };
        const offset = offsets[event.key];
        if (!offset) return;
        event.preventDefault();
        updateColor({ saturation: clamp(picker.saturation + offset[0], 0, 1), brightness: clamp(picker.brightness + offset[1], 0, 1) });
      }}>
      <span className="color-plane-target" style={{ left: `${picker.saturation * 100}%`, top: `${(1 - picker.brightness) * 100}%` }} />
    </div>
    <label className="color-slider"><span>{label("色相 ", "Hue ")}<output>{Math.round(picker.hue)}°</output></span>
      <input type="range" className="hue-slider" aria-label={label("色相", "Hue")} min={0} max={360} step={0.1} value={picker.hue}
        onChange={(event) => updateColor({ hue: +event.currentTarget.value })} /></label>
    <div className="picker-color-row">
      <div className="picker-swatch checker checker-slate" aria-hidden><span style={{ background: currentColor }} /></div>
      <label>{label("十六进制色值", "Hex color")}<input autoFocus className="mono" maxLength={9} spellCheck={false} placeholder="#RRGGBB" value={input}
        aria-invalid={canonical === null} onChange={(event) => {
          const next = event.currentTarget.value;
          setInput(next);
          try { setPicker(pickerFromHex(normalizeColor(next), picker.hue)); } catch { /* Wait for a complete color. */ }
        }} /></label>
    </div>
    <label className="color-slider"><span>{label("不透明度 ", "Opacity ")}<output>{Math.round(picker.alpha * 100 / 255)}%</output></span>
      <input type="range" aria-label={label("不透明度", "Opacity")} min={0} max={255} value={picker.alpha}
        onChange={(event) => updateColor({ alpha: +event.currentTarget.value })} /></label>
    {allowRemap && (
      <div className="color-remap-box">
        <ToggleSwitch
          checked={remap}
          label={label("实时联动替换画布中对应像素", "Live remap matching canvas pixels")}
          onChange={setRemap}
        />
        {remap && (
          <>
            <SegmentedControl
              fullWidth
              size="xs"
              ariaLabel={label("联动替换范围", "Remap scope")}
              value={remapScope}
              options={[
                { value: "project", label: label("全部帧", "All frames") },
                { value: "frame", label: label("仅当前帧", "Current frame") },
              ]}
              onChange={setRemapScope}
            />
            <div className="color-remap-meta">
              <span className="color-remap-pair">
                <i className="color-remap-dot" style={{ background: normalizeColor(value) }} />
                <span>→</span>
                <i className="color-remap-dot" style={{ background: currentColor }} />
              </span>
              <span className="mono">
                {label(`匹配 ${matched} 像素`, `${matched} matching pixel(s)`)}
              </span>
            </div>
          </>
        )}
      </div>
    )}
    <div className="dialog-footer"><button type="button" onClick={cancel}>{label("取消", "Cancel")}</button>
      <button type="submit" className="primary" disabled={!canonical}>{submitLabel}</button></div>
  </form></Dialog>;
}

const liveFxKinds = ["outline", "dropShadow", "colorOverlay"] as const;
function liveFxName(kind: LiveLayerFx["kind"]) {
  switch (kind) {
    case "outline": return label("描边", "Outline");
    case "dropShadow": return label("投影", "Drop shadow");
    case "colorOverlay": return label("颜色叠加", "Color overlay");
  }
}

function newLiveFx(kind: LiveLayerFx["kind"], id = crypto.randomUUID()): LiveLayerFx {
  const base = { id, enabled: true, color: "#141020" };
  if (kind === "outline") return { ...base, kind, mode: "solid", connectivity: 4, inner: false, thickness: 1 };
  if (kind === "dropShadow") return { ...base, kind, offsetX: 1, offsetY: 1, opacity: 50 };
  return { ...base, kind, opacity: 45 };
}

export function LiveFxDialog({ initial, cancel, apply }: Buttons & {
  initial: readonly LiveLayerFx[]; apply: (effects: LiveLayerFx[]) => void;
}) {
  const [list, setList] = useState(() => [...initial]);
  function change(index: number, effect: LiveLayerFx) {
    setList((current) => current.map((old, i) => index === i ? effect : old));
  }
  function move(index: number, step: number) {
    setList((current) => {
      const next = [...current];
      [next[index], next[index + step]] = [next[index + step], next[index]];
      return next;
    });
  }
  return <Dialog title={label("实时图层特效", "Live layer effects")} icon={Sparkles} close={cancel}>
    <form className="dialog-form" onSubmit={(event) => { event.preventDefault(); apply(list); }}>
      <div className="dialog-scroll fx-list">
        {list.map((effect, index) => <fieldset key={effect.id}>
          <legend>{liveFxName(effect.kind)}</legend>
          <div className="inline-field">
            <Check label={label("启用", "Enabled")} checked={effect.enabled}
              change={(enabled) => change(index, { ...effect, enabled })} />
            <input type="color" aria-label={label("特效颜色", "Effect color")} value={effect.color.slice(0, 7)}
              onChange={(event) => change(index, { ...effect, color: event.currentTarget.value })} />
            <span className="spacer" />
            <button type="button" disabled={!index} onClick={() => move(index, -1)} aria-label={label("上移", "Move up")}>↑</button>
            <button type="button" disabled={index === list.length - 1} onClick={() => move(index, 1)} aria-label={label("下移", "Move down")}>↓</button>
            <button type="button" onClick={() => setList((current) => current.filter(({ id }) => id !== effect.id))}>
              {label("移除", "Remove")}
            </button>
          </div>
          {effect.kind === "outline" ? <div className="fx-fields">
            <SegmentedControl size="sm" ariaLabel={label("着色", "Coloring")} value={effect.mode}
              options={[{ value: "solid", label: label("单色", "Solid") }, { value: "selOut", label: "Sel-out" }]}
              onChange={(mode) => change(index, { ...effect, mode: mode as typeof effect.mode })} />
            <SegmentedControl size="sm" ariaLabel={label("邻域", "Connectivity")} value={String(effect.connectivity)}
              options={[
                { value: "4", label: "4", icon: <NeighborGlyph count={4} /> },
                { value: "8", label: "8", icon: <NeighborGlyph count={8} /> },
              ]}
              onChange={(value) => change(index, { ...effect, connectivity: Number(value) as 4 | 8 })} />
            <SegmentedControl size="sm" ariaLabel={label("厚度", "Thickness")} value={String(effect.thickness)}
              options={[{ value: "1", label: "1 px" }, { value: "2", label: "2 px" }]}
              onChange={(value) => change(index, { ...effect, thickness: Number(value) as 1 | 2 })} />
            <Check label={label("内描边", "Inner outline")} checked={effect.inner} change={(inner) => change(index, { ...effect, inner })} />
          </div> : <div className="fx-fields" style={{ display: "grid", gap: 6 }}>
            {effect.kind === "dropShadow" && <div className="two-fields">
              <NumberField label="X" unit="px" value={effect.offsetX} min={-16} max={16} change={(offsetX) => change(index, { ...effect, offsetX })} />
              <NumberField label="Y" unit="px" value={effect.offsetY} min={-16} max={16} change={(offsetY) => change(index, { ...effect, offsetY })} />
            </div>}
            <FillSlider label={label("不透明度", "Opacity")} value={effect.opacity} min={0} max={100} displayValue={`${effect.opacity}%`}
              onChange={(opacity) => change(index, { ...effect, opacity })} />
          </div>}
        </fieldset>)}
      </div>
      <div className="inline-field">{liveFxKinds.map((kind) =>
        <button type="button" key={kind} onClick={() => setList((current) => [...current, newLiveFx(kind)])}>+ {liveFxName(kind)}</button>)}</div>
      <FormFooter cancel={cancel} />
    </form>
  </Dialog>;
}

export function BatchDialog({ doc, fg, bg, cancel, apply }: Buttons & {
  doc: PixelDocument; fg: string; bg: string; apply: (scope: BatchCelScope, op: BatchCelOperation) => void;
}) {
  const [scope, setScope] = useState("activeLayer");
  const [mode, setMode] = useState("translate");
  const [from, setFrom] = useState(doc.activeFrame + 1);
  const [to, setTo] = useState(doc.frames.length);
  const [x, setX] = useState(1), [y, setY] = useState(0);
  const [wrap, setWrap] = useState(false);
  function operation(): BatchCelOperation {
    if (mode === "translate") return { kind: "translate", dx: x, dy: y, wrapX: wrap, wrapY: wrap };
    if (mode === "rotate") return { kind: "rotate", turns: 1 };
    if (mode === "flipX" || mode === "flipY") return { kind: "flip", axis: mode === "flipX" ? "horizontal" : "vertical" };
    const foreground = unpackRgba(parseColor(fg)), background = unpackRgba(parseColor(bg));
    return { kind: "fx", apply: (pixels, width, height) => mode === "clean" ? removeIsolatedPixels(pixels, width, height)
      : mode === "replace" ? replaceColor(pixels, width, height, foreground, background, 0)
        : applyOutline(pixels, width, height, { mode: "solid", color: foreground, neighbors: 4, placement: "outer" }) };
  }
  return <Dialog title={label("跨帧批量变换", "Batch cel transform")} close={cancel}>
    <form className="dialog-form" onSubmit={(event) => {
      event.preventDefault();
      const selection: BatchCelScope = scope === "range" ? { kind: "selection",
        frameIds: doc.frames.slice(from - 1, to).map(({ id }) => id), layerIds: [doc.layers[doc.activeLayer].id] }
        : { kind: scope === "visibleLayers" ? "visibleLayers" : "activeLayer" };
      apply(selection, operation());
    }}>
      <Options label={label("范围", "Scope")} value={scope} change={setScope} options={[
        ["activeLayer", label("当前图层所有帧", "All frames of active layer")],
        ["range", label("当前图层指定帧段", "Frame range of active layer")],
        ["visibleLayers", label("全部可见图层", "All visible layers")],
      ]} />
      {scope === "range" && <div className="two-fields">
        <NumberField label={label("起始帧", "From frame")} min={1} max={doc.frames.length} value={from} change={setFrom} />
        <NumberField label={label("结束帧", "To frame")} min={1} max={doc.frames.length} value={to} change={setTo} />
      </div>}
      <Options label={label("操作", "Operation")} value={mode} change={setMode} options={[
        ["translate", label("平移", "Translate")], ["flipX", label("水平翻转", "Flip horizontally")],
        ["flipY", label("垂直翻转", "Flip vertically")], ["rotate", label("顺时针旋转 90°", "Rotate 90° clockwise")],
        ["outline", label("以前景色描边", "Outline in foreground color")], ["replace", label("前景色替换为背景色", "Replace foreground with background")],
        ["clean", label("清理孤立像素", "Remove isolated pixels")],
      ]} />
      {mode === "translate" && <><div className="two-fields">
        <NumberField label="ΔX" min={-MAX_SIDE} max={MAX_SIDE} value={x} change={setX} />
        <NumberField label="ΔY" min={-MAX_SIDE} max={MAX_SIDE} value={y} change={setY} />
      </div><Check label={label("循环偏移", "Wrap offset")} checked={wrap} change={setWrap} /></>}
      <FormFooter cancel={cancel} disabled={scope === "range" && from > to} />
    </form>
  </Dialog>;
}

export type SelectionOperation = "expand" | "contract" | "border" | "stroke";
export function SelectionDialog({ kind, cancel, apply }: Buttons & {
  kind: SelectionOperation; apply: (size: number, placement: SelectionStrokePlacement) => void;
}) {
  const [size, setSize] = useState(1);
  const [placement, setPlacement] = useState<SelectionStrokePlacement>("inside");
  const titles = { expand: label("扩展选区", "Expand selection"), contract: label("收缩选区", "Contract selection"),
    border: label("边界选区", "Selection border"), stroke: label("选区描边", "Stroke selection") };
  return <Dialog title={titles[kind]} close={cancel}>
    <form className="dialog-form" onSubmit={(event) => { event.preventDefault(); apply(size, placement); }}>
      <NumberField label={label("距离（px）", "Distance (px)")} min={1} max={kind === "border" ? 8 : 16} value={size} change={setSize} />
      {kind === "stroke" && <Options label={label("描边位置", "Stroke placement")} value={placement} options={[
        ["inside", label("内侧", "Inside")], ["center", label("居中", "Centered")], ["outside", label("外侧", "Outside")],
      ]} change={(value) => setPlacement(value as SelectionStrokePlacement)} />}
      <FormFooter cancel={cancel} />
    </form>
  </Dialog>;
}

export function BrushDialog({ brushes, captured, cancel, save, pick, remove }: Buttons & {
  brushes: NonNullable<PixelDocument["customBrushes"]>; captured: boolean;
  save: (name: string) => void; pick: (id: string) => void; remove: (id: string) => void;
}) {
  const [name, setName] = useState(label("印章", "Stamp"));
  return <Dialog title={label("工程印章笔刷", "Project stamps")} close={cancel}>
    <form className="dialog-form" onSubmit={(event) => {
      event.preventDefault();
      if (captured && name.trim() && brushes.length < MAX_CUSTOM_BRUSHES) save(name.trim());
    }}>
      {brushes.length > 0 && <ul className="brush-slots">{brushes.map((brush) => <li key={brush.id}>
        <button type="button" onClick={() => pick(brush.id)}>{brush.name} · {brush.w}×{brush.h}</button>
        <button type="button" onClick={() => remove(brush.id)}>{label("移除", "Remove")}</button>
      </li>)}</ul>}
      {captured && <label>{label("新印章名称", "New stamp name")}
        <input autoFocus value={name} maxLength={128} onChange={(event) => setName(event.currentTarget.value)} /></label>}
      <FormFooter cancel={cancel} label={label("保存到工程", "Save to project")}
        disabled={!captured || !name.trim() || brushes.length >= MAX_CUSTOM_BRUSHES} />
    </form>
  </Dialog>;
}

export function PixelateDialog({ palette, cancel, apply }: Buttons & {
  palette: readonly string[]; apply: (pixels: Pixels, width: number, height: number, name: string) => void;
}) {
  const sourceRef = useRef(0);
  const [source, setSource] = useState<{ name: string; pixels: Pixels; width: number; height: number }>();
  const [w, setW] = useState(32), [h, setH] = useState(32);
  const [sampling, setSampling] = useState<"center" | "dominant">("dominant");
  const [usePalette, setUsePalette] = useState(false);
  const [colors, setColors] = useState(16);
  const [strength, setStrength] = useState(25);
  const [preview, setPreview] = useState<{ pixels: Pixels; w: number; h: number }>();
  const [error, setError] = useState("");
  useEffect(() => () => { sourceRef.current++; }, []);
  useEffect(() => {
    if (!source) return;
    setPreview(undefined);
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void runRasterJob({
        kind: "pixelate", width: source.width, height: source.height, w, h,
        options: { sampling, palette: usePalette ? palette : undefined, colorCount: colors, ditherStrength: strength / 100 },
      }, [source.pixels], controller.signal).then(([pixels]) => {
        if (controller.signal.aborted) return;
        setPreview({ pixels, w, h });
        setError("");
      }).catch(error => { if (!controller.signal.aborted) setError(String(error)); });
    }, 50);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [source, w, h, sampling, usePalette, palette, colors, strength]);
  return <Dialog title={label("概念图智能像素化", "Pixelate concept image")} icon={Wand2} close={cancel}>
    <form className="dialog-form" onSubmit={(event) => {
      event.preventDefault();
      if (source && preview && preview.w === w && preview.h === h) apply(preview.pixels, w, h, source.name);
    }}>
      <label>{label("源图像", "Source image")}<input type="file" accept="image/png,image/jpeg,image/webp,image/bmp"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          if (!file) return;
          const request = ++sourceRef.current;
          setSource(undefined); setPreview(undefined); setError("");
          void decodeLocalImage(file, MAX_SIDE).then(({ pixels, width, height }) => {
            if (request !== sourceRef.current) return;
            setSource({ name: file.name.replace(/\.[^.]+$/, ""), pixels, width, height });
            const ratio = Math.min(1, 64 / Math.max(width, height));
            setW(Math.max(1, Math.round(width * ratio))); setH(Math.max(1, Math.round(height * ratio)));
          }).catch((error) => { if (request === sourceRef.current) setError(String(error)); });
        }} /></label>
      <div className="two-fields">
        <NumberField label={label("目标宽度", "Target width")} unit="px" min={1} max={MAX_SIDE} value={w} change={setW} />
        <NumberField label={label("目标高度", "Target height")} unit="px" min={1} max={MAX_SIDE} value={h} change={setH} />
      </div>
      <Options label={label("采样方式", "Sampling")} value={sampling} options={[
        ["dominant", label("区域主色", "Dominant color")], ["center", label("中心像素", "Center pixel")],
      ]} change={(value) => setSampling(value as typeof sampling)} />
      <FillSlider label={label("抖动强度", "Dither strength")} min={0} max={100} value={strength} displayValue={`${strength}%`} onChange={setStrength} />
      <div className="two-fields" style={{ alignItems: "center" }}>
        <Check label={label("使用工程调色板", "Use project palette")} checked={usePalette} change={setUsePalette} />
        {!usePalette && <NumberField label={label("自动色数", "Auto colors")} min={8} max={64} value={colors} change={setColors} />}
      </div>
      {preview && <div className="dialog-art checker checker-slate">
        <Artwork width={preview.w} height={preview.h} pixels={preview.pixels} label={label("像素化预览", "Pixelation preview")} maxSide={150} />
      </div>}
      {error && <output role="alert" className="field-error">{error}</output>}
      <FormFooter cancel={cancel} label={label("导入像素稿", "Import pixel draft")} disabled={!source || !preview} />
    </form>
  </Dialog>;
}

type TextRaster = ReturnType<typeof rasterizePixelText>;
type TextFont = NonNullable<PixelTextOptions["font"]> | "system";

function systemPixelText(text: string, options: PixelTextOptions): TextRaster {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) throw new Error(label("无法初始化字体画布。", "Could not initialize the font canvas."));
  const lines = text.split("\n");
  const font = '12px "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
  const spacing = options.letterSpacing ?? 1;
  context.font = font;
  const widths = lines.map((line) => Array.from(line).reduce((sum, glyph) => sum + Math.ceil(context.measureText(glyph).width) + spacing, 0));
  canvas.width = Math.max(1, ...widths);
  canvas.height = Math.max(1, 15 * lines.length);
  const scale = options.scale ?? 1, pad = options.outline || options.shadow ? 1 : 0;
  const w = canvas.width * scale + 2 * pad, h = canvas.height * scale + 2 * pad;
  if (w > MAX_SIDE || h > MAX_SIDE) throw new RangeError(label("文字超出最大像素尺寸。", "Text exceeds the pixel size limit."));
  context.font = font;
  context.fillStyle = "#FFFFFF";
  context.textBaseline = "top";
  lines.forEach((line, row) => {
    const gap = canvas.width - widths[row];
    let x = options.align === "right" ? gap : options.align === "center" ? Math.floor(gap / 2) : 0;
    for (const glyph of line) { context.fillText(glyph, x, row * 15); x += Math.ceil(context.measureText(glyph).width) + spacing; }
  });
  const alpha = context.getImageData(0, 0, canvas.width, canvas.height).data;
  const points: [number, number][] = [];
  for (let y = 0; y < h - 2 * pad; y++) for (let x = 0; x < w - 2 * pad; x++) {
    if (alpha[(Math.floor(y / scale) * canvas.width + Math.floor(x / scale)) * 4 + 3] >= 128) points.push([x + pad, y + pad]);
  }
  const pixels = new Uint8ClampedArray(w * h * 4);
  if (options.shadow) for (const [x, y] of points) pixels.set(options.shadow, ((y + 1) * w + x + 1) * 4);
  if (options.outline) for (const [x, y] of points) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    pixels.set(options.outline, ((y + dy) * w + x + dx) * 4);
  }
  const color = options.color ?? [255, 255, 255, 255];
  for (const [x, y] of points) pixels.set(color, (y * w + x) * 4);
  return { pixels, w, h };
}

export function PixelTextDialog({ fg, bg, cancel, apply }: Buttons & {
  fg: string; bg: string; apply: (raster: TextRaster) => void;
}) {
  const [text, setText] = useState("");
  const [font, setFont] = useState<TextFont>("mini5x7");
  const [size, setSize] = useState(1), [spacing, setSpacing] = useState(1);
  const [align, setAlign] = useState<NonNullable<PixelTextOptions["align"]>>("left");
  const [outline, setOutline] = useState(false), [shadow, setShadow] = useState(false);
  const preview = useMemo(() => {
    if (!text.trim()) return {};
    const color = unpackRgba(parseColor(fg)), edge = unpackRgba(parseColor(bg));
    const options: PixelTextOptions = { scale: size, letterSpacing: spacing, align, color,
      outline: outline ? edge : undefined, shadow: shadow ? [0, 0, 0, 255] : undefined };
    try { return { raster: font === "system" ? systemPixelText(text, options) : rasterizePixelText(text, { ...options, font }) }; }
    catch (error) { return { error: String(error) }; }
  }, [text, font, size, spacing, align, fg, bg, outline, shadow]);
  return <Dialog title={label("像素文字", "Pixel text")} icon={Type} close={cancel}>
    <form className="dialog-form" onSubmit={(event) => { event.preventDefault(); if (preview.raster) apply(preview.raster); }}>
      <label>{label("文字", "Text")}<textarea autoFocus rows={3} maxLength={256} value={text} onChange={(event) => setText(event.currentTarget.value)} /></label>
      <div className="two-fields">
        <Options label={label("字体", "Font")} value={font} options={[
          ["mini5x7", "Mini 5×7"], ["arcade8x8", "Arcade 8×8"], ["system", label("系统点阵", "System CJK")],
        ]} change={(value) => setFont(value as TextFont)} />
        <label>{label("对齐", "Alignment")}<SegmentedControl fullWidth size="md" ariaLabel={label("对齐", "Alignment")} value={align}
          options={[
            { value: "left", icon: <AlignLeft size={14} />, title: label("居左", "Left") },
            { value: "center", icon: <AlignCenter size={14} />, title: label("居中", "Center") },
            { value: "right", icon: <AlignRight size={14} />, title: label("居右", "Right") },
          ]}
          onChange={(value) => setAlign(value as typeof align)} /></label>
        <NumberField label={label("放大", "Scale")} unit="×" min={1} max={4} value={size} change={setSize} />
        <NumberField label={label("字距", "Spacing")} unit="px" min={0} max={16} value={spacing} change={setSpacing} />
      </div>
      <div className="check-row">
        <Check label={label("背景色描边", "Outline in background color")} checked={outline} change={setOutline} />
        <Check label={label("投影", "Shadow")} checked={shadow} change={setShadow} />
      </div>
      {preview.raster && <div className="dialog-art checker checker-slate"><Artwork width={preview.raster.w} height={preview.raster.h}
        pixels={preview.raster.pixels} maxSide={256} /></div>}
      {preview.error && <output role="alert" className="field-error">{preview.error}</output>}
      <FormFooter cancel={cancel} disabled={!preview.raster} />
    </form>
  </Dialog>;
}
