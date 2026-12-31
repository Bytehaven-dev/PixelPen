import { memo } from "react";
import fox from "../../docs/samples/fox.png";
import { HEART_INK, HEART_ROWS, HEART_SIDE, HEART_TRACE } from "../core/heartPractice";
import "./tourMotion.css";

type StageProps = {
  stepId: string;
  english: boolean;
  commandKey?: string;
};

export const TourMotionStage = memo(function TourMotionStage({ stepId, english, commandKey }: StageProps) {
  const scene = renderScene(stepId, english, commandKey);
  if (!scene) return null;
  return (
    <div className="pp-motion-stage" data-scene={stepId} aria-hidden="true">
      {scene}
    </div>
  );
});

function renderScene(stepId: string, en: boolean, commandKey?: string) {
  switch (stepId) {
    case "start":
      return (
        <svg viewBox={`0 0 ${HEART_SIDE} ${HEART_SIDE}`} className="pp-msvg" shapeRendering="crispEdges">
          <g className="ms-heart-outline" fill={HEART_INK.pencil}>
            {HEART_TRACE.map(([x, y], i) => (
              <rect key={i} x={x} y={y} width="1" height="1" style={{ animationDelay: `${i * 70}ms` }} />
            ))}
          </g>
          <g className="ms-heart-fill" fill={HEART_INK.fill}>
            {HEART_ROWS.map((row, y) => [...row].map((cell, x) => cell === "+" &&
              <rect key={x} x={x} y={y} width="1" height="1" />))}
            <path d="M2 3h1v1H2zM3 2h1v1H3z" fill="#FFC4CC" />
          </g>
        </svg>
      );

    case "welcome":
      return (
        <svg viewBox="0 0 240 96" className="pp-msvg" shapeRendering="crispEdges">
          <rect x="12" y="10" width="216" height="76" rx="6" className="ms-surface" />
          {/* Animated panning & zooming pixel sprite */}
          <g className="ms-pan-zoom">
            <g transform="translate(96, 24)">
              <rect x="0" y="0" width="48" height="48" fill="#1E2028" stroke="var(--border-control)" strokeWidth="1" />
              {/* Checker tiles */}
              <rect x="0" y="0" width="12" height="12" fill="#2A2D38" />
              <rect x="24" y="0" width="12" height="12" fill="#2A2D38" />
              <rect x="12" y="12" width="12" height="12" fill="#2A2D38" />
              <rect x="36" y="12" width="12" height="12" fill="#2A2D38" />
              <rect x="0" y="24" width="12" height="12" fill="#2A2D38" />
              <rect x="24" y="24" width="12" height="12" fill="#2A2D38" />
              <rect x="12" y="36" width="12" height="12" fill="#2A2D38" />
              <rect x="36" y="36" width="12" height="12" fill="#2A2D38" />
              {/* Crisp pixel potion sprite */}
              <rect x="18" y="6" width="12" height="6" fill="#C4EF89" />
              <rect x="12" y="12" width="24" height="6" fill="#5BC0EB" />
              <rect x="6" y="18" width="36" height="18" fill="#3A86FF" />
              <rect x="12" y="24" width="6" height="6" fill="#BDE0FE" />
              <rect x="12" y="36" width="24" height="6" fill="#26547C" />
            </g>
          </g>
          {/* Floating zoom badge */}
          <g className="ms-zoom-pill" transform="translate(174, 62)">
            <rect x="0" y="0" width="44" height="16" rx="4" className="ms-badge" />
            <text x="22" y="11" textAnchor="middle" className="ms-mono ms-zoom-text-a">200%</text>
            <text x="22" y="11" textAnchor="middle" className="ms-mono ms-zoom-text-b">600%</text>
          </g>
          {/* Cursor indicator */}
          <g className="ms-hand-cursor">
            <rect x="120" y="48" width="8" height="8" rx="4" className="ms-accent-fill" />
            <rect x="116" y="44" width="16" height="16" rx="8" className="ms-accent-ring" />
          </g>
        </svg>
      );

    case "main-menu":
      return (
        <svg viewBox="0 0 240 96" className="pp-msvg" shapeRendering="crispEdges">
          <rect x="12" y="10" width="216" height="76" rx="6" className="ms-surface" />
          {/* Mini Command Palette */}
          <g className="ms-palette-pop" transform="translate(38, 16)">
            <rect x="0" y="0" width="164" height="64" rx="5" className="ms-card" />
            <rect x="8" y="8" width="148" height="16" rx="3" className="ms-input" />
            <text x="14" y="19" className="ms-mono">{en ? "Outline" : "描边"}</text>
            <rect x={en ? 56 : 36} y="12" width="1" height="8" className="ms-caret" />
            {commandKey && commandKey.length <= 16 &&
              <text x="150" y="19" textAnchor="end" className="ms-mono-xs">{commandKey}</text>}
            <rect x="8" y="30" width="148" height="24" rx="3" className="ms-row-hi" />
            <path fill="#FFBA74" stroke="#712443" strokeWidth="1.5" d="M16 37h10v10H16z" />
            <text x="32" y="45" className="ms-mono">{en ? "Outline…" : "自动描边…"}</text>
            <text x="150" y="45" textAnchor="end" className="ms-mono-xs">{en ? "Filters" : "滤镜"}</text>
          </g>
        </svg>
      );

    case "tools":
      return (
        <svg viewBox="0 0 240 96" className="pp-msvg" shapeRendering="crispEdges">
          <rect x="12" y="10" width="216" height="76" rx="6" className="ms-surface" />
          {/* Pixel staircase line drawn smoothly + color shift from Alt-eyedropper */}
          <g transform="translate(32, 24)">
            {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
              <rect key={i} x={i * 12} y={40 - Math.floor(i / 2) * 10} width="10" height="10"
                className="ms-stroke-cell" style={{ animationDelay: `${(i * 0.14).toFixed(2)}s` }} />
            ))}
            {/* Straight shift-line preview */}
            <line x1="5" y1="45" x2="89" y2="15" className="ms-shift-guide" strokeDasharray="3 3" />
          </g>
          {/* Alt+Click color swatch */}
          <g transform="translate(158, 22)">
            <rect x="0" y="0" width="52" height="52" rx="5" className="ms-card" />
            <rect x="8" y="8" width="16" height="16" rx="2" fill="#4EA1FF" />
            <rect x="28" y="8" width="16" height="16" rx="2" fill="#F7B801" className="ms-pick-target" />
            <rect x="8" y="28" width="16" height="16" rx="2" fill="#F25372" />
            <rect x="28" y="28" width="16" height="16" rx="2" fill="#70E000" />
            <rect x="26" y="6" width="20" height="20" rx="3" className="ms-pick-ring" />
          </g>
        </svg>
      );

    case "canvas-actions":
      return (
        <svg viewBox="0 0 240 96" className="pp-msvg" shapeRendering="crispEdges">
          <rect x="12" y="10" width="216" height="76" rx="6" className="ms-surface" />
          {/* Top & left rulers */}
          <rect x="22" y="16" width="122" height="7" fill="var(--raised)" />
          <rect x="22" y="16" width="7" height="64" fill="var(--raised)" />
          {/* Guide lines pulling in */}
          <line x1="86" y1="16" x2="86" y2="80" className="ms-guide-v" />
          <line x1="22" y1="48" x2="144" y2="48" className="ms-guide-h" />
          {/* Pixel block snapping to intersection */}
          <rect x="86" y="34" width="14" height="14" className="ms-snap-block" />
          {/* Mini Reference Board */}
          <g className="ms-ref-float" transform="translate(154, 20)">
            <rect x="0" y="0" width="62" height="56" rx="4" className="ms-card" />
            <rect x="0" y="0" width="62" height="11" rx="3" className="ms-accent-bar" />
            <rect x="16" y="20" width="10" height="10" fill="#F25372" />
            <rect x="26" y="20" width="10" height="10" fill="#FFB703" />
            <rect x="36" y="20" width="10" height="10" fill="#5BC0EB" />
            <rect x="16" y="30" width="30" height="14" fill="#3A86FF" />
            <circle cx="31" cy="25" r="5" className="ms-accent-ring" />
          </g>
        </svg>
      );

    case "tool-controls":
      return (
        <svg viewBox="0 0 240 96" className="pp-msvg" shapeRendering="crispEdges">
          <rect x="12" y="10" width="216" height="76" rx="6" className="ms-surface" />
          {/* Diagonal curve demonstrating Pixel Perfect cleaning L-corners */}
          <g transform="translate(40, 22)">
            {/* Base kept diagonal pixels */}
            {[
              [0, 4], [1, 4], [2, 3], [3, 2], [4, 2], [5, 1], [6, 0], [7, 0],
            ].map(([x, y], i) => (
              <rect key={i} x={x * 11} y={y * 11} width="10" height="10" className="ms-accent-fill" />
            ))}
            {/* Redundant corner pixels that blink coral and cleanly disappear */}
            <rect x={2 * 11} y={4 * 11} width="10" height="10" className="ms-orphan-px" />
            <rect x={3 * 11} y={3 * 11} width="10" height="10" className="ms-orphan-px" style={{ animationDelay: "0.25s" }} />
            <rect x={5 * 11} y={2 * 11} width="10" height="10" className="ms-orphan-px" style={{ animationDelay: "0.5s" }} />
          </g>
          {/* Toggle pill on right */}
          <g transform="translate(148, 36)">
            <rect x="0" y="0" width="66" height="24" rx="12" className="ms-badge" />
            <circle cx="14" cy="12" r="6" className="ms-toggle-knob" />
            <text x="42" y="15" textAnchor="middle" className="ms-mono-xs">{en ? "1px OK" : "像素完美"}</text>
          </g>
        </svg>
      );

    case "timeline":
      return (
        <svg viewBox="0 0 240 96" className="pp-msvg" shapeRendering="crispEdges">
          <rect x="12" y="10" width="216" height="76" rx="6" className="ms-surface" />
          {/* The default onion skin shows one previous frame without wrapping. */}
          <rect x="110" y="24" width="20" height="16" rx="2" fill="#EC6090" fillOpacity="0.35" className="ms-onion-prev" />
          {/* Active bouncing pixel slime */}
          <g className="ms-bounce-sprite">
            <rect x="110" y="24" width="20" height="16" rx="2" className="ms-accent-fill" />
            <rect x="114" y="28" width="3" height="3" fill="#FFFFFF" />
            <rect x="123" y="28" width="3" height="3" fill="#FFFFFF" />
          </g>
          {/* 4 Timeline frame cells + moving playhead */}
          <g transform="translate(52, 56)">
            {[0, 1, 2, 3].map((i) => (
              <g key={i} transform={`translate(${i * 36}, 0)`}>
                <rect x="0" y="0" width="28" height="20" rx="3" className="ms-card" />
                <rect x="9" y={8 - (i % 2) * 3} width="10" height="7" className="ms-muted-fill" />
              </g>
            ))}
            <rect x="0" y="-2" width="28" height="24" rx="4" className="ms-playhead-box" />
          </g>
        </svg>
      );

    case "inspector":
      return (
        <svg viewBox="0 0 240 96" className="pp-msvg" shapeRendering="crispEdges">
          <rect x="12" y="10" width="216" height="76" rx="6" className="ms-surface" />
          <g transform="translate(34 12) scale(4)" shapeRendering="crispEdges">
            <path fill="#302632" d="M2 0h2v1h1v1h1v1h4V2h1V1h1V0h2v7h1v3h-1v1h-2v3h1v3h-3v-1H8v1H5v-3H4v-3H2v-1H1V6h1z" />
            <path fill="#C7653D" d="M3 1h1v1h1v1h1v1h4V3h1V2h1V1h1v7H3zm3 11h5v4H6z" />
            <path fill="#F6AA60" d="M4 4h8v1h1v4H2V6h1V5h1z" />
            <path fill="#FFF0D1" d="M2 8h4V7h3v1h5v2h-2v1H4v-1H2zm5 5h3v2H7z" />
            <path fill="#302632" d="M4 6h1v2H4zm6 0h1v2h-1zM6 8h2v1H6z" />
            <path className="ms-recolor-scarf" fill="#FF6688" d="M4 11h8v1h3v-1h2v2h-2v1h-3v-1H5v-1H4z" />
            <path fill="#FFF" fillOpacity=".4" d="M5 11h4v1H5zm8 1h2v1h-2z" />
          </g>
          {/* Palette swatches cycling */}
          <g transform="translate(124, 24)">
            <rect x="0" y="0" width="84" height="48" rx="5" className="ms-card" />
            <rect x="10" y="14" width="18" height="18" rx="3" fill="#FF6688" />
            <rect x="33" y="14" width="18" height="18" rx="3" fill="#9281DE" />
            <rect x="56" y="14" width="18" height="18" rx="3" fill="#E69939" />
            <rect x="8" y="12" width="22" height="22" rx="4" className="ms-swatch-cursor" />
          </g>
        </svg>
      );

    case "hub-and-slicer":
      return (
        <svg viewBox="0 0 240 96" className="pp-msvg" shapeRendering="crispEdges">
          <rect x="12" y="10" width="216" height="76" rx="6" className="ms-surface" />
          {/* 2x2 Sprite Sheet getting sliced */}
          <g transform="translate(32, 18)">
            <rect x="0" y="0" width="76" height="60" rx="4" className="ms-card" />
            <rect x="10" y="8" width="18" height="16" fill="#5BC0EB" />
            <rect x="48" y="8" width="18" height="16" fill="#F7B801" />
            <rect x="10" y="36" width="18" height="16" fill="#F25372" />
            <rect x="48" y="36" width="18" height="16" fill="#70E000" />
            <line x1="38" y1="2" x2="38" y2="58" className="ms-slice-line" strokeDasharray="3 2" />
            <line x1="2" y1="30" x2="74" y2="30" className="ms-slice-line" strokeDasharray="3 2" />
          </g>
          {/* Lint checklist */}
          <g transform="translate(126, 22)">
            {[0, 1, 2].map((i) => (
              <g key={i} transform={`translate(0, ${i * 19})`} className="ms-lint-row" style={{ animationDelay: `${(i * 0.45).toFixed(2)}s` }}>
                <rect x="0" y="0" width="84" height="14" rx="3" className="ms-card" />
                <circle cx="9" cy="7" r="4" className="ms-ok-dot" />
                <rect x="18" y="5" width={40 + (i % 2) * 14} height="4" rx="1" className="ms-muted-fill" />
              </g>
            ))}
          </g>
        </svg>
      );

    case "material-export":
      return (
        <svg viewBox="0 0 240 96" className="pp-msvg" shapeRendering="crispEdges">
          <rect x="12" y="10" width="216" height="76" rx="6" className="ms-surface" />
          {[
            [en ? "Base" : "底色", "#235057", "#80C4AF"],
            [en ? "Normal" : "法线", "#8080FF", "#67B9ED"],
            ["ORM", "#FFAA00", "#FF47FF"],
            [en ? "Emission" : "自发光", "#141826", "#5BC0EB"],
          ].map(([label, base, detail], i) => (
            <g key={label} transform={`translate(${24 + i * 52}, 16)`}>
              <rect width="36" height="26" rx="3" fill={base} />
              <path d="M15 4h6v4h4v3h3v4h-3v3h-4v4h-6v-4h-4v-3H8v-4h3V8h4z" fill={detail} />
              <text x="18" y="37" textAnchor="middle" className="ms-mono">{label}</text>
            </g>
          ))}
          <rect x="24" y="62" width="84" height="17" rx="4" className="ms-row-hi" />
          <text x="66" y="74" textAnchor="middle" className="ms-mono">{en ? "Other formats" : "其他格式"}</text>
          <rect x="168" y="62" width="48" height="17" rx="4" className="ms-badge" />
          <text x="192" y="74" textAnchor="middle" className="ms-mono">{en ? "Export" : "导出"}</text>
        </svg>
      );

    case "export":
      return (
        <svg viewBox="0 0 240 96" className="pp-msvg" shapeRendering="crispEdges">
          <rect x="12" y="10" width="216" height="76" rx="6" className="ms-surface" />
          {/* Loose sprites packing into Atlas */}
          <g transform="translate(34, 20)">
            <rect x="86" y="0" width="84" height="56" rx="5" className="ms-card" />
            <rect x="0" y="4" width="22" height="22" rx="2" fill="#4EA1FF" className="ms-pack-1" />
            <rect x="0" y="32" width="22" height="20" rx="2" fill="#F25372" className="ms-pack-2" />
            <rect x="28" y="4" width="32" height="22" rx="2" fill="#F7B801" className="ms-pack-3" />
            <rect x="28" y="32" width="32" height="20" rx="2" fill="#6BCB77" className="ms-pack-4" />
            {/* Export badge */}
            <g transform="translate(152, 38)">
              <g className="ms-export-ok">
                <circle cx="10" cy="10" r="10" fill="#2EA043" />
                <path d="M5 10.5L8.5 14L15 7" fill="none" stroke="#FFFFFF" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
              </g>
            </g>
          </g>
        </svg>
      );

    case "new":
      return (
        <svg viewBox="0 0 240 84" className="pp-msvg" shapeRendering="crispEdges">
          <rect x="12" y="8" width="216" height="68" rx="6" className="ms-surface" />
          <g className="ms-canvas-grow" transform="translate(88, 16)">
            <rect x="0" y="0" width="64" height="52" rx="3" className="ms-card" />
            {[16, 32, 48].map((x) => <line key={x} x1={x} y1={0} x2={x} y2={52} stroke="var(--border-subtle)" strokeWidth="1" />)}
            {[13, 26, 39].map((y) => <line key={y} x1={0} y1={y} x2={64} y2={y} stroke="var(--border-subtle)" strokeWidth="1" />)}
            <rect x="16" y="13" width="16" height="13" className="ms-accent-fill" fillOpacity="0.35" />
            <rect x="32" y="26" width="16" height="13" className="ms-accent-fill" fillOpacity="0.55" />
          </g>
          <rect x="164" y="34" width="44" height="16" rx="4" className="ms-badge" />
          <text x="186" y="45" textAnchor="middle" className="ms-mono-xs">32×32</text>
        </svg>
      );

    case "open":
      return (
        <svg viewBox="0 0 240 84" className="pp-msvg" shapeRendering="crispEdges">
          <rect x="12" y="8" width="216" height="68" rx="6" className="ms-surface" />
          {[
            { label: "PXP", color: "#4EA1FF", x: 34, delay: "0s" },
            { label: "PNG", color: "#6BCB77", x: 96, delay: "0.2s" },
            { label: "ASE", color: "#F7B801", x: 158, delay: "0.4s" },
          ].map((file) => (
            <g key={file.label} className="ms-file-glide" style={{ animationDelay: file.delay }} transform={`translate(${file.x}, 20)`}>
              <rect x="0" y="0" width="48" height="44" rx="5" className="ms-card" />
              <rect x="8" y="8" width="32" height="18" rx="2" fill={file.color} fillOpacity="0.24" />
              <rect x="16" y="12" width="16" height="10" fill={file.color} />
              <text x="24" y="38" textAnchor="middle" className="ms-mono-xs">{file.label}</text>
            </g>
          ))}
        </svg>
      );

    case "quick":
      return (
        <svg viewBox="0 0 240 84" className="pp-msvg" shapeRendering="crispEdges">
          <rect x="12" y="8" width="216" height="68" rx="6" className="ms-surface" />
          <g transform="translate(30, 18)">
            {[0, 1, 2].map((i) => (
              <g key={i} transform={`translate(${i * 64}, 0)`}>
                <rect x="0" y="0" width="52" height="48" rx="5" className="ms-card" />
                {i === 0 && <rect x="14" y="12" width="24" height="24" fill="#4EA1FF" fillOpacity="0.35" stroke="#4EA1FF" strokeWidth="1.5" />}
                {i === 1 && <>
                  <rect x="10" y="10" width="14" height="14" fill="#6BCB77" />
                  <rect x="28" y="10" width="14" height="14" fill="#3A86FF" />
                  <rect x="10" y="26" width="14" height="14" fill="#3A86FF" />
                  <rect x="28" y="26" width="14" height="14" fill="#6BCB77" />
                </>}
                {i === 2 && <>
                  <rect x="8" y="14" width="36" height="20" rx="4" fill="#F25372" fillOpacity="0.25" stroke="#F25372" strokeWidth="1.5" />
                  <rect x="16" y="22" width="20" height="4" fill="#F25372" />
                </>}
              </g>
            ))}
            <rect x="-2" y="-2" width="56" height="52" rx="6" className="ms-template-ring" />
          </g>
        </svg>
      );

    case "samples":
      return (
        <svg viewBox="0 0 240 84" className="pp-msvg">
          <rect x="12" y="8" width="216" height="68" rx="6" className="ms-surface" />
          <image x="35" y="8" width="68" height="68" href={fox} style={{ imageRendering: "pixelated" }} />
          <g transform="translate(120 21)">
            <text className="ms-mono" x="1" y="9">48×48 · {en ? "6 frames" : "6 帧"}</text>
            {["#52A298", "#FF6688", "#9281DE", "#E69939"].map((color, i) =>
              <rect key={color} x={i * 21} y="18" width="16" height="16" rx="3" fill={color} />)}
            <rect className="ms-sample-cursor" x="-2" y="16" width="20" height="20" rx="4" />
          </g>
        </svg>
      );

    default:
      return null;
  }
}
