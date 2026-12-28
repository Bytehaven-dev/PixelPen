import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent } from "react";
import { Crosshair, FlipHorizontal, FlipVertical, Grid2X2, Layers, RotateCw, Shield } from "lucide-react";
import { SegmentedControl, VisualSelect } from "./ui/Controls";
import type { VisualSelectOption } from "./ui/Controls";
import { isLayerEffectivelyLocked, isLayerEffectivelyVisible } from "../core/layers/tree";
import { selectTileset, supportsTerrain, tileStampPage } from "../core/tiles/palette";
import type { TilemapEditMode, TilemapPaletteView } from "../core/tiles/palette";
import { getAutoTileLayout } from "../core/tiles/autotile";
import { packTileCell, transformTileStamp, unpackTileCell } from "../core/tiles/tilemap";
import type { TileStamp } from "../core/tiles/tilemap";
import {
  addTile, addTilemapLayer, addTilesetAsset, createTilesetAsset, deleteTiles, duplicateTile, updateTileMetadata,
} from "../core/tiles/tilesetOps";
import type { JsonValue, PixelDocument, Pixels, TileCollision, TileEntry, Tileset } from "../core/types";
import { parseProjectJson } from "../core/projectJson";
import { label as uiLabel } from "../ui";

export type { TilemapEditMode, TilemapPaletteView } from "../core/tiles/palette";
export const createTilemapPaletteView = (): TilemapPaletteView => ({ tilesetId: null, stamp: null, mode: "stamp" });

export type TilemapPaletteProps = {
  doc: PixelDocument;
  view: TilemapPaletteView;
  onSelectLayer: (id: string) => void;
  onViewChange: (view: TilemapPaletteView) => void;
  onDocumentChange: (doc: PixelDocument, label: string) => void;
};

const rows: CSSProperties = { display: "grid", gap: 6, minWidth: 0 };
const row: CSSProperties = { display: "flex", alignItems: "center", flexWrap: "wrap", gap: 4, minWidth: 0 };
const control: CSSProperties = {
  minWidth: 0, border: "1px solid var(--rule)", background: "var(--well)", borderRadius: 4, padding: "2px 4px",
};
const modes: ReadonlyArray<[TilemapEditMode, string, string]> = [
  ["stamp", "贴图刷", "Stamp"], ["pixel", "原地改像素", "Edit pixels"], ["terrain", "地形刷", "Terrain"],
];
const collisions: ReadonlyArray<[TileCollision, string, string]> = [
  ["none", "无", "None"], ["full", "整格", "Full"], ["slopeL", "左斜坡", "Slope L"], ["slopeR", "右斜坡", "Slope R"], ["customRect", "自定义矩形", "Custom rect"],
];

function TileThumbnail({ pixels, tileW, tileH }: { pixels?: Pixels; tileW: number; tileH: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const scale = 32 / Math.max(tileW, tileH);
  const width = Math.max(1, Math.round(tileW * scale));
  const height = Math.max(1, Math.round(tileH * scale));
  useLayoutEffect(() => {
    const ctx = canvas.current?.getContext("2d");
    if (!ctx) return;
    const thumbnail = ctx.createImageData(width, height);
    if (pixels) {
      for (let y = 0, to = 0; y < height; y++) {
        const fromY = Math.floor((y + 0.5) * tileH / height) * tileW;
        for (let x = 0; x < width; x++, to += 4) {
          const source = (fromY + Math.floor((x + 0.5) * tileW / width)) * 4;
          thumbnail.data.set(pixels.subarray(source, source + 4), to);
        }
      }
    }
    ctx.putImageData(thumbnail, 0, 0);
  }, [pixels, width, height, tileW, tileH]);
  return <canvas ref={canvas} width={width} height={height} aria-hidden="true"
    style={{ maxWidth: "100%", maxHeight: "100%", objectFit: "contain", imageRendering: "pixelated" }} />;
}

type Drag = { pointerId: number; first: number; last: number };

function insideSelection(slot: number, first: number, last: number, columns: number): boolean {
  const x = slot % columns, y = Math.floor(slot / columns);
  const x0 = first % columns, x1 = last % columns;
  const y0 = Math.floor(first / columns), y1 = Math.floor(last / columns);
  return x >= Math.min(x0, x1) && x <= Math.max(x0, x1) && y >= Math.min(y0, y1) && y <= Math.max(y0, y1);
}

function selectStamp(tiles: TileEntry[], first: number, last: number, columns: number): TileStamp {
  const x0 = Math.min(first % columns, last % columns);
  const y0 = Math.min(Math.floor(first / columns), Math.floor(last / columns));
  const width = Math.abs(first % columns - last % columns) + 1;
  const height = Math.abs(Math.floor(first / columns) - Math.floor(last / columns)) + 1;
  const cells = new Uint32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      cells[y * width + x] = packTileCell(tiles[(y0 + y) * columns + x0 + x]?.index ?? 0);
    }
  }
  return { width, height, cells };
}

