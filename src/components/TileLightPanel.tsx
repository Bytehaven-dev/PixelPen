import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent, ReactNode } from "react";
import { Grid2X2, Layers3, Sun } from "lucide-react";
import { isLayerEffectivelyLocked } from "../core/layers/tree";
import { FLAT_NORMAL_COLOR, normalRgbToHex } from "../core/normal/encoding";
import { DEFAULT_NORMAL_GENERATION, generateNormalMap } from "../core/normal/generator";
import type { NormalGenerationOptions, NormalProfile } from "../core/normal/generator";
import type { PointLightOptions } from "../core/normal/lighting";
import {
  extractEmissionByColors, generateAllFramesNormal, generateFrameNormal, materialChannelEnabled, readMaterialFrame,
  setMaterialChannelEnabled, SPECULAR_PRESETS,
} from "../core/pbr/materialOps";
import type { PbrBrushView, PbrFrame, SpecularPreset } from "../core/pbr/materialOps";
import { createPbrScene } from "../core/pbr/multiLight";
import type { LightColor, PbrPointLight, PbrPreset, PbrScene } from "../core/pbr/multiLight";
import { createPbrPreview } from "../core/pbr/pbrPreview";
import type { PbrPreview } from "../core/pbr/pbrPreview";
import { createAutoTileTemplate, getAutoTileLayout, resolveAutoTileLayout } from "../core/tiles/autotile";
import type { AutoTileTemplate } from "../core/tiles/autotile";
import { convertRasterLayerToTilemap, extractTerrainTilesetFromAtlas } from "../core/tiles/extractTileset";
import { addTilesetAsset } from "../core/tiles/tilesetOps";
import type { TileGridPlacement } from "../core/tiles/wrap";
import { MAX_SIDE } from "../core/types";
import type { AutoTileMode, PixelDocument, Pixels, TileConfig } from "../core/types";
import { AutoTileSandbox } from "./AutoTileSandbox";
import { NormalBallPicker } from "./NormalBallPicker";
import { TilemapPalette } from "./TilemapPalette";
import type { TilemapPaletteProps } from "./TilemapPalette";

/** Transient settings kept by the host per document tab. */
export type TileLightView = {
  wrapOpacity: number;
  gridPlacement: TileGridPlacement;
  showGuide: boolean;
  normalEditing: boolean;
  normalColor: string;
  generation: Omit<NormalGenerationOptions, "invertY">;
  invertY: boolean;
  previewLighting: boolean;
  light: Required<Omit<PointLightOptions, "invertY">>;
};

export type TileWorkshopPanelProps = {
  width: number;
  height: number;
  /** Current diffuse composite, including the drawing draft and excluding guides/reference images. */
  pixels: Pixels;
  tileConfig: TileConfig;
  onTileConfigChange: (config: TileConfig) => void;
  view: TileLightView;
  onViewChange: (view: TileLightView) => void;
  onCreateTemplate: (template: AutoTileTemplate) => void;
  nativeTiles?: TilemapPaletteProps;
};

type LegacyLightingProps = Pick<TileWorkshopPanelProps, "width" | "height" | "pixels" | "view" | "onViewChange"> & {
  normalEnabled: boolean;
  onNormalEnabledChange: (enabled: boolean) => void;
  onGenerateNormal: (pixels: Pixels) => void;
};

export type TileLightPanelProps = TileWorkshopPanelProps & LegacyLightingProps & { pbr?: PbrLightingPanelProps };

export function createTileLightView(width: number, height: number): TileLightView {
  const { bevelWidth, strength, profile } = DEFAULT_NORMAL_GENERATION;
  return {
    wrapOpacity: 0.4, gridPlacement: { offsetX: 0, offsetY: 0, spacingX: 0, spacingY: 0 }, showGuide: true,
    normalEditing: false, normalColor: FLAT_NORMAL_COLOR, generation: { bevelWidth, strength, profile },
    invertY: false, previewLighting: false,
    light: { lx: width / 2, ly: height / 2, lz: Math.max(8, Math.round(Math.max(width, height) / 2)),
      ambient: 0.25, specular: 0.22, color: [255, 255, 255] },
  };
}

