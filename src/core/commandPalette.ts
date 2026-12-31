import type { EditChannel } from "./materialControls";
import type { Locale } from "./settings";

export type CommandPaletteItem = {
  id: string;
  title: string;
  category: string;
  shortcut?: string;
  keywords?: string;
  aliases?: readonly string[];
  defaultForGroup?: string;
  checked?: boolean;
  disabled?: boolean;
  run: () => void;
};

/** Exact bilingual names keep editing ahead of partial matches and same-name actions. */
export function materialEditorCommands(is3D: boolean, locale: Locale) {
  const en = locale === "en-US";
  const category = (is3D ? "3D" : "2D") + (en ? " material" : " 材质");
  function entry(key: EditChannel | undefined, zh: string, english: string, ...names: string[]) {
    return { id: "material:" + (key ?? "editor"), key, category,
      title: en ? english : zh, aliases: [zh, english, ...names] };
  }
  const commands = [
    entry(undefined, "材质与光照", "Materials & lighting", "材质", "材质属性", "编辑材质", "材质工作区", "光照", "编辑光照",
      "material", "materials", "material properties", "edit material", "lighting", "light", "PBR"),
    entry("normal", "编辑法线", "Edit normals", "法线", "法线贴图", "手绘法线", "法线画笔",
      "normal", "normals", "normal map", "edit normal", "edit normal map", "normal brush"),
    entry("diffuse", is3D ? "编辑底色" : "编辑基础色", "Edit base color", "基础色", "底色", "base", "base color", "diffuse", "albedo"),
    entry("emission", "编辑自发光", "Edit emission", "自发光", "emission", "emissive"),
  ];
  if (is3D) commands.push(
    entry("height", "编辑高度", "Edit height", "高度", "高度图", "height", "height map"),
    entry("roughness", "编辑粗糙度", "Edit roughness", "粗糙度", "roughness"),
    entry("metallic", "编辑金属度", "Edit metallic", "金属度", "金属感", "metallic", "metalness"),
    entry("ao", "编辑环境光遮蔽", "Edit ambient occlusion", "遮蔽", "环境遮蔽", "环境光遮蔽", "AO", "ambient occlusion"),
  );
  else commands.push(entry("specular", "编辑高光", "Edit specular", "高光", "specular", "highlights"));
  return commands;
}

type MenuNode<T> = {
  text: string;
  action?: () => void;
  commandId?: string;
  keywords?: string;
  disabled?: boolean;
  children?: readonly (T | null)[];
};

/** Follow the same leaf actions as the popup, carrying the full path through nested submenus. */
export function menuCommandLeaves<T extends MenuNode<T>>(menus: readonly (readonly [string, readonly (T | null)[]])[]) {
  const leaves: { entry: T; parent?: T; category: string; id: string; disabled: boolean; keywords: string; run: () => void }[] = [];
  function visit(nodes: readonly (T | null)[], category: string, path: string, blocked: boolean, inherited: string, parent?: T) {
    nodes.forEach((entry, index) => {
      if (!entry) return;
      const disabled = blocked || !!entry.disabled;
      const keywords = [inherited, entry.keywords].filter(Boolean).join(" ");
      const position = path + ":" + index;
      if (entry.children?.length) {
        const branchNames = menuGroups.get(entry.text) ?? [];
        visit(entry.children, category + " › " + entry.text, position, disabled, [keywords, ...branchNames].filter(Boolean).join(" "), entry);
      } else if (entry.action) {
        const id = entry.commandId ? "action:" + entry.commandId : position + ":" + entry.text;
        leaves.push({ entry, parent, category, id, disabled, keywords, run: entry.action });
      }
    });
  }
  for (const [category, nodes] of menus) visit(nodes, category, "menu:" + category, false, "");
  return leaves;
}

function indexNames(groups: string[][]) {
  return new Map(groups.flatMap(names => names.map(name => [name, names] as const)));
}