function TileProperties({ tileset, tile, change }: {
  tileset: Tileset; tile: TileEntry; change: (edit: Parameters<typeof updateTileMetadata>[3]) => void;
}) {
  const [key, setKey] = useState("");
  const [value, setValue] = useState("");
  const layout = tileset.autoTileMode === "none" ? null : getAutoTileLayout(tileset.autoTileMode);
  const rect = tile.collisionRect ?? { x: 0, y: 0, w: tileset.tileW, h: tileset.tileH };
  function addProp() {
    if (!key.trim()) return;
    let data: JsonValue = value;
    try {
      data = parseProjectJson<JsonValue>(value);
    } catch { /* A plain string is also valid. */ }
    change({ props: { ...tile.props, [key.trim()]: data } });
    setKey("");
    setValue("");
  }
  return <div style={rows}>
    <label style={row}>{uiLabel("碰撞", "Collision")}
      <VisualSelect
        size="sm"
        ariaLabel={uiLabel("碰撞", "Collision")}
        value={tile.collision}
        options={collisions.map(([type, zh, en]): VisualSelectOption<TileCollision> => ({
          value: type,
          label: uiLabel(zh, en),
          icon: <Shield size={13} />,
        }))}
        onChange={(collision) => change({ collision })}
      />
    </label>
    {tile.collision === "customRect" && <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 4 }}>
      {(["x", "y", "w", "h"] as const).map((field) => {
        const isSize = field === "w" || field === "h";
        return <label key={field} style={{ display: "grid", gridTemplateColumns: "auto minmax(0, 1fr)", gap: 4 }}>
          {field.toUpperCase()}
          <input style={control} type="number" min={isSize ? 0 : undefined} step="any" value={rect[field]}
            onChange={(event) => {
              const next = event.target.valueAsNumber;
              if (Number.isFinite(next) && (!isSize || next > 0)) change({ collisionRect: { ...rect, [field]: next } });
            }} />
        </label>;
      })}
    </div>}
    {layout && <label style={row}>{uiLabel("地形掩码", "Terrain mask")}
      <VisualSelect
        size="sm"
        ariaLabel={uiLabel("地形掩码", "Terrain mask")}
        value={tile.terrainMask === undefined ? "" : String(tile.terrainMask)}
        options={[
          { value: "", label: uiLabel("无", "None") },
          ...layout.slots.map(({ mask }): VisualSelectOption<string> => ({ value: String(mask), label: String(mask) })),
        ]}
        onChange={(val) => change({ terrainMask: val === "" ? undefined : Number(val) })}
      />
    </label>}
    <details>
      <summary>{uiLabel("自定义属性", "Custom properties")}</summary>
      <div style={{ ...rows, marginTop: 6 }}>
        {Object.entries(tile.props).map(([name, data]) => {
          const text = JSON.stringify(data);
          return <div key={name} style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto", gap: 4 }}>
            <span className="mono" title={name + " = " + text} style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {name} = {text}
            </span>
            <button type="button" className="pp-panel-btn is-icon" aria-label={uiLabel("删除属性 " + name, "Delete property " + name)} onClick={() => {
              const props = { ...tile.props };
              delete props[name];
              change({ props });
            }}>×</button>
          </div>;
        })}
        <input style={control} value={key} aria-label={uiLabel("属性名", "Property name")} placeholder={uiLabel("属性名", "Property name")} onChange={(event) => setKey(event.target.value)} />
        <input style={control} value={value} aria-label={uiLabel("属性值", "Property value")} placeholder={uiLabel("文字或 JSON", "Text or JSON")} onChange={(event) => setValue(event.target.value)} />
        <button type="button" className="pp-panel-btn" disabled={!key.trim()} onClick={addProp}>{uiLabel("保存属性", "Save property")}</button>
      </div>
    </details>
  </div>;
}