const rows: CSSProperties = { display: "grid", gap: 8 };
const row: CSSProperties = { display: "flex", gap: 5, alignItems: "center", flexWrap: "wrap" };
const columns: CSSProperties = { display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 5 };
const inputStyle: CSSProperties = {
  minWidth: 0, border: "1px solid var(--rule)", borderRadius: 4,
  background: "var(--well)", color: "var(--text)", padding: "2px 4px",
};

function Check({ label, checked, onChange, disabled = false }: {
  label: string; checked: boolean; onChange: (value: boolean) => void; disabled?: boolean;
}) {
  return <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
    <input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)}
      style={{ accentColor: "var(--accent)" }} />
    {label}
  </label>;
}

function NumberField({ label, value, min, max, onChange }: {
  label: string; value: number; min: number; max: number; onChange: (value: number) => void;
}) {
  return <label style={{ display: "grid", gridTemplateColumns: "auto minmax(0, 1fr)", gap: 4, alignItems: "center" }}>
    {label}
    <input type="number" value={value} min={min} max={max} style={inputStyle}
      onChange={(event) => {
        const next = event.target.valueAsNumber;
        if (Number.isFinite(next)) onChange(Math.min(max, Math.max(min, Math.round(next))));
      }} />
  </label>;
}

function Slider({ label, value, min, max, step, text, onChange, disabled }: {
  label: string; value: number; min: number; max: number; step: number; text: string;
  onChange: (value: number) => void; disabled?: boolean;
}) {
  return <label style={{ display: "grid", gap: 6, alignItems: "center", gridTemplateColumns: "auto minmax(0, 1fr) 4.2em" }}>
    {label}
    <input type="range" value={value} min={min} max={max} step={step} disabled={disabled}
      onChange={(event) => onChange(event.target.valueAsNumber)} style={{ width: "100%" }} />
    <output className="mono" style={{ textAlign: "right", color: "var(--muted)" }}>{text}</output>
  </label>;
}

