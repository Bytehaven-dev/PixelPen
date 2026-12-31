import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import {
  Box, Boxes, Download, FileImage, Film, FolderOpen, Gamepad2,
  Grid2X2, Image, Layers, Palette, Plus, Repeat2,
} from "lucide-react";
import { Dialog, label } from "../ui";
import { confirmationEvents, useConfirmationGuard, useConfirmFocus } from "../components/confirmation";
import {
  ScrubNumber, SegmentedControl, ToggleChip, ToggleSwitch, VisualSelect,
} from "../components/ui/Controls";
import type { VisualSelectOption } from "../components/ui/Controls";
import { PackingLayoutGlyph } from "../components/ui/PixelGlyphs";
import { toAppError, type Result } from "../core/errors";
import type { ErrorCode } from "../core/errorCodes";
import { toUserMessage } from "../core/errorMessages";
import type { AnimationTag, ExportProfile, ExportTarget, MaterialChannel, PackingOptions, PixelDocument } from "../core/types";
import { idAllocator } from "../core/layers/edit";
import { atlasMaterials } from "../core/atlasMaterials";
import { MAX_ATLAS_SIDE } from "../core/atlasLayout";
import { atlasSources, buildAtlasPreview, buildTilePreview } from "../core/atlasPreview";
import {
  cleanExportProfile, defaultExportBase, exportBaseKey, exportFormat, exportProfileChanged, framePacking,
  MAX_GRID_COLUMNS, resolveExportPacking, validExportBase, validGridColumns,
} from "../core/exportProfile";
import { supportsLightingBake } from "../core/pbr/bakeLighting";
import type { PbrLightingView } from "../core/pbr/lightingView";
import { ExportLighting, useExportLighting, type LightingOutput } from "../components/ExportLighting";
import { basename, stem } from "../native";
import { createPlaybackPlan, gifDurationMs, type PlaybackTag } from "../core/timeline/playback";
import { previewExportProfile } from "../core/bridge";
import type { OneOffExport, PlannedOutput } from "../core/bridge";
import { reviewSyncProfiles, type SyncReview } from "../core/profileSync";

export type { OneOffExport };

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
type ExportChoice = ExportTarget | "current-png";
function targetLabel(target: ExportChoice) {
  if (target === "current-png") return label("当前帧 PNG", "Current frame PNG");
  return label(...TARGET_PAIR_LABELS[target]);
}

type ExportIntent = "export" | "save-export" | "save";
type ExportConfirmation = { intent: ExportIntent; overwrite: boolean; warning?: string };
type OutputReview = { files: PlannedOutput[]; confirm?: ExportConfirmation; sync?: SyncReview };

function ExportOutputList({ review, busy, back }: {
  review: OutputReview; busy: boolean; back: () => void;
}) {
  const { files, sync } = review;
  const existing = files.filter((file) => file.version !== null).length;
  const conflicts = files.filter((file) => file.conflict).length;
  const reason = {
    duplicate: label("输出重名", "Duplicate name"),
    notFile: label("目标不是文件", "Not a file"),
    symlink: label("符号链接", "Symbolic link"),
    readOnly: label("只读文件", "Read-only file"),
  };
  const pane = useRef<HTMLElement>(null);
  useEffect(() => { pane.current?.scrollIntoView({ block: "nearest" }); }, [review]);
  return <aside className="export-preview-pane" ref={pane} aria-label={label("输出清单", "Output files")}>
    <div className="export-preview-head">
      <strong>{label(`输出清单 · ${files.length} 个文件`, `Output files · ${files.length}`)}</strong>
      {!review.confirm && <button className="secondary" type="button" disabled={busy} onClick={back}>{label("返回预览", "Back to preview")}</button>}
    </div>
    <div role={conflicts || review.confirm ? "alert" : "status"} style={{ color: conflicts ? "var(--danger)" : existing ? "var(--warning)" : undefined }}>
      {conflicts ? label(`${conflicts} 项冲突，请调整输出设置。`, `Resolve ${conflicts} output ${conflicts === 1 ? "conflict" : "conflicts"} to export.`)
        : review.confirm?.overwrite ? label(`将覆盖 ${existing} 个已有文件，是否继续？`, `Overwrite ${existing} existing ${existing === 1 ? "file" : "files"}?`)
        : label(`新建 ${files.length - existing} · 已存在 ${existing}`, `${files.length - existing} new · ${existing} existing`)}
    </div>
    <div style={{ maxHeight: "min(340px, 44vh)", overflow: "auto", userSelect: "text", overflowWrap: "anywhere", fontSize: "var(--font-control)" }}>
      {!!sync?.automatic.unverified.length && <div role="alert" style={{ color: "var(--warning)" }}>
        {label("无法核对自动同步预设", "Could not check sync profiles")} · {sync.automatic.unverified.join(", ")}
      </div>}
      {!!sync?.manual.unverified.length && <div role="alert" style={{ color: "var(--warning)" }}>
        {label("无法核对手动同步预设", "Could not check manual sync profiles")} · {sync.manual.unverified.join(", ")}
      </div>}
      {files.map(({ path, size, firstFrame, lastFrame, version, conflict }, index) =>
        <div key={index} style={{ borderTop: "1px solid var(--border-subtle)", padding: "7px 0" }}>
          <div className="mono">{path}</div>
          {sync?.automatic.matches.has(path) && <strong style={{ display: "block", color: "var(--warning)" }}>
            {label("保存时自动同步可能覆盖", "Sync on save may overwrite")} · {sync.automatic.matches.get(path)?.join(", ")}
          </strong>}
          {sync?.manual.matches.has(path) && <strong style={{ display: "block", color: "var(--warning)" }}>
            {label("手动同步可能覆盖", "Manual sync may overwrite")} · {sync.manual.matches.get(path)?.join(", ")}
          </strong>}
          <div style={{ marginTop: 4, color: "var(--muted)" }}>
            <strong style={{ color: conflict ? "var(--danger)" : version !== null ? "var(--warning)" : "var(--accent-text)" }}>
              {conflict ? reason[conflict] : version !== null ? label("已存在", "Exists") : label("新建", "New")}
            </strong>
            {size && ` · ${size[0]}×${size[1]} px`} · {firstFrame === lastFrame
              ? label(`第 ${firstFrame + 1} 帧`, `Frame ${firstFrame + 1}`)
              : label(`第 ${firstFrame + 1}–${lastFrame + 1} 帧`, `Frames ${firstFrame + 1}–${lastFrame + 1}`)}
          </div>
        </div>)}
    </div>
  </aside>;
}

type ExportAction = ExportIntent | "preview" | "confirm";
type ExportStatus = { text: string; error: boolean };

function exportNameMessage() {
  return label("请缩短或更换文件名，避开 CON 等保留名、非法字符和末尾的句点。",
    "Shorten or change the filename. Avoid reserved names such as CON, invalid characters and trailing periods.");
}

function exportFailure(cause: unknown, fallback: ErrorCode = "IO"): ExportStatus | undefined {
  const error = toAppError(cause, fallback);
  if (error.kind === "cancelled") {
    return { text: label("已取消，未写入任何文件。", "Cancelled. No files were written."), error: false };
  }
  // Generated companion names also pass through native validate_component.
  const invalidName = error.code === "INVALID_INPUT" && error.message.startsWith("Invalid output filename or base name:");
  return { text: invalidName ? exportNameMessage() : toUserMessage(error), error: true };
}