export function TilemapPalette({ doc, view, onViewChange, onSelectLayer, onDocumentChange }: TilemapPaletteProps) {
  const active = doc.layers[doc.activeLayer];
  const tileset = doc.tilesets?.find(({ id }) => id === view.tilesetId)
    ?? doc.tilesets?.find(({ id }) => id === active?.tilesetId) ?? doc.tilesets?.[0];
  const stamp = tileset?.id === view.tilesetId ? view.stamp : null;
  const tiles = useMemo(() => [...tileset?.tiles ?? []].sort((a, b) => a.index - b.index), [tileset]);
  const columns = tileset?.autoTileMode === "blob16" ? 4 : tileset?.autoTileMode === "blob47" ? 8 : 6;
  const pageSize = columns * 6;
  const pageCount = Math.max(1, Math.ceil(tiles.length / pageSize));
  const brushPage = useMemo(() => tileStampPage(tiles, stamp, pageSize), [tiles, stamp, pageSize]);
  // A manual page belongs to this brush. Resampling or remounting reveals the current selection.
  const [manualPage, setManualPage] = useState<number>();
  const grid = useRef<HTMLDivElement>(null);
  const page = manualPage === undefined ? brushPage : Math.min(manualPage, pageCount - 1);
  function revealSelection() {
    grid.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  useLayoutEffect(() => setManualPage(undefined), [stamp, tileset?.id]);
  useLayoutEffect(() => {
    if (stamp && manualPage === undefined) revealSelection();
  }, [stamp, manualPage]);
  const visibleTiles = tiles.slice(page * pageSize, (page + 1) * pageSize);
  const selected = new Set<number>();
  if (stamp) for (const raw of stamp.cells) if (raw) selected.add(unpackTileCell(raw).index);
  const single = selected.size === 1 ? tiles.find((tile) => selected.has(tile.index)) : undefined;
  const pointer = useRef<Drag | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [error, setError] = useState("");
  const maps = doc.layers.flatMap((layer, i) => {
    if (layer.kind !== "tilemap" || layer.tilesetId !== tileset?.id) return [];
    const reason = isLayerEffectivelyLocked(doc.layers, i) ? uiLabel("锁定", "Locked")
      : !isLayerEffectivelyVisible(doc.layers, i) ? uiLabel("隐藏", "Hidden") : "";
    const duplicate = doc.layers.some(other => other.id !== layer.id && other.tilesetId === layer.tilesetId && other.name === layer.name);
    const name = duplicate ? layer.name + " #" + (i + 1) : layer.name;
    return [{ value: layer.id, disabled: !!reason, label: reason ? name + " · " + reason : name }];
  });
  const target = maps.find(item => item.value === active?.id);
  const activeMap = target && !target.disabled;
  const terrain = tileset && supportsTerrain(tileset);
  const offPage = selected.size !== visibleTiles.filter(tile => selected.has(tile.index)).length;

  function commit(label: string, change: () => PixelDocument, select?: (next: PixelDocument) => void) {
    try {
      const next = change();
      if (next !== doc) onDocumentChange(next, label);
      select?.(next);
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  function setSelection(first: number, last: number) {
    if (tileset) onViewChange({ ...view, tilesetId: tileset.id, stamp: selectStamp(visibleTiles, first, last, columns) });
  }

  function pointerSlot(event: PointerEvent<HTMLDivElement>): number | undefined {
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-tile-slot]");
    return target && event.currentTarget.contains(target) ? Number(target.dataset.tileSlot) : undefined;
  }

  function start(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || pointer.current) return;
    const slot = pointerSlot(event);
    if (slot === undefined) return;
    const selection = { pointerId: event.pointerId, first: slot, last: slot };
    event.currentTarget.setPointerCapture(event.pointerId);
    pointer.current = selection;
    setDrag(selection);
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const current = pointer.current;
    if (!current || current.pointerId !== event.pointerId) return;
    const last = pointerSlot(event);
    if (last === undefined || last === current.last) return;
    pointer.current = { ...current, last };
    setDrag(pointer.current);
  }

  function end(event: PointerEvent<HTMLDivElement>, apply: boolean) {
    const current = pointer.current;
    if (!current || current.pointerId !== event.pointerId) return;
    pointer.current = null;
    setDrag(null);
    if (apply) setSelection(current.first, pointerSlot(event) ?? current.last);
  }

  function selectAddedTile(next: PixelDocument) {
    const set = next.tilesets?.find(({ id }) => id === tileset?.id);
    const entry = set?.tiles.at(-1);
    if (!set || !entry) return;
    onViewChange({ ...view, tilesetId: set.id, stamp: { width: 1, height: 1, cells: Uint32Array.of(entry.index) } });
  }

  return <section className="inspector-card">
    <header><h2><Grid2X2 aria-hidden="true" />{uiLabel("瓦片集", "Tilesets")}</h2>
      <span className="spacer" />
      {stamp && <button type="button" className="pp-panel-btn mono" onClick={() => manualPage === undefined ? revealSelection() : setManualPage(undefined)}
        data-tip={uiLabel("定位当前瓦片", "Locate current tile")} aria-label={uiLabel("定位当前瓦片", "Locate current tile")}>
        <Crosshair size={13} aria-hidden="true" />{single ? "#" + single.index : uiLabel(selected.size + " 块", selected.size + " tiles")}
      </button>}
    </header>
    <div style={rows}>
      <div style={row}>
        <div style={{ flex: 1, minWidth: 0, display: "grid" }}>
          <VisualSelect
            size="sm"
            ariaLabel={uiLabel("当前瓦片集", "Active tileset")}
            value={tileset?.id ?? ""}
            disabled={!tileset}
            options={
              tileset && doc.tilesets
                ? doc.tilesets.map((set): VisualSelectOption<string> => ({
                    value: set.id,
                    label: `${set.name} · ${set.tileW}×${set.tileH}`,
                    icon: <Grid2X2 size={13} />,
                  }))
                : [{ value: "", label: uiLabel("无瓦片集", "No tileset"), icon: <Grid2X2 size={13} /> }]
            }
            onChange={(val) => {
              const set = doc.tilesets?.find(item => item.id === val);
              if (set && val !== view.tilesetId) onViewChange(selectTileset(view, set));
            }}
          />
        </div>
        <button type="button" className="pp-panel-btn" onClick={() => commit(uiLabel("新建瓦片集", "New tileset"),
          () => addTilesetAsset(doc, createTilesetAsset(uiLabel("瓦片集 ", "Tileset ") + ((doc.tilesets?.length ?? 0) + 1),
            doc.tileConfig.gridW, doc.tileConfig.gridH), new Map()),
          (next) => {
            const set = next.tilesets?.at(-1);
            if (set) onViewChange(selectTileset(view, set));
          })}>{uiLabel("新建瓦片集", "New tileset")}</button>
      </div>
      {tileset && <>
        <div style={{ ...row, flexWrap: "nowrap" }}>
          {maps.length > 0 && <div style={{ flex: 1, minWidth: 0, display: "grid" }}>
            {!target && maps.length === 1 && !maps[0].disabled
              ? <button type="button" className="pp-panel-btn" onClick={() => onSelectLayer(maps[0].value)}>
                <Layers size={13} aria-hidden="true" />
                <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{uiLabel("切到 ", "Use ") + maps[0].label}</span>
              </button>
              : <VisualSelect size="sm" ariaLabel={uiLabel("地图图层", "Map layer")}
                value={target?.value ?? ""} options={maps} disabled={!!target && maps.length === 1}
                placeholder={uiLabel("选择地图图层", "Select map layer")} onChange={onSelectLayer} />}
          </div>}
          <button type="button" className="pp-panel-btn" onClick={() => commit(uiLabel("新建瓦片地图图层", "New tilemap layer"),
            () => addTilemapLayer(doc, tileset.id))}>{uiLabel("新建地图图层", "New map layer")}</button>
        </div>
        {tiles.length > 0 && <div ref={grid} role="group" aria-label={uiLabel("瓦片缩略图。拖动可框选", "Tile thumbnails. Drag to select a multi-tile stamp")}
          onPointerDown={start} onPointerMove={move} onPointerUp={(event) => end(event, true)}
          onPointerCancel={(event) => end(event, false)} onLostPointerCapture={(event) => end(event, false)}
          style={{ display: "grid", gridTemplateColumns: "repeat(" + columns + ", minmax(0, 1fr))", gap: 3, touchAction: "none" }}>
          {visibleTiles.map((tile, slot) => <button key={tile.index} type="button" data-tile-slot={slot}
            aria-label={uiLabel("瓦片 " + tile.index, "Tile " + tile.index)} title={uiLabel("瓦片 " + tile.index, "Tile " + tile.index)}
            aria-pressed={drag ? insideSelection(slot, drag.first, drag.last, columns) : selected.has(tile.index)}
            style={{ aspectRatio: "1", display: "grid", placeItems: "center", padding: 1, minWidth: 0,
              borderColor: selected.has(tile.index) ? "var(--accent)" : "var(--rule)" }}
            onClick={(event) => { if (event.detail === 0) setSelection(slot, slot); }}>
            <TileThumbnail pixels={doc.tilePixelStore?.get(tile.celId)} tileW={tileset.tileW} tileH={tileset.tileH} />
          </button>)}
        </div>}
        {pageCount > 1 && <div style={row}>
          <button type="button" className="pp-panel-btn" disabled={page === 0} onClick={() => setManualPage(page - 1)}>{uiLabel("上一页", "Prev")}</button>
          <output className="mono">{page + 1} / {pageCount}</output>
          <button type="button" className="pp-panel-btn" disabled={page === pageCount - 1} onClick={() => setManualPage(page + 1)}>{uiLabel("下一页", "Next")}</button>
        </div>}
        <div style={row}>
          <button type="button" className="pp-panel-btn" onClick={() => commit(uiLabel("新增瓦片", "Add tile"), () => addTile(doc, tileset.id), selectAddedTile)}>{uiLabel("新增瓦片", "Add tile")}</button>
          <button type="button" className="pp-panel-btn" disabled={!single || offPage} onClick={() => {
            if (single) commit(uiLabel("复制瓦片", "Duplicate tile"), () => duplicateTile(doc, tileset.id, single.index), selectAddedTile);
          }}>{uiLabel("复制", "Duplicate")}</button>
          <button type="button" className="pp-panel-btn" disabled={selected.size === 0 || offPage} data-tip={uiLabel("同时清除引用这些瓦片的地图格", "Also clears map cells referencing these tiles")}
            onClick={() => commit(uiLabel("删除瓦片", "Delete tiles"), () => deleteTiles(doc, tileset.id, selected))}>{uiLabel("删除", "Delete")}</button>
        </div>
        <div style={row}>
          <SegmentedControl
            size="xs"
            ariaLabel={uiLabel("瓦片编辑模式", "Tilemap edit mode")}
            value={view.mode}
            disabled={!activeMap}
            options={modes.map(([mode, zh, en]) => ({
              value: mode,
              label: uiLabel(zh, en),
              disabled: mode === "terrain" && !terrain,
            }))}
            onChange={(mode) => onViewChange({ ...view, tilesetId: tileset.id, mode })}
          />
        </div>
        {stamp && <div style={row} role="group" aria-label={uiLabel("瓦片笔刷变换", "Tile stamp transform")}>
          <output className="mono" aria-label={uiLabel("笔刷尺寸", "Stamp size")}>{stamp.width}×{stamp.height}</output>
          <button type="button" className="pp-panel-btn is-icon" data-tip={uiLabel("顺时针旋转", "Rotate clockwise")} aria-label={uiLabel("顺时针旋转", "Rotate clockwise")} onClick={() => onViewChange({ ...view, stamp: transformTileStamp(stamp, { rot90: true }) })}>
            <RotateCw size={14} aria-hidden="true" />
          </button>
          <button type="button" className="pp-panel-btn is-icon" data-tip={uiLabel("水平翻转", "Flip horizontally")} aria-label={uiLabel("水平翻转", "Flip horizontally")} onClick={() => onViewChange({ ...view, stamp: transformTileStamp(stamp, { flipH: true }) })}>
            <FlipHorizontal size={14} aria-hidden="true" />
          </button>
          <button type="button" className="pp-panel-btn is-icon" data-tip={uiLabel("垂直翻转", "Flip vertically")} aria-label={uiLabel("垂直翻转", "Flip vertically")} onClick={() => onViewChange({ ...view, stamp: transformTileStamp(stamp, { flipV: true }) })}>
            <FlipVertical size={14} aria-hidden="true" />
          </button>
        </div>}
        {single && !offPage && <TileProperties key={tileset.id + "-" + single.index} tileset={tileset} tile={single}
          change={(edit) => commit(uiLabel("编辑瓦片属性", "Edit tile metadata"), () => updateTileMetadata(doc, tileset.id, single.index, edit))} />}
      </>}
      {error && <div role="alert">{error}</div>}
    </div>
  </section>;
}