function Card({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return <section className="inspector-card">
    <header><h2>{icon}{title}</h2></header>
    <div style={rows}>{children}</div>
  </section>;
}

const wrapModes = [
  { label: "X", x: true, y: false },
  { label: "Y", x: false, y: true },
  { label: "XY", x: true, y: true },
] as const;

const gridFields = [
  { key: "offsetX", label: "偏移 X", min: -MAX_SIDE },
  { key: "offsetY", label: "偏移 Y", min: -MAX_SIDE },
  { key: "spacingX", label: "间距 X", min: 0 },
  { key: "spacingY", label: "间距 Y", min: 0 },
] as const;

export function TileWorkshopPanel({
  width, height, pixels, tileConfig, onTileConfigChange, view, onViewChange, onCreateTemplate, nativeTiles,
}: TileWorkshopPanelProps) {
  const [dedupTransforms, setDedupTransforms] = useState(true);
  const [error, setError] = useState("");
  const updateTile = (change: Partial<TileConfig>) => onTileConfigChange({ ...tileConfig, ...change });
  const updateView = (change: Partial<TileLightView>) => onViewChange({ ...view, ...change });
  const mode = tileConfig.autoTileMode;
  const layout = mode === "none" ? undefined : getAutoTileLayout(mode);
  const templateSize = tileConfig.gridW;
  const canCreateTemplate = layout && templateSize > 0 && Number.isInteger(templateSize)
    && templateSize * Math.max(layout.columns, layout.rows) <= MAX_SIDE;
  const activeLayer = nativeTiles?.doc.layers[nativeTiles.doc.activeLayer];
  const atlasLayout = mode === "none" ? undefined
    : resolveAutoTileLayout(mode, width, height, tileConfig.gridW, tileConfig.gridH);
  function convertLayer() {
    if (!nativeTiles || !activeLayer) return;
    try {
      const next = convertRasterLayerToTilemap(nativeTiles.doc, activeLayer.id, tileConfig.gridW, tileConfig.gridH, dedupTransforms);
      if (next !== nativeTiles.doc) {
        nativeTiles.onDocumentChange(next, "转换栅格层为瓦片地图");
        nativeTiles.onViewChange({ tilesetId: next.tilesets?.at(-1)?.id ?? null, stamp: null, mode: "stamp" });
      }
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }
  function importTerrainAtlas() {
    if (!nativeTiles || mode === "none" || !atlasLayout) return;
    try {
      const asset = extractTerrainTilesetFromAtlas(pixels, width, height, tileConfig.gridW, tileConfig.gridH, mode);
      nativeTiles.onDocumentChange(addTilesetAsset(nativeTiles.doc, asset.tileset, asset.tilePixelStore), "导入地形瓦片集");
      nativeTiles.onViewChange({ tilesetId: asset.tileset.id, stamp: null, mode: "stamp" });
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  return <>
    {nativeTiles && <TilemapPalette {...nativeTiles} />}
    <Card icon={<Grid2X2 aria-hidden="true" />} title="平铺与瓦片网格">
      <div style={row} role="group" aria-label="无缝平铺轴">
        {wrapModes.map(({ label, x, y }) => {
          const pressed = tileConfig.wrapX === x && tileConfig.wrapY === y;
          return <button type="button" key={label} aria-pressed={pressed}
            onClick={() => updateTile({ wrapX: !pressed && x, wrapY: !pressed && y })}>{label}</button>;
        })}
      </div>
      <Slider label="副本透明度" value={view.wrapOpacity} min={0} max={1} step={0.05}
        text={percent(view.wrapOpacity)} onChange={(wrapOpacity) => updateView({ wrapOpacity })} />
      <div style={row}>
        <Check label="显示瓦片网格" checked={tileConfig.showGrid} onChange={(showGrid) => updateTile({ showGrid })} />
        {[8, 16, 32].map((size) => <button type="button" key={size}
          aria-label={size + "×" + size + " 瓦片"}
          aria-pressed={tileConfig.gridW === size && tileConfig.gridH === size}
          onClick={() => updateTile({ gridW: size, gridH: size })}>{size}</button>)}
      </div>
      <div style={columns}>
        <NumberField label="宽" value={tileConfig.gridW} min={1} max={MAX_SIDE} onChange={(gridW) => updateTile({ gridW })} />
        <NumberField label="高" value={tileConfig.gridH} min={1} max={MAX_SIDE} onChange={(gridH) => updateTile({ gridH })} />
      </div>
      {nativeTiles && activeLayer?.kind === "raster" && <div style={row}>
        <button type="button" disabled={isLayerEffectivelyLocked(nativeTiles.doc.layers, nativeTiles.doc.activeLayer)}
          onClick={convertLayer}>转换当前栅格层</button>
        <Check label="识别翻转和旋转" checked={dedupTransforms} onChange={setDedupTransforms} />
      </div>}
      {error && <div role="alert">{error}</div>}
      {tileConfig.showGrid && <details>
        <summary>网格偏移与间距</summary>
        <div style={{ ...columns, marginTop: 5 }}>
          {gridFields.map(({ key, label, min }) => <NumberField key={key} label={label}
            value={view.gridPlacement[key]} min={min} max={MAX_SIDE}
            onChange={(value) => updateView({ gridPlacement: { ...view.gridPlacement, [key]: value } })} />)}
        </div>
      </details>}
    </Card>

    <Card icon={<Layers3 aria-hidden="true" />} title="Auto-Tile 沙盒">
      <label style={row}>
        模式
        <select value={mode} style={inputStyle} onChange={(event) => updateTile({
          autoTileMode: event.target.value as AutoTileMode,
        })}>
          <option value="none">无</option>
          <option value="blob16">16 格 · 4-bit</option>
          <option value="blob47">47 格 · 3×3 Minimal</option>
        </select>
      </label>
      {mode !== "none" && <>
        <div style={row}>
          <button className="secondary" type="button" disabled={!canCreateTemplate}
            onClick={() => onCreateTemplate(createAutoTileTemplate(mode, templateSize))}>
            新建 {templateSize}×{templateSize} 模板
          </button>
          <Check label="显示引导" checked={view.showGuide} onChange={(showGuide) => updateView({ showGuide })} />
          {nativeTiles && atlasLayout && <button type="button" onClick={importTerrainAtlas}>导入为地形瓦片集</button>}
        </div>
        <AutoTileSandbox mode={mode} pixels={pixels} width={width} height={height}
          tileWidth={tileConfig.gridW} tileHeight={tileConfig.gridH} />
      </>}
    </Card>

  </>;
}

const percent = (value: number) => Math.round(value * 100) + "%";

function LegacyLightingPanel({
  width, height, pixels, view, onViewChange, normalEnabled, onNormalEnabledChange, onGenerateNormal,
}: LegacyLightingProps) {
  const updateView = (change: Partial<TileLightView>) => onViewChange({ ...view, ...change });
  const updateGeneration = (change: Partial<TileLightView["generation"]>) =>
    updateView({ generation: { ...view.generation, ...change } });
  const updateLight = (change: Partial<TileLightView["light"]>) => updateView({ light: { ...view.light, ...change } });
  const { generation, light } = view;
  const lighting = normalEnabled && view.previewLighting;
  return <Card icon={<Sun aria-hidden="true" />} title="2D 法线与打光">
      <div style={row}>
        <Check label="启用法线层" checked={normalEnabled} onChange={onNormalEnabledChange} />
        <Check label="编辑法线" checked={normalEnabled && view.normalEditing} disabled={!normalEnabled}
          onChange={(normalEditing) => updateView({ normalEditing })} />
      </div>
      {normalEnabled && <>
        <label style={row}>
          轮廓
          <select value={generation.profile} style={inputStyle}
            onChange={(event) => updateGeneration({ profile: event.target.value as NormalProfile })}>
            <option value="smooth">平滑</option>
            <option value="bevel">斜角</option>
            <option value="pillow">鼓起</option>
          </select>
        </label>
        <Slider label="斜角宽度" value={generation.bevelWidth} min={1} max={16} step={1}
          text={generation.bevelWidth + " px"} onChange={(bevelWidth) => updateGeneration({ bevelWidth })} />
        <Slider label="凹凸强度" value={generation.strength} min={0.1} max={2} step={0.1}
          text={generation.strength.toFixed(1)} onChange={(strength) => updateGeneration({ strength })} />
        <button type="button" className="secondary" disabled={pixels.length !== width * height * 4}
          onClick={() => onGenerateNormal(generateNormalMap(pixels, width, height, { ...generation, invertY: view.invertY }))}>
          从剪影生成法线
        </button>
        {view.normalEditing && <NormalBallPicker value={view.normalColor} invertY={view.invertY}
          onChange={(normalColor) => updateView({ normalColor })} />}
      </>}
      <div style={row}>
        <Check label="光照预览" checked={lighting} disabled={!normalEnabled}
          onChange={(previewLighting) => updateView({ previewLighting })} />
        <Check label="翻转 Y（DirectX）" checked={view.invertY} disabled={!normalEnabled}
          onChange={(invertY) => updateView({ invertY })} />
      </div>
      {lighting && <>
        <Slider label="光源高度" value={light.lz} min={1} max={Math.max(32, width, height, light.lz)} step={1}
          text={light.lz + " px"} onChange={(lz) => updateLight({ lz })} />
        <Slider label="环境光" value={light.ambient} min={0} max={1} step={0.01} text={percent(light.ambient)}
          onChange={(ambient) => updateLight({ ambient })} />
        <Slider label="高光" value={light.specular} min={0} max={1} step={0.01} text={percent(light.specular)}
          onChange={(specular) => updateLight({ specular })} />
        <label style={row}>光色
          <input type="color" value={normalRgbToHex(light.color)} onChange={(event) => {
            const rgb = parseInt(event.target.value.slice(1), 16);
            updateLight({ color: [rgb >> 16, (rgb >> 8) & 255, rgb & 255] });
          }} />
        </label>
      </>}
    </Card>;
}

export function TileLightPanel(props: TileLightPanelProps) {
  return <>
    <TileWorkshopPanel {...props} />
    {props.pbr ? <PbrLightingPanel {...props.pbr} /> : <LegacyLightingPanel {...props} />}
  </>;
}

export type PbrLightingView = PbrBrushView & {
  generation: Omit<NormalGenerationOptions, "invertY">;
  previewLighting: boolean;
  scene: PbrScene;
  preset: PbrPreset | "";
};

export type PbrLightingPanelProps = {
  doc: PixelDocument;
  /** Diffuse composite for the active frame. Supply frame for a material brush draft. */
  pixels: Pixels;
  frame?: PbrFrame;
  view: PbrLightingView;
  onViewChange: (view: PbrLightingView) => void;
  onDocumentChange: (doc: PixelDocument, label: string) => void;
};

export function createPbrLightingView(width: number, height: number): PbrLightingView {
  const { bevelWidth, strength, profile } = DEFAULT_NORMAL_GENERATION;
  return {
    channel: "diffuse", normalColor: FLAT_NORMAL_COLOR, emissionColor: "#FFAC51", emissionStrength: 1,
    specularPreset: "metal", generation: { bevelWidth, strength, profile }, previewLighting: false,
    scene: createPbrScene("daylight", width, height), preset: "daylight",
  };
}

const materialChannels = [
  ["diffuse", "漫反射"], ["normal", "法线"], ["emission", "自发光"], ["specular", "高光"],
] as const;
const scenery: ReadonlyArray<[PbrPreset, string]> = [
  ["daylight", "白昼"], ["dungeonTorch", "地牢火把"], ["moonlight", "月夜"], ["cyberNeon", "赛博霓虹"],
];
const specularNames: Record<SpecularPreset, string> = { metal: "金属", leather: "皮革", cloth: "布料", glass: "玻璃" };

function ColorField({ label, color, onChange }: { label: string; color: LightColor; onChange: (value: LightColor) => void }) {
  return <label style={row}>{label}
    <input type="color" value={normalRgbToHex(color)} onChange={(event) => {
      const rgb = Number.parseInt(event.target.value.slice(1), 16);
      onChange([rgb >> 16, (rgb >> 8) & 255, rgb & 255]);
    }} />
  </label>;
}

function LightingViewport({
  frame, width, height, scene, selected, onSelect, onMove,
}: {
  frame: PbrFrame; width: number; height: number; scene: PbrScene; selected: number;
  onSelect: (index: number) => void; onMove: (index: number, lx: number, ly: number) => void;
}) {
  const surface = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const renderer = useRef<PbrPreview | null>(null);
  const drag = useRef<{ id: number; light: number } | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const current = createPbrPreview(width, height);
    renderer.current = current;
    return () => { current.dispose(); renderer.current = null; };
  }, [width, height]);
  useEffect(() => {
    let current = true;
    renderer.current?.render(frame, scene).then((lit) => {
      if (!current) return;
      canvas.current?.getContext("2d")?.putImageData(new ImageData(lit, width, height), 0, 0);
      setError("");
    }).catch((cause: unknown) => {
      if (current && !(cause instanceof DOMException && cause.name === "AbortError")) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    });
    return () => { current = false; };
  }, [frame, scene, width, height]);

  function move(event: PointerEvent<HTMLDivElement>) {
    const light = drag.current;
    const rect = surface.current?.getBoundingClientRect();
    if (!rect || !light || light.id !== event.pointerId) return;
    const lx = Math.min(width, Math.max(0, (event.clientX - rect.left) * width / rect.width));
    const ly = Math.min(height, Math.max(0, (event.clientY - rect.top) * height / rect.height));
    onMove(light.light, lx, ly);
  }

  function end(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.id === event.pointerId) drag.current = null;
  }

  return <>
    <div ref={surface} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end} style={{
      position: "relative", justifySelf: "center", width: Math.min(250, width * 6, 180 * width / height),
      maxWidth: "100%", aspectRatio: width + " / " + height, border: "1px solid var(--rule)", background: "var(--well)",
    }}>
      <canvas ref={canvas} width={width} height={height} aria-label="材质光照预览"
        style={{ display: "block", width: "100%", height: "100%", imageRendering: "pixelated" }} />
      {scene.points?.map((light, index) => <button key={index} type="button" title={"拖动点光源 " + (index + 1)}
        aria-label={"点光源 " + (index + 1)} aria-pressed={selected === index}
        style={{
          position: "absolute", left: Math.min(100, Math.max(0, 100 * light.lx / width)) + "%",
          top: Math.min(100, Math.max(0, 100 * light.ly / height)) + "%", transform: "translate(-50%, -50%)",
          borderRadius: "50%", width: 16, height: 16, padding: 0, background: normalRgbToHex(light.color),
          borderColor: selected === index ? "white" : "var(--top)", boxShadow: "0 0 0 1px var(--top)",
          touchAction: "none", cursor: "grab",
        }}
        onClick={() => onSelect(index)}
        onPointerDown={(event) => {
          if (event.button !== 0 || drag.current) return;
          event.preventDefault();
          drag.current = { id: event.pointerId, light: index };
          surface.current?.setPointerCapture(event.pointerId);
          onSelect(index);
        }}
      />)}
    </div>
    {error && <div role="alert">{error}</div>}
  </>;
}

