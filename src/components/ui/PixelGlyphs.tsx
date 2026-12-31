import type { PackingOptions } from "../../core/types";
import type { ThemeChecker } from "../../core/settings";
import { computeAspectPreview } from "../../core/uiControlMath";
import { ellipseSpan } from "../../core/drawing/geometry";
import type { TemplateKind } from "../../ui";
import { label } from "../../ui";

// Shared ramps for stone and paper, warm accents, turf and the nine-slice panel.
const TEMPLATE_COLORS: Record<string, string> = {
  "#": "#1e1c36", n: "#3f3965", s: "#5b6191", b: "#8a99c8", i: "#a1caf1", w: "#f7ffff",
  D: "#63374b", d: "#9e5443", o: "#d87844", O: "#ffa044", y: "#ffce55", h: "#fff496",
  r: "#e74c60", R: "#ff9581",
  G: "#1c6059", g: "#29955b", L: "#63d65d", l: "#b5ef64",
  v: "#5b389c", V: "#895be1", p: "#b585ff", P: "#e6c4ff",
  T: "#20758a", t: "#23c7d3", H: "#88faff",
};

// Each character is one pixel. Skip transparent dots and batch horizontal runs into one SVG path per color.
function templatePixels(rows: string[]) {
  const paths = new Map<string, string>();
  rows.forEach((row, y) => {
    for (const run of row.matchAll(/([^.])\1*/g)) {
      const fill = TEMPLATE_COLORS[run[1]];
      const segment = `M${run.index} ${y}h${run[0].length}v1H${run.index}z`;
      paths.set(fill, (paths.get(fill) ?? "") + segment);
    }
  });
  return Array.from(paths, ([fill, d]) => <path key={fill} fill={fill} d={d} />);
}

const TEMPLATE_ART = {
  sprite: templatePixels([
    "................",
    "............##..",
    ".###########RR#.",
    "#wwiiwwiiw#wRrr#",
    "#wwiiwwii#siRrn#",
    "#iiwwiiw#hwibn#.",
    "#iiwwii#hyyOs#..",
    "#wwiiw#hyyOo#...",
    "#wwii#hyyOo##...",
    "#iiw#hyyOo#s#...",
    "#iiw#whhd#ib#...",
    "#wwi#nho#iwb#...",
    "#wwi###iiwwb#...",
    "#ibbbbbbbbbs#...",
    ".###########....",
    "................",
  ]),
  autotile: templatePixels([
    "............#...",
    ".######....#h#..",
    "#hllllL#..#hyh#.",
    "#llLLgL#.#hywyh#",
    "#LgLggg#..#hyh#.",
    "#gGgGdo#...#O#..",
    "#ooGdoO#....#...",
    "#ddooDd########.",
    "#hlllLlGllhlllL#",
    "#lLLgLLGllLLLgL#",
    "#ggLgggGgLLggGg#",
    "#oGgdodDdGgGdoo#",
    "#oddoOdDooDooOd#",
    "#doDDddDddodDdD#",
    ".##############.",
    "................",
  ]),
  dungeon: templatePixels([
    "......####......",
    "....##wiib##....",
    "...#inibbsnb#...",
    "..#ibn#ss#ibs#..",
    ".#ibn######nbs#.",
    ".#bs#ssnnss#ns#.",
    ".#nn#sn##ns#nn#.",
    ".#rbnn####nnbr#.",
    "#rOin######nbOr#",
    "#OhO##nssn##OhO#",
    "#hyD##bbbb##Dyh#",
    ".#ds#nssssn#sd#.",
    ".#ib#bbbbbb#bs#.",
    "#ibnnsnssnsnnbs#",
    "#bsnbbibbbibnss#",
    ".##############.",
  ]),
  ui: templatePixels([
    "................",
    "..############..",
    ".#wHHnPPPPnwHH#.",
    ".#HttnppppnHtt#.",
    ".#ttTnVVVVnttT#.",
    ".#nnnnnnnnnnnn#.",
    ".#PpVnVpppnpVv#.",
    ".#PpVnppppnpVv#.",
    ".#PpVnpppVnpVv#.",
    ".#PpVnppVVnpVv#.",
    ".#nnnnnnnnnnnn#.",
    ".#wHHnppppnwHH#.",
    ".#HttnVVVVnHtt#.",
    ".#ttTnvvvvnttT#.",
    "..############..",
    "................",
  ]),
};

export function TemplateGlyph({ kind }: { kind: TemplateKind }) {
  return (
    <svg className="pp-glyph pp-glyph-template" viewBox="0 0 16 16" shapeRendering="crispEdges" aria-hidden="true">
      {TEMPLATE_ART[kind]}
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

/** Use the same rows as the actual stamp, including the cross-shaped 3 px circle. */
export function BrushDotGlyph({ shape, size, option = false }: { shape: "square" | "circle"; size: number; option?: boolean }) {
  const n = Number.isInteger(size) && size >= 1 && size <= 32 ? size : 1;
  const px = option ? 10 : Math.min(12, Math.round(2.5 + Math.sqrt(n) * 1.5));
  const offset = (14 - px) / 2;
  const bounds = { x: 0, y: 0, w: n, h: n };
  let d = `M0 0H${n}V${n}H0Z`;
  if (shape === "circle" && n > 2) {
    d = "";
    for (let y = 0; y < n; y++) {
      const { left, right } = ellipseSpan(bounds, y);
      d += `M${left} ${y}H${right}v1H${left}Z`;
    }
  }
  return (
    <svg className="pp-glyph pp-glyph-mini" viewBox="0 0 14 14" shapeRendering="crispEdges" aria-hidden="true">
      <path d={d} transform={`translate(${offset} ${offset}) scale(${px / n})`} fill={option ? "currentColor" : "var(--accent)"} />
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
