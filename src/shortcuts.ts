import { getLocale } from "./core/i18n";
import type { Settings } from "./core/settings";

export const TOOLS = {
  pencil: ["铅笔", "B", "Pencil"], eraser: ["橡皮擦", "E", "Eraser"],
  dither: ["抖动", "D", "Dither"], shade: ["明暗", "S", "Shade"],
  fill: ["油漆桶", "G", "Fill"], picker: ["吸管", "I", "Eyedropper"],
  line: ["直线", "L", "Line"], rect: ["矩形", "U", "Rectangle"],
  ellipse: ["椭圆", "O", "Ellipse"], select: ["选框", "M", "Marquee"],
  lasso: ["套索", "Q", "Lasso"], wand: ["魔棒", "W", "Magic wand"],
  move: ["移动图层", "N", "Move layers"], hand: ["平移", "H", "Pan"], metadata: ["游戏标注", "J", "Game annotations"],
  text: ["像素文字", "Shift+T", "Pixel text"],
} as const;

const subtools = {
  brush: ["画笔", "", "Brush", "pencil"],
  stamp: ["印章笔刷", "", "Stamp", "pencil"],
  gradient: ["像素渐变", "Shift+G", "Pixel gradient", "fill"],
  bezier: ["贝塞尔曲线", "Shift+L", "Bézier curve", "line"],
  spray: ["喷枪", "", "Spray", "dither"],
  jumble: ["噪点涂抹", "", "Jumble", "shade"],
} as const;

export type ToolFamily = keyof typeof TOOLS;
export type Tool = ToolFamily | keyof typeof subtools;
type ToolShortcut = `tool.${Tool}`;

export const isSelectionTool = (tool: Tool) => tool === "select" || tool === "lasso" || tool === "wand";

export function toolFamily(tool: Tool): ToolFamily {
  return tool in subtools ? subtools[tool as keyof typeof subtools][3] : tool as ToolFamily;
}

export function familyModes(tool: Tool): Tool[] {
  const family = toolFamily(tool);
  return [family, ...(Object.keys(subtools) as (keyof typeof subtools)[]).filter((mode) => subtools[mode][3] === family)];
}

/** Only a repeated family activation cycles. An explicit mode can enter stamp setup even without a brush. */
export function cycleTool(current: Tool, hasStamp: boolean): Tool {
  const modes = familyModes(current).filter((mode) => mode !== "stamp" || hasStamp);
  return modes[(modes.indexOf(current) + 1) % modes.length];
}

export function toolName(tool: Tool): string {
  const labels = tool in subtools ? subtools[tool as keyof typeof subtools] : TOOLS[tool as ToolFamily];
  return labels[getLocale() === "en-US" ? 2 : 0];
}

export function allTools(): Tool[] {
  return [...(Object.keys(TOOLS) as ToolFamily[]), ...(Object.keys(subtools) as (keyof typeof subtools)[])];
}

export function resolveTool(value: unknown): Tool {
  return typeof value === "string" && allTools().includes(value as Tool) ? value as Tool : "pencil";
}

export function toolSearchKeywords(tool: Tool): string {
  const labels = tool in subtools ? subtools[tool as keyof typeof subtools] : TOOLS[tool as ToolFamily];
  return `${labels[0]} ${labels[2]} ${tool}`;
}