// Also index names used outside the menus (title bar, shortcut editor and layout controls).
const menuNames = indexNames([
  ["项目资产", "项目抽屉", "Project assets", "Project drawer"],
  ["3×3 平铺", "3×3 tile wrap", "平铺预览", "Tiled preview", "3x3 平铺", "3x3 tile wrap"],
  ["关闭", "Off", "关闭对称", "Symmetry off"],
  ["水平", "Horizontal", "水平对称", "Horizontal symmetry"],
  ["垂直", "Vertical", "垂直对称", "Vertical symmetry"],
  ["十字四向", "Four-way", "四向对称", "Four-way symmetry"],
  ...[4, 6, 8, 12].map(n => [`径向 ${n}`, `径向${n}`, `Radial ${n}`, `Radial${n}`]),
  ["万花筒镜像", "Kaleidoscope mirror"], ["居中参考线", "Center guides", "对称轴居中", "Center symmetry"],
  ["显示参考线", "Show ruler guides", "Show guides"],
  ["移动时吸附到参考线", "Snap to guides"], ["锁定参考线", "Lock guides"],
  ["添加垂直中线", "Add vertical center guide"], ["添加水平中线", "Add horizontal center guide"],
  ["添加十字中线", "Add center crosshair guides"], ["清除全部参考线", "Clear all guides"],
  ["Agent 作画前后对比", "Compare Agent edits"], ["作品检查与用色分析", "Artwork inspection and color usage"],
  ["帧差异高亮检查", "Frame diff highlight"], ["悬浮参考图板", "Floating reference board"],
  ["2D 光照预览", "2D lighting preview"],
  ["历史记录", "历史", "操作历史", "History", "Edit history"],
  ["导出与引擎预设", "Export and engine profiles", "导出", "Export"],
  ["导出当前帧 PNG", "Export current frame as PNG", "导出 PNG", "单张 PNG", "单帧 PNG", "导出图片", "Export PNG", "Save as PNG", "Single PNG"],
  ["导入精灵表", "Import sprite sheet", "固定网格", "Fixed grid"],
  ["打开或导入", "Open or import", "打开工程", "Open project", "导入 GIF 动画", "Import animated GIF"],
  ["工程还原点", "Restore points", "还原点"],
  ["下一个工程", "Next project", "切换工程", "Switch project"],
  ["标准布局", "Standard layout"], ["绘制布局", "Drawing layout"],
  ["动画布局", "Animation layout"], ["场景布局", "Scene layout"],
  ["检查器跟随工具和图层", "Follow tools and layers"], ["固定图层面板", "Pin layers"],
  ["最大化图层面板", "Maximize layers"], ["恢复默认布局", "Reset layout"],
]);

// A submenu contributes searchable keywords, never exact aliases for its children.
const menuGroups = indexNames([
  ["多轴对称", "Symmetry"], ["标尺参考线", "Ruler guides"], ["工作区布局", "Workspace layout"],
  ["导入与模板", "Import & templates", "导入", "模板"],
  ["批量与还原", "Batch save & restore"], ["导出", "Export"], ["标签页", "Tabs", "标签", "Tab"],
  ["选区", "Selection"], ["变换", "Transform"], ["印章与素材", "Stamps & library"],
  ["旋转与翻转", "Rotate & flip", "旋转", "翻转"], ["平铺与等距", "Wrap & isometric"],
  ["编组与效果", "Groups & effects"], ["合并", "Merge"],
  ["效果", "Effects"], ["色彩调整", "Color adjustments"], ["杂点清理", "Cleanup"],
  ["网格与辅助", "Grid & guides"], ["画面检查", "Inspect & preview"], ["外观与底纹", "Appearance & backdrop"],
]);

export function menuAliases(title: string, shortcut: string | undefined, names: ReadonlyMap<string, readonly string[]>) {
  const label = title.replace(/(?:…|\.\.\.)$/, "");
  const binding = (shortcut && names.get(shortcut)) || names.get(label);
  return [...new Set([...(binding ?? []), ...(menuNames.get(label) ?? [])])];
}

/** Menu aliases share an action ID. Identical labels or key bindings alone are not aliases. */
export function uniqueMenuCommands<T extends CommandPaletteItem>(entries: readonly T[]): T[] {
  const byId = new Map<string, T>();
  for (const entry of entries) {
    const first = byId.get(entry.id);
    if (!first) {
      byId.set(entry.id, entry);
      continue;
    }
    const primary = first.disabled && !entry.disabled ? entry : first;
    const alias = primary === first ? entry : first;
    byId.set(entry.id, { ...primary,
      aliases: [...new Set([...(primary.aliases ?? []), alias.title, ...(alias.aliases ?? [])])],
      keywords: [primary.keywords, alias.title, alias.category, alias.keywords].filter(Boolean).join(" "),
    });
  }
  return [...byId.values()];
}

type SearchableItem = Pick<CommandPaletteItem, "title" | "category" | "shortcut" | "keywords" | "aliases" | "disabled" | "defaultForGroup">;

function nameKey(value: string) {
  return value.trim().toLowerCase().replace(/(?:…|\.\.\.)$/, "").replace(/\s+/g, " ");
}

function nameScore(item: SearchableItem, name: string) {
  if (nameKey(item.title) === name || item.aliases?.some(alias => nameKey(alias) === name)) return 3000;
  if (item.defaultForGroup && menuGroups.get(item.defaultForGroup)?.some(alias => nameKey(alias) === name)) return 1500;
  return 0;
}

