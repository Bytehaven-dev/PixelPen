import { useEffect, useMemo, useState } from "react";
import { label } from "../ui";
import { MAX_SIDE, type EngineOptions, type ExportTarget, type MaterialChannel, type PixelDocument } from "../core/types";
import { exportFormat } from "../core/exportProfile";
import { tryBakeLighting, supportsLightingBake } from "../core/pbr/bakeLighting";
import { tryMaterialSources, noChannels, tryPrepareExportMaps, selectExportMaps, type ExportMaps, type MaterialExport } from "../core/pbr/exportMaterials";
import { toUserMessage } from "../core/errorMessages";
import type { Result } from "../core/errors";
import { sceneForNormalSource, type PbrLightingView } from "../core/pbr/lightingView";
import { outputNormalInvertY, projectNormalInvertY } from "../core/normal/direction";
import { createPbrScene, type PbrPreset, type PbrScene } from "../core/pbr/multiLight";
import { SegmentedControl, ToggleChip, VisualSelect } from "./ui/Controls";

export type LightingOutput = {
  mode: "base" | "maps" | "bake";
  maps?: ExportMaps;
  preset?: PbrPreset;
  scene?: PbrScene;
};

type Request = Pick<MaterialExport, "doc" | "frame" | "tagId" | "variantId" | "paletteMode" | "layerSplit" | "tileTarget"> & {
  view?: PbrLightingView;
  settings?: LightingOutput;
};

// The original document and editor view stay untouched. The dialog uses the
// same derived snapshot for the atlas, file review and approved publication.
async function prepare({ doc, view, settings, frame, tagId, variantId, layerSplit, paletteMode, tileTarget }: Request,
  signal: AbortSignal): Promise<Result<PixelDocument>> {
  if (!settings) return { ok: true, value: doc };
  if (settings.mode === "base") return { ok: true, value: selectExportMaps(doc, noChannels) };
  const source = settings.maps ? await tryPrepareExportMaps({
    doc, maps: settings.maps, frame, tagId, variantId, paletteMode, tileTarget, generation: view?.generation,
    layerSplit: settings.mode === "maps" ? layerSplit : "merged",
  }, signal) : { ok: true, value: doc } as const;
  if (!source.ok || settings.mode === "maps") return source;
  const scene = sceneForNormalSource(settings.scene ?? view?.scene ?? createPbrScene("daylight", doc.width, doc.height),
    projectNormalInvertY(source.value));
  return tryBakeLighting({ doc: source.value, scene, variantId: variantId ?? null, frame, tagId }, signal);
}

export function useExportLighting({ doc, view, settings, frame, tagId, variantId, layerSplit, paletteMode, tileTarget }: Request, issue?: string) {
  const request = useMemo(() => settings && !issue
    ? { doc, view, settings, frame, tagId, variantId, layerSplit, paletteMode, tileTarget } : undefined,
    [doc, view, settings, frame, tagId, variantId, layerSplit, paletteMode, tileTarget, issue]);
  const [result, setResult] = useState<{ request: Request; doc?: PixelDocument; error?: string }>();
  useEffect(() => {
    setResult(undefined);
    if (!request) return;
    const controller = new AbortController();
    const { signal } = controller;
    void prepare(request, signal).then(prepared => {
      if (signal.aborted) return;
      setResult(prepared.ok ? { request, doc: prepared.value } : { request, error: toUserMessage(prepared.error) });
    }, error => {
      if (!signal.aborted) setResult({ request, error: toUserMessage(error) });
    });
    return () => controller.abort();
  }, [request]);
  if (!settings) return { doc };
  return result && result.request === request ? result : { error: issue, doc: undefined };
}

type Props = Pick<Request, "doc" | "view" | "frame" | "tagId" | "settings" | "layerSplit"> & {
  target: ExportTarget; onChange: (next?: LightingOutput, focus?: MaterialChannel) => void; sync: boolean;
  engine: EngineOptions; onEngineChange: (options: EngineOptions) => void;
};

