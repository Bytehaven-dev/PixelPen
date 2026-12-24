
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { Layers, Settings2 } from "lucide-react";
import { t } from "../../core/i18n";
import type { AnimationDirection, Layer } from "../../core/types";
import { ONION_PRESETS } from "../../core/timeline/onion";
import type { OnionSettings } from "../../core/timeline/onion";
import type { TagDraft, TweenEasing } from "../../core/timeline/ops";
import { label as uiLabel } from "../../ui";
import { ColorChipInput, FillSlider, ScrubNumber, SegmentedControl, ToggleSwitch } from "../ui/Controls";

export function TimelineIcon({ title, action, children, disabled, pressed, audioToggle }: {
  title: string; action(): void; children: ReactNode; disabled?: boolean; pressed?: boolean; audioToggle?: boolean;
}) {
  return <button type="button" className="icon-button" data-tip={title} aria-label={title}
    data-audio-toggle={audioToggle ? "true" : undefined}
    onClick={action} disabled={disabled} aria-pressed={pressed}>{children}</button>;
}

export function InlineNumber({ value, label, suffix, min, max, onCommit }: {
  value: number; label: string; suffix: string; min: number; max: number; onCommit(value: number): void;
}) {
  const [editing, setEditing] = useState(false);
  const cancelled = useRef(false);
  if (!editing) return <button type="button" className="pp-timeline-number mono" data-tip={label} aria-label={label}
    onClick={() => { cancelled.current = false; setEditing(true); }}>{value} {suffix}</button>;

  return <input className="pp-timeline-number mono" type="number" min={min} max={max} aria-label={label}
    autoFocus onFocus={(event) => event.currentTarget.select()} defaultValue={value}
    onBlur={(event) => {
      const number = event.currentTarget.valueAsNumber;
      setEditing(false);
      if (!cancelled.current && Number.isFinite(number)) onCommit(Math.max(min, Math.min(max, Math.round(number))));
    }}
    onKeyDown={(event) => {
      if (event.key !== "Enter" && event.key !== "Escape") return;
      event.stopPropagation();
      event.preventDefault();
      cancelled.current = event.key === "Escape";
      event.currentTarget.blur();
    }} />;
}

export type MenuItem = { label: string; run(): void; disabled?: boolean };
export type Menu = { x: number; y: number; items: MenuItem[] };
export function ContextMenu({ menu, dismiss }: { menu: Menu; dismiss(): void }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const popup = ref.current!;
    popup.style.left = Math.max(4, Math.min(menu.x, window.innerWidth - popup.offsetWidth - 4)) + "px";
    popup.style.top = Math.max(4, Math.min(menu.y, window.innerHeight - popup.offsetHeight - 4)) + "px";
    popup.focus({ preventScroll: true });
  }, [menu]);

  useEffect(() => {
    function outside(event: PointerEvent) {
      if (!ref.current?.contains(event.target as Node)) dismiss();
    }
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("blur", dismiss);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("blur", dismiss);
    };
  }, [dismiss]);

  return createPortal(<div ref={ref} role="menu" tabIndex={-1} aria-label={uiLabel("时间轴操作", "Timeline actions")} className="pp-timeline-context"
    onMouseLeave={() => ref.current?.focus({ preventScroll: true })}
    onContextMenu={(event) => event.preventDefault()} onKeyDown={(event) => {
      if (event.key === "Escape") { event.stopPropagation(); dismiss(); }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.stopPropagation();
      event.preventDefault();
      const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
      if (!buttons.length) return;
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next = index < 0 ? (event.key === "ArrowUp" ? buttons.length - 1 : 0)
        : (index + (event.key === "ArrowUp" ? -1 : 1) + buttons.length) % buttons.length;
      buttons[next]?.focus({ preventScroll: true });
    }}>
    {menu.items.map((item) => <button key={item.label} type="button" role="menuitem" disabled={item.disabled}
      onMouseEnter={(event) => { if (!item.disabled) event.currentTarget.focus({ preventScroll: true }); }}
      onClick={() => { dismiss(); item.run(); }}>{item.label}</button>)}
  </div>, document.body);
}

