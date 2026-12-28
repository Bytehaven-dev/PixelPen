import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent, ReactNode } from "react";
import { Flame, Grid2X2, Layers3, Moon, Sliders, Sun, Zap } from "lucide-react";
import { isLayerEffectivelyLocked } from "../core/layers/tree";
import { isoGuideSize } from "../core/drawing/isoGrid";
import { FLAT_NORMAL_COLOR, normalRgbToHex } from "../core/normal/encoding";
import { DEFAULT_NORMAL_GENERATION, generateNormalMap } from "../core/normal/generator";
import type { NormalGenerationOptions } from "../core/normal/generator";
import type { PointLightOptions } from "../core/normal/lighting";
import {
  extractEmissionByColors, generateAllFramesNormal, generateFrameNormal, materialChannelEnabled, readMaterialFrame,
  setMaterialChannelEnabled, SPECULAR_PRESETS,
} from "../core/pbr/materialOps";
import type { PbrFrame, SpecularPreset } from "../core/pbr/materialOps";
import type { PbrLightingView } from "../core/pbr/lightingView";
export type { PbrLightingView } from "../core/pbr/lightingView";
export { createPbrLightingView } from "../core/pbr/lightingView";
import { createPbrScene } from "../core/pbr/multiLight";
import type { LightColor, PbrPointLight, PbrPreset, PbrScene } from "../core/pbr/multiLight";
import { createPbrPreview } from "../core/pbr/pbrPreview";
import type { PbrPreview } from "../core/pbr/pbrPreview";
import { createAutoTileTemplate, getAutoTileLayout, resolveAutoTileLayout } from "../core/tiles/autotile";
import type { AutoTileTemplate } from "../core/tiles/autotile";
import { convertRasterLayerToTilemap, extractTerrainTilesetFromAtlas } from "../core/tiles/extractTileset";
import { addTilesetAsset } from "../core/tiles/tilesetOps";
import { selectTileset } from "../core/tiles/palette";
import type { TileGridPlacement } from "../core/tiles/wrap";
import { MAX_SIDE, MAX_TILEMAP_SIDE } from "../core/types";
import type { PixelDocument, Pixels, TileConfig } from "../core/types";
import { label as uiLabel } from "../ui";
import { AutoTileSandbox } from "./AutoTileSandbox";
import type { SandboxSession } from "./AutoTileSandbox";
import { NormalBallPicker } from "./NormalBallPicker";
import { TilemapPalette } from "./TilemapPalette";
import type { TilemapPaletteProps } from "./TilemapPalette";
import { FillSlider, ScrubNumber, SegmentedControl, ToggleSwitch, VisualSelect } from "./ui/Controls";
import type { VisualSelectOption } from "./ui/Controls";

