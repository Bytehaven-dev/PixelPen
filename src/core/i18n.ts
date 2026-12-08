import type { Locale } from "./settings";

const zh = {
  "common.cancel": "取消",
  "common.close": "关闭",
  "common.confirm": "确认",
  "common.reset": "恢复默认",
  "common.save": "保存",
  "document.new": "新建工程",
  "document.open": "打开工程",
  "document.recent": "最近打开",
  "document.untitled": "未命名精灵",
  "edit.redo": "重做",
  "edit.undo": "撤销",
  "history.initial": "初始状态",
  "history.step": "第 {step} 步",
  "history.snapshot": "快照 {slot}",
  "history.title": "历史记录",
  "import.aseprite": "导入 Aseprite 工程",
  "import.gif": "导入 GIF 动画",
  "import.smartSheet": "智能切片",
  "inspector.drawing": "绘制",
  "inspector.engine": "引擎",
  "inspector.lighting": "光照",
  "inspector.tiles": "瓦片",
  "settings.canvas": "默认画布",
  "settings.checker": "棋盘背景",
  "settings.checker.dark": "深色",
  "settings.checker.light": "浅色",
  "settings.checker.slate": "石板灰",
  "settings.language": "语言",
  "settings.recoveryInterval": "恢复快照间隔（秒）",
  "settings.recoveryOff": "关闭定时快照",
  "settings.shortcuts": "快捷键",
  "settings.title": "偏好设置",
  "update.autoCheck": "启动时自动检查更新",
  "update.available": "发现新版本",
  "update.check": "检查更新",
  "update.checking": "正在连接 GitHub Releases 检查更新…",
  "update.currentVersion": "当前版本",
  "update.devNotice": "当前为本地开发构建，无法执行应用内安装，可前往 GitHub Releases 查看发布包。",
  "update.downloading": "正在下载更新包…",
  "update.installNow": "下载并安装",
  "update.installing": "正在验证签名并启动安装程序…",
  "update.later": "稍后提醒",
  "update.newVersion": "最新版本",
  "update.noNotes": "该版本未附带更新说明。",
  "update.openRelease": "前往 GitHub Releases",
  "update.portableNotice": "当前为便携版（PixelPen.exe），不支持原地覆盖安装，请前往 GitHub Releases 下载新版。",
  "update.retry": "重试",
  "update.title": "软件更新",
  "update.toastAvailable": "发现新版本 v{version} · 可在「帮助 → 检查更新」中查看",
  "update.upToDate": "当前已是最新版本。",
  "view.split": "双视口",
  "view.valueCheck": "灰度明度检视",
  "workspace.batchSync": "批量同步",
  "workspace.scan": "扫描工程目录",
  "workspace.title": "项目资产",
};

export type TranslationKey = keyof typeof zh;
export type TranslationParams = Readonly<Record<string, string | number>>;

const en: Record<TranslationKey, string> = {
  "common.cancel": "Cancel",
  "common.close": "Close",
  "common.confirm": "Confirm",
  "common.reset": "Reset to defaults",
  "common.save": "Save",
  "document.new": "New project",
  "document.open": "Open project",
  "document.recent": "Recent files",
  "document.untitled": "Untitled sprite",
  "edit.redo": "Redo",
  "edit.undo": "Undo",
  "history.initial": "Initial state",
  "history.step": "Step {step}",
  "history.snapshot": "Snapshot {slot}",
  "history.title": "History",
  "import.aseprite": "Import Aseprite project",
  "import.gif": "Import animated GIF",
  "import.smartSheet": "Smart slice",
  "inspector.drawing": "Drawing",
  "inspector.engine": "Engine",
  "inspector.lighting": "Lighting",
  "inspector.tiles": "Tiles",
  "settings.canvas": "Default canvas",
  "settings.checker": "Checkerboard background",
  "settings.checker.dark": "Dark",
  "settings.checker.light": "Light",
  "settings.checker.slate": "Slate",
  "settings.language": "Language",
  "settings.recoveryInterval": "Recovery snapshot interval (seconds)",
  "settings.recoveryOff": "Disable scheduled snapshots",
  "settings.shortcuts": "Keyboard shortcuts",
  "settings.title": "Preferences",
  "update.autoCheck": "Check for updates automatically on startup",
  "update.available": "Update available",
  "update.check": "Check for updates",
  "update.checking": "Checking GitHub Releases for updates…",
  "update.currentVersion": "Current version",
  "update.devNotice": "Running a local development build. In-app installation is disabled; open GitHub Releases to browse packages.",
  "update.downloading": "Downloading update…",
  "update.installNow": "Download and install",
  "update.installing": "Verifying signature and launching installer…",
  "update.later": "Later",
  "update.newVersion": "Latest version",
  "update.noNotes": "No release notes were provided for this version.",
  "update.openRelease": "Open GitHub Releases",
  "update.portableNotice": "You are running the portable build (PixelPen.exe). Download the new release manually from GitHub Releases.",
  "update.retry": "Retry",
  "update.title": "Software Update",
  "update.toastAvailable": "Update v{version} available · Open Help → Check for updates",
  "update.upToDate": "You are already on the latest version.",
  "view.split": "Split view",
  "view.valueCheck": "Grayscale value check",
  "workspace.batchSync": "Batch sync",
  "workspace.scan": "Scan project folder",
  "workspace.title": "Project assets",
};

const dictionary: Record<Locale, Record<TranslationKey, string>> = { "zh-CN": zh, "en-US": en };
let activeLocale: Locale = "zh-CN";

export function getLocale(): Locale {
  return activeLocale;
}

export function setLocale(locale: Locale): void {
  activeLocale = locale;
}

export function t(key: TranslationKey, params?: TranslationParams): string {
  const message = dictionary[activeLocale][key];
  return params ? message.replace(/\{(\w+)\}/g, (placeholder, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : placeholder) : message;
}
