
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, EyeOff, Film, Layers, Settings2 } from "lucide-react";
import { t } from "../../core/i18n";
import type { AnimationDirection, Frame, Layer, PixelDocument } from "../../core/types";
import { ONION_PRESETS } from "../../core/timeline/onion";
import type { OnionSettings, OnionView } from "../../core/timeline/onion";
import { planLayerTween, type PositionPlan, type TagDraft, type TweenEasing } from "../../core/timeline/ops";
import { usePositionReview } from "../PositionReview";
import { MAX_DEFAULT_FPS, MIN_FRAME_MS, normalizeDurationMs } from "../../core/timeline/playback";
import { Dialog, Popup, label as uiLabel } from "../../ui";
import { useToolbarPages } from "../ui/useToolbarPages";
import { ColorChipInput, FillSlider, ScrubNumber, SegmentedControl, ToggleSwitch } from "../ui/Controls";

export function TimelineIcon({ title, hint, action, children, disabled, pressed, audioToggle }: {
  title: string; hint?: string; action(): void; children: ReactNode; disabled?: boolean; pressed?: boolean; audioToggle?: boolean;
}) {
  return <button type="button" className="icon-button" data-tip={hint ?? title} aria-label={title} aria-description={hint}
    data-audio-toggle={audioToggle ? "true" : undefined}
    onClick={action} disabled={disabled} aria-pressed={pressed}>{children}</button>;
}

/** Page only the middle tools. Transport and selection controls keep their own columns. */
export function TimelineTools({ children, batch = false }: { children: ReactNode; batch?: boolean }) {
  const { row, edges, page } = useToolbarPages();
  const back = batch ? uiLabel("上一组批量操作", "Previous batch actions") : uiLabel("上一组时间轴工具", "Previous timeline tools");
  const next = batch ? uiLabel("下一组批量操作", "More batch actions") : uiLabel("下一组时间轴工具", "More timeline tools");
  return <div className="pp-timeline-pages">
    {edges.overflow && <TimelineIcon title={back} disabled={edges.start} action={() => page(-1)}><ChevronLeft /></TimelineIcon>}
    <div ref={row} className={"pp-timeline-tools-inner " + (batch ? "pp-timeline-batch-actions" : "pp-timeline-tools")}>
      {children}
    </div>
    {edges.overflow && <TimelineIcon title={next} disabled={edges.end} action={() => page(1)}><ChevronRight /></TimelineIcon>}
  </div>;
}

export function InlineNumber({ value, label, suffix, min, max, onCommit }: {
  value: number; label: string; suffix: string; min: number; max: number; onCommit(value: number): void;
}) {
  const [editing, setEditing] = useState(false);
  const cancelled = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    if (editing || !restoreFocus.current) return;
    restoreFocus.current = false;
    if (document.activeElement === document.body) trigger.current?.focus({ preventScroll: true });
  }, [editing]);
  if (!editing) return <button ref={trigger} type="button" className="pp-timeline-number mono" data-tip={label} aria-label={label}
    aria-description={suffix ? `${value} ${suffix}` : undefined}
    onClick={() => { cancelled.current = false; setEditing(true); }}>{value} {suffix}</button>;

  return <input className="pp-timeline-number mono" type="number" min={min} max={max} aria-label={label}
    autoFocus onFocus={(event) => event.currentTarget.select()} defaultValue={value}
    onBlur={(event) => {
      const number = event.currentTarget.valueAsNumber;
      setEditing(false);
      if (!cancelled.current && Number.isFinite(number)) onCommit(Math.max(min, Math.min(max, Math.round(number))));
    }}
    onKeyDown={(event) => {
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || (event.key !== "Enter" && event.key !== "Escape")) return;
      event.stopPropagation();
      event.preventDefault();
      // Tab and pointer blur keep the browser's chosen destination.
      restoreFocus.current = true;
      cancelled.current = event.key === "Escape";
      event.currentTarget.blur();
    }} />;
}

