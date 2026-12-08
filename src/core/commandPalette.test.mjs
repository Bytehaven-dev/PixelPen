import test from "node:test";
import assert from "node:assert/strict";
import { filterCommandItems, scoreCommandMatch } from "./commandPalette.ts";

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
