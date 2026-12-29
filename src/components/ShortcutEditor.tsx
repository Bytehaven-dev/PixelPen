import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Keyboard, RefreshCw, RotateCcw, SlidersHorizontal } from "lucide-react";
import { Dialog, SearchField } from "../ui";
import { defaultBindings, displayChord, eventChord, mergeShortcuts, planShortcut, shortcutLabel } from "../shortcuts";
import type { ShortcutId } from "../shortcuts";
import { resolveControlBarPosition, resolveRightClickAction } from "../core/settings";
import type { ControlBarPosition, RightClickAction, Settings, ThemeChecker, ThemeMode } from "../core/settings";
import { resolveElementCenter } from "../core/themeTransition";
import type { ThemeOrigin } from "../core/themeTransition";
import { MAX_SIDE } from "../core/types";
import { MAX_DEFAULT_FPS } from "../core/timeline/playback";
import { ScrubNumber, SegmentedControl, ToggleSwitch } from "./ui/Controls";
import { CheckerSwatch } from "./ui/PixelGlyphs";
import "./panels.css";

type ShortcutEditorCommand = { id: ShortcutId; label: string; group: string };
type ShortcutChange = ReturnType<typeof planShortcut>;

export type ShortcutEditorProps = {
  initialTab?: "general" | "keys";
  settings: Settings;
  commands: readonly ShortcutEditorCommand[];
  bindings: ReadonlyMap<string, ShortcutId>;
  onSettingsChange: (settings: Settings, options?: { themeOrigin?: ThemeOrigin }) => void;
  saveError?: string;
  onRetrySave: () => void;
  onCheckUpdates?: () => void;
  onClose: () => void;
};

const MAX_U32 = 0xffffffff;

function IntegerSetting({ label, unit, value, min, max, onChange }: {
  label: string; unit?: string; value: number; min: number; max: number; onChange: (value: number) => void;
}) {
  return <label className="pp-field">{label}
    <ScrubNumber ariaLabel={label} unit={unit} min={min} max={max} value={value} onChange={onChange} />
  </label>;
}