export type MenuItem = { label: string; run(): void; disabled?: boolean };
export type Menu = { x: number; y: number; items: MenuItem[] };
export function ContextMenu({ menu, dismiss }: { menu: Menu | null; dismiss(): void }) {
  const popup = useMemo(() => menu && ({
    x: menu.x, y: menu.y,
    items: menu.items.map(({ label, run, disabled }) => ({ text: label, action: run, disabled })),
  }), [menu]);
  useEffect(() => {
    if (!menu) return;
    window.addEventListener("blur", dismiss);
    return () => window.removeEventListener("blur", dismiss);
  }, [menu, dismiss]);
  return createPortal(<Popup menu={popup} close={dismiss} ariaLabel={uiLabel("时间轴操作", "Timeline actions")} />, document.body);
}

function TimelineDialog({ title, submit, close, children, disabled }: {
  title: string; submit(event: FormEvent<HTMLFormElement>): void; close(): void; children: ReactNode; disabled?: boolean;
}) {
  return createPortal(<Dialog title={title} icon={Film} close={close} className="pp-timeline-dialog">
    <form className="dialog-form" onSubmit={submit} onKeyDown={event => event.stopPropagation()}>
      {children}
      <div className="dialog-footer">
        <button type="button" className="secondary" onClick={close}>{t("common.cancel")}</button>
        <button type="submit" className="primary" disabled={disabled}>{t("common.confirm")}</button>
      </div>
    </form>
  </Dialog>, document.body);
}

export function MarkerForm({ index, initial, apply, close }: {
  index: number; initial?: string; apply(note?: string): void; close(): void;
}) {
  const [note, setNote] = useState(initial ?? "");
  return <TimelineDialog title={uiLabel(`第 ${index + 1} 帧标记`, `Marker on frame ${index + 1}`)}
    close={close} submit={event => { event.preventDefault(); apply(note); }}>
    <label>{uiLabel("备注", "Note")}
      <input data-initial-focus maxLength={160} placeholder={uiLabel("留空仅添加标记", "Leave blank for a flag only")}
        value={note} onChange={event => setNote(event.target.value)} />
    </label>
    {initial !== undefined && <button type="button" className="secondary" onClick={() => apply(undefined)}>
      {uiLabel("移除标记", "Remove marker")}</button>}
  </TimelineDialog>;
}

export const TAG_COLOR = "#30d158";

export function TagForm({ tag, selected, frameCount, apply, close }: {
  tag: TagDraft; selected?: readonly number[]; frameCount: number; apply(tag: TagDraft): void; close(): void;
}) {
  const [name, setName] = useState(tag.name);
  const [from, setFrom] = useState(tag.from + 1);
  const [to, setTo] = useState(tag.to + 1);
  const [direction, setDirection] = useState<AnimationDirection>(tag.direction);
  const [color, setColor] = useState(/^#[a-f\d]{6}$/i.test(tag.color) ? tag.color : TAG_COLOR);
  const [colorChanged, setColorChanged] = useState(false);
  const [loop, setLoop] = useState(tag.loop);
  const [error, setError] = useState("");
  const extra = useMemo(() => {
    if (!selected || from > to) return [];
    const picked = new Set(selected);
    const missing: number[] = [];
    for (let n = from; n <= to; n++) if (!picked.has(n - 1)) missing.push(n);
    return missing;
  }, [selected, from, to]);
  const added = extra.slice(0, 6).join(uiLabel("、", ", ")) + (extra.length > 6 ? "…" : "");
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || from > to) {
      setError(!trimmed ? uiLabel("请输入 Tag 名称。", "Enter a tag name.") : uiLabel("起始帧不能晚于结束帧。", "Start frame cannot be after end frame."));
      return;
    }
    apply({
      ...tag, name: trimmed, from: from - 1, to: to - 1, direction,
      loop, color: colorChanged ? color : tag.color,
    });
  }
  return <TimelineDialog title={tag.id ? uiLabel("编辑动画 Tag", "Edit animation tag") : uiLabel("新建动画 Tag", "New animation tag")} submit={submit} close={close}>
    <label>{uiLabel("名称", "Name")}<input name="name" required value={name} data-initial-focus onChange={(event) => setName(event.currentTarget.value)} /></label>
    <div className="pp-timeline-field-row">
      <ScrubNumber label={uiLabel("起始帧", "Start frame")} ariaLabel={uiLabel("起始帧", "Start frame")} value={from} min={1} max={frameCount} onChange={setFrom} />
      <ScrubNumber label={uiLabel("结束帧", "End frame")} ariaLabel={uiLabel("结束帧", "End frame")} value={to} min={1} max={frameCount} onChange={setTo} />
    </div>
    {selected && extra.length > 0 && <p className="pp-timeline-range-note" role="status">
      {uiLabel(
        `Tag 范围为第 ${from}–${to} 帧，含 ${extra.length} 个未选帧（${added}）。`,
        `Frames ${from}–${to} include ${extra.length} unselected frame${extra.length === 1 ? "" : "s"} (${added}).`,
      )}
    </p>}
    <div style={{ display: "grid", gap: 4 }}>
      <span className="pp-section-caption">{uiLabel("方向", "Direction")}</span>
      <SegmentedControl
        fullWidth
        size="sm"
        ariaLabel={uiLabel("方向", "Direction")}
        value={direction}
        options={[
          { value: "forward", label: uiLabel("正放", "Forward") },
          { value: "reverse", label: uiLabel("倒放", "Reverse") },
          { value: "pingpong", label: uiLabel("往返", "Ping-pong") },
        ]}
        onChange={setDirection}
      />
    </div>
    <ColorChipInput
      label={uiLabel("颜色", "Color")}
      value={color}
      onChange={(next) => { setColor(next); setColorChanged(true); }}
    />
    <ToggleSwitch checked={loop} label={uiLabel("循环播放", "Loop")} onChange={setLoop} />
    {error && <p role="alert">{error}</p>}
  </TimelineDialog>;
}

