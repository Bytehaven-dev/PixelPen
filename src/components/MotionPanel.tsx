import { useState } from "react";
import { Activity, Ban, Layers, MapPin, Play, Sparkles, Wind, X, Zap } from "lucide-react";
import { ColorChipInput, ScrubNumber, SegmentedControl, ToggleSwitch, VisualSelect } from "./ui/Controls";
import type { VisualSelectOption } from "./ui/Controls";
import { DitherGlyph } from "./ui/PixelGlyphs";
import { MotionReview, type MotionReviewProps } from "./MotionReview";
import type { MotionTarget, MotionTracking } from "../core/motion/motionPath";
import { generateMotionCels, rasterCelPixels } from "../core/motion/raster";
import type { FrameRange } from "../core/motion/raster";
import { generateSecondaryMotion } from "../core/motion/secondaryMotion";
import type { SecondaryEffect, SecondaryMotionOptions, WindWaveOptions } from "../core/motion/secondaryMotion";
import { generateAfterimageLayer, pixelSmear } from "../core/motion/smear";
import type { AfterimageOptions, SmearOptions } from "../core/motion/smear";
import { parseColor, unpackRgba } from "../core/palette/color";
import type { Locale } from "../core/settings";
import { MAX_FRAMES } from "../core/types";
import type { LayerId, PixelDocument, SelectionMask } from "../core/types";
import "./panels.css";

export type MotionPreviewRequest =
  | { kind: "afterimage"; layerId: LayerId; frameIndex: number; options: AfterimageOptions & { layerName?: string } }
  | { kind: "smear"; layerId: LayerId; from: number; to: number; options: Omit<SmearOptions, "destination">; layerName: string }
  | { kind: "secondary"; options: SecondaryMotionOptions };

export type MotionPreview = { doc: PixelDocument; frameIndex: number; request: MotionPreviewRequest };

export type MotionPanelProps = {
  doc: PixelDocument;
  activeFrame?: number;
  selection?: SelectionMask;
  tracking: MotionTracking;
  onTrackingChange: (tracking: MotionTracking) => void;
  /** Present the generated document as a preview before recording an edit. */
  onPreview: (preview: MotionPreview) => void;
  review?: Omit<MotionReviewProps, "original">;
  onClose: () => void;
  locale?: Locale;
};

type Effect = "afterimage" | "smear" | SecondaryEffect["kind"];
type Tint = "original" | "single" | "palette";
type SmearPath = "frames" | "offset" | "rotation";

export function generateMotionPreview(doc: PixelDocument, request: MotionPreviewRequest): MotionPreview {
  switch (request.kind) {
    case "afterimage":
      return { doc: generateAfterimageLayer(doc, request.layerId, request.options), frameIndex: request.frameIndex, request };
    case "smear": {
      const { from, to, options, layerName, layerId } = request;
      const source = rasterCelPixels(doc, layerId, from);
      const destination = options.displacement || options.rotation ? null : rasterCelPixels(doc, layerId, to);
      const preview = source ? generateMotionCels(doc, layerId, { from: to, to }, { layerName, belowSource: true },
        () => pixelSmear(source, doc.width, doc.height, { ...options, destination })) : doc;
      return { doc: preview, frameIndex: to, request };
    }
    case "secondary":
      return { doc: generateSecondaryMotion(doc, request.options), frameIndex: request.options.range.from, request };
  }
}

function NumberField({ label, value, min, max, onChange }: {
  label: string; value: number; min: number; max: number; onChange: (value: number) => void;
}) {
  return <label className="pp-field">{label}
    <ScrubNumber ariaLabel={label} value={value} min={min} max={max} step={1} onChange={onChange} />
  </label>;
}

function FrameField({ label, frame, count, min = 0, onChange }: {
  label: string; frame: number; count: number; min?: number; onChange: (frame: number) => void;
}) {
  const options: VisualSelectOption<string>[] = Array.from({ length: Math.max(0, count - min) }, (_, index) => {
    const number = index + min;
    return { value: String(number), label: `#${number + 1}` };
  });
  return <label className="pp-field">{label}
    <VisualSelect size="md" ariaLabel={label} value={String(frame)} options={options} onChange={(val) => onChange(Number(val))} />
  </label>;
}

function targetValue(target: MotionTarget) {
  return target.kind + ":" + target.id;
}

