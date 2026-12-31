import { useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { Grid2X2, Layers3 } from "lucide-react";
import { isoGuideSize } from "../core/drawing/isoGrid";
import { tryCreateAutoTileTemplate, getAutoTileLayout, resolveAutoTileLayout } from "../core/tiles/autotile";
import type { AutoTileTemplate } from "../core/tiles/autotile";
import { canConvertToTilemap, tryConvertRasterLayerToTilemap, tryExtractTerrainTilesetFromAtlas } from "../core/tiles/extractTileset";
import { tryAddTilesetAsset } from "../core/tiles/tilesetOps";
import { selectTileset } from "../core/tiles/palette";
import type { TileGridPlacement } from "../core/tiles/wrap";
import { MAX_SIDE, MAX_TILEMAP_SIDE } from "../core/types";
import type { Pixels, Rect, TileConfig } from "../core/types";
import { label as uiLabel } from "../ui";
import { AutoTileSandbox } from "./AutoTileSandbox";
import type { SandboxSession } from "./AutoTileSandbox";
import { TilemapPalette } from "./TilemapPalette";
import type { TilemapPaletteProps } from "./TilemapPalette";
import { FillSlider, ScrubNumber, SegmentedControl, ToggleSwitch } from "./ui/Controls";

/** Transient settings kept by the host per document tab. */
export type TileLightView = {
  sandbox?: SandboxSession;
  locateTile?: Rect;
  wrapOpacity: number;
  gridPlacement: TileGridPlacement;
  showGuide: boolean;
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

const rows: CSSProperties = { display: "grid", gap: 8 };
const row: CSSProperties = { display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", minHeight: 24 };
const columns: CSSProperties = { display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 5 };
const percent = (value: number) => Math.round(value * 100) + "%";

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
  const isMaterialMap = nativeTiles?.doc.material3d && activeLayer &&
    Object.values(nativeTiles.doc.material3d.layers).includes(activeLayer.id);
  const cutHelp = isMaterialMap ? uiLabel("材质通道必须保留为栅格层。", "Material channels must remain raster layers.") : uiLabel(
    `从左上角按 ${tileConfig.gridW}×${tileConfig.gridH} px 矩形切分，边缘不足处补透明。悬停或聚焦可预览边界。`,
    `Cut ${tileConfig.gridW}×${tileConfig.gridH} px rectangles from the top left. Partial cells use transparent padding. Hover or focus to preview cuts.`);
  const atlasLayout = mode === "none" ? undefined
    : resolveAutoTileLayout(mode, width, height, tileConfig.gridW, tileConfig.gridH);
  function convertLayer() {
    if (!nativeTiles || !activeLayer) return;
    try {
      const conversion = tryConvertRasterLayerToTilemap(nativeTiles.doc, activeLayer.id, tileConfig.gridW, tileConfig.gridH, dedupTransforms);
      if (!conversion.ok) return setError(conversion.error.message);
      const next = conversion.value;
      if (next !== nativeTiles.doc) {
        if (nativeTiles.onDocumentChange(next, uiLabel("转换栅格层为瓦片地图", "Convert raster layer to tilemap")) === false) return;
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
      const extracted = tryExtractTerrainTilesetFromAtlas(pixels, width, height, tileConfig.gridW, tileConfig.gridH, mode);
      if (!extracted.ok) return setError(extracted.error.message);
      const asset = extracted.value;
      const result = tryAddTilesetAsset(nativeTiles.doc, asset.tileset, asset.tilePixelStore);
      if (!result.ok) return setError(result.error.message);
      if (nativeTiles.onDocumentChange(result.value, uiLabel("导入地形瓦片集", "Import terrain tileset")) === false) return;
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
      <FillSlider label={uiLabel("副本透明度", "Ghost opacity")} value={view.wrapOpacity} min={0} max={1} step={0.05}
        displayValue={percent(view.wrapOpacity)} onChange={(wrapOpacity) => updateView({ wrapOpacity })} />
      <div style={{ ...row, justifyContent: "space-between" }}>
        <ToggleSwitch label={uiLabel("显示瓦片网格", "Show tile grid")} checked={tileConfig.showGrid} onChange={(showGrid) => updateTile({ showGrid })} />
        {iso && tileConfig.showGrid && <span className="pp-section-caption tile-iso-size"
          data-tip={uiLabel("等距辅助线的宽取单元宽并向上对齐偶数，高固定为宽的一半。", "Guides round cell width up to an even number. Guide height is half that width.")}>
          {uiLabel("等距辅助线", "Iso guide")} {iso.width}×{iso.height}
        </span>}
      </div>
      {tileConfig.showGrid && <details>
        <summary>{iso ? uiLabel("辅助线偏移", "Guide offset") : uiLabel("网格偏移与间距", "Grid offset & spacing")}</summary>
        <div style={{ ...columns, marginTop: 5 }}>
          {gridFields.filter(field => !iso || field.key.startsWith("offset")).map(({ key, label, min }) =>
            <ScrubNumber compact key={key} label={uiLabel(label[0], label[1])} ariaLabel={uiLabel(label[0], label[1])}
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
        <ScrubNumber compact label={uiLabel("宽", "W")} ariaLabel={uiLabel("宽", "W")} value={tileConfig.gridW} min={1} max={MAX_SIDE} onChange={(gridW) => updateTile({ gridW })} />
        <ScrubNumber compact label={uiLabel("高", "H")} ariaLabel={uiLabel("高", "H")} value={tileConfig.gridH} min={1} max={MAX_SIDE} onChange={(gridH) => updateTile({ gridH })} />
      </div>
      {nativeTiles && activeLayer?.kind === "raster" && <>
        <ToggleSwitch label={uiLabel("识别翻转和旋转", "Deduplicate flips & rotations")} checked={dedupTransforms} onChange={setDedupTransforms} />
        <div style={{ ...row, justifyContent: "space-between" }}>
          <button type="button" className="pp-panel-btn tile-convert" data-tip={cutHelp} aria-description={cutHelp}
            disabled={tooManyCells || !canConvertToTilemap(nativeTiles.doc, nativeTiles.doc.activeLayer)}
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
            onClick={() => {
              const template = tryCreateAutoTileTemplate(mode, templateSize);
              if (!template.ok) return setError(template.error.message);
              setError("");
              onCreateTemplate(template.value);
            }}>
            {uiLabel(`新建 ${templateSize}×${templateSize} 模板`, `New ${templateSize}×${templateSize} template`)}
          </button>
          <ToggleSwitch label={uiLabel("显示引导", "Show guides")} checked={view.showGuide} onChange={(showGuide) => updateView({ showGuide })} />
          {nativeTiles && atlasLayout && <button type="button" className="pp-panel-btn" onClick={importTerrainAtlas}>{uiLabel("导入为地形瓦片集", "Import as terrain tileset")}</button>}
        </div>
        <AutoTileSandbox session={view.sandbox} mode={mode} pixels={pixels} width={width} height={height}
          onLocate={locateTile => updateView({ locateTile })}
          tileWidth={tileConfig.gridW} tileHeight={tileConfig.gridH} />
      </>}
    </Card>
  </>;
}