type Binding = readonly [zh: string, en: string, ...defaults: string[]];
const commands = {
  new: ["新建工程", "New project", "Ctrl+N"], open: ["打开", "Open", "Ctrl+O"],
  save: ["保存", "Save", "Ctrl+S"], saveAs: ["另存为", "Save as", "Ctrl+Shift+S"],
  saveAll: ["批量保存", "Save multiple projects", "Ctrl+Alt+S"],
  restorePoints: ["工程还原点", "Restore points", "Ctrl+Alt+R"],
  nextTab: ["下一个工程", "Next project", "Ctrl+Tab"],
  previousTab: ["上一个工程", "Previous project", "Ctrl+Shift+Tab"],
  reopen: ["重新打开关闭的标签", "Reopen closed tab", "Ctrl+Shift+T"],
  close: ["关闭标签", "Close tab", "Ctrl+W"], export: ["导出", "Export", "Ctrl+E"],
  sync: ["同步当前工程 · 全部预设", "Sync all profiles · Current project", "Ctrl+Shift+E"], projectHub: ["项目资产", "Project assets", "Ctrl+Shift+B"],
  selectAll: ["全选", "Select all", "Ctrl+A"], deselect: ["取消选区", "Deselect", "Ctrl+D"],
  invert: ["反选", "Invert selection", "Ctrl+Shift+I"], transform: ["自由变换", "Free transform", "Ctrl+T"],
  cut: ["剪切", "Cut", "Ctrl+X"], copy: ["复制", "Copy", "Ctrl+C"], paste: ["粘贴", "Paste", "Ctrl+V"],
  captureSprite: ["收藏为素材", "Capture sprite", "Ctrl+Shift+C"], spriteLibrary: ["多帧素材库", "Sprite library", "Ctrl+Shift+V"],
  undo: ["撤销", "Undo", "Ctrl+Z"], redo: ["重做", "Redo", "Ctrl+Y", "Ctrl+Shift+Z"],
  layer: ["新建图层", "New layer", "Ctrl+Shift+N"], renameLayer: ["重命名图层", "Rename layer", "F2"],
  groupLayers: ["编组", "Group layers", "Ctrl+G"], ungroupLayers: ["解组", "Ungroup layers", "Ctrl+Shift+G"],
  duplicateLayers: ["复制图层", "Duplicate layers", "Ctrl+J"],
  merge: ["向下合并", "Merge down", "Ctrl+M"],
  clipping: ["剪贴蒙版", "Clipping mask", "Ctrl+Alt+G"],
  frame: ["新建空白帧", "New frame", "Alt+N"], actual: ["实际像素", "Actual pixels", "Ctrl+1"],
  fit: ["适应窗口", "Fit view", "0"], grid: ["像素网格", "Pixel grid", "K"],
  tileGrid: ["瓦片网格", "Tile grid", "Shift+K"], wrap: ["平铺预览", "Tiled preview", "T"],
  valueCheck: ["灰度明度检视", "Grayscale value check", "V"], split: ["双视口", "Split view", "Shift+V"],
  swap: ["交换前背景色", "Swap colors", "X"], help: ["快捷键帮助", "Shortcut help", "F1"],
  macroLibrary: ["动作扩展库", "Action library", "Ctrl+Shift+M"],
  commandPalette: ["命令面板", "Command palette", "Ctrl+K"],
  quickNavigate: ["快速定位", "Quick navigation", "Ctrl+P"],
  focus: ["专注模式", "Focus mode", "F4"], clear: ["清除像素", "Clear pixels", "Delete"],
  cancel: ["取消当前交互", "Cancel interaction", "Escape"], enter: ["落位或播放", "Commit or play", "Enter"],
  previousFrame: ["上一帧", "Previous frame", ","], nextFrame: ["下一帧", "Next frame", "."],
  smallerBrush: ["减小笔宽", "Smaller brush", "["], largerBrush: ["增大笔宽", "Larger brush", "]"],
  captureBrush: ["框选印章", "Capture stamp", "Ctrl+B"],
  motionPath: ["运动轨迹", "Motion path", "A"],
  tileRotate: ["旋转瓦片刷", "Rotate tile stamp", "R"],
  tileFlipH: ["水平翻转瓦片刷", "Flip tile stamp horizontally", "F"],
  tileFlipV: ["垂直翻转瓦片刷", "Flip tile stamp vertically", "Shift+F"],
} as const satisfies Record<string, Binding>;

