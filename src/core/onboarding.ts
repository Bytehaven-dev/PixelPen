export type TourPlacement = "center" | "right" | "left" | "top" | "bottom";

export type TourRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type TourTip = {
  keyZh?: string;
  keyEn?: string;
  zh: string;
  en: string;
};

export type TourStep = {
  id: string;
  /** CSS selector for the spotlighted UI region, or null for a centered welcome card. */
  selector: string | null;
  placement: TourPlacement;
  /** Outward spotlight padding in px (0 for full-edge docked panels, 4 for compact buttons/bars). */
  spotlightPadding?: number;
  /** Optional border-radius override for the spotlight ring (e.g. 999 for pill buttons). */
  spotlightRadius?: number;
  badgeZh: string;
  badgeEn: string;
  titleZh: string;
  titleEn: string;
  summaryZh: string;
  summaryEn: string;
  tips: readonly TourTip[];
};

export const HOME_TOUR_STEPS: readonly TourStep[] = [
  {
    id: "new", selector: ".project-home-action.primary", placement: "bottom",
    badgeZh: "快速入门", badgeEn: "Quick start",
    titleZh: "欢迎来到 PixelPen", titleEn: "Welcome to PixelPen",
    summaryZh: "从「新建工程」开始，给作品命名并设置画布尺寸。",
    summaryEn: "Choose New project to name your work and set the canvas size.",
    tips: [],
  },
  {
    id: "open", selector: ".project-home-action.secondary", placement: "bottom",
    badgeZh: "继续创作", badgeEn: "Continue creating",
    titleZh: "打开已有作品", titleEn: "Open your work",
    summaryZh: "可打开 PXP 工程，或导入 PNG、GIF 和 Aseprite 文件。最近打开的工程会出现在首页。",
    summaryEn: "Open a PXP project or import a PNG, GIF or Aseprite file. Recent projects appear on the home screen.",
    tips: [],
  },
  {
    id: "quick", selector: ".project-home-template-grid .pp-template-card", placement: "left",
    badgeZh: "快速创建", badgeEn: "Quick create",
    titleZh: "一键创建 32×32 空白画布", titleEn: "Start with a 32×32 canvas",
    summaryZh: "点卡片直接创建固定尺寸的工程。做地形、地图或界面时，也可以选用旁边的模板。",
    summaryEn: "Each card creates a fixed-size project immediately. Other presets cover terrain, maps and UI.",
    tips: [],
  },
  {
    id: "samples", selector: ".sample-fox, .project-home-recent:has(.project-home-recent-list) .sample-switch", placement: "right",
    badgeZh: "示例工程", badgeEn: "Sample projects",
    titleZh: "用副本练习", titleEn: "Practice on a copy",
    summaryZh: "示例都可编辑。选择跟练会打开「林间邮差」副本，带你认识工具和动画时间轴。",
    summaryEn: "Samples open as editable copies. Practice with Forest Courier to explore the tools and animation timeline.",
    tips: [],
  },
];

