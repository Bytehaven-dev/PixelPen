import type { PackingOptions } from "../../core/types";
import type { ThemeChecker } from "../../core/settings";
import { computeAspectPreview } from "../../core/uiControlMath";
import type { TemplateKind } from "../../ui";
import { label } from "../../ui";

/** Hand-crafted crisp pixel-art icons for project templates. */
export function TemplateGlyph({ kind }: { kind: TemplateKind }) {
  if (kind === "sprite") {
    return (
      <svg className="pp-glyph pp-glyph-template" viewBox="0 0 16 16" shapeRendering="crispEdges" aria-hidden="true">
        <rect x="6" y="2" width="4" height="1" fill="#30d158" />
        <rect x="5" y="3" width="6" height="3" fill="#30d158" />
        <rect x="6" y="4" width="1" height="1" fill="#18241d" />
        <rect x="9" y="4" width="1" height="1" fill="#18241d" />
        <rect x="5" y="6" width="6" height="4" fill="#82b8d9" />
        <rect x="3" y="7" width="2" height="2" fill="#e5ae75" />
        <rect x="11" y="7" width="2" height="2" fill="#e5ae75" />
        <rect x="6" y="10" width="2" height="3" fill="#5e7c94" />
        <rect x="8" y="10" width="2" height="3" fill="#4d687f" />
        <rect x="5" y="13" width="3" height="1" fill="#d7e4ec" />
        <rect x="8" y="13" width="3" height="1" fill="#b7c8d4" />
      </svg>
    );
  }
  if (kind === "autotile") {
    return (
      <svg className="pp-glyph pp-glyph-template" viewBox="0 0 16 16" shapeRendering="crispEdges" aria-hidden="true">
        <rect x="2" y="2" width="12" height="12" fill="#2c3a47" />
        <rect x="2" y="2" width="12" height="3" fill="#9bd87a" />
        <rect x="3" y="5" width="2" height="1" fill="#7ab862" />
        <rect x="8" y="5" width="3" height="1" fill="#7ab862" />
        <rect x="2" y="6" width="12" height="8" fill="#5f4e43" />
        <rect x="4" y="8" width="2" height="2" fill="#7a6558" />
        <rect x="10" y="9" width="2" height="2" fill="#4a3c34" />
        <rect x="6" y="2" width="1" height="12" fill="rgba(16,22,28,0.45)" />
        <rect x="10" y="2" width="1" height="12" fill="rgba(16,22,28,0.45)" />
        <rect x="2" y="6" width="12" height="1" fill="rgba(16,22,28,0.45)" />
        <rect x="2" y="10" width="12" height="1" fill="rgba(16,22,28,0.45)" />
      </svg>
    );
  }
  if (kind === "dungeon") {
    return (
      <svg className="pp-glyph pp-glyph-template" viewBox="0 0 16 16" shapeRendering="crispEdges" aria-hidden="true">
        <rect x="1" y="1" width="14" height="14" fill="#283340" />
        <rect x="1" y="1" width="14" height="3" fill="#4f6072" />
        <rect x="1" y="1" width="3" height="14" fill="#465668" />
        <rect x="12" y="1" width="3" height="14" fill="#465668" />
        <rect x="1" y="12" width="14" height="3" fill="#3b4958" />
        <rect x="6" y="1" width="4" height="3" fill="#e5ae75" />
        <rect x="7" y="2" width="2" height="2" fill="#4a3525" />
        <rect x="5" y="6" width="2" height="2" fill="#3a4a59" />
        <rect x="9" y="6" width="2" height="2" fill="#3a4a59" />
        <rect x="7" y="8" width="2" height="2" fill="#30d158" />
        <rect x="5" y="10" width="2" height="1" fill="#3a4a59" />
        <rect x="9" y="10" width="2" height="1" fill="#3a4a59" />
      </svg>
    );
  }
  return (
    <svg className="pp-glyph pp-glyph-template" viewBox="0 0 16 16" shapeRendering="crispEdges" aria-hidden="true">
      <rect x="2" y="2" width="12" height="12" fill="#232327" />
      <rect x="2" y="2" width="3" height="3" fill="#30d158" />
      <rect x="11" y="2" width="3" height="3" fill="#30d158" />
      <rect x="2" y="11" width="3" height="3" fill="#30d158" />
      <rect x="11" y="11" width="3" height="3" fill="#30d158" />
      <rect x="5" y="2" width="6" height="2" fill="#8e8e93" />
      <rect x="5" y="12" width="6" height="2" fill="#8e8e93" />
      <rect x="2" y="5" width="2" height="6" fill="#8e8e93" />
      <rect x="12" y="5" width="2" height="6" fill="#8e8e93" />
      <rect x="5" y="5" width="6" height="1" fill="rgba(48,209,88,0.45)" />
      <rect x="5" y="10" width="6" height="1" fill="rgba(48,209,88,0.45)" />
      <rect x="5" y="5" width="1" height="6" fill="rgba(48,209,88,0.45)" />
      <rect x="10" y="5" width="1" height="6" fill="rgba(48,209,88,0.45)" />
    </svg>
  );
}