export function FpsForm({ fps, frames, selected, apply, close }: {
  fps: number; frames: readonly Pick<Frame, "durationMs">[]; selected: readonly number[];
  apply(fps: number, indices?: readonly number[]): void; close(): void;
}) {
  const [value, setValue] = useState(String(fps));
  const [scope, setScope] = useState<"new" | "selected" | "all">("new");
  const rate = Number(value);
  const valid = Number.isInteger(rate) && rate >= 1 && rate <= MAX_DEFAULT_FPS;
  const ms = normalizeDurationMs(1000 / rate);
  const indices = scope === "new" ? undefined : scope === "selected" ? selected : frames.map((_, i) => i);
  const changed = indices?.filter(i => frames[i]?.durationMs !== ms).length ?? 0;
  const title = uiLabel("默认 FPS", "Default FPS");
  return <TimelineDialog title={title} close={close} disabled={!valid} submit={(event) => {
    event.preventDefault();
    if (valid) apply(rate, indices);
  }}>
    <input data-initial-focus type="number" required min={1} max={MAX_DEFAULT_FPS} step={1}
      value={value} aria-label={title} aria-invalid={!valid} onChange={event => setValue(event.currentTarget.value)} />
    <SegmentedControl fullWidth ariaLabel={uiLabel("应用范围", "Apply to")} value={scope}
      options={[
        { value: "new", label: uiLabel("仅新帧", "New only") },
        { value: "selected", label: selected.length === 1 ? uiLabel("当前帧", "Current") : uiLabel("所选帧", "Selected") },
        { value: "all", label: uiLabel("全部帧", "All frames") },
      ]} onChange={setScope} />
    {valid ? <p role="status" className="pp-timeline-range-note">
      {uiLabel(`新帧默认 ${ms} ms。`, `New frames last ${ms} ms. `)}
      {indices ? uiLabel(`范围内 ${indices.length} 帧中有 ${changed} 帧将同步。`,
        `${changed} of ${indices.length} existing frame${indices.length === 1 ? "" : "s"} will be updated.`)
        : uiLabel("保留现有帧时长。", "Existing durations stay unchanged.")}
    </p> : <p role="alert" className="pp-timeline-range-note">
      {uiLabel(`请输入 1–${MAX_DEFAULT_FPS} 的整数（每帧至少 ${MIN_FRAME_MS} ms）。`,
        `Enter a whole number from 1 to ${MAX_DEFAULT_FPS} (minimum ${MIN_FRAME_MS} ms per frame).`)}
    </p>}
  </TimelineDialog>;
}