export const ONBOARDING_STEPS: readonly TourStep[] = [
  {
    id: "welcome",
    selector: null,
    placement: "center",
    badgeZh: "编辑器导览",
    badgeEn: "Editor tour",
    titleZh: "认识工作区",
    titleEn: "Explore your workspace",
    summaryZh: "先了解常用手势，再看看工具、动画和导出。",
    summaryEn: "Start with shortcuts, then explore drawing, animation and export.",
    tips: [
      { keyZh: "Ctrl+K", keyEn: "Ctrl+K", zh: "随时呼出全局命令面板，搜索任意工具、滤镜、切片与设置", en: "Open Command Palette anytime to find any tool, filter, or command" },
      { keyZh: "Space", keyEn: "Space", zh: "按住空格拖动画布平移，滚轮缩放，按 0 适应窗口", en: "Hold Space to pan, scroll to zoom, press 0 to fit view" },
      { keyZh: "F4", keyEn: "F4", zh: "一键切换专注模式，隐藏四周面板专心绘画", en: "Toggle Focus Mode to hide surrounding panels" },
    ],
  },
  {
    id: "main-menu",
    selector: '[data-tour="main-menu"]',
    placement: "bottom",
    spotlightPadding: 4,
    spotlightRadius: 10,
    badgeZh: "顶部菜单",
    badgeEn: "Menu Bar",
    titleZh: "在顶栏找命令",
    titleEn: "Top Menu Bar Overview",
    summaryZh: "按任务找菜单，也可以在命令面板里搜索。",
    summaryEn: "Browse menus by task or search the command palette.",
    tips: [
      { keyZh: "文件 · 画布", keyEn: "File · Canvas", zh: "导入素材、切分精灵表或调整尺寸", en: "Import art, slice a sheet or resize a canvas." },
      { keyZh: "编辑 · 图层", keyEn: "Edit · Layer", zh: "调整选区、变换内容或合并图层", en: "Edit selections, transform art or merge layers." },
      { keyZh: "滤镜 · 动画", keyEn: "Filters · Animation", zh: "添加描边、检查运动轨迹或对齐音频", en: "Add outlines, inspect motion or sync audio." },
      { keyZh: "视图 · 引擎 · 帮助", keyEn: "View · Engine · Help", zh: "对比画面、同步引擎或重看本导览", en: "Compare views, sync assets or replay this tour." },
    ],
  },
  {
    id: "tools",
    selector: ".rail",
    placement: "right",
    spotlightPadding: 0,
    spotlightRadius: 8,
    badgeZh: "绘制工具",
    badgeEn: "Drawing Tools",
    titleZh: "工具栏与高频手势",
    titleEn: "Tool Rail & Fast Gestures",
    summaryZh: "右下角带小三角的工具表示同组多工具，连续按同一快捷键（如 B / E / G）可在同组内快速轮换。",
    summaryEn: "Corner triangles indicate tool groups — press the same shortcut repeatedly (B / E / G) to cycle modes.",
    tips: [
      { keyZh: "Shift+单击", keyEn: "Shift+Click", zh: "铅笔或橡皮擦点击时，自动从上一笔终点拉出像素直线", en: "With Pencil or Eraser, connects a crisp pixel line from your last stroke" },
      { keyZh: "Alt+单击", keyEn: "Alt+Click", zh: "绘制途中随时临时吸色，松开立刻回到画笔", en: "Temporarily sample colors mid-stroke without switching tools" },
      { keyZh: "右键行为", keyEn: "Right-click", zh: "在「偏好设置」里可把画布右键设为背景色、临时橡皮擦或临时吸管", en: "Configure right-click in Preferences: background color, eraser, or picker" },
    ],
  },
  {
    id: "canvas-actions",
    selector: ".canvas-actions",
    placement: "bottom",
    spotlightPadding: 4,
    spotlightRadius: 10,
    badgeZh: "辅助与校对",
    badgeEn: "Canvas Helpers",
    titleZh: "标尺参考线、差异检查与参考图板",
    titleEn: "Ruler Guides, Frame Diff & Reference Board",
    summaryZh: "画布顶栏聚合了最常用的辅助视图，同时可直接从画布顶部/左侧标尺边缘拖出蓝色参考线。",
    summaryEn: "Quickly toggle visual aids here, or drag crisp blue guides straight out from the top and left rulers.",
    tips: [
      { keyZh: "标尺拖出", keyEn: "Ruler drag", zh: "从标尺拖出参考线，移动浮动选区自动吸附；拖回画布外即可删除", en: "Drag guides from rulers for pixel snapping; drag off-canvas to remove" },
      { keyZh: "帧差异", keyEn: "Frame diff", zh: "开启帧差异高亮后，青色标出新增/改动像素，红色标出移除像素，专治 1px 抖动", en: "Frame Diff highlights added (cyan) and removed (red) pixels vs previous frame" },
      { keyZh: "参考图板", keyEn: "Ref board", zh: "打开画布外独立悬浮参考图板，支持拖图或 Ctrl+V 贴图，Alt+单击直接吸色", en: "Open the floating Reference Board, paste images via Ctrl+V, Alt+Click to sample" },
    ],
  },
  {
    id: "tool-controls",
    selector: ".controls",
    placement: "top",
    spotlightPadding: 4,
    spotlightRadius: 16,
    badgeZh: "工具参数",
    badgeEn: "Tool Options",
    titleZh: "悬浮操作条（可四向停靠）",
    titleEn: "Floating Tool Bar (4-Way Dock)",
    summaryZh: "笔宽、压感、像素完美（自动消除 L 形拐角锯齿）、形状与选区变换参数会随当前工具自动切换。",
    summaryEn: "Brush width, pressure, Pixel-Perfect corner cleanup, and zoom controls adapt automatically to your active tool.",
    tips: [
      { keyZh: "像素完美", keyEn: "Pixel-Perfect", zh: "画细线条时打开「像素完美」，自动清理多余的双像素拐角", en: "Enable Pixel-Perfect to strip double-pixel stair corners automatically" },
      { keyZh: "四向停靠", keyEn: "4-way dock", zh: "在「偏好设置 → 画布操作条位置」可放到画布上 / 下 / 左 / 右任意一侧", en: "Dock this bar to Top, Bottom, Left, or Right in Preferences" },
    ],
  },
  {
    id: "timeline",
    selector: ".timeline-host .pp-timeline:not([data-collapsed])",
    placement: "top",
    spotlightPadding: 0,
    spotlightRadius: 8,
    badgeZh: "动画制作",
    badgeEn: "Animation",
    titleZh: "时间轴、多帧批量与位移补间",
    titleEn: "Timeline, Batch Edits & Position Tween",
    summaryZh: "支持「条状 / 矩阵」双视图、洋葱皮、动画 Tag 区间循环与音频轨对齐，拖动帧卡片即可调换顺序。",
    summaryEn: "Switch Strip/Matrix views, configure onion skins, tag animation loops, or drag frames to reorder.",
    tips: [
      { keyZh: "Shift+多选", keyEn: "Shift+Select", zh: "按住 Shift 单击多帧，顶栏会自动弹出批量条：一键改时长、×0.5 加速、×2 减速、反转或批量删复", en: "Shift+Click multiple frames to reveal the batch bar: timing, ×0.5/×2 speed, reverse, dup/delete" },
      { keyZh: "位移补间", keyEn: "Pos tween", zh: "多选帧后点「补间」（或右键帧菜单），可将起始帧按整数像素自动平滑平移到结束帧", en: "Click Tween (or right-click frames) to generate integer-snapped position movement" },
    ],
  },
  {
    id: "inspector",
    selector: ".inspector:not(.layers-maximized)",
    placement: "left",
    spotlightPadding: 0,
    spotlightRadius: 8,
    badgeZh: "检查器",
    badgeEn: "Inspector",
    titleZh: "联动改色、滤镜、瓦片与 2D 光照",
    titleEn: "Live Recolor, Tiles & 2D Lighting",
    summaryZh: "顶部四大页签涵盖绘制、引擎标注（判定框/挂点/九宫格）、瓦片地图与 2D PBR 法线打光。",
    summaryEn: "Four tabs cover Paint, Engine metadata (hitboxes/sockets/9-slice), Tilesets, and 2D PBR normal lighting.",
    tips: [
      { keyZh: "联动改色", keyEn: "Live remap", zh: "点击调色板色块编辑时，开启「实时联动替换画布像素」，拖动拾色器即可实时全帧换色", en: "Edit any palette swatch with Live Remap ON to recolor matching pixels across frames live" },
      { keyZh: "滤镜工具", keyEn: "Filters", zh: "顶部「滤镜」菜单内置自动描边、像素投影、一键颜色量化到调色板与孤立像素清理", en: "Use Filters for Outline, Drop Shadow, Quantize to Palette, and isolated pixel cleanup" },
    ],
  },
  {
    id: "hub-and-slicer",
    selector: '[data-tour="project-hub"]',
    placement: "bottom",
    spotlightPadding: 4,
    spotlightRadius: 10,
    badgeZh: "资产工作流",
    badgeEn: "Asset Pipeline",
    titleZh: "项目资产抽屉、质检与精灵表切片",
    titleEn: "Project Assets, Lint & Sheet Slicer",
    summaryZh: "悬浮式项目资产抽屉不会挤动画布，方便多工程快速切换与批量质量检查。",
    summaryEn: "The slide-over Project Assets drawer opens without shifting your canvas and includes built-in asset linting.",
    tips: [
      { keyZh: "资产质检", keyEn: "Asset lint", zh: "打开抽屉切到「质检」页签，可一键检查画布尺寸、显存预算、缺失 Tag、越界判定框与色板规范", en: "Switch to the Lint tab to validate canvas size, VRAM budget, required tags, hitboxes, and palette purity" },
      { keyZh: "精灵表切片", keyEn: "Sheet slicer", zh: "在「文件 → 导入精灵表…」中选择固定网格或智能识别，把精灵表切成动画帧", en: "Use File → Import sprite sheet to split a sheet into frames with Grid or Smart detect" },
    ],
  },
  {
    id: "export",
    selector: '[data-tour="export-btn"]',
    placement: "bottom",
    spotlightPadding: 4,
    spotlightRadius: 999,
    badgeZh: "引擎导出",
    badgeEn: "Export & Sync",
    titleZh: "图集与导出预览",
    titleEn: "Live Atlas Preview & Engine Export",
    summaryZh: "在导出窗口查看图集排布和显存估算。选好帧范围后，点击「预览输出」核对文件路径、尺寸和同名冲突。",
    summaryEn: "Inspect atlas packing and memory use. Choose a frame range and select Preview output to check paths, sizes and existing files.",
    tips: [
      { keyZh: "多引擎预设", keyEn: "Engine presets", zh: "原生支持 Godot / Unity / Unreal / Tiled / LDtk / Aseprite JSON 及 GIF / APNG / WebP", en: "Supports Godot, Unity, Unreal, Tiled, LDtk, Aseprite JSON, plus GIF/APNG/WebP" },
      { keyZh: "随时回看", keyEn: "Reopen anytime", zh: "以后忘掉操作时，随时点击顶部「帮助 → 新手引导与功能导览」即可再次查看", en: "Reopen this guide anytime from Help → Interactive Feature Tour" },
    ],
  },
];