function TimelineDialog({ title, submit, close, children }: {
  title: string; submit(event: FormEvent<HTMLFormElement>): void; close(): void; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (ref.current && !ref.current.open) ref.current.showModal();
  }, []);
  return createPortal(<dialog ref={ref} className="pp-timeline-dialog" aria-label={title} onCancel={(event) => {
    event.preventDefault();
    close();
  }} onKeyDown={(event) => event.stopPropagation()}>
    <form onSubmit={submit}>
      <h2>{title}</h2>
      {children}
      <div className="pp-timeline-dialog-actions">
        <button type="button" className="secondary" onClick={close}>{t("common.cancel")}</button>
        <button type="submit" className="primary">{t("common.confirm")}</button>
      </div>
    </form>
  </dialog>, document.body);
}

export function MarkerForm({ index, initial, apply, close }: {
  index: number; initial?: string; apply(note?: string): void; close(): void;
}) {
  const [note, setNote] = useState(initial ?? "");
  return <TimelineDialog title={uiLabel(`第 ${index + 1} 帧标记`, `Marker on frame ${index + 1}`)}
    close={close} submit={event => { event.preventDefault(); apply(note); }}>
    <label>{uiLabel("备注", "Note")}
      <input autoFocus maxLength={160} placeholder={uiLabel("留空仅添加标记", "Leave blank for a flag only")}
        value={note} onChange={event => setNote(event.target.value)} />
    </label>
    {initial !== undefined && <button type="button" className="secondary" onClick={() => apply(undefined)}>
      {uiLabel("移除标记", "Remove marker")}</button>}
  </TimelineDialog>;
}

export const TAG_COLOR = "#30d158";