function shortcutKey(value: string) {
  return value.trim().toLowerCase().replace(/\s*\+\s*/g, "+");
}

function exactShortcut(item: SearchableItem, key: string) {
  if (!item.shortcut) return false;
  const label = shortcutKey(item.shortcut);
  return label === key || label.split(/\s+\/\s+/).includes(key);
}

const chordPrefix = /^(?:ctrl|control|cmd|command|meta|shift|alt|option)\s*\+/i;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function subsequenceScore(haystack: string, needle: string, base: number, floor: number): number | null {
  let cursor = 0;
  let score = base;
  let consecutive = 0;

  for (let i = 0; i < needle.length; i++) {
    const ch = needle[i];
    const found = haystack.indexOf(ch, cursor);
    if (found < 0) return null;
    if (found === cursor && i > 0) {
      consecutive++;
      score += 18 * consecutive;
    } else {
      consecutive = 0;
      score -= Math.min(found - cursor, 16) * 2;
    }
    if (found === 0 || /[\s·/()\-_]/.test(haystack[found - 1])) {
      score += 12;
    }
    cursor = found + 1;
  }

  return Math.max(floor, score);
}

/** Computes a fuzzy relevance score for a command palette item, or null when unmatched. */
export function scoreCommandMatch(item: SearchableItem, query: string, navigation = false): number | null {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return 0;
  if (exactShortcut(item, shortcutKey(trimmed))) return 4000;
  const direct = nameScore(item, nameKey(trimmed));
  if (direct) return direct;

  const title = item.title.toLowerCase();
  const meta = [item.keywords ?? "", item.category, ...(item.aliases ?? [])].join(" ").toLowerCase();
  const tokens = (navigation ? trimmed : shortcutKey(trimmed)).split(/\s+/).filter(Boolean);
  let total = 0;

  for (const token of tokens) {
    if (!navigation && chordPrefix.test(token)) {
      if (!exactShortcut(item, token)) return null;
      total += 1200;
      continue;
    }
    if (title === token) {
      total += 1200;
      continue;
    }
    if (title.startsWith(token)) {
      total += 900;
      continue;
    }
    const wordBoundary = new RegExp(`(?:^|[\\s·/()\\-_])${escapeRegExp(token)}`);
    if (wordBoundary.test(title)) {
      total += 750;
      continue;
    }
    const titleIndex = title.indexOf(token);
    if (titleIndex >= 0) {
      total += 600 - Math.min(titleIndex, 100);
      continue;
    }
    const metaIndex = meta.indexOf(token);
    if (metaIndex >= 0) {
      total += 380 - Math.min(metaIndex, 100);
      continue;
    }
    const titleFuzzy = subsequenceScore(title, token, 220, 40);
    if (titleFuzzy !== null) {
      total += Math.min(480, titleFuzzy);
      continue;
    }
    const metaFuzzy = subsequenceScore(meta, token, 120, 20);
    if (metaFuzzy !== null) {
      total += Math.min(260, metaFuzzy);
      continue;
    }
    return null;
  }

  // Keep an exact phrase above a long series of partial word hits.
  return total / tokens.length;
}

/** Filters and ranks command palette entries for the given search query. */
export function filterCommandItems<T extends SearchableItem>(
  items: readonly T[],
  query: string,
  options: { includeDisabled?: boolean; inScope?: (entry: T) => boolean; boundShortcut?: string; navigation?: boolean } = {},
): T[] {
  const visible = items.filter(item => (options.includeDisabled || !item.disabled) && (!options.inScope || options.inScope(item)));
  if (!query.trim()) return visible;

  // Resolve intent before hiding disabled/out-of-scope rows. A missing Ctrl+B must never
  // select Ctrl+Shift+B, and a disabled Undo must not fall through to a fuzzy match.
  if (!options.navigation) {
    const key = shortcutKey(options.boundShortcut ?? query);
    if (options.boundShortcut || items.some(item => exactShortcut(item, key))) {
      return visible.filter(item => exactShortcut(item, key));
    }
    const name = nameKey(query);
    // A disabled group default must not leave a destructive sibling as the Enter target.
    const best = name && items.reduce((score, item) => Math.max(score, nameScore(item, name)), 0);
    if (best && !visible.some(item => nameScore(item, name) === best)) return [];
  }

  const scored: Array<{ item: T; score: number; index: number }> = [];
  for (let index = 0; index < visible.length; index++) {
    const item = visible[index];
    const score = scoreCommandMatch(item, query, options.navigation);
    if (score !== null) {
      scored.push({ item, score, index });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map(({ item }) => item);
}
