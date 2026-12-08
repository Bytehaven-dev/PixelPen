import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent } from "react";
import { FlipHorizontal, FlipVertical, RotateCw } from "lucide-react";
import { isLayerEffectivelyLocked } from "../core/layers/tree";
import { getAutoTileLayout } from "../core/tiles/autotile";
import { packTileCell, transformTileStamp, unpackTileCell } from "../core/tiles/tilemap";
import type { TileStamp } from "../core/tiles/tilemap";
import {
  addTile, addTilemapLayer, addTilesetAsset, createTilesetAsset, deleteTiles, duplicateTile, updateTileMetadata,
} from "../core/tiles/tilesetOps";
import type { JsonValue, PixelDocument, Pixels, TileCollision, TileEntry, Tileset } from "../core/types";

export type TilemapEditMode = "stamp" | "pixel" | "terrain";
export type TilemapPaletteView = { tilesetId: string | null; stamp: TileStamp | null; mode: TilemapEditMode };
export const createTilemapPaletteView = (): TilemapPaletteView => ({ tilesetId: null, stamp: null, mode: "stamp" });

export type TilemapPaletteProps = {
  doc: PixelDocument;
  view: TilemapPaletteView;
  onViewChange: (view: TilemapPaletteView) => void;
  onDocumentChange: (doc: PixelDocument, label: string) => void;
};

const rows: CSSProperties = { display: "grid", gap: 6, minWidth: 0 };
const row: CSSProperties = { display: "flex", alignItems: "center", flexWrap: "wrap", gap: 4, minWidth: 0 };
const control: CSSProperties = {
  minWidth: 0, border: "1px solid var(--rule)", background: "var(--well)", borderRadius: 4, padding: "2px 4px",
};
const modes: ReadonlyArray<[TilemapEditMode, string]> = [["stamp", "贴图刷"], ["pixel", "原地改像素"], ["terrain", "地形刷"]];
const collisions: ReadonlyArray<[TileCollision, string]> = [
  ["none", "无"], ["full", "整格"], ["slopeL", "左斜坡"], ["slopeR", "右斜坡"], ["customRect", "自定义矩形"],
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
      data = JSON.parse(value, (_key, item: JsonValue) => {
        if (typeof item === "number" && !Number.isFinite(item)) throw new RangeError("属性需要有限数值。");
        return item;
      }) as JsonValue;
    } catch { /* A plain string is also valid. */ }
    change({ props: { ...tile.props, [key.trim()]: data } });
    setKey("");
    setValue("");
  }
  return <div style={rows}>
    <label style={row}>碰撞
      <select style={control} value={tile.collision} onChange={(event) => change({ collision: event.target.value as TileCollision })}>
        {collisions.map(([type, title]) => <option key={type} value={type}>{title}</option>)}
      </select>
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
    {layout && <label style={row}>地形掩码
      <select style={control} value={tile.terrainMask ?? ""} onChange={(event) => change({
        terrainMask: event.target.value === "" ? undefined : Number(event.target.value),
      })}>
        <option value="">无</option>
        {layout.slots.map(({ mask }) => <option key={mask} value={mask}>{mask}</option>)}
      </select>
    </label>}
    <details>
      <summary>自定义属性</summary>
      <div style={{ ...rows, marginTop: 6 }}>
        {Object.entries(tile.props).map(([name, data]) => {
          const text = JSON.stringify(data);
          return <div key={name} style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto", gap: 4 }}>
            <span className="mono" title={name + " = " + text} style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {name} = {text}
            </span>
            <button type="button" aria-label={"删除属性 " + name} onClick={() => {
              const props = { ...tile.props };
              delete props[name];
              change({ props });
            }}>×</button>
          </div>;
        })}
        <input style={control} value={key} aria-label="属性名" placeholder="属性名" onChange={(event) => setKey(event.target.value)} />
        <input style={control} value={value} aria-label="属性值" placeholder="文字或 JSON" onChange={(event) => setValue(event.target.value)} />
        <button type="button" disabled={!key.trim()} onClick={addProp}>保存属性</button>
      </div>
    </details>
  </div>;
}