const BAYER4 = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];

/** Real pixel matrix thumbnail for dither patterns. */
export function DitherGlyph({ kind }: { kind: string }) {
  const cells: Array<[number, number, number]> = [];
  const size = 6;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let on = false;
      let opacity = 1;
      if (kind === "none") {
        on = x < 3;
      } else if (kind === "bayer2") {
        on = ((x & 1) === 0 && (y & 1) === 0) || ((x & 1) === 1 && (y & 1) === 1 && x < 4);
      } else if (kind === "bayer4") {
        const threshold = (x / (size - 1)) * 15;
        on = BAYER4[y % 4][x % 4] <= threshold;
      } else if (kind === "bayer8") {
        const threshold = ((x + y * 0.4) / size) * 14;
        on = BAYER4[y % 4][x % 4] <= threshold;
        opacity = (x + y) % 2 === 0 ? 1 : 0.72;
      } else if (kind === "checker") {
        on = (x + y) % 2 === 0;
      } else if (kind === "diagonal") {
        on = (x + y) % 3 === 0;
      } else if (kind === "vertical") {
        on = x % 2 === 0;
      } else {
        on = (x === 0 || x === 5 || y === 0 || y === 5) || (x === 2 && y === 2) || (x === 3 && y === 3);
      }
      if (on) cells.push([x, y, opacity]);
    }
  }
  return (
    <svg className="pp-glyph pp-glyph-dither" viewBox="0 0 12 12" shapeRendering="crispEdges" aria-hidden="true">
      <rect width="12" height="12" rx="1.5" fill="var(--well)" />
      {cells.map(([x, y, opacity]) => (
        <rect key={`${x}-${y}`} x={x * 2} y={y * 2} width="2" height="2" fill="currentColor" opacity={opacity} />
      ))}
    </svg>
  );
}

/** 3x3 pixel grid showing 4-neighbor cross vs 8-neighbor full ring. */
export function NeighborGlyph({ count }: { count: 4 | 8 }) {
  const ring: Array<[number, number]> = count === 4
    ? [[1, 0], [0, 1], [2, 1], [1, 2]]
    : [[0, 0], [1, 0], [2, 0], [0, 1], [2, 1], [0, 2], [1, 2], [2, 2]];
  return (
    <svg className="pp-glyph pp-glyph-mini" viewBox="0 0 12 12" shapeRendering="crispEdges" aria-hidden="true">
      {ring.map(([x, y]) => (
        <rect key={`${x}-${y}`} x={1 + x * 3.5} y={1 + y * 3.5} width="3" height="3" fill="currentColor" />
      ))}
      <rect x="4.5" y="4.5" width="3" height="3" fill="var(--accent)" />
    </svg>
  );
}

/** Crisp layout schematics for sprite sheet packing modes. */
export function PackingLayoutGlyph({ layout }: { layout: PackingOptions["layout"] }) {
  return (
    <svg className="pp-glyph pp-glyph-layout" viewBox="0 0 34 22" shapeRendering="crispEdges" aria-hidden="true">
      <rect x="0.5" y="0.5" width="33" height="21" rx="2" fill="var(--well)" stroke="currentColor" strokeOpacity="0.22" />
      {layout === "packed" && <>
        <rect x="3" y="3" width="12" height="10" fill="currentColor" opacity="0.85" />
        <rect x="17" y="3" width="7" height="6" fill="var(--accent)" opacity="0.9" />
        <rect x="26" y="3" width="5" height="11" fill="currentColor" opacity="0.65" />
        <rect x="17" y="11" width="7" height="8" fill="currentColor" opacity="0.55" />
        <rect x="3" y="15" width="12" height="4" fill="var(--accent)" opacity="0.6" />
        <rect x="26" y="16" width="5" height="3" fill="currentColor" opacity="0.45" />
      </>}
      {layout === "grid" && [0, 1, 2, 3].flatMap((c) => [0, 1].map((r) => (
        <rect key={`${c}-${r}`} x={3 + c * 7.5} y={3 + r * 8.5} width="6" height="7"
          fill={(c + r) % 2 === 0 ? "currentColor" : "var(--accent)"} opacity={(c + r) % 2 === 0 ? 0.72 : 0.75} />
      )))}
      {layout === "stripH" && [0, 1, 2, 3].map((c) => (
        <rect key={c} x={3 + c * 7.5} y="6" width="6" height="10"
          fill={c === 1 ? "var(--accent)" : "currentColor"} opacity={c === 1 ? 0.88 : 0.68} />
      ))}
      {layout === "stripV" && [0, 1, 2].map((r) => (
        <rect key={r} x="11" y={3 + r * 5.6} width="12" height="4.2"
          fill={r === 0 ? "var(--accent)" : "currentColor"} opacity={r === 0 ? 0.88 : 0.68} />
      ))}
    </svg>
  );
}