export function ExportLighting({ doc, view, frame, tagId, layerSplit, settings, target, onChange, sync, engine, onEngineChange }: Props) {
  const { animationTarget, mapTarget, tileTarget } = exportFormat(target);
  const sources = useMemo(() => tryMaterialSources(doc, frame, tagId, { layerSplit, tileTarget }),
    [doc, frame, tagId, layerSplit, tileTarget]);
  const [custom, setCustom] = useState("#FFFFFF");
  if (mapTarget) return null;
  // A pending maps/bake request reports the same failure in the preview pane.
  if (!sources.ok) return settings && settings.mode !== "base" ? null
    : <p className="field-error" role="alert">{toUserMessage(sources.error)}</p>;
  const { stored, enabled } = sources.value;
  const hasMaps = Object.values(enabled).some(Boolean);
  const hasStored = Object.values(stored).some(Boolean);
  const mode = settings?.mode ?? (!animationTarget && hasMaps ? "maps" : "base");
  const maps = settings?.maps ?? { ...enabled, colors: [], preset: view?.specularPreset ?? "metal" };
  const suggested = hasMaps ? maps : { ...maps, ...stored, normal: stored.normal || !hasStored };
  const scene = settings?.scene ?? view?.scene ?? createPbrScene("daylight", doc.width, doc.height);
  const canGenerate = doc.width <= MAX_SIDE && doc.height <= MAX_SIDE;
  const normalSource = settings?.maps && maps.normal && !stored.normal
    ? label(" · 法线取自轮廓", " · Normals from silhouette") : undefined;
  const firstMap = (active: ExportMaps) => active.normal ? "normal" : active.specular ? "specular" : "emission";
  const patchMaps = (fields: Partial<ExportMaps>) => {
    const next = { ...maps, ...fields };
    if (mode === "bake") onChange({ ...settings, mode, maps: next });
    else if (!next.normal && !next.specular && !next.emission) {
      onChange(hasMaps ? { mode: "base" } : undefined);
    } else {
      const focus = fields.specular || fields.preset ? "specular" : fields.emission || fields.colors ? "emission" : firstMap(next);
      onChange({ mode: "maps", maps: next }, focus);
    }
  };
  const toggleColor = (color: string) => patchMaps({ colors: maps.colors.includes(color)
    ? maps.colors.filter(item => item !== color) : [...maps.colors, color] });
  const colors = [...new Set([...doc.palette, ...maps.colors].map(c => c.slice(0, 7).toUpperCase()))];
  const choose = (next: LightingOutput["mode"]) => {
    if (next === mode) return;
    if (next === "base") onChange(!animationTarget && hasMaps ? { mode: "base" } : undefined);
    if (next === "maps") {
      const current = settings?.maps;
      if (current && (current.normal || current.specular || current.emission)) onChange({ mode: next, maps: current }, firstMap(current));
      else onChange(hasMaps ? undefined : { mode: next, maps: suggested }, firstMap(suggested));
    }
    if (next === "bake") onChange({ mode: next, maps: settings?.maps });
  };
  return <div className="export-options export-lighting">
    <div className="export-lighting-row">
      <strong>{label("光照与材质", "Lighting & materials")}</strong>
      {settings ? <button type="button" className="pp-chip-btn" onClick={() => onChange()}>
        {label("仅本次 · 重置", "One-off · Reset")}</button>
        : <span>{label("跟随工程", "Project settings")}</span>}
    </div>
    <SegmentedControl fullWidth size="sm" ariaLabel={label("光照与材质", "Lighting & materials")} value={mode}
      onChange={choose} options={[
        { value: "base", label: label("原色", "Base only") },
        ...(!animationTarget ? [{ value: "maps" as const, label: label("PBR 贴图", "PBR maps"), disabled: !canGenerate && !hasStored }] : []),
        ...(supportsLightingBake(target) ? [{ value: "bake" as const, label: label("烘焙光照", "Bake lighting"), disabled: !canGenerate }] : []),
      ]} />
    {mode === "base" && !animationTarget && hasStored && !hasMaps &&
      <p className="export-preview-note">{label("已存贴图未启用。", "Saved maps are disabled.")}</p>}
    {mode === "bake" && <div className="export-lighting-row scene">
      <VisualSelect size="sm" ariaLabel={label("导出光照情景", "Export lighting preset")}
        value={settings?.preset ?? (view ? "canvas" : "daylight")} options={[
          ...(view ? [{ value: "canvas" as const, label: label("沿用画布光照", "Canvas lighting") }] : []),
          { value: "daylight", label: label("白昼", "Daylight") }, { value: "dungeonTorch", label: label("地牢火把", "Dungeon torch") },
          { value: "moonlight", label: label("月夜", "Moonlight") }, { value: "cyberNeon", label: label("赛博霓虹", "Cyber neon") },
        ]} onChange={preset => onChange(preset === "canvas" ? { mode, maps: settings?.maps } :
          { mode, maps: settings?.maps, preset, scene: createPbrScene(preset, doc.width, doc.height) })} />
      <ToggleChip label={label("辉光", "Bloom")} checked={!!scene.bloom} onChange={on => onChange({
        ...settings, mode, scene: { ...scene, bloom: on ? { radius: 2, intensity: 0.85 } : false },
      })} />
      <ToggleChip label="CRT" checked={!!scene.crt} onChange={crt => onChange({ ...settings, mode, scene: { ...scene, crt } })} />
      <ToggleChip label={label("临时材质", "Edit maps")} checked={!!settings?.maps}
        onChange={on => onChange({ ...settings, mode, maps: on ? suggested : undefined })} />
    </div>}
    {(mode === "maps" || settings?.maps) && <>
      <div className="export-lighting-row channels">
        <ToggleChip label={label("法线", "Normal")} checked={maps.normal} onChange={normal => patchMaps({ normal })} />
        <ToggleChip label={label("高光", "Specular")} checked={maps.specular} onChange={specular => patchMaps({ specular })} />
        <ToggleChip label={label("自发光", "Emission")} checked={maps.emission} onChange={emission => patchMaps({ emission })} />
      </div>
      {mode === "maps" && <p className="export-preview-note">
        {label("原色 + 独立贴图", "Base + separate maps")}
        {maps.normal && (outputNormalInvertY(target, projectNormalInvertY(doc)) ? " · _n (−Y)" : " · _n (+Y)")}
        {maps.specular && (engine.godotCanvasSpecular && (target === "godot-spriteframes" || target === "godot-tileset")
          ? label(" · _s (RGB 强度 / A 光滑度)", " · _s (RGB intensity / A smoothness)") : " · _s")}
        {maps.emission && " · _e"}{normalSource}
      </p>}
      {!settings && (maps.normal && !stored.normal || maps.specular && !stored.specular || maps.emission && !stored.emission) &&
        <button type="button" className="pp-panel-btn" onClick={() => patchMaps({})}>
          {label("未绘制的贴图使用默认值 · 临时生成", "Unpainted maps use defaults · Generate now")}</button>}
      {settings && maps.specular && !stored.specular && <SegmentedControl size="xs" fullWidth ariaLabel={label("高光材质", "Specular material")}
        value={maps.preset} onChange={preset => patchMaps({ preset })} options={[
          { value: "metal", label: label("金属", "Metal") }, { value: "leather", label: label("皮革", "Leather") },
          { value: "cloth", label: label("布料", "Cloth") }, { value: "glass", label: label("玻璃", "Glass") },
          { value: "none", label: label("无高光", "None") },
        ]} />}
      {settings && maps.emission && !stored.emission && <>
        <div className="export-lighting-row custom">
          <span>{label("原图发光色", "Emissive source colors")}</span>
          <input type="color" aria-label={label("自定义发光色", "Custom emission color")} value={custom}
            onChange={e => setCustom(e.currentTarget.value.toUpperCase())} />
          <button type="button" className="pp-chip-btn" disabled={maps.colors.includes(custom)}
            onClick={() => toggleColor(custom)}>{label("添加颜色", "Add color")}</button>
        </div>
        <div className="palette-grid" role="group" aria-label={label("发光色", "Emission colors")}>
          {colors.map(color => <button type="button" key={color} className="swatch checker checker-slate" title={color}
            aria-label={color} aria-pressed={maps.colors.includes(color)} onClick={() => toggleColor(color)}>
            <span style={{ backgroundColor: color }} /></button>)}
        </div>
      </>}
    </>}
    {mode === "maps" && (target === "godot-spriteframes" || target === "godot-tileset") && maps.specular &&
      <ToggleChip label={label("Godot 高光格式", "Godot specular format")} checked={!!engine.godotCanvasSpecular}
        onChange={on => onEngineChange({ ...engine, godotCanvasSpecular: on || undefined })} />}
    {mode === "maps" && target === "unity-2d" && <ToggleChip
      label={label("URP 2D 受光预制体", "URP 2D lit prefab")} checked={!!engine.unityUrpLit}
      onChange={on => onEngineChange({ ...engine, unityUrpLit: on || undefined })} />}
    {mode === "maps" && target === "unity-2d" && (maps.emission || engine.unityUrpLit
      ? <details>
        <summary>{label("导入 Unity 预制体 · _pbr.prefab", "Import Unity prefab · _pbr.prefab")}</summary>
        {engine.unityUrpLit && <p className="export-preview-note">
          {label("使用 URP 2D Renderer，在 Light 2D 上启用法线。",
            "Use the URP 2D Renderer and enable normals on Light 2D.")}
          {maps.specular && label("高光贴图 _s 需自定义着色器。", " The _s map requires a custom shader.")}
        </p>}
        <p className="export-preview-note">{label("将整组文件（含 .meta）放入 Assets，编译后拖入预制体。PixelPen 导入插件可加载逐帧数据。",
          "Copy all files including .meta to Assets. After compilation, drag in the prefab. The PixelPen importer loads frame data.")}</p>
        {engine.unityUrpLit && maps.normal && <p className="export-preview-note">
          {label("沿用已有 .meta 时，请检查 _n 的类型为 Normal map，并关闭绿色通道翻转。",
            "With existing .meta files, check that _n uses Normal map and Flip Green Channel is off.")}</p>}
      </details>
      : <p className="export-preview-note">{label("启用自发光或 URP 2D 受光可生成预制体。", "Enable Emission or URP 2D lighting to include a prefab.")}</p>)}
    {mode === "maps" && target === "godot-spriteframes" && (maps.emission
      ? <details>
        <summary>{label("导入 Godot 场景 · _pbr.tscn", "Import Godot scene · _pbr.tscn")}</summary>
        <p className="export-preview-note">{label("将整组文件放入 Godot 后拖入场景。PixelPen Runtime 可加载逐帧锚点和事件。",
          "Keep the files together and drag the scene into Godot. PixelPen Runtime loads frame pivots and events.")}</p>
      </details>
      : <p className="export-preview-note">{label("启用自发光可生成 Godot 场景。", "Enable Emission to include a Godot scene.")}</p>)}
    {mode === "bake" && <p className="export-preview-note">{label("逐帧合并可见层并烘焙光照，不输出独立贴图",
      "Bakes lighting into merged visible layers without separate maps")}{normalSource}</p>}
    {settings && sync && <p className="export-preview-note">{label("保存时会自动同步，请改名以免覆盖。",
      "Sync on save may overwrite this export. Use a different filename.")}</p>}
  </div>;
}
