import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Keyboard, RefreshCw, Search, SlidersHorizontal, X } from "lucide-react";
import { resolveControlBarPosition, resolveRightClickAction } from "../core/settings";
import type { ControlBarPosition, RightClickAction, Settings, ThemeChecker, ThemeMode } from "../core/settings";
import { resolveElementCenter } from "../core/themeTransition";
import type { ThemeOrigin } from "../core/themeTransition";
import { MAX_SIDE } from "../core/types";
import { ScrubNumber, SegmentedControl, ToggleSwitch } from "./ui/Controls";
import { CheckerSwatch } from "./ui/PixelGlyphs";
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
  onSettingsChange: (settings: Settings, options?: { themeOrigin?: ThemeOrigin }) => void;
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

function IntegerSetting({ label, unit, value, min, max, onChange }: {
  label: string; unit?: string; value: number; min: number; max: number; onChange: (value: number) => void;
}) {
  return <label className="pp-field">{label}
    <ScrubNumber ariaLabel={label} unit={unit} min={min} max={max} value={value} onChange={onChange} />
  </label>;
}

export function ShortcutEditor({ settings, commands, onSettingsChange, onCheckUpdates, onClose }: ShortcutEditorProps) {
  const english = settings.locale === "en-US";
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<"general" | "keys">("general");
  const [recording, setRecording] = useState<string | null>(null);
  const [shortcutQuery, setShortcutQuery] = useState("");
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

  const appearanceOptions: ReadonlyArray<{ value: ThemeMode; label: string }> = [
    { value: "dark", label: english ? "Dark" : "深色" },
    { value: "light", label: english ? "Light" : "浅色" },
    { value: "system", label: english ? "Auto" : "跟随系统" },
  ];
  const checkerOptions: ReadonlyArray<{ value: ThemeChecker; label: string }> = [
    { value: "slate", label: english ? "Slate" : "石板灰" },
    { value: "dark", label: english ? "Dark" : "深色" },
    { value: "light", label: english ? "Light" : "浅色" },
  ];
  const dockOptions: ReadonlyArray<{ value: ControlBarPosition; label: string }> = [
    { value: "top", label: english ? "Top" : "顶部" },
    { value: "bottom", label: english ? "Bottom" : "底部" },
    { value: "left", label: english ? "Left" : "左侧" },
    { value: "right", label: english ? "Right" : "右侧" },
  ];
  const controlBarPosition = resolveControlBarPosition(settings.controlBarPosition);
  const rightClickAction = resolveRightClickAction(settings.rightClickAction);
  const rightClickOptions: ReadonlyArray<{ value: RightClickAction; label: string }> = [
    { value: "bg", label: english ? "Background color" : "绘制背景色" },
    { value: "eraser", label: english ? "Quick eraser" : "临时橡皮擦" },
    { value: "picker", label: english ? "Quick eyedropper" : "临时吸管" },
  ];
  const filteredGroups = useMemo(() => {
    const q = shortcutQuery.trim().toLowerCase();
    if (!q) return [...groups];
    const out: Array<[string, ShortcutEditorCommand[]]> = [];
    for (const [group, members] of groups) {
      const matched = members.filter((command) => {
        const keys = (gestures.get(command.id) ?? []).map(displayShortcut).join(" ");
        return `${command.label} ${group} ${keys}`.toLowerCase().includes(q);
      });
      if (matched.length) out.push([group, matched]);
    }
    return out;
  }, [groups, gestures, shortcutQuery]);

  return <dialog ref={dialog} className="dialog pp-dialog pp-preferences" aria-labelledby={id + "-title"}
    onCancel={(event) => {
      event.preventDefault();
      if (recording) setRecording(null);
      else onClose();
    }}>
    <div className="pp-panel-head">
      <h2 id={id + "-title"} style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
        <SlidersHorizontal size={15} style={{ color: "var(--accent)" }} aria-hidden="true" />{title}
      </h2>
      <button type="button" className="pp-icon" aria-label={closeLabel} data-tip={closeLabel} onClick={onClose}>
        <X aria-hidden="true" />
      </button>
    </div>
    <div className="pp-preferences-tabs">
      <SegmentedControl fullWidth size="md" ariaLabel={title} value={tab}
        options={[
          { value: "general", label: english ? "General & interface" : "常规与界面", icon: <SlidersHorizontal size={13} /> },
          { value: "keys", label: english ? "Shortcuts" : "快捷键", icon: <Keyboard size={13} /> },
        ]}
        onChange={selectTab} />
    </div>
    {tab === "general" && <div id={id + "-general"} role="tabpanel" className="inspector-pane pp-preferences-pane">
      <div className="pp-preferences-scroll">
        <div className="pp-field">
          <span>{english ? "Appearance" : "外观主题"}</span>
          <div className="pp-appearance-grid" role="group" aria-label={english ? "Appearance" : "外观主题"}>
            {appearanceOptions.map((item) => (
              <button
                key={item.value}
                type="button"
                className="pp-appearance-card"
                aria-pressed={(settings.themeMode ?? "dark") === item.value}
                onClick={(event) => {
                  const themeOrigin = event.clientX > 0 || event.clientY > 0
                    ? { x: event.clientX, y: event.clientY }
                    : resolveElementCenter(event.currentTarget);
                  onSettingsChange({ ...settings, themeMode: item.value }, { themeOrigin });
                }}
              >
                <span className={`pp-appearance-thumb is-${item.value}`} aria-hidden="true">
                  <span className="pp-appearance-bar"><i /><i /><i /></span>
                  <span className="pp-appearance-body">
                    <span className="pp-appearance-panel" />
                    <span className="pp-appearance-stage"><span className="pp-appearance-accent" /></span>
                    <span className="pp-appearance-panel" />
                  </span>
                </span>
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="pp-field">
          <span>{english ? "Language" : "界面语言"}</span>
          <SegmentedControl fullWidth size="md" ariaLabel={english ? "Language" : "界面语言"} value={settings.locale}
            options={[{ value: "zh-CN", label: "简体中文" }, { value: "en-US", label: "English" }]}
            onChange={(locale) => onSettingsChange({ ...settings, locale })} />
        </div>
        <div className="pp-field">
          <span>{english ? "Checkerboard background" : "画布透明棋盘样式"}</span>
          <div className="pp-checker-grid" role="group" aria-label={english ? "Checkerboard background" : "棋盘背景"}>
            {checkerOptions.map((item) => (
              <button key={item.value} type="button" className="pp-checker-card" aria-pressed={settings.themeChecker === item.value}
                onClick={() => onSettingsChange({ ...settings, themeChecker: item.value })}>
                <CheckerSwatch kind={item.value} />
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="pp-field">
          <span>{english ? "Tool control bar position" : "画布操作条位置"}</span>
          <div className="pp-dock-grid" role="group" aria-label={english ? "Tool control bar position" : "画布操作条位置"}>
            {dockOptions.map((item) => (
              <button
                key={item.value}
                type="button"
                className="pp-dock-card"
                aria-pressed={controlBarPosition === item.value}
                onClick={() => onSettingsChange({ ...settings, controlBarPosition: item.value })}
              >
                <span className={`pp-dock-preview is-${item.value}`} aria-hidden="true">
                  <span className="pp-dock-canvas" />
                  <span className="pp-dock-pill" />
                </span>
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="pp-field">
          <span>{english ? "Canvas right-click action" : "画布右键快捷行为"}</span>
          <SegmentedControl
            fullWidth
            size="md"
            ariaLabel={english ? "Canvas right-click action" : "画布右键快捷行为"}
            value={rightClickAction}
            options={rightClickOptions}
            onChange={(value) => onSettingsChange({ ...settings, rightClickAction: value })}
          />
        </div>
        <ToggleSwitch checked={settings.fastStartup}
          label={english ? "Quick start · skip the launch animation" : "快速启动 · 跳过启动动画"}
          onChange={(fastStartup) => onSettingsChange({ ...settings, fastStartup })} />
        <div className="pp-recovery-setting" style={{ marginBlock: 0 }}>
          <IntegerSetting label={english ? "Recovery interval" : "自动恢复间隔"} unit={english ? "s" : "秒"}
            value={settings.recoveryIntervalSec} min={0} max={MAX_U32} onChange={(value) => onSettingsChange({ ...settings, recoveryIntervalSec: value })} />
          <span>{english ? "0 disables scheduled snapshots" : "设为 0 关闭定时恢复快照"}</span>
        </div>
        <fieldset className="pp-fieldset">
          <legend>{english ? "Default canvas" : "默认新建画布"}</legend>
          <div className="pp-canvas-settings">
            <IntegerSetting label={english ? "Width" : "宽度"} unit="px" value={canvas.width} min={1} max={MAX_SIDE}
              onChange={(value) => updateCanvas("width", value)} />
            <IntegerSetting label={english ? "Height" : "高度"} unit="px" value={canvas.height} min={1} max={MAX_SIDE}
              onChange={(value) => updateCanvas("height", value)} />
            <IntegerSetting label={english ? "FPS" : "帧率"} unit="fps" value={canvas.fps} min={1} max={MAX_U32}
              onChange={(value) => updateCanvas("fps", value)} />
          </div>
        </fieldset>
        <fieldset className="pp-fieldset">
          <legend>{english ? "Software updates" : "软件更新"}</legend>
          <div className="pp-update-settings">
            <ToggleSwitch
              checked={settings.autoCheckUpdates}
              label={english ? "Check for updates automatically on startup" : "启动时自动检查更新"}
              onChange={(autoCheckUpdates) => onSettingsChange({ ...settings, autoCheckUpdates })}
            />
            {onCheckUpdates && <button type="button" className="pp-button" onClick={onCheckUpdates}>
              <RefreshCw size={13} aria-hidden="true" />{english ? "Check now" : "立即检查"}
            </button>}
          </div>
        </fieldset>
      </div>
    </div>}
    {tab === "keys" && <div id={id + "-keys"} role="tabpanel" className="inspector-pane pp-preferences-pane">
      <div className="pp-shortcut-search">
        <Search size={13} aria-hidden="true" />
        <input
          type="text"
          value={shortcutQuery}
          placeholder={english ? "Filter commands or keys…" : "搜索命令或快捷键…"}
          aria-label={english ? "Filter shortcuts" : "搜索快捷键"}
          onChange={(event) => setShortcutQuery(event.currentTarget.value)}
        />
      </div>
      <div className="pp-shortcut-list">
        {filteredGroups.map(([group, members], groupIndex) => <fieldset key={group} className="pp-fieldset">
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
    </div>}
  </dialog>;
}

export default ShortcutEditor;