function ExportActions({ confirm, saveWithExport, nameCopy, working, disabled, closeDisabled, close, execute, status, summary }: {
  status?: ExportStatus;
  summary?: string;
  confirm?: ExportConfirmation; saveWithExport: boolean; nameCopy: () => void;
  working?: ExportAction; disabled: boolean; closeDisabled: boolean; close: () => void; execute: (action: ExportAction) => void;
}) {
  const focus = useConfirmFocus(!!confirm);
  const guard = useConfirmationGuard(!!confirm);
  const saveAndExport = label("保存预设并导出", "Save profile and export");
  const confirmText = confirm?.intent === "save" ? label("仅保存预设", "Save profile only")
    : confirm?.intent === "save-export" ? (confirm.overwrite ? label("保存预设并覆盖导出", "Save profile and overwrite")
      : label("仍保存预设并导出", "Save and export anyway"))
    : confirm?.overwrite ? label("确认覆盖并导出", "Overwrite and export") : label("仍用此名称导出", "Export with this name");
  return <div className="dialog-footer" {...confirmationEvents} onPointerDownCapture={guard.onPointerDownCapture}>
    {confirm?.warning ? <span role="alert" className="export-sync-warning">{confirm.warning}</span>
      : status ? <output className={status.error ? "export-result field-error" : "export-result"} role={status.error ? "alert" : "status"}>{status.text}</output>
      : summary && <span className="export-summary">{summary}</span>}
    {confirm ? <>
      <button ref={focus.cancel} type="button" className="secondary" disabled={closeDisabled} onClick={close}
        onKeyDown={guard.onCancelKeyDown}>{label("取消", "Cancel")}</button>
      {confirm.warning && <button type="button" className="secondary" disabled={disabled || guard.guarded} onClick={nameCopy}>
        {label("另存单次副本…", "Name a copy…")}</button>}
      <button type="button" className={confirm.overwrite ? "danger" : "primary"} disabled={disabled || guard.guarded} onClick={() => execute("confirm")}>
        {working ? label("正在导出…", "Exporting…") : confirmText}</button>
    </> : <>
      <button type="button" className="secondary export-close" disabled={closeDisabled}
        onClick={close}>{label("关闭", "Close")}</button>
      <button className="secondary" type="button" disabled={disabled} onClick={() => execute("preview")}
        aria-description={label("检查文件路径、尺寸和同名冲突", "Check file paths, sizes and name conflicts")}>
        {working === "preview" ? label("正在检查…", "Checking…") : label("输出清单", "Output files")}</button>
      {saveWithExport && <button className="secondary" type="button" disabled={disabled} onClick={() => execute("export")}>
        {working === "export" ? label("正在导出…", "Exporting…") : label("仅本次导出", "Export once")}</button>}
      <button ref={focus.trigger} type="submit" className="primary" disabled={disabled}>
        <Download size={15} aria-hidden />
        {working === "save-export" || (!saveWithExport && working === "export") ? label("正在导出…", "Exporting…")
          : saveWithExport ? saveAndExport : label("立即导出", "Export now")}</button>
    </>}
  </div>;
}

function defaultProfile(path: string | null): ExportProfile {
  return {
    id: crypto.randomUUID(), name: targetLabel("png-sheet"), target: "png-sheet", outputDir: path ? "." : "", baseName: "",
    packingOptions: { layout: "packed", trim: true, padding: 1, extrude: 0, dedup: true, pot: false, layerSplit: "merged", scale: 1 },
    engineOptions: {}, autoSyncOnSave: false,
  };
}

function fitPreviewFrame(width: number, height: number) {
  return { aspectRatio: `${width} / ${height}`, width: `min(100cqw, ${100 * width / height}cqh)` };
}