export function DurationForm({ durationMs, count, apply, close }: {
  durationMs: number; count: number; apply(durationMs: number): void; close(): void;
}) {
  const [value, setValue] = useState(durationMs);
  return <TimelineDialog title={uiLabel("修改 " + count + " 帧时长", `Edit duration (${count} frame${count === 1 ? "" : "s"})`)} close={close} submit={(event) => {
    event.preventDefault();
    apply(value);
  }}>
    <ScrubNumber label={uiLabel("时长", "Duration")} ariaLabel={uiLabel("时长（毫秒）", "Duration (ms)")} unit="ms" value={value} min={MIN_FRAME_MS} max={10000} onChange={setValue} />
  </TimelineDialog>;
}

export function TweenForm({ doc, layer, fromFrame, toFrame, apply, close }: {
  doc: PixelDocument;
  layer: Layer;
  fromFrame: number;
  toFrame: number;
  apply(plan: PositionPlan): void;
  close(): void;
}) {
  const [dx, setDx] = useState(8);
  const [dy, setDy] = useState(0);
  const [ease, setEase] = useState<TweenEasing>("linear");
  const plan = useMemo(() => planLayerTween(doc, layer.id, fromFrame, toFrame, dx, dy, ease),
    [doc, layer.id, fromFrame, toFrame, dx, dy, ease]);
  const { ready, notice } = usePositionReview(plan);
  const valid = ready && !!plan.moves.length;
  const targets = fromFrame + 1 === toFrame ? String(toFrame + 1) : `${fromFrame + 2}–${toFrame + 1}`;
  return <TimelineDialog title={uiLabel("整数像素位移补间", "Integer position tween")} close={close} disabled={!valid} submit={(event) => {
    event.preventDefault();
    if (valid) apply(plan);
  }}>
    <p className="pp-timeline-tween-hint">
      {uiLabel(
        `「${layer.name}」· 从第 ${fromFrame + 1} 帧写入第 ${targets} 帧`,
        `“${layer.name}” · Write frame ${fromFrame + 1} to ${toFrame === fromFrame + 1 ? "frame" : "frames"} ${targets}`,
      )}
    </p>
    <div className="pp-timeline-field-row">
      <ScrubNumber label={uiLabel("总位移 X", "Delta X")} ariaLabel={uiLabel("总位移 X", "Delta X")} unit="px" value={dx} min={-512} max={512} onChange={setDx} />
      <ScrubNumber label={uiLabel("总位移 Y", "Delta Y")} ariaLabel={uiLabel("总位移 Y", "Delta Y")} unit="px" value={dy} min={-512} max={512} onChange={setDy} />
    </div>
    <div style={{ display: "grid", gap: 4 }}>
      <span className="pp-section-caption">{uiLabel("缓动曲线", "Easing")}</span>
      <SegmentedControl
        fullWidth
        size="sm"
        ariaLabel={uiLabel("缓动曲线", "Easing")}
        value={ease}
        options={[
          { value: "linear", label: uiLabel("匀速", "Linear") },
          { value: "easeInOut", label: uiLabel("缓入缓出", "Ease In-Out") },
        ]}
        onChange={setEase}
      />
    </div>
    {!plan.moves.length && !plan.overBudget && <p className="field-error" role="alert">{uiLabel(
      "没有变化。请调整位移，或检查图层是否可见、未锁定且起始帧有像素。",
      "No changes. Adjust the offset or choose a visible, unlocked layer with pixels in the start frame.")}</p>}
    {notice}
  </TimelineDialog>;
}