export function ShortcutEditor({ initialTab = "general", settings, commands, bindings, onSettingsChange,
  saveError, onRetrySave, onCheckUpdates, onClose }: ShortcutEditorProps) {
  const english = settings.locale === "en-US";
  const id = useId();
  const [tab, setTab] = useState(initialTab);
  const shortcutSearch = useRef<HTMLInputElement>(null);
  const [recording, setRecording] = useState<ShortcutId | null>(null);
  const [pending, setPending] = useState<ShortcutChange | null>(null);
  const pendingBindings = pending && mergeShortcuts(pending.next);
  const [shortcutQuery, setShortcutQuery] = useState("");
  const [intervalError, setIntervalError] = useState(false);
  const focusAfterChange = useRef<ShortcutId | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const title = english ? "Preferences" : "偏好设置";
  const canvas = settings.defaultCanvas;
  const nameOf = (key: ShortcutId) => commands.find(command => command.id === key)!.label;

  useLayoutEffect(() => { shortcutSearch.current?.focus(); }, []);
  useLayoutEffect(() => {
    const key = focusAfterChange.current;
    if (!key) return;
    focusAfterChange.current = null;
    list.current?.querySelector<HTMLButtonElement>(`[data-binding="${key}"]`)?.focus();
  }, [settings.customKeymap]);

  function applyShortcut(change: ShortcutChange) {
    const { id: key, next } = change;
    setPending(null);
    focusAfterChange.current = key;
    const command = commands.find(item => item.id === key)!;
    const keys = shortcutLabel(mergeShortcuts(next), key);
    if (!matches(command, keys)) setShortcutQuery(command.label);
    onSettingsChange({ ...settings, customKeymap: next });
  }

  function requestShortcut(key: ShortcutId, chord: string | null) {
    setRecording(null);
    const change = planShortcut(settings.customKeymap, key, chord);
    if (change.conflicts.length) setPending(change);
    else applyShortcut(change);
  }

  function matches(command: ShortcutEditorCommand, keys: string) {
    return `${command.label} ${command.group} ${keys}`.toLowerCase().includes(shortcutQuery.trim().toLowerCase());
  }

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
    const groups = new Map<string, (ShortcutEditorCommand & { keys: string })[]>();
    for (const command of commands) {
      const keys = shortcutLabel(bindings, command.id);
      if (!matches(command, keys)) continue;
      const group = groups.get(command.group) ?? [];
      group.push({ ...command, keys });
      groups.set(command.group, group);
    }
    return [...groups];
  }, [commands, bindings, shortcutQuery]);

  return <>
    <Dialog title={title} icon={SlidersHorizontal} close={onClose} className="pp-dialog pp-preferences">
    <div className="pp-preferences-tabs">
      <SegmentedControl fullWidth size="md" ariaLabel={title} value={tab}
        options={[
          { value: "general", label: english ? "General" : "常规", icon: <SlidersHorizontal size={13} /> },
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
          <span>{english ? "Checkerboard background" : "棋盘背景"}</span>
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
          <span>{english ? "Control bar position" : "画布操作条位置"}</span>
          <div className="pp-dock-grid" role="group" aria-label={english ? "Control bar position" : "画布操作条位置"}>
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
          <span>{english ? "Canvas right-click" : "画布右键操作"}</span>
          <SegmentedControl
            fullWidth
            size="md"
            ariaLabel={english ? "Canvas right-click" : "画布右键操作"}
            value={rightClickAction}
            options={rightClickOptions}
            onChange={(value) => onSettingsChange({ ...settings, rightClickAction: value })}
          />
        </div>
        <ToggleSwitch checked={settings.fastStartup}
          label={english ? "Skip the launch animation" : "跳过启动动画"}
          onChange={(fastStartup) => onSettingsChange({ ...settings, fastStartup })} />
        <div className="pp-recovery-setting">
          <label className="pp-field">{english ? "Recovery interval" : "自动恢复间隔"}
            <ScrubNumber ariaLabel={english ? "Recovery interval" : "自动恢复间隔"} unit={english ? "s" : "秒"}
              value={settings.recoveryIntervalSec} min={0} max={MAX_U32}
              validation={{ invalid: intervalError, description: id + "-interval", onInvalidChange: setIntervalError, explicitMin: true }}
              onChange={(value) => onSettingsChange({ ...settings, recoveryIntervalSec: value })} />
          </label>
          <span id={id + "-interval"} role={intervalError ? "alert" : undefined}>
            {intervalError ? (english ? "Enter whole seconds (0–4294967295). Previous value kept." : "请输入 0 至 4294967295 的整数秒，已保留原值。")
              : (english ? "0 disables scheduled snapshots" : "设为 0 关闭定时快照")}
          </span>
        </div>
        <fieldset className="pp-fieldset">
          <legend>{english ? "Default canvas" : "默认画布"}</legend>
          <div className="pp-canvas-settings">
            <IntegerSetting label={english ? "Width" : "宽度"} unit="px" value={canvas.width} min={1} max={MAX_SIDE}
              onChange={(value) => updateCanvas("width", value)} />
            <IntegerSetting label={english ? "Height" : "高度"} unit="px" value={canvas.height} min={1} max={MAX_SIDE}
              onChange={(value) => updateCanvas("height", value)} />
            <IntegerSetting label={english ? `FPS (1–${MAX_DEFAULT_FPS})` : `帧率（1–${MAX_DEFAULT_FPS}）`} unit="fps" value={canvas.fps} min={1} max={MAX_DEFAULT_FPS}
              onChange={(value) => updateCanvas("fps", value)} />
          </div>
        </fieldset>
        <fieldset className="pp-fieldset">
          <legend>{english ? "Software updates" : "软件更新"}</legend>
          <div className="pp-update-settings">
            <ToggleSwitch
              checked={settings.autoCheckUpdates}
              label={english ? "Check for updates on startup" : "启动时自动检查更新"}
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
      <SearchField inputRef={shortcutSearch} value={shortcutQuery} onChange={setShortcutQuery}
        placeholder={english ? "Filter commands or keys…" : "搜索命令或快捷键…"}
        ariaLabel={english ? "Filter shortcuts" : "搜索快捷键"} />
      <div className="pp-shortcut-list" ref={list}>
        {!filteredGroups.length && <p className="pp-muted" role="status">{english ? "No matching shortcuts" : "没有匹配的快捷键"}</p>}
        {filteredGroups.map(([group, members]) => <fieldset key={group} className="pp-fieldset">
          <legend>{group}</legend>
          {members.map(command => {
            const active = recording === command.id;
            const reset = (english ? "Reset shortcut for " : "还原快捷键 · ") + command.label;
            return <div key={command.id} className="pp-shortcut-row">
              <span>{command.label}</span>
              {(Object.hasOwn(settings.customKeymap, command.id) || command.keys !== shortcutLabel(defaultBindings, command.id)) &&
                <button type="button" className="pp-icon" aria-label={reset} data-tip={reset}
                  onClick={() => requestShortcut(command.id, null)}><RotateCcw size={13} aria-hidden /></button>}
              <button type="button" className="pp-button pp-binding" aria-pressed={active} data-binding={command.id}
                aria-label={(english ? "Record shortcut for " : "录制快捷键 · ") + command.label}
                onClick={() => setRecording(active ? null : command.id)}
                onBlur={() => setRecording((current) => current === command.id ? null : current)}
                onKeyDown={(event) => {
                  if (!active || event.key === "Tab" && !event.ctrlKey && !event.altKey && !event.metaKey) return;
                  event.stopPropagation();
                  event.preventDefault();
                  if (event.repeat) return;
                  const chord = eventChord(event.nativeEvent);
                  if (chord === "escape") setRecording(null);
                  else if (chord) requestShortcut(command.id, chord);
                }}>
                {active ? (english ? "Press keys…" : "请按键…") : command.keys || "—"}
              </button>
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
    {saveError && <div className="pp-settings-error">
      <span role="alert">{english ? "Could not save preferences. Changes apply to this session only." : "偏好设置未保存，更改仅本次生效。"} {saveError}</span>
      <button type="button" className="pp-button" onClick={onRetrySave}>{english ? "Retry" : "重试"}</button>
    </div>}
    </Dialog>
    {pending && pendingBindings && <Dialog title={english ? "Reassign shortcut?" : "替换快捷键？"} icon={Keyboard} close={() => setPending(null)}>
      <div className="confirm-message" role="alert">
        {pending.conflicts.map(({ key, owner }) => {
          const name = nameOf(owner);
          const keys = shortcutLabel(pendingBindings, owner);
          return <p key={key}>
            {english
              ? `Move ${displayChord(key)} from “${name}” to “${nameOf(pending.id)}”?`
              : `将 ${displayChord(key)} 从「${name}」改为「${nameOf(pending.id)}」？`}
            <br />
            {keys
              ? english ? `After reassignment, use ${keys} for “${name}”.` : `替换后可用 ${keys} 执行「${name}」。`
              : english ? `“${name}” will have no shortcut.` : `替换后「${name}」将没有快捷键。`}
          </p>;
        })}
      </div>
      <div className="dialog-footer">
        <button type="button" className="secondary" data-initial-focus onClick={() => setPending(null)}>{english ? "Cancel" : "取消"}</button>
        <button type="button" className="primary" onClick={() => applyShortcut(pending)}>{english ? "Reassign" : "确认替换"}</button>
      </div>
    </Dialog>}
  </>;
}

export default ShortcutEditor;