const movement = {
  holdOnion: ["临时切换洋葱皮（按住）", "Toggle onion skin (hold)", "Shift+O"],
  holdLayerPick: ["临时选层（按住）", "Pick layer (hold)", "C"],
  pan: ["临时平移（按住）", "Temporary pan (hold)", "Space"],
  left: ["左移 1px", "Nudge left 1px", "ArrowLeft"],
  right: ["右移 1px", "Nudge right 1px", "ArrowRight"],
  up: ["上移 1px", "Nudge up 1px", "ArrowUp"],
  down: ["下移 1px", "Nudge down 1px", "ArrowDown"],
  left8: ["左移 8px", "Nudge left 8px", "Shift+ArrowLeft"],
  right8: ["右移 8px", "Nudge right 8px", "Shift+ArrowRight"],
  up8: ["上移 8px", "Nudge up 8px", "Shift+ArrowUp"],
  down8: ["下移 8px", "Nudge down 8px", "Shift+ArrowDown"],
} as const satisfies Record<string, Binding>;

export type ShortcutCommand = keyof typeof commands;
type MovementCommand = keyof typeof movement;
export type ShortcutId = ShortcutCommand | MovementCommand | ToolShortcut;

const groups = [
  [["文件", "File"], ["new", "open", "save", "saveAs", "saveAll", "restorePoints", "close", "reopen", "previousTab", "nextTab", "export", "sync", "projectHub"]],
  [["编辑", "Edit"], ["undo", "redo", "cut", "copy", "paste", "captureSprite", "spriteLibrary", "clear", "selectAll", "deselect", "invert", "transform", "cancel"]],
  [["绘制", "Drawing"], ["swap", "smallerBrush", "largerBrush", "captureBrush", "macroLibrary"]],
  [["图层", "Layers"], ["layer", "renameLayer", "groupLayers", "ungroupLayers", "duplicateLayers", "merge", "clipping"]],
  [["动画", "Animation"], ["enter", "frame", "previousFrame", "nextFrame", "motionPath"]],
  [["视图", "View"], ["actual", "fit", "grid", "tileGrid", "wrap", "valueCheck", "split", "focus", "commandPalette", "quickNavigate", "help"]],
  [["瓦片", "Tiles"], ["tileRotate", "tileFlipH", "tileFlipV"]],
] as const satisfies readonly (readonly [readonly [string, string], readonly ShortcutCommand[]])[];

type Definition = { id: ShortcutId; zh: string; en: string; group: readonly [string, string]; defaults: readonly string[] };
const definitions: Definition[] = [
  ...groups.flatMap(([group, ids]) => ids.map((id) => {
    const [zh, en, ...defaults] = commands[id];
    return { id, zh, en, group, defaults };
  })),
  ...(Object.entries({ ...TOOLS, ...subtools }) as [Tool, readonly [string, string, string, ...unknown[]]][])
    .map(([tool, [zh, key, en]]) => ({ id: ("tool." + tool) as ToolShortcut, zh, en,
      group: ["工具", "Tools"] as const, defaults: key ? [key] : [] })),
  ...(Object.keys(movement) as MovementCommand[]).map((id) => {
    const [zh, en, ...defaults] = movement[id];
    const group = id === "holdOnion" ? ["动画", "Animation"] as const
      : id === "holdLayerPick" ? ["图层", "Layers"] as const
      : ["视口与浮动选区", "Viewport and floating selection"] as const;
    return { id, zh, en, group, defaults };
  }),
];

export function shortcutCommands() {
  const english = getLocale() === "en-US";
  return definitions.map(({ id, zh, en, group, defaults }) => ({
    id, label: english ? en : zh, group: group[english ? 1 : 0], defaults,
  }));
}

const modifierPrefix = /^(ctrl|control|meta|cmd|command|alt|option|shift)\s*\+\s*/i;
const modifierKeys = new Set(["ctrl", "control", "alt", "altgraph", "shift", "meta", "os", "super", "unidentified", "dead", "process"]);
const keyNames: Readonly<Record<string, string>> = {
  esc: "escape", return: "enter", del: "delete", spacebar: "space",
  left: "arrowleft", right: "arrowright", up: "arrowup", down: "arrowdown",
};