export function OnionControls({ enabled, playing, settings, change, layers, activeLayerId, holdKey, frameIndex, range }: {
  layers: readonly Layer[]; activeLayerId: string; holdKey: string; playing: boolean;
  frameIndex: number; range?: OnionView["range"];
  enabled: boolean; settings: OnionSettings; change(enabled: boolean, settings: OnionSettings): void;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    function outside(event: PointerEvent) {
      const element = details.current;
      if (element?.open && !element.contains(event.target as Node)) element.open = false;
    }
    const anchor = details.current!;
    const fit = () => {
      if (!anchor.open) return;
      const rect = anchor.getBoundingClientRect();
      const above = rect.top - 16, below = window.innerHeight - rect.bottom - 16;
      anchor.dataset.below = String(below > above);
      anchor.style.setProperty("--ghost-room", Math.max(100, above, below) + "px");
      const left = Math.min(window.innerWidth - 332, rect.left);
      anchor.style.setProperty("--ghost-left", Math.max(8, left) + "px");
      anchor.style.setProperty("--ghost-edge", (below > above ? rect.bottom : window.innerHeight - rect.top) + 6 + "px");
    };
    const observer = new ResizeObserver(fit);
    observer.observe(anchor.closest(".pp-timeline")!);
    const header = anchor.closest(".pp-timeline-tools")!;
    observer.observe(header);
    header.addEventListener("scroll", fit);
    anchor.addEventListener("toggle", fit);
    window.addEventListener("resize", fit);
    document.addEventListener("pointerdown", outside, true);
    return () => {
      observer.disconnect();
      header.removeEventListener("scroll", fit);
      anchor.removeEventListener("toggle", fit);
      window.removeEventListener("resize", fit);
      document.removeEventListener("pointerdown", outside, true);
    };
  }, []);
  const update = (patch: Partial<OnionSettings>) => change(true, { ...settings, ...patch });
  const choices = layers.filter(layer => layer.kind === "raster");
  const checked = settings.layerIds ?? [];
  const hidden = enabled && playing;
  const wrapScope = range ? uiLabel(`第 ${range.from + 1}–${range.to + 1} 帧`, `Frames ${range.from + 1}–${range.to + 1}`)
    : uiLabel("全部帧", "All frames");
  const outsideRange = range && (frameIndex < range.from || frameIndex > range.to);
  const hint = hidden ? uiLabel("洋葱皮在播放时暂隐，暂停后恢复", "Onion skin is hidden during playback and returns on pause") : undefined;
  return <div className="pp-timeline-onion" onBlur={event => {
    if (details.current?.open && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) {
      details.current.open = false;
    }
  }} onKeyDown={event => {
    // Shift+Tab from the summary can leave focus on the adjacent onion toggle.
    if (event.key !== "Escape" || event.defaultPrevented || !details.current?.open) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    details.current.open = false;
    details.current.querySelector("summary")?.focus({ preventScroll: true });
  }}>
    <TimelineIcon title={uiLabel("洋葱皮", "Onion skin")} hint={hint} pressed={enabled} action={() => change(!enabled, settings)}>
      {hidden ? <EyeOff /> : <Layers />}
    </TimelineIcon>
    <details ref={details}>
      <summary className="icon-button" data-tip={uiLabel("洋葱皮设置", "Onion skin settings")} aria-label={uiLabel("洋葱皮设置", "Onion skin settings")}><Settings2 /></summary>
      <div className="pp-timeline-onion-settings">
        <div className="pp-ghost-title">
          <b>{hidden ? uiLabel("洋葱皮 · 播放时暂隐", "Onion skin · Hidden during playback") : uiLabel("洋葱皮", "Onion skin")}</b>
          {holdKey && <span>{uiLabel("按住切换", "Hold to toggle")} <kbd>{holdKey}</kbd></span>}
        </div>
        <div className="pp-ghost-presets">
          {(["previous", "motion", "trail"] as const).map((preset, i) =>
            <button type="button" className="secondary" key={preset} onClick={() => change(true, { ...ONION_PRESETS[preset], wrap: settings.wrap })}>
              {[uiLabel("默认", "Default"), uiLabel("前后对照", "Both"), uiLabel("动作拖影", "Trail")][i]}
            </button>)}
        </div>
        <ToggleSwitch label={uiLabel("跳过重复画面和空帧", "Skip holds and empty frames")}
          checked={!!settings.skipLinked} onChange={skipLinked => update({ skipLinked })} />
        <ToggleSwitch label={uiLabel("首尾循环", "Wrap around") + " · " + wrapScope}
          hint={settings.wrap && outsideRange ? uiLabel("当前帧在范围外，按时间轴顺序显示", "Outside this range, neighbors follow the timeline.") : undefined}
          checked={!!settings.wrap} onChange={wrap => update({ wrap })} />
        <div className="pp-timeline-field-row">
          {(["before", "after"] as const).map((side) => <div key={side} style={{ display: "grid", gap: 3 }}>
            <span className="pp-section-caption">{side === "before" ? uiLabel("前帧", "Before") : uiLabel("后帧", "After")}</span>
            <SegmentedControl
              fullWidth
              size="xs"
              ariaLabel={side === "before" ? uiLabel("前帧", "Before") : uiLabel("后帧", "After")}
              value={String(settings[side])}
              options={["0", "1", "2", "3"].map((count) => ({ value: count, label: count }))}
              onChange={(val) => update({ [side]: Number(val) })}
            />
          </div>)}
        </div>
        <div className="pp-timeline-field-row">
          <ColorChipInput
            label={uiLabel("前帧色", "Prev tint")}
            value={settings.beforeTint ?? "#ec6090"}
            onChange={(beforeTint) => update({ beforeTint })}
          />
          <ColorChipInput
            label={uiLabel("后帧色", "Next tint")}
            value={settings.afterTint ?? "#5bc5e8"}
            onChange={(afterTint) => update({ afterTint })}
          />
        </div>
        <FillSlider
          label={uiLabel("透明度", "Opacity")}
          value={settings.opacity}
          min={0}
          max={1}
          step={0.05}
          displayValue={`${Math.round(settings.opacity * 100)}%`}
          onChange={(opacity) => update({ opacity })}
        />
        <FillSlider
          label={uiLabel("线性衰减", "Falloff")}
          value={settings.falloff}
          min={0}
          max={1}
          step={0.05}
          displayValue={`${Math.round(settings.falloff * 100)}%`}
          onChange={(falloff) => update({ falloff })}
        />
        <div className="pp-timeline-field-row pp-ghost-options">
          <div style={{ display: "grid", gap: 3 }}>
            <span className="pp-section-caption">{uiLabel("图层", "Layers")}</span>
            <SegmentedControl
              fullWidth
              size="xs"
              ariaLabel={uiLabel("图层", "Layers")}
              value={settings.layers}
              options={[
                { value: "visible", label: uiLabel("可见", "Visible") },
                { value: "active", label: uiLabel("当前", "Active") },
                { value: "custom", label: uiLabel("指定", "Pick") },
              ]}
              onChange={(layers) => update({ layers, layerIds: layers === "custom" && !settings.layerIds
                ? [choices.find(l => l.id === activeLayerId)?.id ?? choices[0]?.id].filter(Boolean) : settings.layerIds })}
            />
          </div>
          <div style={{ display: "grid", gap: 3 }}>
            <span className="pp-section-caption">{uiLabel("位置", "Placement")}</span>
            <SegmentedControl
              fullWidth
              size="xs"
              ariaLabel={uiLabel("位置", "Placement")}
              value={settings.placement}
              options={[
                { value: "below", label: uiLabel("下方", "Below") },
                { value: "above", label: uiLabel("上方", "Above") },
              ]}
              onChange={(placement) => update({ placement })}
            />
          </div>
        </div>
        {settings.layers === "custom" && <div className="pp-ghost-layers">
          {choices.map(l => <label key={l.id}>
            <input type="checkbox" checked={checked.includes(l.id)} onChange={event => update({
              layerIds: event.target.checked ? [...checked, l.id] : checked.filter(id => id !== l.id),
            })} />
            <span>{l.name}</span>
          </label>)}
          {!choices.length && <span>{uiLabel("没有栅格图层", "No raster layers")}</span>}
        </div>}
      </div>
    </details>
  </div>;
}
