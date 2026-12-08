import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import type { Settings, ThemeChecker } from "../core/settings";
import { MAX_SIDE } from "../core/types";
import "./panels.css";

export type ShortcutEditorCommand = {
  id: string;
  label: string;
  group: string;
  /** Alternate default gestures, in display order. An override replaces these gestures. */
  defaults: readonly string[];
};

export type ShortcutEditorProps = {
  settings: Settings;
  commands: readonly ShortcutEditorCommand[];
  onSettingsChange: (settings: Settings) => void;
  onCheckUpdates?: () => void;
  onClose: () => void;
};

const MODIFIER_PREFIX = /^(ctrl|control|meta|cmd|command|alt|option|shift)\s*\+\s*/i;
const MODIFIER_KEYS = new Set(["ctrl", "control", "alt", "altgraph", "shift", "meta", "os", "super", "unidentified", "dead", "process"]);
const MODIFIERS = ["ctrl", "alt", "shift"] as const;
const MAX_U32 = 0xffffffff;
const KEY_NAMES = new Map([
  ["esc", "escape"], ["return", "enter"], ["del", "delete"], ["spacebar", "space"],
  ["up", "arrowup"], ["down", "arrowdown"], ["left", "arrowleft"], ["right", "arrowright"],
]);
const DISPLAY_KEYS = new Map([
  ["ctrl", "Ctrl"], ["alt", "Alt"], ["shift", "Shift"], ["arrowleft", "←"],
  ["arrowright", "→"], ["arrowup", "↑"], ["arrowdown", "↓"], ["escape", "Esc"],
  ["pageup", "Page Up"], ["pagedown", "Page Down"],
]);

/** Keep the existing Windows gesture syntax, including Ctrl/Meta equivalence. */
export function normalizeShortcut(chord: string): string | null {
  let remaining = chord === " " ? "space" : chord.trim().toLowerCase();
  const modifiers = new Set<string>();
  for (let match = MODIFIER_PREFIX.exec(remaining); match; match = MODIFIER_PREFIX.exec(remaining)) {
    const modifier = match[1];
    modifiers.add(modifier === "shift" ? "shift" : modifier === "alt" || modifier === "option" ? "alt" : "ctrl");
    remaining = remaining.slice(match[0].length);
  }
  const key = KEY_NAMES.get(remaining) ?? remaining;
  if (!key || MODIFIER_KEYS.has(key) || key !== "+" && /\s|\+/.test(key)) return null;
  return [...MODIFIERS.filter((modifier) => modifiers.has(modifier)), key].join("+");
}

export function shortcutFromKeyboardEvent(event: KeyboardEvent): string | null {
  if (event.isComposing || event.getModifierState("AltGraph")) return null;
  const key = event.key === " " ? "space" : event.key.toLowerCase();
  if (MODIFIER_KEYS.has(key)) return null;
  const modifiers = [event.ctrlKey || event.metaKey ? "ctrl" : "", event.altKey ? "alt" : "", event.shiftKey ? "shift" : ""];
  return normalizeShortcut([...modifiers.filter(Boolean), key].join("+"));
}

function displayShortcut(value: string) {
  const chord = normalizeShortcut(value);
  if (!chord) return value;
  if (chord === "+") return "+";
  const plusKey = chord.endsWith("++");
  const pieces = (plusKey ? chord.slice(0, -2) : chord).split("+");
  if (plusKey) pieces.push("+");
  return pieces.map((part) => DISPLAY_KEYS.get(part) ?? part.charAt(0).toUpperCase() + part.slice(1)).join("+");
}

function IntegerSetting({ label, value, min, max, onChange }: {
  label: string; value: number; min: number; max: number; onChange: (value: number) => void;
}) {
  const [input, setInput] = useState<string | null>(null);
  return <label className="pp-field">{label}
    <input type="number" inputMode="numeric" min={min} max={max} step={1} value={input ?? value}
      onChange={(event) => setInput(event.currentTarget.value)}
      onBlur={(event) => {
        const next = event.currentTarget.valueAsNumber;
        if (Number.isInteger(next) && next >= min && next <= max && next !== value) onChange(next);
        setInput(null);
      }} onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }} />
  </label>;
}