function normalizeChord(chord: string): string | null {
  let key = chord === " " ? "space" : chord.trim().toLowerCase();
  const modifiers = new Set<string>();
  for (let match = modifierPrefix.exec(key); match; match = modifierPrefix.exec(key)) {
    const name = match[1];
    modifiers.add(name === "shift" ? "shift" : name === "alt" || name === "option" ? "alt" : "ctrl");
    key = key.slice(match[0].length);
  }
  if (Object.hasOwn(keyNames, key)) key = keyNames[key];
  if (!key || modifierKeys.has(key) || (key !== "+" && /[\s+]/.test(key))) return null;
  return [...["ctrl", "alt", "shift"].filter((name) => modifiers.has(name)), key].join("+");
}

export function eventChord(event: KeyboardEvent): string | null {
  if (event.isComposing || event.keyCode === 229 || event.getModifierState("AltGraph")) return null;
  return normalizeChord((event.ctrlKey || event.metaKey ? "ctrl+" : "") + (event.altKey ? "alt+" : "")
    + (event.shiftKey ? "shift+" : "") + (event.key === " " ? "space" : event.key));
}

export function mergeShortcuts(customKeymap: Settings["customKeymap"] = {}): ReadonlyMap<string, ShortcutId> {
  const bindings = new Map<string, ShortcutId>();
  for (const command of definitions) {
    if (Object.hasOwn(customKeymap, command.id)) continue;
    for (const key of command.defaults) bindings.set(normalizeChord(key)!, command.id);
  }
  for (const { id } of definitions) {
    if (!Object.hasOwn(customKeymap, id)) continue;
    const key = normalizeChord(customKeymap[id]);
    if (key) bindings.set(key, id);
  }
  return bindings;
}

const displayNames: Readonly<Record<string, string>> = { ctrl: "Ctrl", alt: "Alt", shift: "Shift", escape: "Esc",
  arrowleft: "←", arrowright: "→", arrowup: "↑", arrowdown: "↓", pageup: "Page Up", pagedown: "Page Down" };
export function displayChord(value: string) {
  if (value === "+") return value;
  const plus = value.endsWith("++");
  const keys = (plus ? value.slice(0, -2) : value).split("+");
  if (plus) keys.push("+");
  return keys.map((key) => Object.hasOwn(displayNames, key) ? displayNames[key] : key[0].toUpperCase() + key.slice(1)).join("+");
}

export function shortcutLabelMap(bindings: ReadonlyMap<string, ShortcutId>): ReadonlyMap<ShortcutId, string> {
  const byId = new Map<ShortcutId, string[]>();
  for (const [key, id] of bindings) {
    const list = byId.get(id);
    const label = displayChord(key);
    if (list) list.push(label);
    else byId.set(id, [label]);
  }
  const labels = new Map<ShortcutId, string>();
  for (const [id, list] of byId) labels.set(id, list.join(" / "));
  return labels;
}

export function shortcutLabel(bindings: ReadonlyMap<string, ShortcutId>, command: ShortcutId) {
  return [...bindings].filter(([, id]) => command === id).map(([key]) => displayChord(key)).join(" / ");
}

/** Null restores all defaults, an empty string explicitly disables the command. */
export function planShortcut(custom: Settings["customKeymap"], id: ShortcutId, chord: string | null) {
  const bindings = mergeShortcuts(custom);
  const next = { ...custom };
  if (chord === null) delete next[id];
  else next[id] = chord;
  const conflicts: { key: string; owner: ShortcutId }[] = [];
  const keys = chord === null ? [...defaultBindings].filter(([, owner]) => owner === id).map(([key]) => key) : [normalizeChord(chord)];
  for (const key of keys) {
    if (!key) continue;
    const owner = bindings.get(key);
    if (owner && owner !== id) conflicts.push({ key, owner });
    // Drop only overrides for this chord, including duplicates in older settings.
    // mergeShortcuts restores free defaults without taking keys from other owners.
    for (const other of definitions) {
      if (other.id !== id && Object.hasOwn(custom, other.id) && normalizeChord(custom[other.id]) === key) {
        delete next[other.id];
      }
    }
  }
  return { id, next, conflicts };
}