export function TagForm({ tag, frameCount, apply, close }: {
  tag: TagDraft; frameCount: number; apply(tag: TagDraft): void; close(): void;
}) {
  const [name, setName] = useState(tag.name);
  const [from, setFrom] = useState(tag.from + 1);
  const [to, setTo] = useState(tag.to + 1);
  const [direction, setDirection] = useState<AnimationDirection>(tag.direction);
  const [color, setColor] = useState(/^#[a-f\d]{6}$/i.test(tag.color) ? tag.color : TAG_COLOR);
  const [colorChanged, setColorChanged] = useState(false);
  const [loop, setLoop] = useState(tag.loop);
  const [error, setError] = useState("");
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
    <label>{uiLabel("名称", "Name")}<input name="name" required value={name} autoFocus onChange={(event) => setName(event.currentTarget.value)} /></label>
    <div className="pp-timeline-field-row">
      <ScrubNumber label={uiLabel("起始帧", "Start frame")} ariaLabel={uiLabel("起始帧", "Start frame")} value={from} min={1} max={frameCount} onChange={setFrom} />
      <ScrubNumber label={uiLabel("结束帧", "End frame")} ariaLabel={uiLabel("结束帧", "End frame")} value={to} min={1} max={frameCount} onChange={setTo} />
    </div>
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

export function DurationForm({ durationMs, count, apply, close }: {
  durationMs: number; count: number; apply(durationMs: number): void; close(): void;
}) {
  const [value, setValue] = useState(durationMs);
  return <TimelineDialog title={uiLabel("修改 " + count + " 帧时长", `Edit duration (${count} frame${count === 1 ? "" : "s"})`)} close={close} submit={(event) => {
    event.preventDefault();
    apply(value);
  }}>
    <ScrubNumber label={uiLabel("时长", "Duration")} ariaLabel={uiLabel("时长（毫秒）", "Duration (ms)")} unit="ms" value={value} min={10} max={10000} step={10} onChange={setValue} />
  </TimelineDialog>;
}

export function TweenForm({ fromFrame, toFrame, layerName, apply, close }: {
  fromFrame: number;
  toFrame: number;
  layerName: string;
  apply(dx: number, dy: number, ease: TweenEasing): void;
  close(): void;
}) {
  const [dx, setDx] = useState(8);
  const [dy, setDy] = useState(0);
  const [ease, setEase] = useState<TweenEasing>("linear");
  const spanCount = toFrame - fromFrame + 1;
  return <TimelineDialog title={uiLabel("整数像素位移补间", "Integer position tween")} close={close} submit={(event) => {
    event.preventDefault();
    apply(dx, dy, ease);
  }}>
    <p className="pp-timeline-tween-hint">
      {uiLabel(
        `图层「${layerName}」· 第 ${fromFrame + 1}–${toFrame + 1} 帧（共 ${spanCount} 帧）。以第 ${fromFrame + 1} 帧像素为起点逐帧插值平移。`,
        `Layer "${layerName}" · Frames ${fromFrame + 1}–${toFrame + 1} (${spanCount} frames). Translates frame ${fromFrame + 1} pixels in integer steps.`,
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
          { value: "linear", label: uiLabel("匀速线性", "Linear") },
          { value: "easeInOut", label: uiLabel("缓入缓出", "Ease In-Out") },
        ]}
        onChange={setEase}
      />
    </div>
  </TimelineDialog>;
}

export function OnionControls({ enabled, settings, change, layers, activeLayerId, holdKey }: {
  layers: readonly Layer[]; activeLayerId: string; holdKey: string;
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
      anchor.style.setProperty("--ghost-left", (Math.max(8, left) - rect.left) + "px");
    };
    const observer = new ResizeObserver(fit);
    observer.observe(anchor.closest(".pp-timeline")!);
    observer.observe(anchor.closest(".pp-timeline-head")!);
    anchor.addEventListener("toggle", fit);
    window.addEventListener("resize", fit);
    document.addEventListener("pointerdown", outside, true);
    return () => {
      observer.disconnect();
      anchor.removeEventListener("toggle", fit);
      window.removeEventListener("resize", fit);
      document.removeEventListener("pointerdown", outside, true);
    };
  }, []);
  const update = (patch: Partial<OnionSettings>) => change(true, { ...settings, ...patch });
  const choices = layers.filter(layer => layer.kind === "raster");
  const checked = settings.layerIds ?? [];
  return <div className="pp-timeline-onion">
    <TimelineIcon title={uiLabel("洋葱皮", "Onion skin")} pressed={enabled} action={() => change(!enabled, settings)}><Layers /></TimelineIcon>
    <details ref={details} onKeyDown={(event) => {
      if (event.key === "Escape" && details.current?.open) {
        details.current.open = false;
        event.stopPropagation();
      }
    }}>
      <summary className="icon-button" data-tip={uiLabel("洋葱皮设置", "Onion skin settings")} aria-label={uiLabel("洋葱皮设置", "Onion skin settings")}><Settings2 /></summary>
      <div className="pp-timeline-onion-settings">
        <div className="pp-ghost-title">
          <b>{uiLabel("洋葱皮", "Onion skin")}</b>
          {holdKey && <span>{uiLabel("按住切换", "Hold to toggle")} <kbd>{holdKey}</kbd></span>}
        </div>
        <div className="pp-ghost-presets">
          {(["previous", "motion", "trail"] as const).map((preset, i) =>
            <button type="button" className="secondary" key={preset} onClick={() => change(true, { ...ONION_PRESETS[preset] })}>
              {[uiLabel("默认", "Default"), uiLabel("前后对照", "Both"), uiLabel("动作拖影", "Trail")][i]}
            </button>)}
        </div>
        <ToggleSwitch label={uiLabel("跳过重复画面和空帧", "Skip holds and empty frames")}
          checked={!!settings.skipLinked} onChange={skipLinked => update({ skipLinked })} />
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
        <div className="pp-timeline-field-row">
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
