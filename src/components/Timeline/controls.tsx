
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { Layers, Settings2 } from "lucide-react";
import { t } from "../../core/i18n";
import type { AnimationDirection } from "../../core/types";
import type { OnionSettings } from "../../core/timeline/onion";
import type { TagDraft } from "../../core/timeline/ops";
import { label as uiLabel } from "../../ui";

export function TimelineIcon({ title, action, children, disabled, pressed, audioToggle }: {
  title: string; action(): void; children: ReactNode; disabled?: boolean; pressed?: boolean; audioToggle?: boolean;
}) {
  return <button type="button" className="icon-button" title={title} aria-label={title}
    data-audio-toggle={audioToggle ? "true" : undefined}
    onClick={action} disabled={disabled} aria-pressed={pressed}>{children}</button>;
}

export function InlineNumber({ value, label, suffix, min, max, onCommit }: {
  value: number; label: string; suffix: string; min: number; max: number; onCommit(value: number): void;
}) {
  const [editing, setEditing] = useState(false);
  const cancelled = useRef(false);
  if (!editing) return <button type="button" className="pp-timeline-number mono" title={label} aria-label={label}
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
    popup.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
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

  return createPortal(<div ref={ref} role="menu" aria-label={uiLabel("时间轴操作", "Timeline actions")} className="pp-timeline-context"
    onContextMenu={(event) => event.preventDefault()} onKeyDown={(event) => {
      if (event.key === "Escape") { event.stopPropagation(); dismiss(); }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.stopPropagation();
      event.preventDefault();
      const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
      if (!buttons.length) return;
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      buttons[(index + (event.key === "ArrowUp" ? -1 : 1) + buttons.length) % buttons.length].focus();
    }}>
    {menu.items.map((item) => <button key={item.label} type="button" role="menuitem" disabled={item.disabled}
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

export const TAG_COLOR = "#80c4af";

export function TagForm({ tag, frameCount, apply, close }: {
  tag: TagDraft; frameCount: number; apply(tag: TagDraft): void; close(): void;
}) {
  const colorChanged = useRef(false);
  const [error, setError] = useState("");
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const name = String(fields.get("name")).trim();
    const from = Number(fields.get("from")) - 1;
    const to = Number(fields.get("to")) - 1;
    if (!name || from > to) {
      setError(!name ? uiLabel("请输入 Tag 名称。", "Enter a tag name.") : uiLabel("起始帧不能晚于结束帧。", "Start frame cannot be after end frame."));
      return;
    }
    apply({
      ...tag, name, from, to, direction: fields.get("direction") as AnimationDirection,
      loop: fields.has("loop"), color: colorChanged.current ? String(fields.get("color")) : tag.color,
    });
  }
  return <TimelineDialog title={tag.id ? uiLabel("编辑动画 Tag", "Edit animation tag") : uiLabel("新建动画 Tag", "New animation tag")} submit={submit} close={close}>
    <label>{uiLabel("名称", "Name")}<input name="name" required defaultValue={tag.name} autoFocus /></label>
    <div className="pp-timeline-field-row">
      <label>{uiLabel("起始帧", "Start frame")}<input name="from" type="number" min={1} max={frameCount} defaultValue={tag.from + 1} required /></label>
      <label>{uiLabel("结束帧", "End frame")}<input name="to" type="number" min={1} max={frameCount} defaultValue={tag.to + 1} required /></label>
    </div>
    <div className="pp-timeline-field-row">
      <label>{uiLabel("方向", "Direction")}<select name="direction" defaultValue={tag.direction}>
        <option value="forward">{uiLabel("正放", "Forward")}</option><option value="reverse">{uiLabel("倒放", "Reverse")}</option><option value="pingpong">{uiLabel("往返", "Ping-pong")}</option>
      </select></label>
      <label>{uiLabel("颜色", "Color")}<input name="color" type="color" defaultValue={/^#[a-f\d]{6}$/i.test(tag.color) ? tag.color : TAG_COLOR}
        onChange={() => { colorChanged.current = true; }} /></label>
    </div>
    <label className="pp-timeline-check"><input type="checkbox" name="loop" defaultChecked={tag.loop} />{uiLabel("循环播放", "Loop")}</label>
    {error && <p role="alert">{error}</p>}
  </TimelineDialog>;
}

export function DurationForm({ durationMs, count, apply, close }: {
  durationMs: number; count: number; apply(durationMs: number): void; close(): void;
}) {
  return <TimelineDialog title={uiLabel("修改 " + count + " 帧时长", `Edit duration (${count} frame${count === 1 ? "" : "s"})`)} close={close} submit={(event) => {
    event.preventDefault();
    apply(Number(new FormData(event.currentTarget).get("duration")));
  }}>
    <label>{uiLabel("时长（毫秒）", "Duration (ms)")}<input name="duration" type="number" min={10} max={10000} defaultValue={durationMs} autoFocus required /></label>
  </TimelineDialog>;
}

export function OnionControls({ enabled, settings, change }: {
  enabled: boolean; settings: OnionSettings; change(enabled: boolean, settings: OnionSettings): void;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    function outside(event: PointerEvent) {
      const element = details.current;
      if (element?.open && !element.contains(event.target as Node)) element.open = false;
    }
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, []);
  const update = (patch: Partial<OnionSettings>) => change(enabled, { ...settings, ...patch });
  return <div className="pp-timeline-onion">
    <TimelineIcon title={uiLabel("洋葱皮", "Onion skin")} pressed={enabled} action={() => change(!enabled, settings)}><Layers /></TimelineIcon>
    <details ref={details} onKeyDown={(event) => {
      if (event.key === "Escape" && details.current?.open) {
        details.current.open = false;
        event.stopPropagation();
      }
    }}>
      <summary className="icon-button" title={uiLabel("洋葱皮设置", "Onion skin settings")} aria-label={uiLabel("洋葱皮设置", "Onion skin settings")}><Settings2 /></summary>
      <div className="pp-timeline-onion-settings">
        <div className="pp-timeline-field-row">
          {(["before", "after"] as const).map((side) => <label key={side}>{side === "before" ? uiLabel("前帧", "Before") : uiLabel("后帧", "After")}
            <select value={settings[side]} onChange={(event) => update({ [side]: Number(event.currentTarget.value) })}>
              {[0, 1, 2, 3].map((count) => <option key={count}>{count}</option>)}
            </select>
          </label>)}
        </div>
        <div className="pp-timeline-field-row">
          <label>{uiLabel("前帧色", "Prev tint")}<input type="color" value={settings.beforeTint ?? "#ec6090"}
            onChange={(event) => update({ beforeTint: event.currentTarget.value })} /></label>
          <label>{uiLabel("后帧色", "Next tint")}<input type="color" value={settings.afterTint ?? "#5bc5e8"}
            onChange={(event) => update({ afterTint: event.currentTarget.value })} /></label>
        </div>
        <label>{uiLabel("透明度", "Opacity")} ({Math.round(settings.opacity * 100)}%)
          <input type="range" min={0} max={1} step={0.05} value={settings.opacity}
            onChange={(event) => update({ opacity: event.currentTarget.valueAsNumber })} />
        </label>
        <label>{uiLabel("线性衰减", "Falloff")} ({Math.round(settings.falloff * 100)}%)
          <input type="range" min={0} max={1} step={0.05} value={settings.falloff}
            onChange={(event) => update({ falloff: event.currentTarget.valueAsNumber })} />
        </label>
        <div className="pp-timeline-field-row">
          <label>{uiLabel("图层", "Layers")}<select value={settings.layers} onChange={(event) => update({ layers: event.currentTarget.value as OnionSettings["layers"] })}>
            <option value="visible">{uiLabel("可见层", "Visible")}</option><option value="active">{uiLabel("当前层", "Active")}</option>
          </select></label>
          <label>{uiLabel("位置", "Placement")}<select value={settings.placement} onChange={(event) => update({ placement: event.currentTarget.value as OnionSettings["placement"] })}>
            <option value="below">{uiLabel("当前帧下方", "Below current")}</option><option value="above">{uiLabel("当前帧上方", "Above current")}</option>
          </select></label>
        </div>
      </div>
    </details>
  </div>;
}