/** Resolve typed chords against the same keymap used by the editor, including non-menu actions. */
export function paletteShortcut(query: string, bindings: ReadonlyMap<string, ShortcutId>) {
  const key = normalizeChord(query.trim());
  // A cleared or reassigned default must not become an unrelated single-letter fuzzy search.
  return key && (bindings.has(key) || defaultBindings.has(key)) ? displayChord(key) : undefined;
}

export function shortcutSearchNames(bindings: ReadonlyMap<string, ShortcutId>) {
  const labelsById = shortcutLabelMap(bindings);
  const names = new Map<string, readonly string[]>();
  for (const { id, zh, en } of definitions) {
    const labels = [zh, en];
    const shortcut = labelsById.get(id);
    if (shortcut) names.set(shortcut, labels);
    names.set(zh, labels);
    names.set(en, labels);
  }
  return names;
}

export const defaultBindings = mergeShortcuts();

export type ShortcutActions = Record<ShortcutCommand, () => void> & {
  blocked: () => boolean;
  available?: (id: ShortcutId) => boolean;
  floating: () => boolean; moving?: () => boolean;
  tool: Tool; selectTool: (tool: Tool) => number | undefined;
  holdEraser: () => number | undefined;
  releaseEraser: (choiceId: number, tap: boolean) => void;
  cancelPointer: () => boolean;
  pan: (held: boolean) => void;
  holdOnion: (held: boolean) => void;
  holdLayerPick: (held: boolean) => void;
  nudge: (dx: number, dy: number) => void;
};

const repeated = new Set<ShortcutId>(["previousFrame", "nextFrame", "smallerBrush", "largerBrush"]);
const offsets = {
  left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1],
  left8: [-8, 0], right8: [8, 0], up8: [0, -8], down8: [0, 8],
} as const;

export function isNudgeCommand(id: ShortcutId): id is keyof typeof offsets {
  return Object.hasOwn(offsets, id);
}

// The tour reads the same live bindings as the installed keyboard handler.
const bindingReaders = new WeakMap<Window, () => ReadonlyMap<string, ShortcutId>>();
export function activeBindings(target: Window = window) {
  return bindingReaders.get(target)?.() ?? defaultBindings;
}