/** Transient settings kept by the host per document tab. */
export type TileLightView = {
  sandbox?: SandboxSession;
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
const row: CSSProperties = { display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", minHeight: 24 };
const columns: CSSProperties = { display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 5 };

function Check({ label, checked, onChange, disabled = false }: {
  label: string; checked: boolean; onChange: (value: boolean) => void; disabled?: boolean;
}) {
  return <ToggleSwitch label={label} checked={checked} disabled={disabled} onChange={onChange} />;
}

function NumberField({ label, value, min, max, onChange }: {
  label: string; value: number; min: number; max: number; onChange: (value: number) => void;
}) {
  return <ScrubNumber compact label={label} ariaLabel={label} value={value} min={min} max={max} onChange={onChange} />;
}

function Slider({ label, value, min, max, step, text, onChange, disabled }: {
  label: string; value: number; min: number; max: number; step: number; text: string;
  onChange: (value: number) => void; disabled?: boolean;
}) {
  return <FillSlider label={label} value={value} min={min} max={max} step={step} displayValue={text} disabled={disabled} onChange={onChange} />;
}

function Card({ icon, title, children, section }: { icon: ReactNode; title: string; children: ReactNode; section?: string }) {
  return <section data-inspector-section={section} className="inspector-card">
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
  { key: "offsetX", label: ["偏移 X", "Offset X"] as const, min: -MAX_SIDE },
  { key: "offsetY", label: ["偏移 Y", "Offset Y"] as const, min: -MAX_SIDE },
  { key: "spacingX", label: ["间距 X", "Spacing X"] as const, min: 0 },
  { key: "spacingY", label: ["间距 Y", "Spacing Y"] as const, min: 0 },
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
  const iso = tileConfig.gridKind === "isometric" ? isoGuideSize(tileConfig.gridW) : null;
  const cols = Math.ceil(width / tileConfig.gridW), rowsCount = Math.ceil(height / tileConfig.gridH);
  const tooManyCells = cols > MAX_TILEMAP_SIDE || rowsCount > MAX_TILEMAP_SIDE;
  const cutHelp = uiLabel(
    `从左上角按 ${tileConfig.gridW}×${tileConfig.gridH} px 矩形切分，边缘不足处补透明。悬停或聚焦可预览边界。`,
    `Cut ${tileConfig.gridW}×${tileConfig.gridH} px rectangles from the top left. Partial cells use transparent padding. Hover or focus to preview cuts.`);
  const atlasLayout = mode === "none" ? undefined
    : resolveAutoTileLayout(mode, width, height, tileConfig.gridW, tileConfig.gridH);
  function convertLayer() {
    if (!nativeTiles || !activeLayer) return;
    try {
      const next = convertRasterLayerToTilemap(nativeTiles.doc, activeLayer.id, tileConfig.gridW, tileConfig.gridH, dedupTransforms);
      if (next !== nativeTiles.doc) {
        nativeTiles.onDocumentChange(next, uiLabel("转换栅格层为瓦片地图", "Convert raster layer to tilemap"));
        const set = next.tilesets?.at(-1);
        if (set) nativeTiles.onViewChange(selectTileset(nativeTiles.view, set));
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
      nativeTiles.onDocumentChange(addTilesetAsset(nativeTiles.doc, asset.tileset, asset.tilePixelStore), uiLabel("导入地形瓦片集", "Import terrain tileset"));
      nativeTiles.onViewChange(selectTileset(nativeTiles.view, asset.tileset));
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  return <>
    {nativeTiles && <TilemapPalette {...nativeTiles} />}
    <Card icon={<Grid2X2 aria-hidden="true" />} title={uiLabel("平铺与瓦片网格", "Tiling & Tile Grid")}>
      <div style={{ display: "grid", gridTemplateColumns: "auto minmax(0, 1fr)", alignItems: "center", gap: 8 }}>
        <span className="pp-section-caption">{uiLabel("无缝平铺", "Wrap")}</span>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 4 }} role="group" aria-label={uiLabel("无缝平铺轴", "Seamless tiling axes")}>
          {wrapModes.map(({ label, x, y }) => {
            const pressed = tileConfig.wrapX === x && tileConfig.wrapY === y;
            return <button type="button" className="pp-chip-btn" key={label} aria-pressed={pressed}
              onClick={() => updateTile({ wrapX: !pressed && x, wrapY: !pressed && y })}>{label}</button>;
          })}
        </div>
      </div>
      <Slider label={uiLabel("副本透明度", "Ghost opacity")} value={view.wrapOpacity} min={0} max={1} step={0.05}
        text={percent(view.wrapOpacity)} onChange={(wrapOpacity) => updateView({ wrapOpacity })} />
      <div style={{ ...row, justifyContent: "space-between" }}>
        <Check label={uiLabel("显示瓦片网格", "Show tile grid")} checked={tileConfig.showGrid} onChange={(showGrid) => updateTile({ showGrid })} />
        {iso && tileConfig.showGrid && <span className="pp-section-caption tile-iso-size"
          data-tip={uiLabel("等距辅助线的宽取单元宽并向上对齐偶数，高固定为宽的一半。", "Guides round cell width up to an even number. Guide height is half that width.")}>
          {uiLabel("等距辅助线", "Iso guide")} {iso.width}×{iso.height}
        </span>}
      </div>
      {tileConfig.showGrid && <details>
        <summary>{iso ? uiLabel("辅助线偏移", "Guide offset") : uiLabel("网格偏移与间距", "Grid offset & spacing")}</summary>
        <div style={{ ...columns, marginTop: 5 }}>
          {gridFields.filter(field => !iso || field.key.startsWith("offset")).map(({ key, label, min }) =>
            <NumberField key={key} label={uiLabel(label[0], label[1])}
              value={view.gridPlacement[key]} min={min} max={MAX_SIDE}
              onChange={(value) => updateView({ gridPlacement: { ...view.gridPlacement, [key]: value } })} />)}
        </div>
      </details>}
      <div style={{ ...row, justifyContent: "space-between" }}>
        <span className="pp-section-caption">{uiLabel("矩形切分单元", "Cut cell size")}</span>
        <div style={{ display: "inline-flex", gap: 4 }}>
          {[8, 16, 32].map((size) => <button type="button" className="pp-chip-btn mono" key={size}
            aria-label={uiLabel(size + "×" + size + " 瓦片", `${size}×${size} tile`)}
            aria-pressed={tileConfig.gridW === size && tileConfig.gridH === size}
            onClick={() => updateTile({ gridW: size, gridH: size })}>{size}</button>)}
        </div>
      </div>
      <div style={columns}>
        <NumberField label={uiLabel("宽", "W")} value={tileConfig.gridW} min={1} max={MAX_SIDE} onChange={(gridW) => updateTile({ gridW })} />
        <NumberField label={uiLabel("高", "H")} value={tileConfig.gridH} min={1} max={MAX_SIDE} onChange={(gridH) => updateTile({ gridH })} />
      </div>
      {nativeTiles && activeLayer?.kind === "raster" && <>
        <Check label={uiLabel("识别翻转和旋转", "Deduplicate flips & rotations")} checked={dedupTransforms} onChange={setDedupTransforms} />
        <div style={{ ...row, justifyContent: "space-between" }}>
          <button type="button" className="pp-panel-btn tile-convert" data-tip={cutHelp} aria-description={cutHelp}
            disabled={tooManyCells || isLayerEffectivelyLocked(nativeTiles.doc.layers, nativeTiles.doc.activeLayer)}
            onClick={convertLayer}>{uiLabel("转换当前栅格层", "Convert raster layer")}</button>
          <span className="pp-section-caption tile-cut-count">{cols}×{rowsCount} {uiLabel("格", "cells")}</span>
        </div>
        {tooManyCells && <span className="field-error">{uiLabel(`每轴最多 ${MAX_TILEMAP_SIDE} 格，请增大单元尺寸。`,
          `Limit: ${MAX_TILEMAP_SIDE} cells per axis. Increase cell size.`)}</span>}
      </>}
      {error && <div role="alert">{error}</div>}
    </Card>

    <Card section="autotile" icon={<Layers3 aria-hidden="true" />} title={uiLabel("Auto-Tile 沙盒", "Auto-Tile Sandbox")}>
      <SegmentedControl fullWidth size="xs" ariaLabel={uiLabel("Auto-Tile 模式", "Auto-Tile mode")} value={mode}
        options={[
          { value: "none", label: uiLabel("无", "None") },
          { value: "blob16", label: "16 格" },
          { value: "blob47", label: "47 格" },
        ]}
        onChange={(autoTileMode) => updateTile({ autoTileMode })} />
      {mode !== "none" && <>
        <div style={row}>
          <button className="secondary" type="button" disabled={!canCreateTemplate}
            onClick={() => onCreateTemplate(createAutoTileTemplate(mode, templateSize))}>
            {uiLabel(`新建 ${templateSize}×${templateSize} 模板`, `New ${templateSize}×${templateSize} template`)}
          </button>
          <Check label={uiLabel("显示引导", "Show guides")} checked={view.showGuide} onChange={(showGuide) => updateView({ showGuide })} />
          {nativeTiles && atlasLayout && <button type="button" className="pp-panel-btn" onClick={importTerrainAtlas}>{uiLabel("导入为地形瓦片集", "Import as terrain tileset")}</button>}
        </div>
        <AutoTileSandbox session={view.sandbox} mode={mode} pixels={pixels} width={width} height={height}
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
  return <Card icon={<Sun aria-hidden="true" />} title={uiLabel("2D 法线与打光", "2D Normal & Lighting")}>
      <div style={row}>
        <Check label={uiLabel("启用法线层", "Enable normal map")} checked={normalEnabled} onChange={onNormalEnabledChange} />
        <Check label={uiLabel("编辑法线", "Edit normals")} checked={normalEnabled && view.normalEditing} disabled={!normalEnabled}
          onChange={(normalEditing) => updateView({ normalEditing })} />
      </div>
      {normalEnabled && <>
        <div style={{ display: "grid", gap: 4 }}>
          <span className="pp-section-caption">{uiLabel("轮廓", "Profile")}</span>
          <SegmentedControl
            fullWidth
            size="sm"
            ariaLabel={uiLabel("轮廓", "Profile")}
            value={generation.profile}
            options={[
              { value: "smooth", label: uiLabel("平滑", "Smooth") },
              { value: "bevel", label: uiLabel("斜角", "Bevel") },
              { value: "pillow", label: uiLabel("鼓起", "Pillow") },
            ]}
            onChange={(profile) => updateGeneration({ profile })}
          />
        </div>
        <Slider label={uiLabel("斜角宽度", "Bevel width")} value={generation.bevelWidth} min={1} max={16} step={1}
          text={generation.bevelWidth + " px"} onChange={(bevelWidth) => updateGeneration({ bevelWidth })} />
        <Slider label={uiLabel("凹凸强度", "Bump strength")} value={generation.strength} min={0.1} max={2} step={0.1}
          text={generation.strength.toFixed(1)} onChange={(strength) => updateGeneration({ strength })} />
        <button type="button" className="secondary" disabled={pixels.length !== width * height * 4}
          onClick={() => onGenerateNormal(generateNormalMap(pixels, width, height, { ...generation, invertY: view.invertY }))}>
          {uiLabel("从剪影生成法线", "Generate from silhouette")}
        </button>
        {view.normalEditing && <NormalBallPicker value={view.normalColor} invertY={view.invertY}
          onChange={(normalColor) => updateView({ normalColor })} />}
      </>}
      <div style={row}>
        <Check label={uiLabel("光照预览", "Lighting preview")} checked={lighting} disabled={!normalEnabled}
          onChange={(previewLighting) => updateView({ previewLighting })} />
        <Check label={uiLabel("翻转 Y（DirectX）", "Invert Y (DirectX)")} checked={view.invertY} disabled={!normalEnabled}
          onChange={(invertY) => updateView({ invertY })} />
      </div>
      {lighting && <>
        <Slider label={uiLabel("光源高度", "Light height")} value={light.lz} min={1} max={Math.max(32, width, height, light.lz)} step={1}
          text={light.lz + " px"} onChange={(lz) => updateLight({ lz })} />
        <Slider label={uiLabel("环境光", "Ambient")} value={light.ambient} min={0} max={1} step={0.01} text={percent(light.ambient)}
          onChange={(ambient) => updateLight({ ambient })} />
        <Slider label={uiLabel("高光", "Specular")} value={light.specular} min={0} max={1} step={0.01} text={percent(light.specular)}
          onChange={(specular) => updateLight({ specular })} />
        <label style={row}>{uiLabel("光色", "Light color")}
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

export type PbrLightingPanelProps = {
  doc: PixelDocument;
  /** Diffuse composite for the active frame. Supply frame for a material brush draft. */
  pixels: Pixels;
  frame?: PbrFrame;
  view: PbrLightingView;
  onViewChange: (view: PbrLightingView) => void;
  onDocumentChange: (apply: (current: PixelDocument) => PixelDocument, label: string) => void;
};

const materialChannels = [
  ["diffuse", "基础色", "Base"], ["normal", "法线", "Normal"], ["emission", "自发光", "Emission"], ["specular", "高光", "Specular"],
] as const;
const scenery: ReadonlyArray<[PbrPreset, string, string]> = [
  ["daylight", "白昼", "Daylight"], ["dungeonTorch", "地牢火把", "Dungeon torch"], ["moonlight", "月夜", "Moonlight"], ["cyberNeon", "赛博霓虹", "Cyber neon"],
];
const specularNames: Record<SpecularPreset, readonly [string, string]> = {
  metal: ["金属", "Metal"], leather: ["皮革", "Leather"], cloth: ["布料", "Cloth"], glass: ["玻璃", "Glass"],
};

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
  useLayoutEffect(() => {
    const current = createPbrPreview(width, height);
    renderer.current = current;
    return () => { current.dispose(); renderer.current = null; };
  }, [width, height]);
  useLayoutEffect(() => {
    // Don't leave the previous material on this canvas while its replacement renders.
    const context = canvas.current?.getContext("2d");
    context?.putImageData(new ImageData(frame.diffuse, width, height), 0, 0);
    let current = true;
    renderer.current?.render(frame, scene).then((lit) => {
      if (!current) return;
      context?.putImageData(new ImageData(lit, width, height), 0, 0);
      setError("");
    }).catch((cause: unknown) => {
      if (current && !(cause instanceof DOMException && cause.name === "AbortError")) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    });
    return () => { current = false; };
  }, [frame.diffuse, frame.normal, frame.emission, frame.specular, scene, width, height]);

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
      <canvas ref={canvas} width={width} height={height} aria-label={uiLabel("材质光照预览", "Material lighting preview")}
        style={{ display: "block", width: "100%", height: "100%", imageRendering: "pixelated" }} />
      {scene.points?.map((light, index) => <button key={index} type="button" title={uiLabel("拖动点光源 " + (index + 1), `Drag point light ${index + 1}`)}
        aria-label={uiLabel("点光源 " + (index + 1), `Point light ${index + 1}`)} aria-pressed={selected === index}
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
  const { width, height } = doc;
  const channel = view.channel;
  const material = channel === "diffuse" ? null : channel;
  const layer = doc.layers[doc.activeLayer];
  const canBake = width <= MAX_SIDE && height <= MAX_SIDE;
  const enabled = material !== null && materialChannelEnabled(doc, material);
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

  return <Card icon={<Sun aria-hidden="true" />} title={uiLabel("2D PBR 材质", "2D PBR Materials")}>
    <style href="pixelpen-material-controls" precedence="default">{`
      .palette-grid.pp-emission-palette { max-height: 120px; }
      .pp-emission-palette .swatch { touch-action: pan-y; }
      @container (max-width: 264px) {
        .pp-material-options.pp-seg-full .pp-seg-btn { padding-inline: 0; font-size: 11px; }
        .pp-material-options:lang(en) .pp-seg-btn { font-size: 10.5px; letter-spacing: -0.15px; }
        .pp-material-channels.pp-seg-full:lang(en) { grid-template-columns: .74fr 1fr 1.14fr 1.12fr; }
      }
    `}</style>
    <div style={{ ...rows, position: "sticky", top: 0, zIndex: 2, background: "var(--raised)", gap: 4, paddingBlock: 3 }}>
      <SegmentedControl
        className="pp-material-options pp-material-channels"
        fullWidth
        size="xs"
        ariaLabel={uiLabel("材质通道", "Material channels")}
        value={channel}
        options={materialChannels.map(([id, zh, en]) => ({
          value: id,
          label: uiLabel(zh, en),
          disabled: id !== "diffuse" && !canBake,
        }))}
        onChange={(next) => updateView({ channel: next })}
      />
      {material && <div style={{ ...row, justifyContent: "space-between" }}>
        <Check label={uiLabel("启用通道", "Enable channel")} checked={enabled} disabled={!canBake}
          onChange={(value) => onDocumentChange((current) => setMaterialChannelEnabled(current, material, value),
            uiLabel("切换材质通道", "Toggle material channel"))} />
        <output className="pp-section-caption">{!canBake ? uiLabel("尺寸超限", "Canvas too large")
          : enabled ? uiLabel(`第 ${doc.activeFrame + 1} 帧`, `Frame ${doc.activeFrame + 1}`)
          : uiLabel("启用后可绘制", "Painting paused")}</output>
      </div>}
    </div>
    {channel === "normal" && <>
      <NormalBallPicker value={view.normalColor} invertY={scene.invertY} onChange={(normalColor) => updateView({ normalColor })} />
      <div style={{ display: "grid", gap: 4 }}>
        <span className="pp-section-caption">{uiLabel("轮廓", "Profile")}</span>
        <SegmentedControl
          className="pp-material-options"
          fullWidth
          size="sm"
          ariaLabel={uiLabel("轮廓", "Profile")}
          value={generation.profile}
          options={[
            { value: "smooth", label: uiLabel("平滑", "Smooth") },
            { value: "bevel", label: uiLabel("斜角", "Bevel") },
            { value: "pillow", label: uiLabel("鼓起", "Pillow") },
          ]}
          onChange={(profile) => updateGeneration({ profile })}
        />
      </div>
      <Slider label={uiLabel("斜角宽度", "Bevel width")} value={generation.bevelWidth} min={1} max={16} step={1} text={generation.bevelWidth + " px"}
        onChange={(bevelWidth) => updateGeneration({ bevelWidth })} />
      <Slider label={uiLabel("凹凸强度", "Bump strength")} value={generation.strength} min={0.1} max={2} step={0.1} text={generation.strength.toFixed(1)}
        onChange={(strength) => updateGeneration({ strength })} />
      {(layer?.kind === "raster" || layer?.kind === "tilemap" || layer?.kind === "group")
        && !isLayerEffectivelyLocked(doc.layers, doc.activeLayer) &&
        <NumberField label={uiLabel("当前图层高度偏差", "Layer height bias")} value={layer.heightBias ?? 0} min={-16} max={16}
          onChange={(heightBias) => onDocumentChange((current) => ({ ...current,
            layers: current.layers.map((item) => item.id === layer.id ? { ...item, heightBias } : item) }),
            uiLabel("图层高度偏差", "Layer height bias"))} />}
      <div style={columns}>
        <button type="button" className="pp-panel-btn" disabled={!canBake} onClick={() => onDocumentChange(
          (current) => generateFrameNormal(current, current.activeFrame, { ...generation, invertY: scene.invertY }),
          uiLabel("生成当前帧法线", "Generate frame normal"))}>{uiLabel("生成当前帧", "Current frame")}</button>
        <button type="button" className="pp-panel-btn" disabled={!canBake} onClick={() => onDocumentChange(
          (current) => generateAllFramesNormal(current, { ...generation, invertY: scene.invertY }),
          uiLabel("生成全帧法线", "Generate all frame normals"))}>{uiLabel("生成全帧", "All frames")}</button>
      </div>
      <Check label={uiLabel("翻转 Y（DirectX）", "Invert Y (DirectX)")} checked={scene.invertY ?? false} onChange={(invertY) => updateScene({ invertY })} />
    </>}
    {channel === "emission" && <>
      <label style={row}>{uiLabel("画笔发光色", "Emission brush color")}
        <input type="color" value={view.emissionColor} onChange={(event) => updateView({ emissionColor: event.target.value })} />
      </label>
      <Slider label={uiLabel("发光强度", "Emission strength")} value={view.emissionStrength} min={0} max={1} step={0.01}
        text={percent(view.emissionStrength)} onChange={(emissionStrength) => updateView({ emissionStrength })} />
      {palette.length > 0 && <div className="palette-grid pp-emission-palette" role="group" aria-label={uiLabel("提取为自发光的调色板颜色", "Palette colors to extract as emission")}>
        {palette.map((color) => <button key={color} type="button" className="swatch checker checker-slate"
          title={color} aria-label={uiLabel("发光色 " + color, "Emission color " + color)}
          aria-pressed={selectedColors.includes(color)}
          onClick={() => setSelectedColors((previous) => previous.includes(color)
            ? previous.filter((item) => item !== color) : [...previous, color])}>
          <span aria-hidden="true" style={{ backgroundColor: color }} />
        </button>)}
      </div>}
      <button type="button" className="pp-panel-btn" disabled={!canBake || emissionColors.length === 0}
        onClick={() => onDocumentChange((current) => extractEmissionByColors(current, emissionColors),
          uiLabel("从调色板提取全帧自发光", "Extract emission from palette"))}>{uiLabel("提取选中色到全帧", "Extract selected colors")}</button>
    </>}
    {channel === "specular" && <SegmentedControl
      className="pp-material-options"
      fullWidth
      size="sm"
      ariaLabel={uiLabel("高光与光滑度画笔", "Specular & smoothness brush")}
      value={view.specularPreset}
      options={(Object.keys(SPECULAR_PRESETS) as SpecularPreset[]).map((preset) => ({
        value: preset,
        label: uiLabel(specularNames[preset][0], specularNames[preset][1]),
        title: uiLabel("高光 " + SPECULAR_PRESETS[preset][0] + " / 光滑度 " + SPECULAR_PRESETS[preset][1], `Specular ${SPECULAR_PRESETS[preset][0]} / Smoothness ${SPECULAR_PRESETS[preset][1]}`),
      }))}
      onChange={(specularPreset) => updateView({ specularPreset })}
    />}
    <div style={row}>
      <Check label={uiLabel("光照预览", "Lighting preview")} disabled={!canPreview} checked={view.previewLighting && canPreview}
        onChange={(previewLighting) => updateView({ previewLighting })} />
      <VisualSelect
        size="xs"
        align="right"
        ariaLabel={uiLabel("光照情景", "Lighting preset")}
        value={view.preset}
        options={[
          { value: "", label: uiLabel("自定义", "Custom"), icon: <Sliders size={13} />, disabled: true },
          ...scenery.map(([preset, zh, en]): VisualSelectOption<PbrPreset | ""> => ({
            value: preset,
            label: uiLabel(zh, en),
            icon: preset === "daylight" ? <Sun size={13} /> : preset === "dungeonTorch" ? <Flame size={13} /> : preset === "moonlight" ? <Moon size={13} /> : <Zap size={13} />,
          })),
        ]}
        onChange={(preset) => {
          if (preset) {
            setSelectedLight(0);
            updateView({ preset, scene: { ...createPbrScene(preset, width, height), invertY: scene.invertY } });
          }
        }}
      />
    </div>
    {rendered && <>
      <LightingViewport frame={rendered} width={width} height={height} scene={scene} selected={selected}
        onSelect={setSelectedLight} onMove={(index, lx, ly) => updatePoint(index, { lx, ly })} />
      <div style={row}>
        <Check label={uiLabel("辉光", "Bloom")} checked={Boolean(scene.bloom)}
          onChange={(enabled) => updateScene({ bloom: enabled ? { radius: 2, intensity: 0.85 } : false })} />
        <Check label="CRT" checked={Boolean(scene.crt)} onChange={(crt) => updateScene({ crt })} />
      </div>
      <details>
        <summary>{uiLabel("环境光与方向光", "Ambient & Directional Light")}</summary>
        <div style={{ ...rows, marginTop: 5 }}>
          <Slider label={uiLabel("环境光", "Ambient")} value={scene.ambient} min={0} max={1} step={0.01} text={percent(scene.ambient)}
            onChange={(ambient) => updateScene({ ambient })} />
          <ColorField label={uiLabel("环境光色", "Ambient color")} color={scene.ambientColor ?? [255, 255, 255]}
            onChange={(ambientColor) => updateScene({ ambientColor })} />
          <Check label={uiLabel("方向光", "Directional light")} checked={Boolean(scene.directional)} onChange={(enabled) => updateScene({
            directional: enabled ? { azimuth: 110, elevation: 55, intensity: 0.65, color: [255, 245, 228] } : undefined,
          })} />
          {directional && <>
            <NumberField label={uiLabel("方位角", "Azimuth")} value={directional.azimuth} min={0} max={360}
              onChange={(azimuth) => updateScene({ directional: { ...directional, azimuth } })} />
            <NumberField label={uiLabel("仰角", "Elevation")} value={directional.elevation} min={0} max={90}
              onChange={(elevation) => updateScene({ directional: { ...directional, elevation } })} />
            <Slider label={uiLabel("方向光强度", "Intensity")} value={directional.intensity} min={0} max={2} step={0.01}
              text={percent(directional.intensity)} onChange={(intensity) => updateScene({ directional: { ...directional, intensity } })} />
            <ColorField label={uiLabel("方向光色", "Color")} color={directional.color}
              onChange={(color) => updateScene({ directional: { ...directional, color } })} />
          </>}
          <Slider label={uiLabel("轮廓光", "Rim light")} value={scene.rim?.intensity ?? 0} min={0} max={1} step={0.01}
            text={percent(scene.rim?.intensity ?? 0)}
            onChange={(intensity) => updateScene({ rim: { color: scene.rim?.color ?? [255, 255, 255], intensity } })} />
          {rim && <ColorField label={uiLabel("轮廓光色", "Rim color")} color={rim.color}
            onChange={(color) => updateScene({ rim: { ...rim, color } })} />}
          {bloom && <Slider label={uiLabel("辉光半径", "Bloom radius")} value={bloom.radius} min={1} max={8} step={1}
            text={bloom.radius + " px"} onChange={(radius) => updateScene({ bloom: { ...bloom, radius } })} />}
        </div>
      </details>
      <details>
        <summary>{uiLabel(`点光源 ${points.length} / 3`, `Point Lights ${points.length} / 3`)}</summary>
        <div style={{ ...rows, marginTop: 5 }}>
          <div style={row}>
            {points.map((_, index) => <button key={index} type="button" className="pp-chip-btn" aria-pressed={selected === index}
              onClick={() => setSelectedLight(index)}>{uiLabel("点光 " + (index + 1), `Light ${index + 1}`)}</button>)}
            <button type="button" className="pp-panel-btn" disabled={points.length >= 3} onClick={() => {
              setSelectedLight(points.length);
              updateScene({ points: [...points, { lx: width / 2, ly: height / 2,
                lz: Math.max(1, extent / 3), radius: extent, intensity: 0.75, color: [255, 255, 255] }] });
            }}>{uiLabel("添加点光", "Add light")}</button>
            {point && <button type="button" className="pp-panel-btn" onClick={() => updateScene({ points: points.filter((_, index) => index !== selected) })}>{uiLabel("移除点光", "Remove light")}</button>}
          </div>
          {point && <>
            <div style={columns}>
              <NumberField label="X" value={Math.round(point.lx)} min={-width} max={width * 2}
                onChange={(lx) => updatePoint(selected, { lx })} />
              <NumberField label="Y" value={Math.round(point.ly)} min={-height} max={height * 2}
                onChange={(ly) => updatePoint(selected, { ly })} />
              <NumberField label={uiLabel("高度", "Height")} value={Math.round(point.lz)} min={0} max={extent * 2}
                onChange={(lz) => updatePoint(selected, { lz })} />
              <NumberField label={uiLabel("半径", "Radius")} value={Math.max(1, Math.round(point.radius))} min={1} max={extent * 3}
                onChange={(radius) => updatePoint(selected, { radius })} />
            </div>
            <Slider label={uiLabel("点光强度", "Intensity")} value={point.intensity} min={0} max={2} step={0.01} text={percent(point.intensity)}
              onChange={(intensity) => updatePoint(selected, { intensity })} />
            <ColorField label={uiLabel("点光颜色", "Light color")} color={point.color} onChange={(color) => updatePoint(selected, { color })} />
          </>}
        </div>
      </details>
    </>}
  </Card>;
}
