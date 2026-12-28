import test from "node:test";
import assert from "node:assert/strict";
import { filterCommandItems, menuAliases, menuCommandLeaves, scoreCommandMatch, uniqueMenuCommands } from "./commandPalette.ts";

const sample = [
  { id: "1", title: "导出与引擎预设", category: "文件", shortcut: "Ctrl+E", keywords: "export profile" },
  { id: "2", title: "新建图层", category: "图层", shortcut: "Ctrl+Shift+N", keywords: "new layer" },
  { id: "3", title: "向下合并", category: "图层", shortcut: "Ctrl+M", keywords: "merge down" },
  { id: "4", title: "铅笔", category: "工具", shortcut: "B", keywords: "pencil brush" },
  { id: "5", title: "锁定动作", category: "编辑", disabled: true },
];

test("scoreCommandMatch ranks exact and prefix hits ahead of fuzzy and metadata hits", () => {
  const exact = scoreCommandMatch(sample[3], "铅笔");
  const fuzzy = scoreCommandMatch(sample[1], "新层");
  const keyword = scoreCommandMatch(sample[0], "export");
  assert.ok(exact !== null && fuzzy !== null && keyword !== null);
  assert.ok(exact > fuzzy);
  assert.ok(exact > keyword);
  assert.equal(scoreCommandMatch(sample[3], "不存在的命令"), null);
});

test("filterCommandItems excludes disabled items by default and supports multi-token search", () => {
  assert.equal(filterCommandItems(sample, "").length, 4);
  assert.equal(filterCommandItems(sample, "", { includeDisabled: true }).length, 5);

  const merged = filterCommandItems(sample, "图层 合并");
  assert.deepEqual(merged.map((x) => x.id), ["3"]);

  const shortcutHit = filterCommandItems(sample, "ctrl+e");
  assert.equal(shortcutHit[0]?.id, "1");
});

test("menu aliases share one searchable command but never swallow a same-name action", () => {
  const primary = sample[0];
  const engine = { ...primary, category: "引擎", keywords: "sync" };
  const other = { ...primary, id: "other", category: "动作" };
  const commands = uniqueMenuCommands([primary, engine, other]);
  assert.deepEqual(commands.map(c => c.id), [primary.id, other.id]);
  for (const keyword of ["文件", "引擎", "sync", "profile"]) {
    assert.equal(filterCommandItems(commands, keyword)[0].id, primary.id);
  }
  assert.equal(uniqueMenuCommands([{ ...primary, disabled: true }, engine])[0].category, "引擎");
  assert.equal(primary.keywords, "export profile");
});

test("a shortcut matches the exact binding, including secondary bindings and custom keys", () => {
  const check = { title: "Grayscale value check", category: "View", shortcut: "V" };
  const flip = { title: "Flip vertically", category: "Canvas" };
  const redo = { title: "Redo", category: "Edit", shortcut: "Ctrl+Y / Ctrl+Shift+Z" };
  const commands = [flip, check, redo];
  assert.deepEqual(filterCommandItems(commands, "v"), [check]);
  assert.ok(scoreCommandMatch(check, "V") > scoreCommandMatch(flip, "V"));
  for (const chord of ["Ctrl+Y", "CTRL + shift + z", "Ctrl+Y / Ctrl+Shift+Z"]) {
    assert.deepEqual(filterCommandItems(commands, chord), [redo]);
  }
  for (const query of ["Ctrl+Shift+Z Edit", "Edit Ctrl + Shift + Z"]) {
    assert.deepEqual(filterCommandItems(commands, query), [redo]);
  }
  for (const chord of ["Ctrl+Z", "Shift+Z", "Ctrl+S", "Ctrl+Shift+Y"]) {
    assert.equal(scoreCommandMatch(redo, chord), null);
    assert.deepEqual(filterCommandItems(commands, chord), []);
  }
  const remapped = { ...check, shortcut: "F8" };
  assert.deepEqual(filterCommandItems([flip, remapped], "v", { boundShortcut: "V" }), []);
  assert.deepEqual(filterCommandItems([flip, remapped], "f8"), [remapped]);
});

test("disabled full titles, bilingual aliases and chords block fuzzy fallbacks before filtering", () => {
  const capture = { title: "捕获印章笔刷", category: "编辑", shortcut: "Ctrl+B", disabled: true, aliases: ["Capture stamp"] };
  const hub = { title: "项目资产", category: "视图", shortcut: "Ctrl+Shift+B" };
  const undo = { title: "撤销", category: "编辑", disabled: true, aliases: ["Undo"] };
  const align = { title: "Align frames…", category: "Animation", keywords: "ground pivot" };
  const entries = [hub, capture, undo, align, { ...hub, title: "Capture stamp library" }];
  for (const query of ["ctrl+B", "捕获印章笔刷", " Capture   stamp… ", "Undo", "撤销"]) {
    assert.deepEqual(filterCommandItems(entries, query), []);
  }
  assert.equal(filterCommandItems(entries, "Undo", { includeDisabled: true })[0], undo);
  assert.deepEqual(filterCommandItems([{ ...capture, disabled: false }, hub], "Ctrl+B").map(x => x.title), [capture.title]);
  assert.equal(filterCommandItems([{ ...undo, disabled: false }, align], "undo")[0].title, "撤销");
});

test("recursive menu paths inherit disabled parents and keywords, keeping action IDs, state and callbacks", () => {
  let called = 0;
  const action = () => { called++; };
  const leaf = { text: "Capture baseline", action, checked: true, commandId: "baseline", keywords: "snapshot" };
  const leaves = menuCommandLeaves([["View", [
    null, { text: "Compare artwork", disabled: true, action, keywords: "wipe",
      children: [{ text: "Frames", children: [null, leaf, { text: "No action" }] }] },
    { text: "Workspace layout", children: [{ text: "Pin layers", action }, { text: "Pin layers", action }] },
  ]]]);
  assert.equal(leaves.length, 3);
  assert.equal(leaves[0].category, "View › Compare artwork › Frames");
  assert.equal(leaves[0].id, "action:baseline");
  assert.equal(leaves[0].disabled, true);
  assert.equal(leaves[0].entry.checked, true);
  assert.equal(leaves[0].keywords, "wipe snapshot");
  assert.equal(leaves[1].disabled, false);
  assert.ok(leaves[1].keywords.includes("工作区布局"));
  assert.notEqual(leaves[1].id, leaves[2].id);
  assert.equal(called, 0);
  leaves[1].run();
  assert.equal(called, 1);
});

test("common names work in both languages, and aliases of a merged menu entry remain exact", () => {
  const pairs = [
    ["项目资产", "项目抽屉"], ["Project assets", "项目资产"], ["3×3 平铺", "Tiled preview"],
    ["3×3 tile wrap", "平铺预览"], ["历史记录", "History"], ["Export and engine profiles", "导出"],
    ["固定图层面板", "Pin layers"], ["Reset layout", "恢复默认布局"], ["导入精灵表…", "Import sprite sheet"],
  ];
  for (const [title, query] of pairs) {
    const item = { title, category: "View", aliases: menuAliases(title, undefined, new Map()) };
    const partial = { title: query + " settings", category: "Settings" };
    assert.equal(filterCommandItems([partial, item], query)[0], item);
  }
  const [merged] = uniqueMenuCommands([{ ...sample[0], disabled: true, aliases: ["Export"] },
    { ...sample[0], title: "Engine output", category: "Engine", aliases: ["Output"] }]);
  assert.equal(merged.title, "Engine output");
  assert.ok(merged.aliases.includes("Export") && merged.aliases.includes("Output"));
});