export function PbrLightingPanel({ doc, pixels, frame, view, onViewChange, onDocumentChange }: PbrLightingPanelProps) {
  const [selectedLight, setSelectedLight] = useState(0);
  const [selectedColors, setSelectedColors] = useState<string[]>([]);
  const [error, setError] = useState("");
  const { width, height } = doc;
  const channel = view.channel;
  const material = channel === "diffuse" ? null : channel;
  const layer = doc.layers[doc.activeLayer];
  const canBake = width <= MAX_SIDE && height <= MAX_SIDE;
  const canPreview = canBake && (frame?.diffuse ?? pixels).length === width * height * 4;
  const rendered = useMemo(() => view.previewLighting && canPreview
    ? frame ?? readMaterialFrame(doc, doc.activeFrame, pixels) : null, [canPreview, doc, frame, pixels, view.previewLighting]);
  const { scene, generation } = view;
  const { directional, rim, bloom } = scene;
  const points = scene.points ?? [];
  const selected = Math.max(0, Math.min(selectedLight, points.length - 1));
  const point = points[selected];
  const extent = Math.max(width, height);
  const palette = [...new Set(doc.palette)].filter((color) => /^#[\da-f]{6}([\da-f]{2})?$/i.test(color));
  const emissionColors = selectedColors.filter((color) => palette.includes(color));
  const updateView = (change: Partial<PbrLightingView>) => onViewChange({ ...view, ...change });
  const updateScene = (change: Partial<PbrScene>) => updateView({ scene: { ...scene, ...change }, preset: "" });
  const updatePoint = (index: number, change: Partial<PbrPointLight>) =>
    updateScene({ points: points.map((item, i) => i === index ? { ...item, ...change } : item) });
  const updateGeneration = (change: Partial<PbrLightingView["generation"]>) =>
    updateView({ generation: { ...generation, ...change } });

  function commit(label: string, edit: () => PixelDocument) {
    try {
      const next = edit();
      if (next !== doc) onDocumentChange(next, label);
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  return <Card icon={<Sun aria-hidden="true" />} title="2D PBR 材质">
    <div style={row} role="group" aria-label="材质通道">
      {materialChannels.map(([id, title]) => <button key={id} type="button" aria-pressed={channel === id}
        disabled={id !== "diffuse" && !canBake} onClick={() => updateView({ channel: id })}>{title}</button>)}
    </div>
    {material && <Check label="启用通道" checked={materialChannelEnabled(doc, material)} disabled={!canBake}
      onChange={(value) => commit("切换材质通道", () => setMaterialChannelEnabled(doc, material, value))} />}
    {channel === "normal" && <>
      <label style={row}>轮廓
        <select value={generation.profile} style={inputStyle}
          onChange={(event) => updateGeneration({ profile: event.target.value as NormalProfile })}>
          <option value="smooth">平滑</option><option value="bevel">斜角</option><option value="pillow">鼓起</option>
        </select>
      </label>
      <Slider label="斜角宽度" value={generation.bevelWidth} min={1} max={16} step={1} text={generation.bevelWidth + " px"}
        onChange={(bevelWidth) => updateGeneration({ bevelWidth })} />
      <Slider label="凹凸强度" value={generation.strength} min={0.1} max={2} step={0.1} text={generation.strength.toFixed(1)}
        onChange={(strength) => updateGeneration({ strength })} />
      {(layer?.kind === "raster" || layer?.kind === "tilemap" || layer?.kind === "group")
        && !isLayerEffectivelyLocked(doc.layers, doc.activeLayer) &&
        <NumberField label="当前图层高度偏差" value={layer.heightBias ?? 0} min={-16} max={16}
          onChange={(heightBias) => commit("图层高度偏差",
            () => ({ ...doc, layers: doc.layers.map((item) => item === layer ? { ...layer, heightBias } : item) }))} />}
      <div style={row}>
        <button type="button" disabled={!canBake} onClick={() => commit("生成当前帧法线",
          () => generateFrameNormal(doc, doc.activeFrame, { ...generation, invertY: scene.invertY }))}>生成当前帧</button>
        <button type="button" disabled={!canBake} onClick={() => commit("生成全帧法线",
          () => generateAllFramesNormal(doc, { ...generation, invertY: scene.invertY }))}>生成全帧</button>
      </div>
      <NormalBallPicker value={view.normalColor} invertY={scene.invertY} onChange={(normalColor) => updateView({ normalColor })} />
      <Check label="翻转 Y（DirectX）" checked={scene.invertY ?? false} onChange={(invertY) => updateScene({ invertY })} />
    </>}
    {channel === "emission" && <>
      <label style={row}>画笔发光色
        <input type="color" value={view.emissionColor} onChange={(event) => updateView({ emissionColor: event.target.value })} />
      </label>
      <Slider label="发光强度" value={view.emissionStrength} min={0} max={1} step={0.01}
        text={percent(view.emissionStrength)} onChange={(emissionStrength) => updateView({ emissionStrength })} />
      {palette.length > 0 && <div style={row} role="group" aria-label="提取为自发光的调色板颜色">
        {palette.map((color) => <button key={color} type="button" title={color} aria-label={"发光色 " + color}
          aria-pressed={selectedColors.includes(color)}
          style={{ width: 21, height: 21, background: color, borderColor: selectedColors.includes(color) ? "var(--accent)" : "var(--rule)",
            boxShadow: selectedColors.includes(color) ? "inset 0 0 0 2px var(--top)" : undefined }}
          onClick={() => setSelectedColors((previous) => previous.includes(color)
            ? previous.filter((item) => item !== color) : [...previous, color])} />)}
      </div>}
      <button type="button" disabled={!canBake || emissionColors.length === 0}
        onClick={() => commit("从调色板提取全帧自发光", () => extractEmissionByColors(doc, emissionColors))}>提取选中色到全帧</button>
    </>}
    {channel === "specular" && <div style={row} role="group" aria-label="高光与光滑度画笔">
      {(Object.keys(SPECULAR_PRESETS) as SpecularPreset[]).map((preset) => <button key={preset} type="button"
        title={"高光 " + SPECULAR_PRESETS[preset][0] + " / 光滑度 " + SPECULAR_PRESETS[preset][1]}
        aria-pressed={view.specularPreset === preset} onClick={() => updateView({ specularPreset: preset })}>
        {specularNames[preset]}
      </button>)}
    </div>}
    {error && <div role="alert">{error}</div>}
    <div style={row}>
      <Check label="光照预览" disabled={!canPreview} checked={view.previewLighting && canPreview}
        onChange={(previewLighting) => updateView({ previewLighting })} />
      <select aria-label="光照情景" value={view.preset} style={inputStyle} onChange={(event) => {
        const preset = event.target.value as PbrPreset | "";
        if (preset) {
          setSelectedLight(0);
          updateView({ preset, scene: { ...createPbrScene(preset, width, height), invertY: scene.invertY } });
        }
      }}>
        <option value="" disabled>自定义</option>
        {scenery.map(([preset, title]) => <option key={preset} value={preset}>{title}</option>)}
      </select>
    </div>
    {rendered && <>
      <LightingViewport frame={rendered} width={width} height={height} scene={scene} selected={selected}
        onSelect={setSelectedLight} onMove={(index, lx, ly) => updatePoint(index, { lx, ly })} />
      <div style={row}>
        <Check label="辉光" checked={Boolean(scene.bloom)}
          onChange={(enabled) => updateScene({ bloom: enabled ? { radius: 2, intensity: 0.85 } : false })} />
        <Check label="CRT" checked={Boolean(scene.crt)} onChange={(crt) => updateScene({ crt })} />
      </div>
      <details>
        <summary>环境光与方向光</summary>
        <div style={{ ...rows, marginTop: 5 }}>
          <Slider label="环境光" value={scene.ambient} min={0} max={1} step={0.01} text={percent(scene.ambient)}
            onChange={(ambient) => updateScene({ ambient })} />
          <ColorField label="环境光色" color={scene.ambientColor ?? [255, 255, 255]}
            onChange={(ambientColor) => updateScene({ ambientColor })} />
          <Check label="方向光" checked={Boolean(scene.directional)} onChange={(enabled) => updateScene({
            directional: enabled ? { azimuth: 110, elevation: 55, intensity: 0.65, color: [255, 245, 228] } : undefined,
          })} />
          {directional && <>
            <NumberField label="方位角" value={directional.azimuth} min={0} max={360}
              onChange={(azimuth) => updateScene({ directional: { ...directional, azimuth } })} />
            <NumberField label="仰角" value={directional.elevation} min={0} max={90}
              onChange={(elevation) => updateScene({ directional: { ...directional, elevation } })} />
            <Slider label="方向光强度" value={directional.intensity} min={0} max={2} step={0.01}
              text={percent(directional.intensity)} onChange={(intensity) => updateScene({ directional: { ...directional, intensity } })} />
            <ColorField label="方向光色" color={directional.color}
              onChange={(color) => updateScene({ directional: { ...directional, color } })} />
          </>}
          <Slider label="轮廓光" value={scene.rim?.intensity ?? 0} min={0} max={1} step={0.01}
            text={percent(scene.rim?.intensity ?? 0)}
            onChange={(intensity) => updateScene({ rim: { color: scene.rim?.color ?? [255, 255, 255], intensity } })} />
          {rim && <ColorField label="轮廓光色" color={rim.color}
            onChange={(color) => updateScene({ rim: { ...rim, color } })} />}
          {bloom && <Slider label="辉光半径" value={bloom.radius} min={1} max={8} step={1}
            text={bloom.radius + " px"} onChange={(radius) => updateScene({ bloom: { ...bloom, radius } })} />}
        </div>
      </details>
      <details>
        <summary>点光源 {points.length} / 3</summary>
        <div style={{ ...rows, marginTop: 5 }}>
          <div style={row}>
            {points.map((_, index) => <button key={index} type="button" aria-pressed={selected === index}
              onClick={() => setSelectedLight(index)}>点光 {index + 1}</button>)}
            <button type="button" disabled={points.length >= 3} onClick={() => {
              setSelectedLight(points.length);
              updateScene({ points: [...points, { lx: width / 2, ly: height / 2,
                lz: Math.max(1, extent / 3), radius: extent, intensity: 0.75, color: [255, 255, 255] }] });
            }}>添加点光</button>
            {point && <button type="button" onClick={() => updateScene({ points: points.filter((_, index) => index !== selected) })}>移除点光</button>}
          </div>
          {point && <>
            <div style={columns}>
              <NumberField label="X" value={Math.round(point.lx)} min={-width} max={width * 2}
                onChange={(lx) => updatePoint(selected, { lx })} />
              <NumberField label="Y" value={Math.round(point.ly)} min={-height} max={height * 2}
                onChange={(ly) => updatePoint(selected, { ly })} />
              <NumberField label="高度" value={Math.round(point.lz)} min={0} max={extent * 2}
                onChange={(lz) => updatePoint(selected, { lz })} />
              <NumberField label="半径" value={Math.max(1, Math.round(point.radius))} min={1} max={extent * 3}
                onChange={(radius) => updatePoint(selected, { radius })} />
            </div>
            <Slider label="点光强度" value={point.intensity} min={0} max={2} step={0.01} text={percent(point.intensity)}
              onChange={(intensity) => updatePoint(selected, { intensity })} />
            <ColorField label="点光颜色" color={point.color} onChange={(color) => updatePoint(selected, { color })} />
          </>}
        </div>
      </details>
    </>}
  </Card>;
}