/**
 * Computes a viewport-clamped spotlight rectangle around a measured DOM element.
 * Clamps all four edges independently before deriving width/height so edge clamping
 * never shifts the opposite edge or desynchronizes centering.
 */
export function computeSpotlightRect(
  raw: { left: number; top: number; width: number; height: number },
  viewportWidth: number,
  viewportHeight: number,
  padding = 4,
  minEdge = 2,
): TourRect {
  const left = Math.max(minEdge, Math.floor(raw.left - padding));
  const top = Math.max(minEdge, Math.floor(raw.top - padding));
  const right = Math.min(viewportWidth - minEdge, Math.ceil(raw.left + raw.width + padding));
  const bottom = Math.min(viewportHeight - minEdge, Math.ceil(raw.top + raw.height + padding));
  return {
    x: left,
    y: top,
    width: Math.max(1, right - left),
    height: Math.max(1, bottom - top),
  };
}

export type PopoverPosition = {
  left: number;
  top: number;
  actualPlacement: TourPlacement;
};

/**
 * Computes a viewport-clamped position for the onboarding popover relative to a spotlight rect,
 * automatically flipping if the preferred edge lacks room.
 */
export function computeTourPopoverPosition(
  target: TourRect | null,
  cardWidth: number,
  cardHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  preferred: TourPlacement,
  gap = 14,
  margin = 14,
): PopoverPosition {
  const clampX = (x: number) => Math.max(margin, Math.min(viewportWidth - cardWidth - margin, Math.round(x)));
  const clampY = (y: number) => Math.max(margin, Math.min(viewportHeight - cardHeight - margin, Math.round(y)));

  if (!target || preferred === "center") {
    return {
      left: clampX((viewportWidth - cardWidth) / 2),
      top: clampY((viewportHeight - cardHeight) / 2),
      actualPlacement: "center",
    };
  }

  const fits = (side: Exclude<TourPlacement, "center">) => {
    if (side === "right") return target.x + target.width + gap + cardWidth + margin <= viewportWidth;
    if (side === "left") return target.x - gap - cardWidth >= margin;
    if (side === "bottom") return target.y + target.height + gap + cardHeight + margin <= viewportHeight;
    return target.y - gap - cardHeight >= margin;
  };

  const fallbackOrder: Record<Exclude<TourPlacement, "center">, readonly Exclude<TourPlacement, "center">[]> = {
    right: ["right", "left", "bottom", "top"],
    left: ["left", "right", "bottom", "top"],
    bottom: ["bottom", "top", "left", "right"],
    top: ["top", "bottom", "left", "right"],
  };

  const chosen = fallbackOrder[preferred].find(fits) ?? preferred;
  const cx = target.x + target.width / 2 - cardWidth / 2;
  const cy = target.y + target.height / 2 - cardHeight / 2;

  if (chosen === "right") {
    return { left: clampX(target.x + target.width + gap), top: clampY(cy), actualPlacement: "right" };
  }
  if (chosen === "left") {
    return { left: clampX(target.x - gap - cardWidth), top: clampY(cy), actualPlacement: "left" };
  }
  if (chosen === "bottom") {
    return { left: clampX(cx), top: clampY(target.y + target.height + gap), actualPlacement: "bottom" };
  }
  return { left: clampX(cx), top: clampY(target.y - gap - cardHeight), actualPlacement: "top" };
}

export type SplashDockTransform = {
  dx: number;
  dy: number;
  scale: number;
};

/**
 * Computes the exact GPU translate3d + scale delta to fly a centered splash logo
 * (`baseSize × baseSize`) seamlessly onto a target logo rect (e.g. `.titlebar-brand img`).
 */
export function computeSplashDockTransform(
  viewportWidth: number,
  viewportHeight: number,
  target: TourRect | null,
  baseSize = 72,
): SplashDockTransform {
  const safeBase = Math.max(1, baseSize);
  const startCx = viewportWidth / 2;
  const startCy = viewportHeight / 2;
  const rect = target ?? { x: 17, y: 12, width: 16, height: 16 };
  const endCx = rect.x + rect.width / 2;
  const endCy = rect.y + rect.height / 2;
  return {
    dx: Number((endCx - startCx).toFixed(2)),
    dy: Number((endCy - startCy).toFixed(2)),
    scale: Number((Math.max(4, rect.width) / safeBase).toFixed(4)),
  };
}