export function MotionPanel({
  doc, activeFrame = doc.activeFrame, selection, tracking, onTrackingChange, onPreview, review, onClose, locale = "zh-CN",
}: MotionPanelProps) {
  const english = locale === "en-US";
  const [sourceId, setSource] = useState("");
  const [effect, setEffect] = useState<Effect>("afterimage");
  const [error, setError] = useState<string | null>(null);
  const [ghost, setGhost] = useState({ steps: 3, decay: 55, tint: "original" as Tint, color: "#81c6da", loop: false });
  const [path, setPath] = useState<SmearPath>("frames");
  const [smearFrames, setSmearFrames] = useState<Partial<FrameRange>>({});
  const [dither, setDither] = useState<SmearOptions["dither"]>();
  const [offset, setOffset] = useState({ x: Math.min(4, doc.width), y: 0 });
  const [rotation, setRotation] = useState({ degrees: 45, x: Math.floor(doc.width / 2), y: Math.floor(doc.height / 2) });
  const [range, setRange] = useState<Partial<FrameRange>>({});
  const [wind, setWind] = useState<WindWaveOptions>({
    pinEdge: "top", amplitude: Math.min(2, Math.max(doc.width, doc.height)), wavelength: 8, periodFrames: 8,
  });
  const [squash, setSquash] = useState({ amount: 20, periodFrames: 8 });
  const [shake, setShake] = useState({ amplitude: Math.min(2, Math.max(doc.width, doc.height)), length: 4, flashFrames: 1 });
  const [repeatPose, setRepeatPose] = useState(false);
  const [onlySelection, setOnlySelection] = useState(true);
  // Keep the panel mounted across review → Back, retaining even inactive effect settings.
  if (review) return <MotionReview original={doc} {...review} />;
  const title = english ? "Pixel motion" : "像素动力学";
  const closeLabel = english ? "Close motion panel" : "关闭像素动力学";
  const sockets = doc.metadata.sockets.map((socket) => ({ ...socket, kind: "socket" as const }));
  const trackLayers = doc.layers.filter((layer) => layer.kind !== "reference").reverse();
  const targets = new Map<string, MotionTarget>([
    ...sockets.map(({ id }) => ["socket:" + id, { kind: "socket" as const, id }] as const),
    ...trackLayers.map(({ id }) => ["layer:" + id, { kind: "layer" as const, id }] as const),
  ]);
  const target = tracking.visible && tracking.target ? targetValue(tracking.target) : "";
  const rasterLayers = trackLayers.filter((layer) => layer.kind === "raster");
  const source = rasterLayers.find((layer) => layer.id === sourceId)
    ?? rasterLayers.find((layer) => layer.id === doc.layers[doc.activeLayer]?.id) ?? rasterLayers[0];
  const last = Math.max(0, doc.frames.length - 1);
  const active = Math.min(last, Math.max(0, activeFrame));
  const smearFrom = Math.min(last, smearFrames.from ?? Math.max(0, active - 1));
  const smearTo = Math.min(last, smearFrames.to ?? Math.max(1, active));
  const from = Math.min(last, range.from ?? (effect === "hitShake" ? active : 0));
  const to = Math.max(from, Math.min(last, range.to ?? (effect === "hitShake" ? from + shake.length - 1 : last)));
  const isSecondary = effect !== "afterimage" && effect !== "smear";
  const amplitudeMax = Math.max(doc.width, doc.height);
  const names: Record<Effect, string> = english ? {
    afterimage: "Afterimage", smear: "Smear", windWave: "Wind wave", squashStretch: "Squash & stretch", hitShake: "Hit shake",
  } : { afterimage: "像素残影", smear: "像素拉丝", windWave: "微风波浪", squashStretch: "弹性挤压", hitShake: "受击震动" };
  const amplitudeLabel = english ? "Amplitude (px)" : "振幅（像素）";
  const periodLabel = english ? "Cycle (frames)" : "循环周期（帧）";

  function requestPreview(layerId: LayerId): MotionPreviewRequest {
    switch (effect) {
      case "afterimage": {
        const tints = ghost.tint === "single" ? [ghost.color] : ghost.tint === "palette" ? doc.palette.slice(0, ghost.steps) : [];
        return { kind: "afterimage", layerId, frameIndex: ghost.loop ? active : Math.max(1, active), options: {
          steps: ghost.steps, decay: ghost.decay / 100, loop: ghost.loop,
          colors: tints.map((hex) => unpackRgba(parseColor(hex))), layerName: names.afterimage,
        } };
      }
      case "smear":
        return { kind: "smear", layerId, from: smearFrom, to: smearTo, layerName: names.smear, options: {
          dither, displacement: path === "offset" ? offset : undefined,
          rotation: path === "rotation" ? { center: { x: rotation.x, y: rotation.y }, degrees: rotation.degrees } : undefined,
        } };
      default: {
        let parameters: SecondaryEffect;
        switch (effect) {
          case "windWave": parameters = { kind: effect, ...wind }; break;
          case "squashStretch": parameters = { kind: effect, ...squash, amount: squash.amount / 100 }; break;
          case "hitShake": parameters = { kind: effect, ...shake }; break;
        }
        return { kind: "secondary", options: {
          layerId, range: { from, to }, effect: parameters, sourceFrame: repeatPose ? active : undefined,
          selection: onlySelection ? selection : null, output: { layerName: names[effect] },
        } };
      }
    }
  }

  function preview() {
    if (!source) return;
    setError(null);
    try {
      const generated = generateMotionPreview(doc, requestPreview(source.id));
      if (generated.doc === doc) {
        setError(english ? "No visible pixels in the selected frames." : "所选帧没有可生成预览的像素。");
        return;
      }
      onPreview(generated);
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    }
  }

  const canPreview = source && doc.frames.length > 0 &&
    (effect !== "afterimage" || last > 0) && (effect !== "smear" || path !== "frames" || smearFrom !== smearTo);

  return <section className="pp-motion" aria-label={title} onKeyDown={(event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
  }}>
    <header className="pp-panel-head">
      <h2>{title}</h2>
      <button type="button" className="pp-icon" aria-label={closeLabel} data-tip={closeLabel} onClick={onClose}>
        <X aria-hidden="true" />
      </button>
    </header>
    <div className="pp-motion-body">
      <fieldset className="pp-fieldset">
        <legend>{english ? "Motion path" : "轨迹弧线"}</legend>
        <div className="pp-motion-fields">
          <label className="pp-field">{english ? "Tracking target" : "追踪目标"}
            <VisualSelect
              size="md"
              ariaLabel={english ? "Tracking target" : "追踪目标"}
              value={targets.has(target) ? target : ""}
              options={[
                { value: "", label: english ? "Off" : "关闭", icon: <Ban size={13} /> },
                ...sockets.map((socket): VisualSelectOption<string> => ({
                  value: targetValue(socket),
                  label: socket.name,
                  group: english ? "Sockets" : "挂点 Socket",
                  icon: <MapPin size={13} />,
                })),
                ...trackLayers.map((layer): VisualSelectOption<string> => ({
                  value: "layer:" + layer.id,
                  label: layer.name,
                  group: english ? "Layer centroid" : "图层质心",
                  icon: <Layers size={13} />,
                })),
              ]}
              onChange={(val) => {
                const chosen = targets.get(val);
                onTrackingChange({ ...tracking, visible: !!chosen, target: chosen ?? tracking.target });
              }}
            />
          </label>
          {targets.has(target) && <NumberField label={english ? "Frame radius" : "前后帧数"} value={tracking.radius} min={3} max={16}
            onChange={(radius) => onTrackingChange({ ...tracking, radius })} />}
        </div>
      </fieldset>
      <fieldset className="pp-fieldset">
        <legend>{english ? "Generate motion" : "生成动作效果"}</legend>
        <div className="pp-motion-fields">
          <label className="pp-field">{english ? "Effect" : "效果"}
            <VisualSelect
              size="md"
              ariaLabel={english ? "Effect" : "效果"}
              value={effect}
              options={[
                { value: "afterimage", label: names.afterimage, icon: <Sparkles size={13} /> },
                { value: "smear", label: names.smear, icon: <Wind size={13} /> },
                { value: "windWave", label: names.windWave, group: english ? "Secondary motion" : "二次物理运动", icon: <Wind size={13} /> },
                { value: "squashStretch", label: names.squashStretch, group: english ? "Secondary motion" : "二次物理运动", icon: <Activity size={13} /> },
                { value: "hitShake", label: names.hitShake, group: english ? "Secondary motion" : "二次物理运动", icon: <Zap size={13} /> },
              ]}
              onChange={(next) => { setEffect(next); setError(null); }}
            />
          </label>
          <label className="pp-field">{english ? "Source layer" : "源图层"}
            <VisualSelect
              size="md"
              ariaLabel={english ? "Source layer" : "源图层"}
              value={source?.id ?? ""}
              disabled={!source}
              options={
                source
                  ? rasterLayers.map((layer): VisualSelectOption<string> => ({ value: layer.id, label: layer.name, icon: <Layers size={13} /> }))
                  : [{ value: "", label: english ? "No raster layer" : "无栅格图层", icon: <Ban size={13} /> }]
              }
              onChange={(val) => setSource(val)}
            />
          </label>
          {effect === "afterimage" && <>
            <NumberField label={english ? "Prior frames" : "残影步数"} value={ghost.steps} min={1} max={4}
              onChange={(steps) => setGhost({ ...ghost, steps })} />
            <NumberField label={english ? "Opacity decay (%)" : "透明衰减（%）"} value={ghost.decay} min={0} max={100}
              onChange={(decay) => setGhost({ ...ghost, decay })} />
            <label className="pp-field" style={{ gridColumn: "1 / -1" }}>{english ? "Tint" : "着色"}
              <SegmentedControl
                fullWidth
                size="sm"
                ariaLabel={english ? "Tint" : "着色"}
                value={ghost.tint}
                options={[
                  { value: "original", label: english ? "Source" : "原色" },
                  { value: "single", label: english ? "Single" : "单色" },
                  { value: "palette", label: english ? "Palette" : "色板渐变", disabled: !doc.palette.length },
                ]}
                onChange={(tint) => setGhost({ ...ghost, tint })}
              />
            </label>
            {ghost.tint === "single" && <div style={{ gridColumn: "1 / -1" }}>
              <ColorChipInput
                label={english ? "Tint color" : "着色颜色"}
                value={ghost.color}
                onChange={(color) => setGhost({ ...ghost, color })}
              />
            </div>}
            <div style={{ gridColumn: "1 / -1" }}>
              <ToggleSwitch
                checked={ghost.loop}
                label={english ? "Wrap at first frame" : "首帧循环回溯"}
                onChange={(loop) => setGhost({ ...ghost, loop })}
              />
            </div>
          </>}
          {effect === "smear" && <>
            <label className="pp-field" style={{ gridColumn: "1 / -1" }}>{english ? "Sweep" : "扫掠方式"}
              <SegmentedControl
                fullWidth
                size="sm"
                ariaLabel={english ? "Sweep" : "扫掠方式"}
                value={path}
                options={[
                  { value: "frames", label: english ? "Frames" : "起止帧" },
                  { value: "offset", label: english ? "Offset" : "指定位移" },
                  { value: "rotation", label: english ? "Rotation" : "旋转扫掠" },
                ]}
                onChange={setPath}
              />
            </label>
            <label className="pp-field" style={{ gridColumn: "1 / -1" }}>{english ? "Dither edge" : "抖动收边"}
              <VisualSelect
                size="md"
                ariaLabel={english ? "Dither edge" : "抖动收边"}
                value={dither ?? ""}
                options={[
                  { value: "", label: english ? "None" : "无", icon: <Ban size={13} /> },
                  { value: "bayer2", label: "Bayer 2×2", icon: <DitherGlyph kind="bayer2" /> },
                  { value: "bayer4", label: "Bayer 4×4", icon: <DitherGlyph kind="bayer4" /> },
                ]}
                onChange={(val) => setDither((val || undefined) as SmearOptions["dither"])}
              />
            </label>
            <FrameField label={english ? "Start frame" : "起始帧"} frame={smearFrom} count={doc.frames.length}
              onChange={(frame) => setSmearFrames({ ...smearFrames, from: frame })} />
            <FrameField label={english ? "Destination frame" : "目标帧"} frame={smearTo} count={doc.frames.length}
              onChange={(frame) => setSmearFrames({ ...smearFrames, to: frame })} />
            {path === "offset" && <>
              <NumberField label="Δ X (px)" value={offset.x} min={-doc.width} max={doc.width} onChange={(x) => setOffset({ ...offset, x })} />
              <NumberField label="Δ Y (px)" value={offset.y} min={-doc.height} max={doc.height} onChange={(y) => setOffset({ ...offset, y })} />
            </>}
            {path === "rotation" && <>
              <NumberField label={english ? "Center X (px)" : "旋转中心 X"} value={rotation.x} min={0} max={doc.width}
                onChange={(x) => setRotation({ ...rotation, x })} />
              <NumberField label={english ? "Center Y (px)" : "旋转中心 Y"} value={rotation.y} min={0} max={doc.height}
                onChange={(y) => setRotation({ ...rotation, y })} />
              <NumberField label={english ? "Angle (°)" : "旋转角度（°）"} value={rotation.degrees} min={-360} max={360}
                onChange={(degrees) => setRotation({ ...rotation, degrees })} />
            </>}
          </>}
          {isSecondary && <>
            <FrameField label={english ? "First frame" : "起始帧"} frame={from} count={doc.frames.length}
              onChange={(frame) => setRange({ ...range, from: frame })} />
            <FrameField label={english ? "Last frame" : "结束帧"} frame={to} count={doc.frames.length} min={from}
              onChange={(frame) => setRange({ ...range, to: frame })} />
            <div style={{ gridColumn: "1 / -1", display: "flex", flexWrap: "wrap", gap: "6px 12px" }}>
              <ToggleSwitch
                checked={repeatPose}
                label={english ? "Repeat current pose" : "使用当前帧姿势"}
                onChange={setRepeatPose}
              />
              {selection && <ToggleSwitch
                checked={onlySelection}
                label={english ? "Selection only" : "仅限选区"}
                onChange={setOnlySelection}
              />}
            </div>
          </>}
          {effect === "windWave" && <>
            <label className="pp-field" style={{ gridColumn: "1 / -1" }}>{english ? "Pinned edge" : "锚定边"}
              <SegmentedControl
                fullWidth
                size="sm"
                ariaLabel={english ? "Pinned edge" : "锚定边"}
                value={wind.pinEdge}
                options={[
                  { value: "top", label: english ? "Top" : "上侧" },
                  { value: "bottom", label: english ? "Bottom" : "下侧" },
                  { value: "left", label: english ? "Left" : "左侧" },
                  { value: "right", label: english ? "Right" : "右侧" },
                ]}
                onChange={(pinEdge) => setWind({ ...wind, pinEdge })}
              />
            </label>
            <NumberField label={amplitudeLabel} value={wind.amplitude} min={0} max={amplitudeMax}
              onChange={(amplitude) => setWind({ ...wind, amplitude })} />
            <NumberField label={english ? "Wavelength (px)" : "波长（像素）"} value={wind.wavelength} min={1} max={Math.max(8, amplitudeMax)}
              onChange={(wavelength) => setWind({ ...wind, wavelength })} />
            <NumberField label={periodLabel} value={wind.periodFrames} min={1} max={MAX_FRAMES}
              onChange={(periodFrames) => setWind({ ...wind, periodFrames })} />
          </>}
          {effect === "squashStretch" && <>
            <NumberField label={english ? "Strength (%)" : "挤压幅度（%）"} value={squash.amount} min={0} max={50}
              onChange={(amount) => setSquash({ ...squash, amount })} />
            <NumberField label={periodLabel} value={squash.periodFrames} min={1} max={MAX_FRAMES}
              onChange={(periodFrames) => setSquash({ ...squash, periodFrames })} />
          </>}
          {effect === "hitShake" && <>
            <NumberField label={amplitudeLabel} value={shake.amplitude} min={0} max={amplitudeMax}
              onChange={(amplitude) => setShake({ ...shake, amplitude })} />
            <NumberField label={english ? "Shake frames" : "震动帧数"} value={shake.length} min={3} max={6}
              onChange={(length) => setShake({ ...shake, length, flashFrames: Math.min(shake.flashFrames, length) })} />
            <NumberField label={english ? "White flash frames" : "闪白帧数"} value={shake.flashFrames} min={0} max={shake.length}
              onChange={(flashFrames) => setShake({ ...shake, flashFrames })} />
          </>}
        </div>
      </fieldset>
    </div>
    {error && <p className="pp-motion-error pp-error" role="alert">{error}</p>}
    <div className="pp-motion-footer">
      <button type="button" autoFocus className="primary" disabled={!canPreview} onClick={preview}>
        <Play size={13} aria-hidden="true" />{english ? "Generate preview" : "生成预览"}
      </button>
    </div>
  </section>;
}

export default MotionPanel;