export function ShortcutEditor({ settings, commands, onSettingsChange, onCheckUpdates, onClose }: ShortcutEditorProps) {
  const english = settings.locale === "en-US";
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<"general" | "keys">("general");
  const [recording, setRecording] = useState<string | null>(null);
  const title = english ? "Preferences" : "偏好设置";
  const closeLabel = english ? "Close preferences" : "关闭偏好设置";
  const canvas = settings.defaultCanvas;

  const { groups, gestures, byGesture } = useMemo(() => {
    const groups = new Map<string, ShortcutEditorCommand[]>();
    const gestures = new Map<string, readonly string[]>();
    const byGesture = new Map<string, ShortcutEditorCommand[]>();
    for (const command of commands) {
      const group = groups.get(command.group);
      if (group) group.push(command);
      else groups.set(command.group, [command]);
      const custom = Object.hasOwn(settings.customKeymap, command.id) ? settings.customKeymap[command.id] : undefined;
      const keys = custom === undefined ? command.defaults : custom ? [custom] : [];
      gestures.set(command.id, keys);
      for (const key of new Set(keys.map(normalizeShortcut))) {
        if (!key) continue;
        const bound = byGesture.get(key);
        if (bound) bound.push(command);
        else byGesture.set(key, [command]);
      }
    }
    return { groups, gestures, byGesture };
  }, [commands, settings.customKeymap]);

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  function updateCanvas(key: keyof Settings["defaultCanvas"], value: number) {
    onSettingsChange({ ...settings, defaultCanvas: { ...canvas, [key]: value } });
  }

  function selectTab(next: "general" | "keys") {
    setRecording(null);
    setTab(next);
  }

  return <dialog ref={dialog} className="dialog pp-dialog pp-preferences" aria-labelledby={id + "-title"}
    onCancel={(event) => {
      event.preventDefault();
      if (recording) setRecording(null);
      else onClose();
    }}>
    <div className="pp-panel-head">
      <h2 id={id + "-title"}>{title}</h2>
      <button type="button" className="pp-icon" aria-label={closeLabel} title={closeLabel} onClick={onClose}>
        <X aria-hidden="true" />
      </button>
    </div>
    <div className="pp-tabs" role="tablist" aria-label={title} onKeyDown={(event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === "Home" ? "general" : event.key === "End" ? "keys" : tab === "general" ? "keys" : "general";
      selectTab(next);
      document.getElementById(id + "-" + next + "-tab")?.focus();
    }}>
      <button type="button" id={id + "-general-tab"} role="tab" aria-selected={tab === "general"} tabIndex={tab === "general" ? 0 : -1}
        aria-controls={id + "-general"} onClick={() => selectTab("general")}>{english ? "General & interface" : "常规与界面"}</button>
      <button type="button" id={id + "-keys-tab"} role="tab" aria-selected={tab === "keys"} tabIndex={tab === "keys" ? 0 : -1}
        aria-controls={id + "-keys"} onClick={() => selectTab("keys")}>{english ? "Shortcuts" : "快捷键"}</button>
    </div>
    <div id={id + "-general"} role="tabpanel" aria-labelledby={id + "-general-tab"} hidden={tab !== "general"}>
      <div className="pp-settings-grid">
        <label className="pp-field">{english ? "Language" : "语言"}
          <select value={settings.locale} onChange={(event) => onSettingsChange({ ...settings, locale: event.currentTarget.value as Settings["locale"] })}>
            <option value="zh-CN">简体中文</option><option value="en-US">English</option>
          </select>
        </label>
        <label className="pp-field">{english ? "Checkerboard background" : "棋盘背景"}
          <select value={settings.themeChecker} onChange={(event) => onSettingsChange({ ...settings, themeChecker: event.currentTarget.value as ThemeChecker })}>
            <option value="slate">{english ? "Slate" : "石板灰"}</option>
            <option value="dark">{english ? "Dark" : "深色"}</option>
            <option value="light">{english ? "Light" : "浅色"}</option>
          </select>
        </label>
      </div>
      <div className="pp-recovery-setting">
        <IntegerSetting label={english ? "Recovery interval (seconds)" : "自动恢复间隔（秒）"}
          value={settings.recoveryIntervalSec} min={0} max={MAX_U32} onChange={(value) => onSettingsChange({ ...settings, recoveryIntervalSec: value })} />
        <span>{english ? "0 disables scheduled snapshots" : "0 表示关闭定时快照"}</span>
      </div>
      <fieldset className="pp-fieldset">
        <legend>{english ? "Default canvas" : "默认画布"}</legend>
        <div className="pp-canvas-settings">
          <IntegerSetting label={english ? "Width (px)" : "宽度（像素）"} value={canvas.width} min={1} max={MAX_SIDE}
            onChange={(value) => updateCanvas("width", value)} />
          <IntegerSetting label={english ? "Height (px)" : "高度（像素）"} value={canvas.height} min={1} max={MAX_SIDE}
            onChange={(value) => updateCanvas("height", value)} />
          <IntegerSetting label={english ? "Frames per second" : "帧率"} value={canvas.fps} min={1} max={MAX_U32}
            onChange={(value) => updateCanvas("fps", value)} />
        </div>
      </fieldset>
      <fieldset className="pp-fieldset" style={{ marginBlockStart: 8 }}>
        <legend>{english ? "Software updates" : "软件更新"}</legend>
        <div className="pp-update-settings">
          <label>
            <input type="checkbox" checked={settings.autoCheckUpdates}
              onChange={(event) => onSettingsChange({ ...settings, autoCheckUpdates: event.currentTarget.checked })} />
            {english ? "Check GitHub Releases automatically on startup" : "启动时自动检查 GitHub 更新"}
          </label>
          {onCheckUpdates && <button type="button" className="pp-button" onClick={onCheckUpdates}>
            {english ? "Check now" : "立即检查更新"}
          </button>}
        </div>
      </fieldset>
    </div>
    <div id={id + "-keys"} role="tabpanel" aria-labelledby={id + "-keys-tab"} hidden={tab !== "keys"}>
      <div className="pp-shortcut-list">
        {[...groups].map(([group, members], groupIndex) => <fieldset key={group} className="pp-fieldset">
          <legend>{group}</legend>
          {members.map((command, index) => {
            const bindings = gestures.get(command.id) ?? [];
            const conflicts = new Set<string>();
            for (const binding of bindings) {
              const normalized = normalizeShortcut(binding);
              const commands = normalized ? byGesture.get(normalized) ?? [] : [];
              commands.forEach((other) => { if (other.id !== command.id) conflicts.add(other.label); });
            }
            const conflictId = id + "-conflict-" + groupIndex + "-" + index;
            const active = recording === command.id;
            return <div key={command.id} className="pp-shortcut-row" data-conflict={conflicts.size > 0}>
              <span>{command.label}</span>
              <button type="button" className="pp-button pp-binding" aria-pressed={active}
                aria-label={(english ? "Record shortcut for " : "录制快捷键 · ") + command.label}
                aria-describedby={conflicts.size ? conflictId : undefined}
                onClick={() => setRecording(active ? null : command.id)}
                onBlur={() => setRecording((current) => current === command.id ? null : current)}
                onKeyDown={(event) => {
                  if (!active || event.key === "Tab" && !event.ctrlKey && !event.altKey && !event.metaKey) return;
                  event.stopPropagation();
                  event.preventDefault();
                  if (event.key === "Escape" && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
                    setRecording(null);
                    return;
                  }
                  if (event.repeat) return;
                  const shortcut = shortcutFromKeyboardEvent(event.nativeEvent);
                  if (!shortcut) return;
                  setRecording(null);
                  onSettingsChange({ ...settings, customKeymap: { ...settings.customKeymap, [command.id]: shortcut } });
                }}>
                {active ? (english ? "Press keys…" : "请按键…") : bindings.length ? bindings.map(displayShortcut).join(" / ") : "—"}
              </button>
              {conflicts.size > 0 && <span id={conflictId} className="pp-shortcut-conflict">
                {english ? "Conflicts with " : "键位冲突 · "}{[...conflicts].join(english ? ", " : "、")}
              </span>}
            </div>;
          })}
        </fieldset>)}
      </div>
      <div className="pp-dialog-actions">
        <button type="button" className="pp-button" disabled={Object.keys(settings.customKeymap).length === 0}
          onClick={() => { setRecording(null); onSettingsChange({ ...settings, customKeymap: {} }); }}>
          {english ? "Reset to defaults" : "恢复默认"}
        </button>
      </div>
    </div>
  </dialog>;
}

export default ShortcutEditor;