export function installShortcuts(
  current: () => ShortcutActions, target: Window = window,
  getBindings: () => ReadonlyMap<string, ShortcutId> = () => defaultBindings,
): () => void {
  let panCode: string | undefined;
  let onionCode: string | undefined;
  let layerPick: { code: string; chord: string } | undefined;
  let eraser: { code: string; start: number; choiceId: number } | undefined;
  const down = (event: KeyboardEvent) => {
    const actions = current();
    const element = event.target instanceof Element ? event.target : null;
    if (event.defaultPrevented) return;
    // Keep WebView refresh from interrupting a document edit.
    if (event.key === "F5" && !event.isComposing) event.preventDefault();
    if (actions.blocked()
      || element?.closest("input, textarea, select, [contenteditable]:not([contenteditable=false]), [role=textbox], [role=menu], [data-shortcuts-local]")
      || target.document.querySelector("dialog[open], [aria-modal=true]")) return;
    const key = eventChord(event);
    if (!key) return;
    const bindings = getBindings();
    const id = bindings.get(key);
    if (!id) {
      // Held Alt and Shift can change the cancel chord. An explicit binding always wins.
      // Only dismiss the captured gesture here, never an idle selection or Agent draft.
      const withoutAlt = key.replace(/^(ctrl\+)?alt\+/, "$1");
      const withoutShift = (chord: string) => chord.replace(/(^|\+)shift\+/, "$1");
      if (!event.repeat && element?.matches(".canvas-viewport")
        && [withoutAlt, withoutShift(key), withoutShift(withoutAlt)].some(chord => bindings.get(chord) === "cancel")
        && actions.cancelPointer()) event.preventDefault();
      return;
    }
    if (actions.available?.(id) === false) return;
    const interactive = element?.closest("button, a[href], summary, [role=button]");
    // Keep native button activation even if the user has reassigned Space or Enter.
    if (interactive && (event.key === " " || event.key === "Enter")
      && !event.ctrlKey && !event.metaKey && !event.altKey) return;
    const nudge = isNudgeCommand(id);
    if (nudge && !actions.floating() && !actions.moving?.()) return;
    // A panel must not cut, clear or move the canvas. Preserve shortcuts when
    // no control has focus, and keep nudging available in the selection tools.
    if ((id === "clear" || id === "cut" || nudge)
      && element?.closest(".shell") && !element.closest(".canvas-viewport")
      && !(nudge && element.closest(".controls[data-selection] .control-fields, .selection-confirm"))) {
      event.preventDefault();
      return;
    }
    if (id === "holdOnion") {
      event.preventDefault();
      if (!event.repeat) { onionCode = event.code || event.key; actions.holdOnion(true); }
      return;
    }
    if (id === "holdLayerPick") {
      event.preventDefault();
      if (!event.repeat && !layerPick) {
        layerPick = { code: event.code || event.key, chord: key };
        actions.holdLayerPick(true);
      }
      return;
    }
    if (id === "pan") {
      event.preventDefault();
      if (!event.repeat) { panCode = event.code || event.key; actions.pan(true); }
      return;
    }
    if (nudge) {
      event.preventDefault();
      if (layerPick) return;
      const [x, y] = offsets[id];
      actions.nudge(x, y);
      return;
    }
    event.preventDefault();
    if (event.repeat && !repeated.has(id)) return;
    if (id === "tool.eraser" && actions.tool !== "eraser") {
      const choiceId = actions.holdEraser();
      if (choiceId !== undefined) eraser = { code: event.code || event.key, start: event.timeStamp, choiceId };
    } else if (id.startsWith("tool.")) {
      actions.selectTool(id.slice(5) as Tool);
    } else actions[id as ShortcutCommand]();
  };
  const releasePan = () => {
    if (panCode === undefined) return;
    panCode = undefined;
    current().pan(false);
  };
  function releaseOnion() {
    if (onionCode === undefined) return;
    onionCode = undefined;
    current().holdOnion(false);
  }
  function releaseLayerPick(event?: KeyboardEvent) {
    if (!layerPick) return;
    if (event && (event.code || event.key) !== layerPick.code) {
      // A rebound chord ends when either its key or a required modifier is released.
      const modifier = event.key === "Control" || event.key === "Meta" ? "ctrl" : event.key.toLowerCase();
      if (!["ctrl", "shift", "alt"].includes(modifier) || !layerPick.chord.includes(modifier + "+")) return;
    }
    layerPick = undefined;
    current().holdLayerPick(false);
  }
  function releaseEraser(event?: KeyboardEvent) {
    if (!eraser || event && (event.code || event.key) !== eraser.code) return;
    const held = eraser;
    eraser = undefined;
    current().releaseEraser(held.choiceId, !!event && event.timeStamp - held.start < 250);
  }
  const blur = () => { releasePan(); releaseOnion(); releaseLayerPick(); releaseEraser(); };
  const release = (event: KeyboardEvent) => {
    if ((event.code || event.key) === panCode) releasePan();
    if ((event.code || event.key) === onionCode) releaseOnion();
    releaseLayerPick(event);
    releaseEraser(event);
  };
  bindingReaders.set(target, getBindings);
  target.addEventListener("keydown", down);
  target.addEventListener("keyup", release);
  target.addEventListener("blur", blur);
  return () => {
    if (bindingReaders.get(target) === getBindings) bindingReaders.delete(target);
    target.removeEventListener("keydown", down);
    target.removeEventListener("keyup", release);
    target.removeEventListener("blur", blur);
  };
}