export function ExportDialog({ doc, path, frame, selectedTagId, lightingView, previewVariantId = null, drawing,
  previewLoop, selectedFrameIds, createdTag,
  slotItems, profileId, currentPng: startCurrentPng = false, cancel, saveProfile, deleteProfile, run }: {
  cancel: () => void;
  doc: PixelDocument; path: string | null; frame: number;
  selectedTagId?: string | null;
  previewLoop?: PlaybackTag;
  selectedFrameIds?: readonly string[];
  createdTag?: AnimationTag;
  lightingView?: PbrLightingView;
  previewVariantId?: string | null;
  drawing?: boolean;
  slotItems?: boolean;
  profileId?: string;
  currentPng?: boolean;
  saveProfile: (profile: ExportProfile) => boolean;
  deleteProfile: (id: string) => void;
  run: (profile: ExportProfile, options: OneOffExport, approved: PlannedOutput[], source: PixelDocument,
    isCurrent: () => boolean) => Promise<Result<string>>;
}) {
  function projectProfile(id?: string) {
    return (id === undefined ? doc.exportProfiles[0] : doc.exportProfiles.find(item => item.id === id)) ?? defaultProfile(path);
  }
  function currentPngProfile(draft?: ExportProfile): ExportProfile {
    const base = defaultProfile(path);
    return { ...base, name: targetLabel("current-png"), baseName: draft?.baseName ?? "",
      outputDir: draft?.outputDir ?? base.outputDir };
  }
  function initialProfile() {
    if (startCurrentPng) return currentPngProfile();
    if (!slotItems) return projectProfile(profileId);
    const base = defaultProfile(path);
    return { ...base, packingOptions: { ...base.packingOptions, layerSplit: "bySlotItem" as const } };
  }
  function initialOneOff(): OneOffExport {
    return { paletteMode: "diffuse", variantId: previewVariantId ?? undefined };
  }
  const [currentPng, setCurrentPng] = useState(startCurrentPng);
  const [profile, setProfile] = useState<ExportProfile>(initialProfile);
  const [scope, setScope] = useState<"all" | "current" | "tag">(startCurrentPng ? "current" : "all");
  const [tagId, setTagId] = useState<string>();
  const [previewStep, setPreviewStep] = useState(0);
  const [sourceIndex, setSourceIndex] = useState(0);
  const [oneOff, setOneOff] = useState<OneOffExport>(initialOneOff);
  const [lighting, setLightingOutput] = useState<LightingOutput | undefined>(startCurrentPng ? { mode: "base" } : undefined);
  const [temporaryEngine, setTemporaryEngine] = useState<Pick<ExportProfile["engineOptions"], "unityUrpLit" | "godotCanvasSpecular">>();
  function setLighting(next?: LightingOutput) {
    if (!next || next.mode === "base") setTemporaryEngine(undefined);
    setLightingOutput(next);
  }
  const outputEngine = useMemo(() => temporaryEngine ? { ...profile.engineOptions, ...temporaryEngine } : profile.engineOptions,
    [profile.engineOptions, temporaryEngine]);
  const [previewMap, setPreviewMap] = useState<MaterialChannel | "diffuse">("diffuse");
  const bake = lighting?.mode === "bake";
  const [previewZoom, setPreviewZoom] = useState<"fit" | "1" | "2">("fit");
  const [showBounds, setShowBounds] = useState(true);
  const [status, setStatus] = useState<ExportStatus>();
  const [working, setWorking] = useState<ExportAction>();
  const busy = Boolean(working);
  const closeDisabled = working === "export" || working === "save-export" || working === "confirm";
  const [review, setReview] = useState<OutputReview>();
  const requestId = useRef(0);
  const publishing = useRef(false);
  const baseField = useRef<HTMLInputElement>(null);
  const [followChoice, setFollowChoice] = useState<boolean>();
  useLayoutEffect(() => setFollowChoice(undefined), [profile.id]);
  const [choosing, setChoosing] = useState(false);
  const patch = (change: Partial<ExportProfile>) => {
    setStatus(undefined);
    setProfile((previous) => ({ ...previous, ...change }));
  };
  const packing = (change: Partial<PackingOptions>) => {
    setStatus(undefined);
    setProfile((previous) => ({ ...previous, packingOptions: { ...previous.packingOptions, ...change } }));
  };
  const storedProfile = doc.exportProfiles.find(({ id }) => id === profile.id);
  const saved = !!storedProfile;
  const defaultBase = defaultExportBase(path ? stem(path) || basename(path) : doc.name);
  const followName = followChoice ?? (storedProfile?.baseName === "");
  const draft = { ...profile, baseName: followName ? "" : profile.baseName.trim() || defaultBase };
  const p = useMemo(() => bake ? { ...profile.packingOptions, layerSplit: "merged" as const } : profile.packingOptions,
    [bake, profile.packingOptions]);
  const format = useMemo(() => resolveExportPacking(profile.target, p, scope === "current"), [profile.target, p, scope]);
  const { animationTarget, mapTarget, tileTarget, framePreview, showColumns, issue, output } = format;
  const savedProfile = lighting ? undefined : cleanExportProfile(draft, format.preset);
  const exportProfile = cleanExportProfile(lighting ? { ...profile, engineOptions: outputEngine,
    baseName: followName ? "" : profile.baseName, autoSyncOnSave: false } : draft, output);
  const sameDestination = !!storedProfile && !!exportProfile
    && exportBaseKey(storedProfile, path, defaultBase) === exportBaseKey(exportProfile, path, defaultBase);
  const changed = !!savedProfile && exportProfileChanged(storedProfile, savedProfile);
  const saveWithExport = changed && (profile.autoSyncOnSave || !!storedProfile?.autoSyncOnSave);
  const tileTags = tileTarget && p.layerSplit === "byTag" && doc.tags.length > 0;
  const showSheet = !framePreview && !mapTarget;
  const sources = useMemo(() => atlasSources(doc, p.layerSplit, frame, mapTarget || scope === "current", mapTarget),
    [mapTarget, doc, p.layerSplit, frame, scope]);
  const source = sources[sourceIndex] ?? sources[0];
  const repeatedNames = new Set(sources.map(item => item.name)).size !== sources.length;
  const sourceOptions = sources.map((item, index) => {
    const range = !tileTarget && showSheet && item.first !== undefined && item.last !== undefined && item.last > item.first
      ? label(`第 ${item.first + 1}–${item.last + 1} 帧`, `Frames ${item.first + 1}–${item.last + 1}`)
      : tileTarget || !showSheet || scope === "current" || item.first !== undefined
        ? label(`第 ${item.frame + 1} 帧`, `Frame ${item.frame + 1}`) : undefined;
    const name = item.name?.trim() || label("未命名", "Untitled");
    return { value: String(index), label: [repeatedNames ? `${index + 1}. ${name}` : name, range].filter(Boolean).join(" · ") };
  });
  const mergedAnimation = animationTarget && p.layerSplit === "merged";
  const allowPlaybackRange = mergedAnimation && profile.packingOptions.layerSplit === "merged";
  const playbackTag = useMemo<AnimationTag | undefined>(() => {
    if (!allowPlaybackRange) return;
    if (createdTag && doc.tags.includes(createdTag)) return createdTag;
    let range = previewLoop;
    if (selectedFrameIds?.length) {
      const from = doc.frames.findIndex(item => item.id === selectedFrameIds[0]);
      if (from < 0 || !selectedFrameIds.every((id, i) => doc.frames[from + i]?.id === id)) return;
      range = { from, to: from + selectedFrameIds.length - 1, direction: "forward", loop: true };
    }
    if (!range) return doc.tags.find(item => item.id === selectedTagId);
    const used = [...doc.tags.map(item => item.id), ...Object.keys(doc.metadata.tagPlays ?? {})];
    const id = idAllocator(`export_range_${range.from}_${range.to}`, used)();
    const name = selectedFrameIds?.length ? label("所选帧", "Selected frames") : label("临时循环", "Preview loop");
    return { ...range, id, name, color: "#30d158" };
  }, [allowPlaybackRange, doc.tags, doc.frames, doc.metadata.tagPlays, selectedTagId, createdTag, previewLoop, selectedFrameIds]);
  const virtualTag = playbackTag && !doc.tags.includes(playbackTag) ? playbackTag : undefined;
  const tagChoices = virtualTag ? [virtualTag, ...doc.tags] : doc.tags;
  const tagScope = animationTarget && scope === "tag";
  const tag = tagScope && mergedAnimation ? tagChoices.find(item => item.id === tagId) : undefined;
  const rangeDoc = useMemo(() => tag && tag === virtualTag ? { ...doc, tags: [...doc.tags, tag] } : doc,
    [doc, tag, virtualTag]);
  const tagPlays = tag?.loop && doc.metadata.tagPlays && Object.hasOwn(doc.metadata.tagPlays, tag.id)
    ? doc.metadata.tagPlays[tag.id] : undefined;
  const clip = useMemo(() => tag ? createPlaybackPlan(doc.frames, tag, tagPlays) : undefined, [doc.frames, tag, tagPlays]);
  const gifMs = profile.target === "gif" && clip ? gifDurationMs(clip.totalMs) : undefined;
  const step = Math.min(previewStep, Math.max(0, (clip?.steps.length ?? 1) - 1));
  const previewFrame = clip?.steps[step]?.frameIndex ?? source?.frame ?? frame;
  const direction = tag?.direction === "reverse" ? label("倒放", "Reverse")
    : tag?.direction === "pingpong" ? label("往返", "Ping-pong") : label("正放", "Forward");
  const canPickTag = mergedAnimation && tagChoices.length > 0;
  const exportFrame = mapTarget || (tileTarget && !tileTags) || scope === "current" ? frame : undefined;
  const paletteMode = bake || mapTarget || animationTarget ? "diffuse" : oneOff.paletteMode;
  const exportVariant = !bake && !mapTarget && oneOff.paletteMode === "diffuse" ? oneOff.variantId : undefined;
  const lightingIssue = drawing
    ? label("请等待当前标签的 Agent 作画完成。", "Wait for Agent drawing to finish on this tab.")
    : tagScope && !tag ? label("请重新选择动画 Tag。", "Choose an animation tag again.") : undefined;
  const { doc: exportDoc, error: lightingError } = useExportLighting({
    doc: rangeDoc, view: lightingView, settings: lighting, frame: exportFrame, tagId: tag?.id,
    variantId: bake ? previewVariantId ?? undefined : exportVariant, layerSplit: p.layerSplit, paletteMode, tileTarget,
  }, lightingIssue);
  const channels = useMemo(() => exportDoc && !animationTarget && !mapTarget
    ? atlasMaterials(exportDoc).map(map => map.channel) : [], [exportDoc, animationTarget, mapTarget]);
  const previewChannel = previewMap !== "diffuse" && channels.includes(previewMap) ? previewMap : undefined;
  const tilePreview = useMemo(() => tileTarget && output && exportDoc
    ? buildTilePreview(exportDoc, output, source, exportVariant, profile.target === "tiled-tsx", false, previewChannel, outputEngine) : undefined,
    [tileTarget, profile.target, outputEngine, exportDoc, output, source, exportVariant, previewChannel]);
  const invalidSlot = p.layerSplit === "bySlotItem" && doc.layers.some(layer =>
    layer.kind === "group" && layer.groupMode === "slot" && (layer.parentId !== null || layer.clippingMask));
  const previewError = invalidSlot ? "slot" : source ? tilePreview?.tileError : "empty";
  useLayoutEffect(() => {
    setReview(undefined);
    return () => { requestId.current += 1; };
  }, [exportDoc, path, profile, outputEngine, frame, previewVariantId, oneOff, scope, tagId, followName]);
  function changeScope(next: "all" | "current" | "tag", requestedTagId = tagId) {
    if (next === "tag") {
      const preferred = tagChoices.find(item => item.id === requestedTagId);
      setTagId((preferred ?? playbackTag ?? doc.tags[0])?.id);
    }
    setScope(next);
    setPreviewStep(0);
    setSourceIndex(0);
    setStatus(undefined);
  }
  function loadProfile(next: ExportProfile, asCurrentPng = false) {
    setCurrentPng(asCurrentPng);
    setProfile(next);
    setLighting(asCurrentPng ? { mode: "base" } : undefined);
    setPreviewMap("diffuse");
    setTagId(undefined);
    setOneOff(asCurrentPng ? { paletteMode: "diffuse", variantId: oneOff.variantId } : initialOneOff());
    changeScope(asCurrentPng ? "current" : "all");
  }
  const absolute = /^(?:[a-z]:[\\/]|[\\/]{2}|\/)/i.test(profile.outputDir.trim());
  const canRun = exportDoc && exportProfile?.name && exportProfile.outputDir && (path || absolute) && !previewError
    && (!tagScope || (canPickTag && Boolean(clip?.steps.length)))
    && (!mapTarget || doc.layers.some(({ kind }) => kind === "tilemap"))
    && (p.layerSplit !== "bySlotItem" || (!mapTarget && doc.layers.some(({ groupMode }) => groupMode === "slot")));
  function close() {
    if (publishing.current) return;
    if (!review?.confirm) {
      requestId.current++;
      cancel();
    } else if (!busy) setReview(undefined);
  }
  const options: OneOffExport = {
    asepriteFormat: profile.target === "aseprite-json" ? oneOff.asepriteFormat : undefined,
    frame: exportFrame,
    tagId: tag?.id,
    paletteMode,
    variantId: exportVariant,
  };
  const differences: [string, string][] = [];
  if (tag) differences.push(["Tag " + tag.name, label("全部帧", "all frames")]);
  else if (exportFrame !== undefined && !mapTarget && (!tileTarget || tileTags)) differences.push([
    label(`第 ${exportFrame + 1} 帧`, `frame ${exportFrame + 1}`),
    tileTags ? label("每个 Tag 的来源帧", "each tag’s source frame")
      : p.layerSplit === "byTag" && doc.tags.length ? label("各 Tag 的完整范围", "each full tag") : label("全部帧", "all frames"),
  ]);
  const skinId = bake ? previewVariantId : exportVariant;
  const skin = skinId && doc.paletteVariants.find(item => item.id === skinId);
  if (skin || options.paletteMode === "variants" || options.paletteMode === "lut") differences.push([
    skin ? label(`皮肤「${skin.name}」`, `skin “${skin.name}”`) : options.paletteMode === "lut" ? "LUT" : label("全皮肤", "all skins"),
    label("主调色板", "the main palette"),
  ]);
  if (options.asepriteFormat === "array") differences.push(["Aseprite Array", "Aseprite Hash"]);
  if (lighting && !currentPng) differences.push([label("临时光照与材质", "temporary lighting and materials"), label("工程设置", "project settings")]);
  const oneOffNotice = differences.length ? label(
    `仅本次使用${differences.map(([once]) => once).join("、")}。预设同步使用${differences.map(([, sync]) => sync).join("、")}。`,
    `This export uses ${differences.map(([once]) => once).join(", ")}. Sync uses ${differences.map(([, sync]) => sync).join(", ")}.`,
  ) : undefined;
  function syncWarning(intent: ExportIntent, sync?: SyncReview) {
    if (intent === "save") return oneOffNotice;
    const automatic = sync?.automatic.matches.size || sync?.automatic.unverified.length;
    const manual = sync?.manual.matches.size || sync?.manual.unverified.length;
    if (!automatic && !manual) return;
    const notice = oneOffNotice ?? (intent === "export"
      ? label("本次导出不会修改预设。", "This export leaves saved profiles unchanged.")
      : label("请核对同步预设或另存单次副本。", "Check sync profiles or name a copy."));
    return (automatic ? label("保存工程时可能覆盖同名文件。", "Saving the project may overwrite matching files. ") : "")
      + (manual ? label("手动同步可能覆盖同名文件。", "Manual sync may overwrite matching files. ") : "") + notice;
  }
  function nameCopy() {
    setReview(undefined);
    setStatus(undefined);
    setProfile({ ...profile, id: crypto.randomUUID(), autoSyncOnSave: false,
      baseName: (draft.baseName || defaultBase) + "_once" });
    requestAnimationFrame(() => {
      baseField.current?.focus();
      baseField.current?.select();
    });
  }
  async function execute(action: ExportAction) {
    const intent = action === "confirm" ? review?.confirm?.intent : action;
    if (!intent || !canRun || !exportDoc || !exportProfile || busy || choosing) return;
    const save = intent === "save-export" || intent === "save";
    if (save && !savedProfile) return;
    if (!validExportBase(exportProfile.baseName)) {
      setReview(undefined);
      setStatus({ text: exportNameMessage(), error: true });
      baseField.current?.focus();
      return;
    }
    if (intent === "save" && !changed) {
      setStatus({ text: label("工程预设没有更改。", "Profile unchanged."), error: false });
      return;
    }
    const id = requestId.current;
    setWorking(intent === "save" ? action : "preview");
    setStatus(undefined);
    try {
      const files = action === "confirm" && review ? review.files
        : intent === "save" ? [] : await previewExportProfile(exportDoc, path, exportProfile, options);
      if (id !== requestId.current) return;
      if (!Array.isArray(files)) {
        setReview(undefined);
        setStatus(exportFailure(files, "INVALID_INPUT"));
        return;
      }
      if (intent !== "save" && !files.length) {
        setReview(undefined);
        setStatus({ text: label("预设没有输出文件。", "This profile has no output files."), error: true });
        return;
      }
      if (files.some(file => file.conflict)) {
        setReview({ files });
        return;
      }
      if (action !== "confirm") {
        const skip = save || (!changed && !oneOffNotice) ? storedProfile : undefined;
        const syncDoc = intent === "save-export" && savedProfile && oneOffNotice
          ? { ...doc, exportProfiles: [...doc.exportProfiles.filter(item => item !== storedProfile), savedProfile] } : doc;
        const sync = files.length && syncDoc.exportProfiles.some(item => item !== skip)
          ? await reviewSyncProfiles(syncDoc, path, files, skip, previewExportProfile, () => id === requestId.current) : undefined;
        if (id !== requestId.current) return;
        if (intent === "preview") {
          setReview({ files, sync });
          return;
        }
        const overwrite = files.some(file => file.version !== null);
        const warning = syncWarning(intent, sync);
        if (overwrite || warning) {
          setReview({ files, sync, confirm: { intent, overwrite, warning } });
          return;
        }
      }
      if (intent !== "save") {
        publishing.current = true;
        setWorking(action);
      }
      const published = intent === "save" ? undefined : await run(exportProfile, options, files, exportDoc, () => id === requestId.current);
      if (id !== requestId.current) return;
      setReview(undefined);
      if (published && !published.ok) {
        setStatus(exportFailure(published.error));
        return;
      }
      let text = published?.value ?? "";
      if (save && savedProfile && changed) {
        if (!saveProfile(savedProfile)) {
          const message = text
            ? label("文件已导出，预设未保存。请检查工程后重试。", "Files exported, but the profile was not saved. Check the project and retry.")
            : label("预设未保存，请检查工程后重试。", "Profile not saved. Check the project and retry.");
          setStatus({ text: message, error: true });
          return;
        }
        setProfile(savedProfile);
        text = label("已更新工程预设，保存工程后写入文件。", "Profile updated. Save the project to keep it.") + (text ? " " + text : "");
      } else if (saveWithExport) text = label("仅本次导出，未更改工程预设。", "Exported once. Project profiles unchanged.") + " " + text;
      setStatus({ text, error: false });
    } catch (error) {
      if (id !== requestId.current) return;
      setReview(undefined);
      setStatus(exportFailure(error));
    } finally {
      publishing.current = false;
      setWorking(undefined);
    }
  }
  async function browse() {
    setChoosing(true);
    try {
      const target = await open({ directory: true, title: label("选择导出目录", "Choose an export folder"), defaultPath: absolute ? profile.outputDir : undefined });
      if (typeof target === "string") patch({ outputDir: target });
    } catch (error) { setStatus(exportFailure(error)); }
    finally { setChoosing(false); }
  }
  function changeTarget(target: ExportChoice) {
    if (target === "current-png") {
      loadProfile(currentPngProfile(saved ? undefined : profile), true);
      return;
    }
    if (currentPng) {
      setCurrentPng(false);
      setLighting(undefined);
      changeScope("all");
    }
    setSourceIndex(0);
    const next = exportFormat(target);
    if (next.mapTarget || (bake && !supportsLightingBake(target)) || (!bake && next.animationTarget)) setLighting(undefined);
    const tile = next.tileTarget || next.mapTarget;
    const merged = tile || next.animationTarget;
    patch({
      target,
      ...(target === "unity-2d" && profile.engineOptions.ppu == null
        ? { engineOptions: { ...profile.engineOptions, ppu: 32 } } : {}),
      name: !currentPng && (saved || (profile.name !== TARGET_PAIR_LABELS[profile.target][0] && profile.name !== TARGET_PAIR_LABELS[profile.target][1]))
        ? profile.name : targetLabel(target),
      packingOptions: { ...p, columns: validGridColumns(p.columns) ? p.columns : undefined,
        ...(tile ? { layout: "grid" as const, trim: false, dedup: false, extrude: 1 } : {}),
        layerSplit: merged ? "merged" : profile.packingOptions.layerSplit },
    });
    if (merged) setOneOff({ paletteMode: "diffuse", variantId: oneOff.variantId });
    if (scope === "tag" && !next.animationTarget) changeScope("all");
    setStatus(undefined);
  }
  const targetOptions: VisualSelectOption<ExportChoice>[] = [
    { value: "png-sheet", label: targetLabel("png-sheet"), group: label("图像与动画", "Images & animation"), icon: <Image size={14} /> },
    { value: "current-png", label: targetLabel("current-png"), group: label("图像与动画", "Images & animation"), icon: <FileImage size={14} /> },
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
    { value: "", label: label("新预设 / 单次导出", "New / one-off"), icon: <Plus size={14} /> },
    ...doc.exportProfiles.map(({ id, name }) => ({ value: id, label: name, icon: <Download size={14} /> })),
  ];
  const splitOptions: VisualSelectOption<PackingOptions["layerSplit"]>[] = [
    { value: "merged", label: label("合并可见层", "Merge visible"), icon: <Layers size={14} /> },
    { value: "byTopLevelLayer", label: label("按顶层图层", "By top-level layer"), icon: <Layers size={14} /> },
    { value: "byTag", label: label("按动画标签", "By tag"), icon: <Film size={14} /> },
    { value: "bySlotItem", label: label("按槽位部件", "By slot item"), icon: <Boxes size={14} />, disabled: mapTarget },
  ];
  const layoutCards: Array<{ value: PackingOptions["layout"]; label: string }> = [
    { value: "packed", label: label("紧密打包", "Packed") },
    { value: "grid", label: label("固定网格", "Grid") },
    { value: "stripH", label: label("横向条带", "H-Strip") },
    { value: "stripV", label: label("纵向条带", "V-Strip") },
  ];
  const atlasPreview = useMemo(() => {
    if (!output || !exportDoc) return null;
    if (tilePreview) return tilePreview;
    return buildAtlasPreview(exportDoc, mapTarget ? framePacking(output) : output, {
      source, diffuseOnly: animationTarget || mapTarget, previewChannel, target: profile.target, engineOptions: outputEngine,
      frame: !showSheet || scope === "current" ? previewFrame : undefined,
      variantId: exportVariant ?? null,
    });
  }, [exportDoc, output, showSheet, mapTarget, animationTarget, scope, previewFrame, source, exportVariant, tilePreview, previewChannel,
    profile.target, outputEngine]);
  const atlasCanvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = atlasCanvasRef.current;
    if (!canvas || !atlasPreview || atlasPreview.overLimit || atlasPreview.tileError) return;
    canvas.width = atlasPreview.width;
    canvas.height = atlasPreview.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const { pixels, width, height } = atlasPreview;
    let display = pixels;
    if (profile.target === "gif") {
      for (let i = 3; i < pixels.length; i += 4) {
        if (pixels[i] === 0 || pixels[i] === 255) continue;
        if (display === pixels) display = pixels.slice();
        display[i] = 255;
      }
    }
    ctx.putImageData(new ImageData(display, width, height), 0, 0);
  }, [atlasPreview, review, profile.target]);
  const dedupSlots = useMemo(() => {
    const counts = new Map<number, number>();
    for (const r of atlasPreview?.rects ?? []) counts.set(r.slot, (counts.get(r.slot) ?? 0) + 1);
    return counts;
  }, [atlasPreview?.rects]);
  const previewScaleStyle = !atlasPreview || previewZoom === "fit"
    ? undefined
    : { width: atlasPreview.width * Number(previewZoom), height: atlasPreview.height * Number(previewZoom) };
  const vramBytes = atlasPreview?.vramBytes ?? 0;
  const vramLabel = vramBytes >= 1024 * 1024
    ? `${(vramBytes / (1024 * 1024)).toFixed(2)} MB`
    : `${(vramBytes / 1024).toFixed(1)} KB`;
  const previewTitle = tileTarget ? label("瓦片集预览", "Tileset preview")
    : mapTarget ? label("地图来源帧", "Map source frame")
    : tag ? label("Tag 帧预览", "Tag frame preview")
    : framePreview ? label("单帧预览", "Frame preview") : label("图集打包预览", "Atlas preview");
  const rangeText = tag ? label(`第 ${tag.from + 1}–${tag.to + 1} 帧`, `Frames ${tag.from + 1}–${tag.to + 1}`)
    : exportFrame !== undefined ? label(`第 ${exportFrame + 1} 帧`, `Frame ${exportFrame + 1}`)
    : p.layerSplit === "byTag" ? label("按 Tag 拆分", "Split by tag")
    : label(`全部 ${doc.frames.length} 帧`, `All ${doc.frames.length} frames`);
  const colorText = mapTarget ? label("主调色板", "Main palette")
    : !bake && !animationTarget && oneOff.paletteMode === "variants" ? label("全皮肤", "All skins")
    : !bake && !animationTarget && oneOff.paletteMode === "lut" ? "LUT"
    : doc.paletteVariants.length ? doc.paletteVariants.find(v => v.id === (bake ? previewVariantId : exportVariant))?.name
      ?? label("主调色板", "Main palette") : undefined;
  const framePng = (profile.target === "png-sheet" || profile.target === "png-sequence") && scope === "current";
  const plainFrame = framePng && p.layerSplit === "merged" && paletteMode === "diffuse" && !channels.length;
  const pngCount = framePng && review?.files.length
    ? review.files.filter(file => /\.png$/i.test(file.path)).length
    : !plainFrame ? 0 : profile.target === "png-sequence"
      ? Math.max(1, doc.tags.filter(t => t.from <= frame && frame <= t.to).length) : 1;
  const frameSize = output && `${doc.width * output.scale}×${doc.height * output.scale} px`;
  const summary = !previewError && !lightingIssue && output ? [
    rangeText, colorText, pngCount > 0 && label(`${pngCount} 张 PNG`, `${pngCount} PNG${pngCount === 1 ? "" : "s"}`),
    plainFrame && frameSize,
  ].filter(Boolean).join(" · ") : undefined;
  const showLayout = !framePreview && !tileTarget && !mapTarget;
  const splitField = (!animationTarget || p.layerSplit !== "merged") && <label className="export-split">
    {label("图层拆分", "Layer split")}
    <VisualSelect size={showLayout ? "xs" : "md"} ariaLabel={label("图层拆分", "Layer split")}
      value={p.layerSplit} disabled={bake || (mapTarget && p.layerSplit === "merged")} options={splitOptions}
      onChange={(layerSplit) => { setSourceIndex(0); packing({ layerSplit }); }} />
  </label>;

  const skinField = !bake && !mapTarget && doc.paletteVariants.length > 0 && oneOff.paletteMode === "diffuse" &&
    <label>{label("皮肤", "Skin")}<VisualSelect size="md" ariaLabel={label("皮肤", "Skin")} value={oneOff.variantId ?? ""}
      options={[
        { value: "", label: label("主调色板", "Main palette"), icon: <Palette size={14} /> },
        ...doc.paletteVariants.map(({ id, name }) => ({ value: id, label: name, icon: <Palette size={14} /> })),
      ]}
      onChange={(val) => { setStatus(undefined); setOneOff({ ...oneOff, variantId: val || undefined }); }} /></label>;

  return <Dialog title={currentPng ? label("导出当前帧 PNG", "Export current frame as PNG") : label("导出与引擎预设", "Export and engine profiles")}
    icon={currentPng ? FileImage : Download} close={close} closeDisabled={closeDisabled}
    className={currentPng ? "export-dialog export-current-png" : "export-dialog"}>
    <form className="dialog-form" onKeyDownCapture={event => { if (event.repeat && event.key === "Enter") event.preventDefault(); }}
      onSubmit={(event) => {
        event.preventDefault();
        if (!review?.confirm) void execute(saveWithExport ? "save-export" : "export");
      }}>
      <div className="export-body">
      <div className="dialog-scroll" aria-busy={busy}>
        <fieldset className="export-fields" disabled={busy || choosing}>
          {!currentPng && <div className="two-fields">
            <label>{label("工程预设", "Project profile")}<VisualSelect size="md" ariaLabel={label("工程预设", "Project profile")}
              value={saved ? profile.id : ""} options={profileOptions} onChange={(nextId) => {
                setFollowChoice(undefined);
                loadProfile(projectProfile(nextId));
              }} /></label>
            <label>{label("预设名称", "Profile name")}<input value={profile.name} required maxLength={128} onChange={(e) => patch({ name: e.currentTarget.value })} /></label>
          </div>}
          <div className="two-fields">
            <label>{label("导出目标", "Export target")}<VisualSelect size="md" ariaLabel={label("导出目标", "Export target")}
              value={currentPng ? "current-png" : profile.target} options={targetOptions} onChange={changeTarget} /></label>
            <div className="export-base-field">
              <label>{currentPng ? label("文件名（不含 .png）", "Filename without .png") : label("文件名基础", "Base filename")}
                <input ref={baseField} value={followName ? "" : profile.baseName} placeholder={defaultBase} maxLength={120}
                  onChange={(e) => { setFollowChoice(false); patch({ baseName: e.currentTarget.value }); }} /></label>
              {!lighting && <ToggleSwitch label={label("跟随工程名", "Use project name")} checked={followName}
                onChange={next => {
                  setFollowChoice(next);
                  setStatus(undefined);
                  if (!next && !profile.baseName.trim()) patch({ baseName: defaultBase });
                }} />}
            </div>
          </div>
          <label>{label("输出目录", "Output folder")}<span className="inline-field"><input required value={profile.outputDir}
            placeholder={path ? label("输入绝对路径或相对工程目录", "Enter an absolute or project-relative path") : label("选择绝对目录", "Choose an absolute folder")}
            onChange={(e) => patch({ outputDir: e.currentTarget.value })} /><button className="secondary" type="button" data-initial-focus={currentPng && !path || undefined} onClick={() => void browse()}>
              <FolderOpen size={13} aria-hidden="true" /> {label("浏览", "Browse")}</button></span></label>
          {!path && profile.outputDir && !absolute && <p className="field-error">{label("请为未保存的工程选择绝对目录。", "Choose an absolute path for an unsaved project.")}</p>}
          {currentPng ? <>
            {skinField}
            <div className="export-png-size">
              <span>{label("输出尺寸", "Output size")} <output className="mono">{frameSize}</output></span>
              <SegmentedControl size="md" fullWidth ariaLabel={label("导出倍率", "Export scale")} value={String(p.scale)}
                options={[1, 4, 8].map(scale => {
                  const disabled = Math.max(doc.width, doc.height) * scale > MAX_ATLAS_SIDE;
                  return { value: String(scale), label: scale === 1 ? label("原尺寸", "Original") : scale + "×", disabled,
                    title: disabled ? label(`${scale}× 超出 ${MAX_ATLAS_SIDE} px 边长上限`,
                      `${scale}× exceeds the ${MAX_ATLAS_SIDE} px side limit`) : undefined };
                })}
                onChange={value => packing({ scale: Number(value) })} />
            </div>
          </> : <>
          <ExportLighting doc={rangeDoc} frame={exportFrame} tagId={tag?.id} layerSplit={p.layerSplit}
            view={lightingView} target={profile.target} settings={lighting}
            engine={outputEngine} onEngineChange={engineOptions => {
              if (!lighting) return patch({ engineOptions });
              setStatus(undefined);
              const { unityUrpLit, godotCanvasSpecular } = engineOptions;
              setTemporaryEngine({ unityUrpLit, godotCanvasSpecular });
            }}
            sync={!!storedProfile?.autoSyncOnSave && sameDestination && !review?.confirm?.warning} onChange={(next, focus) => {
              setPreviewMap(focus ?? "diffuse");
              setLighting(next); setStatus(undefined); setSourceIndex(0);
            }} />
          {lighting && profile.autoSyncOnSave && !storedProfile?.autoSyncOnSave && <p className="export-preview-note">
            {label("重置临时光照后可保存自动同步预设。", "Reset lighting to save a sync profile.")}
          </p>}
          {showLayout && <div className="export-packing">
            <div className="export-packing-head">
              <span className="pp-section-caption">{label("打包布局", "Packing layout")}</span>
              {splitField}
            </div>
            <div className="pp-layout-grid" role="group" aria-label={label("打包布局", "Packing layout")}>
              {layoutCards.map((card) => (
                <button key={card.value} type="button" className="pp-layout-card" aria-pressed={p.layout === card.value}
                  onClick={() => packing({ layout: card.value, columns: card.value === "grid" || validGridColumns(p.columns) ? p.columns : undefined })}>
                  <PackingLayoutGlyph layout={card.value} />
                  <span>{card.label}</span>
                </button>
              ))}
            </div>
          </div>}
          {!showLayout && !framePreview && splitField}
          {!review && source?.name !== undefined && <label>{label("预览分项", "Preview item")}
            {sources.length === 1 ? <span>{sourceOptions[0].label}</span> :
              <VisualSelect size="sm" ariaLabel={label("预览分项", "Preview item")}
                value={String(source === sources[sourceIndex] ? sourceIndex : 0)}
                options={sourceOptions} onChange={value => setSourceIndex(Number(value))} />}
          </label>}
          <div className={framePreview ? "two-fields" : "export-columns"}>
            {framePreview ? splitField : <label>{label("尺寸约束", "Size constraint")}
              <VisualSelect size="md" ariaLabel={label("尺寸约束", "Size constraint")}
                value={p.square ? "square" : p.pot ? "pot" : "free"}
                options={[
                  { value: "free", label: label("自由", "Free") },
                  { value: "pot", label: "2ⁿ" },
                  { value: "square", label: "1:1" },
                ]}
                onChange={val => packing({ pot: val === "pot", square: val === "square" })} />
            </label>}
            {!framePreview && <><NumberField label={label("间距", "Padding")} unit="px" value={p.padding} change={(padding) => packing({ padding })} min={0} max={8} />
            <NumberField label={label("边缘外扩", "Extrude")} unit="px" value={p.extrude} change={(extrude) => packing({ extrude })} min={0} max={2} /></>}
            <NumberField label={label("放大倍数", "Scale")} unit="×" value={p.scale} change={(scale) => packing({ scale })} min={1} max={8} />
          </div>
          {showColumns && <label>{label("网格列数", "Grid columns")}<input type="number" min={1} max={MAX_GRID_COLUMNS} step={1}
            placeholder={label("自动", "Auto")} value={Number.isFinite(p.columns) ? p.columns : ""}
            aria-invalid={issue === "columns"} aria-describedby={issue === "columns" ? "export-packing-error" : undefined}
            onChange={({ currentTarget: input }) => packing({
              columns: input.value === "" && !input.validity.badInput ? undefined : input.valueAsNumber,
            })} /></label>}
          {issue && <p className="field-error" id="export-packing-error" role="alert">{{
            columns: label(`网格列数须为 1–${MAX_GRID_COLUMNS} 的整数，留空可自动排布。`, `Enter a whole number from 1 to ${MAX_GRID_COLUMNS}, or leave blank for automatic layout.`),
            scale: label("放大倍数须为 1–8 的整数。", "Scale must be a whole number from 1 to 8."),
            padding: label("间距须为 0–8 的整数。", "Padding must be a whole number from 0 to 8."),
            extrude: label("边缘外扩须为 0–2 的整数。", "Extrusion must be a whole number from 0 to 2."),
          }[issue]}</p>}
          <div className="check-row">
            {showLayout && <><Check label={label("裁切透明边缘", "Trim transparent edges")} checked={p.trim} change={(trim) => packing({ trim })} />
            <Check label={label("重复帧去重", "Deduplicate frames")} checked={p.dedup} change={(dedup) => packing({ dedup })} /></>}
            {mapTarget && (profile.engineOptions.allowMapApproximation || doc.layers.some(layer =>
              (layer.kind === "group" && layer.opacity < 100) || layer.blendMode !== "normal" || layer.clippingMask)) &&
              <Check label={label("允许近似合成（可能改变组透明度、混合和剪贴效果）",
                "Allow approximate compositing (group opacity, blending and clipping may change)")}
                checked={!!profile.engineOptions.allowMapApproximation}
                change={(allow) => patch({ engineOptions: { ...profile.engineOptions, allowMapApproximation: allow || undefined } })} />}
            {mapTarget && (profile.engineOptions.omitMapEffects || doc.layers.some(layer =>
              (layer.kind === "group" || layer.kind === "tilemap") && layer.liveFx?.some(effect => effect.enabled))) &&
              <Check label={label("忽略瓦片层和组的实时特效，保留可编辑地图", "Omit tile and group effects to keep the map editable")}
                checked={!!profile.engineOptions.omitMapEffects}
                change={(omit) => patch({ engineOptions: { ...profile.engineOptions, omitMapEffects: omit || undefined } })} />}
            {(profile.target === "unity-2d" || profile.target === "godot-spriteframes") &&
              (profile.engineOptions.allowSingleCycle || (doc.metadata.animationPlays ?? 0) > 1 ||
                Object.values(doc.metadata.tagPlays ?? {}).some(count => count > 1)) &&
              <Check label={label("仅在有限循环展开超限时允许只播一轮",
                "Allow one cycle if a finite loop exceeds the limit")}
                checked={!!profile.engineOptions.allowSingleCycle}
                change={(allow) => patch({ engineOptions: { ...profile.engineOptions, allowSingleCycle: allow || undefined } })} />}
            {!lighting && <Check label={label("保存时自动同步", "Sync on save")} checked={profile.autoSyncOnSave} change={(autoSyncOnSave) => patch({ autoSyncOnSave })} />}
          </div>
          {profile.target === "unity-2d" && <NumberField label={label("Unity 每单位像素（PPU）", "Unity pixels per unit (PPU)")} value={profile.engineOptions.ppu ?? 16}
            change={(ppu) => patch({ engineOptions: { ...profile.engineOptions, ppu } })} min={0.01} max={1000000} step={0.01} />}
          {profile.target.startsWith("godot-") && <label>{label("Godot 资源目录", "Godot resource folder")}<input placeholder={profile.target === "godot-spriteframes"
            ? label("留空使用同目录资源", "Leave blank for the same folder")
            : "res://assets/sprites"}
            value={profile.engineOptions.resPrefix ?? ""} onChange={(e) => patch({ engineOptions: { ...profile.engineOptions,
              resPrefix: e.currentTarget.value || undefined } })} /></label>}
          {!mapTarget && <details className="export-options" key={animationTarget ? "animation" : "standard"} open={animationTarget}><summary>{label("单次导出选项", "One-off export options")}</summary><div className="two-fields">
            {playbackTag && <div className="export-range export-playback-range">
              <span>{label("帧范围", "Frame range")}</span>
              <button type="button" className="pp-chip-btn" aria-label={label("使用播放范围", "Use playback range")}
                aria-description={`${playbackTag.name} · ${playbackTag.from + 1}–${playbackTag.to + 1}`}
                disabled={tag === playbackTag} onClick={() => changeScope("tag", playbackTag.id)}>
                <Repeat2 aria-hidden />{label("使用播放范围", "Use playback range")}
                <span title={playbackTag.name}>{playbackTag.name}</span>
                <b>{playbackTag.from + 1}–{playbackTag.to + 1}</b>
              </button>
            </div>}
            {tileTarget && !tileTags ? <label>{label("来源帧", "Source frame")}<span>{label(`第 ${frame + 1} 帧`, `Frame ${frame + 1}`)}</span></label>
              : <label className={animationTarget ? "export-range" : undefined}>{!playbackTag && label("帧范围", "Frame range")}<SegmentedControl fullWidth size="sm" ariaLabel={label("帧范围", "Frame range")}
              value={scope}
              options={[
                { value: "all", label: tileTags ? label("每个 Tag", "Each tag") : label("全部帧", "All") },
                { value: "current", label: label("当前帧", "Current") },
                ...(canPickTag || tagScope ? [{ value: "tag" as const, label: label("指定 Tag", "By tag") }] : []),
              ]}
              onChange={changeScope} /></label>}
            {tagScope && <div className="export-range export-tag-range">
              <label>{label("动画 Tag", "Animation tag")}<VisualSelect size="md" ariaLabel={label("动画 Tag", "Animation tag")}
                value={tag?.id ?? ""} options={tagChoices.map(item => ({
                  value: item.id, label: item.name + " · " + (item.from + 1) + "–" + (item.to + 1),
                }))}
                onChange={(id) => changeScope("tag", id)} /></label>
              {tag && clip?.steps.length ? <div className="export-clip-info">
                <strong>{direction} · {tagPlays ? label(`播放 ${tagPlays} 次`, `${tagPlays} plays`) : tag.loop ? label("循环", "Loop") : label("单次", "Once")}</strong>
                <span>{label(`${clip.steps.length} 帧`, `${clip.steps.length} frames`)} · {gifMs !== undefined && gifMs !== clip.totalMs
                  ? label(`原始 ${clip.totalMs} ms · GIF ${gifMs} ms`, `Source ${clip.totalMs} ms · GIF ${gifMs} ms`)
                  : `${clip.totalMs} ms`}</span>
              </div> : <p className="field-error">{label("请重新选择动画 Tag。", "Choose an animation tag again.")}</p>}
            </div>}
            {!bake && !animationTarget && <label>{label("配色输出", "Palette output")}<SegmentedControl fullWidth size="sm" ariaLabel={label("配色输出", "Palette output")}
              value={oneOff.paletteMode ?? "diffuse"}
              options={[
                { value: "diffuse", label: label("单套", "Single") },
                { value: "variants", label: label("全皮肤", "Skins") },
                { value: "lut", label: "LUT" },
              ]}
              onChange={(paletteMode) => setOneOff({ ...oneOff, paletteMode })} /></label>}
            {skinField}
            {profile.target === "aseprite-json" && <label>{label("Aseprite 结构", "Aseprite format")}<SegmentedControl fullWidth size="sm"
              ariaLabel={label("Aseprite 结构", "Aseprite format")} value={oneOff.asepriteFormat ?? "hash"}
              options={[{ value: "hash", label: "Hash" }, { value: "array", label: "Array" }]}
              onChange={(asepriteFormat) => setOneOff({ ...oneOff, asepriteFormat })} /></label>}
          </div></details>}
          </>}
          {mapTarget && !doc.layers.some(({ kind }) => kind === "tilemap") &&
            <p className="field-error">{label("工程需要瓦片地图图层。", "This export needs a tilemap layer.")}</p>}
          {p.layerSplit === "bySlotItem" && (mapTarget || !doc.layers.some(({ groupMode }) => groupMode === "slot")) &&
            <p className="field-error">{mapTarget ? label("地图不支持按槽位部件拆分。请更换拆分方式。", "Maps cannot split by slot item. Choose another layer split.")
              : label("工程需要装备槽图层组。", "This export needs a slot group.")}</p>}
          {!lighting && <div className="export-profile-actions">
            {oneOffNotice && !review?.confirm?.warning && <p className="export-preview-note">{oneOffNotice}</p>}
            {saved && <button className="secondary" type="button" disabled={!!review?.confirm} onClick={() => { deleteProfile(profile.id); loadProfile(defaultProfile(path)); }}>{label("删除预设", "Delete profile")}</button>}
            <button className="secondary" type="button" disabled={!canRun || !!review?.confirm}
              onClick={() => void execute("save")}>{label("保存预设", "Save profile")}</button>
          </div>}
        </fieldset>
      </div>
      {!exportDoc ? <aside className="export-preview-pane" role={lightingError ? "alert" : "status"}>
          {lightingError ? <p className="field-error">{lightingError}</p>
            : <strong>{bake ? label("正在逐帧烘焙光照…", "Baking lighting for each frame…")
              : label("正在生成材质贴图…", "Preparing material maps…")}</strong>}
        </aside>
        : !atlasPreview ? null : review && review.confirm?.intent !== "save" ? <ExportOutputList review={review} busy={busy} back={() => setReview(undefined)} />
        : previewError ? <aside className="export-preview-pane" role="alert">
          <strong>{previewError === "empty" || previewError === "slot" ? label("请检查图层拆分", "Check the layer split") : label("请检查瓦片集", "Check the tileset")}</strong>
          <p className="field-error">{{
            grid: label("画布宽高须能被瓦片网格整除。", "The tile grid must divide the canvas evenly."),
            blob16: label("Blob16 需要 4×4 网格。", "Blob16 needs a 4×4 grid."),
            blob47: label("Blob47 需要 8×6 或 12×4 网格。", "Blob47 needs an 8×6 or 12×4 grid."),
            tsx: label("此尺寸约束会产生额外瓦片，请选择自由尺寸。", "This constraint adds extra tiles. Choose Free size."),
            empty: label("没有可拆分的图层。", "No layers available to split."),
            slot: label("请将装备槽移至顶层并取消剪贴，再按部件拆分。", "Move equipment slots to the top level and remove clipping before splitting by item."),
          }[previewError]}</p>
        </aside>
        : atlasPreview.overLimit ? <aside className="export-preview-pane" role="status">
          <strong>{showSheet ? label("图集超出限制", "Atlas limit exceeded") : label("超过实时预览尺寸", "Live preview size exceeded")}</strong>
          <p className="export-preview-note">{showSheet && !tileTarget && output?.layout === "packed" ? label(
            "打包尺寸超过 4096 × 4096 px。请减小倍数、间距或外扩，或更换布局。",
            "Atlas exceeds 4096 × 4096 px. Reduce scale, padding or extrusion, or change the layout.") : label(
            `预计 ${atlasPreview.width} × ${atlasPreview.height} px，超过预览上限 4096 × 4096 px。可缩小倍数、调整布局或选单帧，在「输出清单」核对尺寸。`,
            `Estimated ${atlasPreview.width} × ${atlasPreview.height} px exceeds the 4096 × 4096 px preview limit. Reduce scale, change layout or select one frame. Check sizes in Output files.`)}</p>
        </aside>
        : <aside className="export-preview-pane" aria-label={previewTitle}>
        <div className="export-preview-head">
          <strong>{currentPng ? label("预览缩放", "Preview zoom") : previewTitle}</strong>
          <div className="export-preview-tools">
            <SegmentedControl size="xs" ariaLabel={label("预览缩放", "Preview zoom")} value={previewZoom}
              options={[
                { value: "fit", label: label("适应", "Fit") },
                { value: "1", label: "1×" },
                { value: "2", label: "2×" },
              ]}
              onChange={setPreviewZoom} />
            {showSheet && !!atlasPreview.rects.length && <ToggleChip label={label("框线", "Boxes")} checked={showBounds} onChange={setShowBounds} />}
          </div>
        </div>
        {channels.length > 0 && <SegmentedControl<MaterialChannel | "diffuse"> size="sm" fullWidth
          ariaLabel={label("贴图预览", "Map preview")} value={previewChannel ?? "diffuse"} onChange={setPreviewMap}
          options={[
            { value: "diffuse", label: label("原图", "Base") },
            ...channels.map(value => ({ value, label: {
              normal: label("法线 _n", "Normal _n"), specular: label("高光 _s", "Specular _s"),
              emission: label("自发光 _e", "Emission _e"),
            }[value] })),
          ]} />}
        <div className={"export-preview-stage checker checker-slate" + (previewZoom === "fit" ? " is-fit" : "")}>
          <div className="export-preview-frame" style={previewScaleStyle ?? fitPreviewFrame(atlasPreview.width, atlasPreview.height)}>
            <canvas ref={atlasCanvasRef} className="export-preview-canvas" />
            {showBounds && showSheet && (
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
        {clip && clip.steps.length > 0 && <div className="export-frame-scrubber">
          <span className="mono">{step + 1} / {clip.steps.length}</span>
          <input type="range" min={1} max={clip.steps.length} step={1} value={step + 1} disabled={clip.steps.length === 1}
            aria-label={label("按导出顺序查看", "Review in export order")}
            onChange={event => setPreviewStep(event.currentTarget.valueAsNumber - 1)} />
          <span>{label("第 " + (previewFrame + 1) + " 帧", "Frame " + (previewFrame + 1))}</span>
        </div>}
        {!currentPng && <div className="export-preview-stats">
          <div>
            <span>{showSheet ? label("预计图集尺寸", "Est. atlas size") : label("单帧尺寸", "Frame size")}</span>
            <strong className="mono">{atlasPreview.width}×{atlasPreview.height} px</strong>
          </div>
          {atlasPreview.tiles ? <>
            <div><span>{label("来源帧", "Source frame")}</span>
              <strong className="mono">{label(`第 ${atlasPreview.tiles.frame + 1} 帧`, `Frame ${atlasPreview.tiles.frame + 1}`)}</strong></div>
            <div><span>{label("瓦片尺寸", "Tile size")}</span>
              <strong className="mono">{atlasPreview.tiles.w}×{atlasPreview.tiles.h} px</strong></div>
            <div><span>{label("网格 · 瓦片数", "Grid · Tiles")}</span>
              <strong className="mono">{atlasPreview.tiles.columns}×{atlasPreview.tiles.rows} · {atlasPreview.uniqueSlots}</strong></div>
          </> : showSheet ? <><div>
            <span>{label("空间利用率", "Occupancy")}</span>
            <strong className="mono">{atlasPreview.occupancyPct}%</strong>
          </div>
          <div>
            <span>{label("有效槽位", "Packed slots")}</span>
            <strong className="mono">
              {atlasPreview.uniqueSlots}/{atlasPreview.totalFrames}
              {atlasPreview.deduplicatedCount > 0 && ` (-${atlasPreview.deduplicatedCount})`}
            </strong>
          </div></> : !clip && <div><span>{label("来源帧", "Source frame")}</span>
            <strong className="mono">{label(`第 ${previewFrame + 1} 帧`, `Frame ${previewFrame + 1}`)}</strong></div>}
          {!mapTarget && <div>
            <span>{label("预计显存", "Est. VRAM")}</span>
            <strong className="mono">{vramLabel}</strong>
          </div>}
        </div>}
        {profile.target === "gif" && <p className="export-preview-note" role="status">{label(
          "GIF 会将半透明像素转为不透明。APNG 和 WebP 可保留半透明。",
          "GIF makes translucent pixels opaque. APNG and WebP preserve them.",
        )}</p>}
        {tileTags && scope === "all" && <p className="export-preview-note">{label(
          "各 Tag 取当前帧，超出范围时取该段首帧。",
          "Each tag uses the current frame if in range, otherwise its first.",
        )}</p>}
        {showBounds && atlasPreview.deduplicatedCount > 0 && (
          <p className="export-preview-note">
            {label("琥珀色虚线框标出重复帧共用的位置。", "Amber dashed boxes mark shared frames.")}
          </p>
        )}
      </aside>}
      </div>
      <ExportActions status={status} summary={summary} confirm={review?.confirm} saveWithExport={saveWithExport} nameCopy={nameCopy}
        working={working} disabled={!canRun || busy || choosing} closeDisabled={closeDisabled} close={close} execute={execute} />
    </form>
  </Dialog>;
}