/** Shape fill schematic (outline / filled / dual). */
export function ShapeModeGlyph({ mode }: { mode: "stroke" | "fill" | "strokeAndFill" }) {
  return (
    <svg className="pp-glyph pp-glyph-mini" viewBox="0 0 14 14" shapeRendering="crispEdges" aria-hidden="true">
      {mode === "stroke" && <rect x="2" y="2" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="2" />}
      {mode === "fill" && <rect x="2" y="2" width="10" height="10" fill="currentColor" />}
      {mode === "strokeAndFill" && <>
        <rect x="2" y="2" width="10" height="10" fill="var(--accent)" opacity="0.42" stroke="currentColor" strokeWidth="2" />
      </>}
    </svg>
  );
}

/** Brush tip glyph scaling softly with active brush size and shape. */
export function BrushDotGlyph({ shape, size }: { shape: "square" | "circle"; size: number }) {
  const px = Math.max(3, Math.min(11, Math.round(2.5 + Math.sqrt(Math.max(1, size)) * 1.5)));
  const offset = (14 - px) / 2;
  return (
    <svg className="pp-glyph pp-glyph-mini" viewBox="0 0 14 14" aria-hidden="true">
      {shape === "square"
        ? <rect x={offset} y={offset} width={px} height={px} shapeRendering="crispEdges" fill="var(--accent)" />
        : <circle cx="7" cy="7" r={px / 2} fill="var(--accent)" />}
    </svg>
  );
}

/** Outline placement icon for outer/inner/selective modes. */
export function OutlinePlacementGlyph({ mode }: { mode: string }) {
  const inner = mode.includes("inner");
  const selective = mode.includes("selective");
  return (
    <svg className="pp-glyph pp-glyph-mini" viewBox="0 0 14 14" shapeRendering="crispEdges" aria-hidden="true">
      {inner ? (
        <>
          <rect x="2" y="2" width="10" height="10" fill="currentColor" opacity="0.35" />
          <rect x="3" y="3" width="8" height="8" fill="none" stroke="var(--accent)" strokeWidth="1.5" strokeDasharray={selective ? "2 1" : undefined} />
        </>
      ) : (
        <>
          <rect x="1.5" y="1.5" width="11" height="11" fill="none" stroke="var(--accent)" strokeWidth="1.5" strokeDasharray={selective ? "2 1" : undefined} />
          <rect x="4" y="4" width="6" height="6" fill="currentColor" opacity="0.72" />
        </>
      )}
    </svg>
  );
}

/** Live proportional wireframe preview for New Project / Resize Canvas dialogs. */
export function AspectPreview({ width, height }: { width: number; height: number }) {
  const metrics = computeAspectPreview(width, height, 108, 76);
  const safeW = Number.isFinite(width) && width > 0 ? Math.round(width) : 0;
  const safeH = Number.isFinite(height) && height > 0 ? Math.round(height) : 0;
  return (
    <div className="pp-aspect-card" aria-label={label("画布比例预览", "Canvas aspect preview")}>
      <div className="pp-aspect-stage">
        <div
          className="pp-aspect-frame checker checker-slate"
          style={{
            width: metrics.boxWidth,
            height: metrics.boxHeight,
            backgroundSize: `${Math.max(6, Math.round(metrics.boxWidth / metrics.cellsX))}px ${Math.max(6, Math.round(metrics.boxHeight / metrics.cellsY))}px`,
          }}
        >
          <span className="pp-aspect-dim mono">{safeW}×{safeH}</span>
        </div>
      </div>
      <div className="pp-aspect-meta mono">
        <span>{metrics.ratioLabel}</span>
        <span>{metrics.totalPixels.toLocaleString()} px</span>
      </div>
    </div>
  );
}

/** Realistic checkerboard preview tile for Preferences theme selector. */
export function CheckerSwatch({ kind }: { kind: ThemeChecker }) {
  return (
    <span className={`pp-checker-preview checker checker-${kind}`} aria-hidden="true">
      <span className="pp-checker-dot" />
    </span>
  );
}
