import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { actionGroups, createMacroDraft, createMacroPreview, installPack, macroFromDraft, parseActionPack, parseMacroFile,
  previewAction, readMacroLibrary, saveAction, writesFiles } from "./macros.ts";

const pack = parseActionPack(readFileSync(new URL("../../examples/sprite-tools.pxpack.json", import.meta.url), "utf8"));
const blank = () => readMacroLibrary(null);
const sync = { kind: "syncAllProfiles" };
const trim = { kind: "autoTrim", margin: 2 };
const action = { name: "Tidy", steps: [trim] };

test("legacy macros load with a BOM, no name, or an empty draft", () => {
  assert.deepEqual(parseMacroFile('\uFEFF{"name":"","steps":[]}'), { name: "", steps: [] });
  assert.deepEqual(parseMacroFile(JSON.stringify(action)), action);
  assert.throws(() => parseMacroFile("["), /JSON/);
});

test("drafts preserve repeated steps in execution order and skip disabled defaults", () => {
  const [double] = pack.actions;
  const draft = createMacroDraft(double);
  assert.equal(new Set(draft.steps.map((row) => row.id)).size, draft.steps.length);
  assert.deepEqual(macroFromDraft(draft), double);
  assert.deepEqual(macroFromDraft({ ...draft, steps: draft.steps.slice(1) }).steps, double.steps.slice(1));
  assert.equal(draft.steps.filter((row) => row.definition.kind === "outline").length, 2);
});

test("invalid steps and native parameter errors fail before loading a pack", () => {
  for (const item of [{ kind: "runScript" }, { ...trim, margin: -1 }, { kind: "cleanup", maxIslandSize: 1.5 },
    { ...pack.actions[0].steps[0], color: "#abcd" }, { ...pack.actions[0].steps[0], connectivity: 6 },
    { kind: "generateNormals", bevel: 0 }, { kind: "generateNormals", bevel: 17 }]) {
    assert.throws(() => parseActionPack(JSON.stringify({ ...pack, actions: [action, { name: "bad", steps: [trim, item] }] })), /第 2 个动作.*第 2 步/);
  }
  assert.deepEqual(parseMacroFile(JSON.stringify({ ...action, steps: [{ ...trim, extra: "ignored" }] })), action);
});

test("packs reject duplicate actions, unrecognized formats and excessive steps", () => {
  for (const bad of [{ format: "other" }, { id: "../other" }, { actions: [] }, { actions: [action, action] },
    { actions: [{ ...action, steps: Array(65).fill(trim) }] }, { actions: [{ name: " ", steps: [trim] }] }]) {
    assert.throws(() => parseActionPack(JSON.stringify({ ...pack, ...bad })));
  }
});

test("preview drops every export without mutating the runnable action", () => {
  const steps = [sync, ...pack.actions[0].steps, sync, trim, sync];
  const work = { name: "Preview", steps };
  const preview = previewAction(work);
  assert.deepEqual(preview.steps, [...pack.actions[0].steps, trim]);
  assert.equal(writesFiles(work), true);
  assert.equal(writesFiles(preview), false);
  assert.deepEqual(previewAction({ name: "Sync", steps: [sync] }).steps, []);
});

test("automatic previews coalesce edits, serialize native work and publish only the latest project", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = [], results = [];
  const preview = createMacroPreview((doc, effects, path) => {
    const work = Promise.withResolvers();
    calls.push({ doc, effects, path, ...work });
    return work.promise;
  });
  const first = { id: 1 }, second = { id: 2 };
  const request = (doc, steps) => preview.request(doc, { name: "test", steps }, (value) => results.push(value));
  request(first, [trim]);
  request(first, [sync, trim, sync]);
  t.mock.timers.tick(150);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].effects.steps, [trim]);
  assert.equal(calls[0].path, undefined);
  request(first, [{ ...trim, margin: 3 }]);
  t.mock.timers.tick(150);
  request(second, [sync, { ...trim, margin: 4 }, sync, trim]);
  t.mock.timers.tick(150);
  assert.equal(calls.length, 1);
  calls[0].resolve(first);
  await Promise.resolve();
  assert.deepEqual(results, []);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].doc, second);
  assert.deepEqual(calls[1].effects.steps, [{ ...trim, margin: 4 }, trim]);
  calls[1].resolve(second);
  await Promise.resolve();
  assert.deepEqual(results, [{ after: second }]);
});

test("disabled, export-only and closed previews neither run nor publish stale errors", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls = [], results = [];
  const preview = createMacroPreview(() => {
    const work = Promise.withResolvers();
    calls.push(work);
    return work.promise;
  });
  const request = (doc, steps) => {
    preview.request(doc, { name: "", steps }, (value) => results.push(value));
    t.mock.timers.tick(150);
  };
  request(null, [trim]);
  request({}, []);
  request({}, [sync, sync]);
  assert.equal(calls.length, 0);
  request({}, [trim]);
  request({}, [trim, trim]);
  preview.cancel();
  calls[0].reject(new Error("closed"));
  await Promise.resolve();
  assert.equal(calls.length, 1);
  assert.deepEqual(results, []);
  request({}, [trim]);
  calls[1].reject(new Error("bad step"));
  await Promise.resolve();
  assert.deepEqual(results, [{ error: "bad step" }]);
});

test("disabling packs removes their commands, replacement keeps them disabled and leaves local copies alone", () => {
  const shelf = installPack(saveAction(blank(), pack.actions[0], null, "en-US"), pack);
  const commands = (library) => actionGroups(library, "en-US").filter((group) => group.key.startsWith("pack:"));
  assert.deepEqual(commands(shelf)[0].actions, pack.actions);
  const off = { ...shelf, packs: [{ ...shelf.packs[0], enabled: false }] };
  const updated = installPack(off, { ...pack, version: "2", actions: [action] });
  assert.equal(updated.packs.length, 1);
  assert.deepEqual(commands(updated), []);
  assert.deepEqual(updated.packs[0].actions, [action]);
  assert.deepEqual(updated.saved, [pack.actions[0]]);
  assert.deepEqual(readMacroLibrary(JSON.stringify(updated)), updated);
});

test("local save supports rename, rejects collisions and does not overwrite the previous version", () => {
  const shelf = saveAction(blank(), action, null, "en-US");
  assert.throws(() => saveAction(shelf, { ...action, name: " Tidy " }, null, "en-US"), /different/);
  const updated = saveAction(shelf, { name: "Renamed", steps: [sync, trim] }, shelf.saved[0], "en-US");
  assert.deepEqual(updated.saved, [{ name: "Renamed", steps: [sync, trim] }]);
  assert.deepEqual(shelf.saved, [action]);
});

test("a malformed local entry does not hide valid actions or enable a broken pack", () => {
  const library = readMacroLibrary(JSON.stringify({ saved: [null, action, action], packs: [{ enabled: true, name: "x" }, pack] }));
  assert.deepEqual(library.saved, [action]);
  assert.deepEqual(library.packs, [{ ...pack, enabled: false }]);
  assert.deepEqual(readMacroLibrary("broken"), blank());
  const templates = actionGroups(blank(), "zh-CN")[1].actions;
  assert.equal(templates.length, 4);
  for (const template of templates) assert.deepEqual(parseMacroFile(JSON.stringify(template)), template);
});
