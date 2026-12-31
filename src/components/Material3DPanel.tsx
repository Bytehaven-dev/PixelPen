import { lazy, Suspense, useMemo, useState } from "react";
import { Box, Download, Maximize2, Minimize2 } from "lucide-react";
import { Artwork } from "../Artwork";
import { label } from "../ui";
import { getLocale } from "../core/i18n";
import { createMaterial3DPreviewMaps } from "../core/material3d/maps";
import { toUserMessage } from "../core/errorMessages";
import type { Material3DSettings } from "../core/material3d/types";
import { materialChannel } from "../core/material3d/workspace";
import type { PixelDocument, Point } from "../core/types";
import { ScrubNumber } from "./ui/Controls";
import "./material3d.css";

const View = lazy(() => import("./Material3DView").then(m => ({ default: m.Material3DView })));

type Props = {
  doc: PixelDocument;
  settings: Material3DSettings;
  sessionKey?: object;
  tile: number;
  selectTile: (index: number) => void;
  paintKey: object | null;
  paint: (points: Point[], breaks: readonly number[]) => void;
  locate: (point: Point | undefined) => void;
  onError: (message: string) => void;
  onExport: () => void;
  onHide: () => void;
};

export function Material3DPanel({ doc, settings, sessionKey, tile, selectTile, paintKey, paint, locate, onError, onExport, onHide }: Props) {
  const [expanded, setExpanded] = useState(false);
  const channel = materialChannel(doc) ?? "base";
  const readMaps = useMemo(createMaterial3DPreviewMaps, []);
  const result = useMemo(() => readMaps(doc, settings), [readMaps, doc, settings]);
  if (!result.ok) return <section className="mat3d-pane" aria-label={label("3D 材质", "3D material")}>
    <div className="mat3d-model">
      <p className="field-error" role="alert">{toUserMessage(result.error)}</p>
      <button type="button" className="secondary" onClick={onHide}>{label("返回画布", "Return to canvas")}</button>
    </div>
  </section>;
  const maps = result.value;
  const { width, height } = doc;
  const { tileSize, atlas } = settings;
  const cols = atlas ? width / tileSize : 1, rows = atlas ? height / tileSize : 1;
  const current = Math.min(tile, rows * cols - 1);
  return <section className={"mat3d-pane" + (expanded ? " expanded" : "")} aria-label={label("3D 材质", "3D material")}>
    <header className="mat3d-row">
      <Box size={15} aria-hidden />
      <strong>{atlas ? label("材质图集", "Material atlas") : label("3D 材质", "3D material")}</strong>
      <span className="mat3d-spacer" />
      <button type="button" className="pp-panel-btn" onClick={onExport}><Download size={14} />{label("导出", "Export")}</button>
      <button type="button" className="mat3d-max" onClick={() => setExpanded(!expanded)}
        aria-label={expanded ? label("还原分屏", "Restore split") : label("放大预览", "Enlarge preview")}>
        {expanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
      </button>
      <button className="mat3d-canvas" type="button" onClick={onHide}>{label("画布", "Canvas")}</button>
    </header>
    {atlas && <div className="mat3d-row mat3d-values">
      <button className="mat3d-sheet" type="button" aria-label={label("从图集选格", "Pick atlas tile")}
        style={{ aspectRatio: width / height }} onClick={e => {
          if (!e.detail) { selectTile((current + 1) % (cols * rows)); return; }
          // The image and selection outline sit inside the button's border.
          const rect = (e.currentTarget.querySelector("canvas") ?? e.currentTarget).getBoundingClientRect();
          const x = Math.min(cols - 1, Math.max(0, Math.floor((e.clientX - rect.left) * cols / rect.width)));
          const y = Math.min(rows - 1, Math.max(0, Math.floor((e.clientY - rect.top) * rows / rect.height)));
          selectTile(y * cols + x);
        }}>
        <Artwork width={width} height={height} pixels={maps.base} maxSide={64} />
        <i style={{ left: (current % cols) * 100 / cols + "%", top: Math.floor(current / cols) * 100 / rows + "%",
          width: 100 / cols + "%", height: 100 / rows + "%" }} />
      </button>
      <ScrubNumber compact label={label("格", "Tile")} value={current + 1} min={1} max={cols * rows} onChange={n => selectTile(n - 1)} />
    </div>}
    <div className="mat3d-model">
      <Suspense fallback={<span className="mat3d-loading">{label("载入 3D 视图…", "Loading 3D view…")}</span>}>
        <View maps={maps} atlas={atlas} tileSize={tileSize} tile={current} channel={channel} paintKey={paintKey}
          onPaint={paint} onLocate={locate} onError={onError} en={getLocale() === "en-US"} sessionKey={sessionKey} />
      </Suspense>
    </div>
  </section>;
}