export function TilemapPalette({ doc, view, onViewChange, onDocumentChange }: TilemapPaletteProps) {
  const active = doc.layers[doc.activeLayer];
  const tileset = doc.tilesets?.find(({ id }) => id === view.tilesetId)
    ?? doc.tilesets?.find(({ id }) => id === active?.tilesetId) ?? doc.tilesets?.[0];
  const stamp = tileset?.id === view.tilesetId ? view.stamp : null;
  const tiles = useMemo(() => [...tileset?.tiles ?? []].sort((a, b) => a.index - b.index), [tileset]);
  const columns = tileset?.autoTileMode === "blob16" ? 4 : tileset?.autoTileMode === "blob47" ? 8 : 6;
  const pageSize = columns * 6;
  const pageCount = Math.max(1, Math.ceil(tiles.length / pageSize));
  const [pageView, setPageView] = useState({ id: "", number: 0 });
  const page = pageView.id === tileset?.id ? Math.min(pageView.number, pageCount - 1) : 0;
  const visibleTiles = tiles.slice(page * pageSize, (page + 1) * pageSize);
  const selected = new Set<number>();
  if (stamp) for (const raw of stamp.cells) if (raw) selected.add(unpackTileCell(raw).index);
  const single = selected.size === 1 ? tiles.find((tile) => selected.has(tile.index)) : undefined;
  const pointer = useRef<Drag | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [error, setError] = useState("");
  const activeMap = active?.kind === "tilemap" && active.tilesetId === tileset?.id
    && !isLayerEffectivelyLocked(doc.layers, doc.activeLayer);
  const terrain = tileset && tileset.autoTileMode !== "none" && tiles.some(({ terrainMask }) => terrainMask !== undefined);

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
    const before = set.tiles.filter((tile) => tile.index < entry.index).length;
    setPageView({ id: set.id, number: Math.floor(before / pageSize) });
    onViewChange({ ...view, tilesetId: set.id, stamp: { width: 1, height: 1, cells: Uint32Array.of(entry.index) } });
  }

  return <section className="inspector-card">
    <header><h2>瓦片集</h2></header>
    <div style={rows}>
      <div style={row}>
        <select style={{ ...control, flex: 1 }} value={tileset?.id ?? ""} aria-label="当前瓦片集"
          disabled={!tileset} onChange={(event) => {
            onViewChange({ tilesetId: event.target.value, stamp: null, mode: "stamp" });
          }}>
          {!tileset && <option value="">无瓦片集</option>}
          {doc.tilesets?.map((set) => <option key={set.id} value={set.id}>{set.name} · {set.tileW}×{set.tileH}</option>)}
        </select>
        <button type="button" onClick={() => commit("新建瓦片集",
          () => addTilesetAsset(doc, createTilesetAsset("瓦片集 " + ((doc.tilesets?.length ?? 0) + 1),
            doc.tileConfig.gridW, doc.tileConfig.gridH), new Map()),
          (next) => onViewChange({ tilesetId: next.tilesets?.at(-1)?.id ?? null, stamp: null, mode: "stamp" }))}>新建瓦片集</button>
      </div>
      {tileset && <>
        {tiles.length > 0 && <div role="group" aria-label="瓦片缩略图。拖动可框选"
          onPointerDown={start} onPointerMove={move} onPointerUp={(event) => end(event, true)}
          onPointerCancel={(event) => end(event, false)} onLostPointerCapture={(event) => end(event, false)}
          style={{ display: "grid", gridTemplateColumns: "repeat(" + columns + ", minmax(0, 1fr))", gap: 3, touchAction: "none" }}>
          {visibleTiles.map((tile, slot) => <button key={tile.index} type="button" data-tile-slot={slot}
            aria-label={"瓦片 " + tile.index} title={"瓦片 " + tile.index}
            aria-pressed={drag ? insideSelection(slot, drag.first, drag.last, columns) : selected.has(tile.index)}
            style={{ aspectRatio: "1", display: "grid", placeItems: "center", padding: 1, minWidth: 0,
              borderColor: selected.has(tile.index) ? "var(--accent)" : "var(--rule)" }}
            onClick={(event) => { if (event.detail === 0) setSelection(slot, slot); }}>
            <TileThumbnail pixels={doc.tilePixelStore?.get(tile.celId)} tileW={tileset.tileW} tileH={tileset.tileH} />
          </button>)}
        </div>}
        {pageCount > 1 && <div style={row}>
          <button type="button" disabled={page === 0} onClick={() => setPageView({ id: tileset.id, number: page - 1 })}>上一页</button>
          <output className="mono">{page + 1} / {pageCount}</output>
          <button type="button" disabled={page === pageCount - 1} onClick={() => setPageView({ id: tileset.id, number: page + 1 })}>下一页</button>
        </div>}
        <div style={row}>
          <button type="button" onClick={() => commit("新增瓦片", () => addTile(doc, tileset.id), selectAddedTile)}>新增瓦片</button>
          <button type="button" disabled={!single} onClick={() => {
            if (single) commit("复制瓦片", () => duplicateTile(doc, tileset.id, single.index), selectAddedTile);
          }}>复制</button>
          <button type="button" disabled={selected.size === 0} title="同时清除引用这些瓦片的地图格"
            onClick={() => commit("删除瓦片", () => deleteTiles(doc, tileset.id, selected),
              () => onViewChange({ ...view, stamp: null }))}>删除</button>
        </div>
        <div style={row}>
          <button type="button" onClick={() => commit("新建瓦片地图图层", () => addTilemapLayer(doc, tileset.id),
            () => onViewChange({ ...view, tilesetId: tileset.id }))}>新建地图图层</button>
          {modes.map(([mode, name]) => <button key={mode} type="button" aria-pressed={view.mode === mode}
            disabled={!activeMap || (mode === "terrain" && !terrain)}
            onClick={() => onViewChange({ ...view, tilesetId: tileset.id, mode })}>{name}</button>)}
        </div>
        {stamp && <div style={row} role="group" aria-label="瓦片笔刷变换">
          <output className="mono" aria-label="笔刷尺寸">{stamp.width}×{stamp.height}</output>
          <button type="button" title="顺时针旋转" aria-label="顺时针旋转" onClick={() => onViewChange({ ...view, stamp: transformTileStamp(stamp, { rot90: true }) })}>
            <RotateCw size={14} aria-hidden="true" />
          </button>
          <button type="button" title="水平翻转" aria-label="水平翻转" onClick={() => onViewChange({ ...view, stamp: transformTileStamp(stamp, { flipH: true }) })}>
            <FlipHorizontal size={14} aria-hidden="true" />
          </button>
          <button type="button" title="垂直翻转" aria-label="垂直翻转" onClick={() => onViewChange({ ...view, stamp: transformTileStamp(stamp, { flipV: true }) })}>
            <FlipVertical size={14} aria-hidden="true" />
          </button>
        </div>}
        {single && <TileProperties key={tileset.id + "-" + single.index} tileset={tileset} tile={single}
          change={(edit) => commit("编辑瓦片属性", () => updateTileMetadata(doc, tileset.id, single.index, edit))} />}
      </>}
      {error && <div role="alert">{error}</div>}
    </div>
  </section>;
}
