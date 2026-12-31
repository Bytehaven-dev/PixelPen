import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Pin, X } from "lucide-react";
import { IconButton, label } from "../ui";
import { CollapsibleSection, FillSlider, SegmentedControl } from "./ui/Controls";
import { bindAnchoredPanel, usePopupPresence } from "./ui/anchoredPanel";
import { tryBlendRamp } from "../core/palette/harmony";
import { tryParseColor } from "../core/palette/color";
import { projectError } from "../core/projectErrors";
import { generateHueShiftRamp, HUE_SHIFT_PRESETS } from "../core/palette/hueShift";
import type { RampAnchor } from "./useRampAnchor";

type Props = {
  trigger: HTMLButtonElement | null;
  dismiss: () => void;
  anchor: RampAnchor;
  secondary: boolean;
  fg: string;
  bg: string;
  choose: (color: string, secondary: boolean) => void;
  addRamp: (colors: string[]) => void;
  setShadingRamp?: (ramp: string) => void;
  setGradientRamp: (ramp: string) => void;
};

export function ColorRamp(props: Props) {
  const { trigger, dismiss, secondary, fg, bg } = props;
  const { ref: panel, displayed, closing } = usePopupPresence(trigger);
  const expandedHeight = useRef(0);
  const end = secondary ? fg : bg;
  const [rampPreset, setRampPreset] = useState(HUE_SHIFT_PRESETS[0]);
  const [rampSteps, setRampSteps] = useState(5);
  const [mode, setMode] = useState<"shift" | "collapsing" | "blend">("shift");
  const blend = mode !== "shift";
  const [rampShift, setRampShift] = useState(Math.abs(rampPreset.options.shadowShiftDeg));
  const [rampContrast, setRampContrast] = useState(Math.round(rampPreset.options.contrast * 100));
  const ramp = useMemo(() => {
    if (blend) return tryBlendRamp(props.anchor.base, end, rampSteps);
    if (tryParseColor(props.anchor.base) === undefined) {
      return { ok: false as const, error: projectError("INVALID_INPUT", "请选择有效的基色。", "Select a valid base color.") };
    }
    // The slider sets the shadow magnitude. Preserve the preset's signed highlight ratio.
    const { shadowShiftDeg, highlightShiftDeg } = rampPreset.options;
    const scale = shadowShiftDeg ? rampShift / Math.abs(shadowShiftDeg) : 1;
    return { ok: true as const, value: generateHueShiftRamp(props.anchor.base, {
      ...rampPreset.options,
      steps: rampSteps,
      shadowShiftDeg: shadowShiftDeg * scale,
      highlightShiftDeg: highlightShiftDeg * scale,
      contrast: rampContrast / 100,
    }) };
  }, [blend, props.anchor.base, end, rampSteps, rampShift, rampContrast, rampPreset]);
  useLayoutEffect(() => {
    const node = panel.current;
    if (!trigger || !node) return;
    const sidebar = trigger.closest(".inspector") ?? trigger;
    const rect = trigger.getBoundingClientRect();
    node.style.left = Math.max(8, sidebar.getBoundingClientRect().left - node.offsetWidth - 8) + "px";
    // Reserve room for Shift even when reopening in Blend. Keep the mode buttons stationary.
    expandedHeight.current = Math.max(expandedHeight.current, node.offsetHeight);
    const top = Math.max(8, Math.min(rect.top - 96, window.innerHeight - expandedHeight.current - 8));
    node.style.top = top + "px";
    node.style.maxHeight = window.innerHeight - top - 8 + "px";
  }, [trigger]);
  useLayoutEffect(() => {
    if (mode !== "collapsing") return;
    // Apply blend colors immediately. Keep the inert controls only until the rows close.
    const slides = panel.current?.getAnimations({ subtree: true })
      .filter(a => "transitionProperty" in a && a.transitionProperty === "grid-template-rows");
    if (!slides?.length) { setMode("blend"); return; }
    let cancelled = false;
    void Promise.allSettled(slides.map(a => a.finished)).then(() => {
      if (!cancelled) setMode("blend");
    });
    return () => { cancelled = true; };
  }, [trigger, mode]);
  useLayoutEffect(() => {
    const node = panel.current;
    if (!trigger || !node) return;
    return bindAnchoredPanel(node, trigger, dismiss);
  }, [trigger, dismiss]);
  if (!displayed) return null;
  const title = label("色阶工具", "Color ramps");
  return createPortal(<div ref={panel} inert={closing} role="dialog" aria-label={title} tabIndex={-1} data-shortcuts-local
    className="pp-hue-ramp">
    <div className="pp-ramp-heading">
      <strong>{title}</strong><span className="spacer" />
      <span className="mono">{secondary ? label("背景基色", "BG base") : label("前景基色", "FG base")} · {props.anchor.base}</span>
      <IconButton icon={X} title={label("关闭", "Close")} click={dismiss} />
    </div>
    <div className="pp-ramp-mode">
      <SegmentedControl size="sm" fullWidth ariaLabel={label("色阶生成方式", "Ramp mode")} value={blend ? "blend" : "shift"}
        options={[{ value: "shift", label: label("冷暖", "Shift") }, { value: "blend", label: secondary ? label("背景 → 前景", "BG → FG") : label("前景 → 背景", "FG → BG") }]}
        onChange={(value) => { props.anchor.follow(); setMode(value === "blend" ? "collapsing" : "shift"); }} />
      <IconButton icon={Pin} title={props.anchor.pinned ? label("解锁基色", "Unpin base") : label("锁定基色", "Pin base")}
        active={props.anchor.pinned} click={props.anchor.toggle} />
    </div>
    <CollapsibleSection open={!blend}>
      {mode !== "blend" && <div className="pp-hue-ramp-presets">
        {HUE_SHIFT_PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            className="pp-chip-btn" aria-pressed={rampPreset.id === p.id}
            onClick={() => {
              setRampPreset(p);
              setRampShift(Math.abs(p.options.shadowShiftDeg));
              setRampContrast(Math.round(p.options.contrast * 100));
            }}
          >
            {label(p.labelZh, p.labelEn)}
          </button>
        ))}
      </div>}
    </CollapsibleSection>
    {!ramp.ok ? <small role="alert">{ramp.error.message}</small> :
    <div className="pp-hue-ramp-strip checker checker-slate" role="group" aria-label={label("生成的色阶", "Generated ramp")}>
      {ramp.value.map((hex, i) => (
        <button
          key={i}
          type="button"
          aria-pressed={hex === (secondary ? bg : fg)}
          className="pp-hue-ramp-cell"
          style={{ backgroundColor: hex }}
          title={hex}
          aria-label={hex}
          onClick={(event) => {
            if (!event.shiftKey || secondary) props.anchor.select(hex);
            props.choose(hex, secondary || event.shiftKey);
          }}
        />
      ))}
    </div>}
    <div className="pp-hue-ramp-controls">
      <SegmentedControl
        size="sm"
        fullWidth ariaLabel={label("色阶数量", "Ramp steps")}
        value={String(rampSteps)}
        options={[
          { value: "3", label: "3" },
          { value: "5", label: "5" },
          { value: "7", label: "7" },
          { value: "9", label: "9" },
        ]}
        onChange={(v) => setRampSteps(Number(v))}
      />
      <CollapsibleSection open={!blend}>
        {mode !== "blend" && <div className="pp-hue-ramp-sliders">
          <FillSlider
            label={label("色相偏移", "Hue shift")}
            value={rampShift}
            min={0}
            max={65}
            displayValue={`${rampShift}°`}
            onChange={setRampShift}
          />
          <FillSlider
            label={label("反差", "Contrast")}
            value={rampContrast}
            min={15}
            max={45}
            displayValue={`${rampContrast}%`}
            onChange={setRampContrast}
          />
        </div>}
      </CollapsibleSection>
    </div>
    {ramp.ok && <div className="pp-hue-ramp-actions">
      <button type="button" className="pp-panel-btn" onClick={() => props.addRamp(ramp.value)}>
        {label("加入色板", "Add colors")}
      </button>
      {props.setShadingRamp && (
        <button type="button" className="pp-panel-btn" onClick={() => { props.setShadingRamp!(ramp.value.join(",")); dismiss(); }}>
          {label("明暗笔", "Shade")}
        </button>
      )}
      <button type="button" className="pp-panel-btn" onClick={() => { props.setGradientRamp(ramp.value.join(",")); dismiss(); }}>
        {label("渐变", "Gradient")}
      </button>
    </div>}
  </div>, document.body);
}
