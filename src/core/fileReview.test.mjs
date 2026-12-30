import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import * as bridge from "./bridge.ts";
import { archiveUpgradeReasons, clippedLayers } from "./fileReview.ts";
import { runImportQueue } from "./fileImportQueue.ts";
import { toAppError } from "./errors.ts";
import { project, raster } from "./layers/projectFixture.mjs";
import { pathKey } from "./projectAssets.ts";
import { createWorkspace, isTabDirty, markDirty, openTab } from "./workspace.ts";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.includes("/src/app/") && specifier.startsWith(".") && !specifier.endsWith(".ts")) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});
const { createProjectWriter, queueFile } = await import("../app/files.ts");
const { createAgentBridge } = await import("../app/agentBridge.ts");
hooks.deregister();

const original = "C:/art/A.pxp", copy = "C:/copies/A-v2.pxp";
const upgrade = { code: "CONFLICT", message: "localized", detail: { archiveUpgrade: ["normalInvertY", "socketFrameOrder"] } };
const doc = project([raster("a", { name: "山" }), raster("b", { name: "山" })],
  Array.from({ length: 5 }, () => ({ a: "p" })), { p: [5, 8, 1, 255] }, {
    format: "pixel-pen", version: 1, name: "A", audioTrack: { path: "sound/a.wav" },
  });
function ipc(t, invoke) {
  const before = globalThis.window;
  globalThis.window = { __TAURI_INTERNALS__: { invoke } };
  t.after(() => { if (before === undefined) delete globalThis.window; else globalThis.window = before; });
}

function setup(t, answer, chooseCopy = async () => ({ ok: true, value: { path: copy, diskVersion: bridge.FILE_MISSING } })) {
  const queue = new Map(), writingPaths = new Set(), writes = [], reviews = [], completed = [];
  let state = openTab(createWorkspace(), { id: "a", path: original, diskVersion: "v1-stamp", doc, dirty: true });
  const tab = () => state.tabs[0];
  ipc(t, (command, packet, options) => {
    assert.equal(command, "save_project_file");
    const { destination, diskVersion, doc } = bridge.decodeProjectPacket(packet);
    const approved = options?.headers?.["x-pixelpen-upgrade-v1"];
    writes.push([destination, diskVersion, approved, doc.audioTrack.path]);
    if (!approved && destination === original) throw upgrade;
    return "v2-stamp";
  });
  const write = createProjectWriter({
    queue, writingPaths, tab, label: zh => zh, currentDoc: item => item.doc, drawing: () => false,
    enqueueFile: (...args) => queueFile(queue, ...args),
    checkWritePath: path => ({ ok: true, value: pathKey(path) }),
    persistProject: (_id, ...args) => bridge.saveProject(...args),
    chooseCopy, choose: async () => ({ ok: true, value: { path: original, diskVersion: "picker" } }),
    reviewUpgrade: async (path, reasons) => { reviews.push([path, reasons]); return answer(); },
    updateWorkspace: update => { state = update(state); },
    onSaved: async (_snapshot, path) => { completed.push(path); },
    flagConflict: assert.fail, syncDocument: assert.fail,
  });
  return { tab, write, writes, reviews, completed, writingPaths, edit: () => { state = markDirty(state, "a"); } };
}

test("v1 upgrade during a batch creates a new rebased copy without overwrite permission", async t => {
  const w = setup(t, () => "copy");
  const request = { as: false };
  const result = await w.write("a", request, undefined, 0);
  assert.ok(result.value.saved);
  assert.deepEqual(w.reviews, [[original, ["源法线为 −Y", "挂点素材逐帧遮挡"]]]);
  assert.deepEqual(w.writes, [[original, "v1-stamp", undefined, "sound/a.wav"], [copy, undefined, undefined, "../art/sound/a.wav"]]);
  assert.deepEqual(request, { as: true, path: copy });
  assert.equal(w.tab().path, copy);
  assert.equal(w.tab().doc.audioTrack.path, "../art/sound/a.wav");
  assert.equal(w.tab().diskVersion, "v2-stamp");
  assert.ok(!isTabDirty(w.tab()));
  assert.deepEqual(w.completed, [copy]);
});

test("only explicit overwrite retries the reviewed disk stamp, including same-path Save As", async t => {
  const w = setup(t, () => "overwrite");
  const result = await w.write("a", { as: true }, { path: original, version: "reviewed", revision: 0 });
  assert.ok(result.value.saved);
  assert.deepEqual(w.writes.map(row => row.slice(0, 3)), [[original, "reviewed", undefined], [original, "reviewed", "2"]]);
  assert.deepEqual(w.completed, [original]);
  assert.equal(w.writingPaths.size, 0);
});

for (const choice of ["cancel", "copy"]) test("canceling the " + (choice === "copy" ? "picker" : "upgrade")
  + " stops queued Ctrl+S but allows a fresh save", async t => {
  const w = setup(t, () => choice, async () => undefined);
  const results = await Promise.all([0, 1, 2].map(() => w.write("a", { as: false })));
  assert.ok(results.every(r => r.ok && !r.value.saved));
  assert.equal(w.reviews.length, 1);
  assert.equal(w.writes.length, 1);
  assert.ok(isTabDirty(w.tab()));
  assert.equal(w.tab().path, original);
  assert.equal(w.tab().diskVersion, "v1-stamp");
  assert.equal(w.writingPaths.size, 0);
  assert.deepEqual(w.completed, []);
  await w.write("a", { as: false });
  assert.equal(w.reviews.length, 2);
});

test("unattended Agent upgrade leaves a dirty tab with a recovery snapshot and no overwrite retry", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { value: { getItem: () => null }, configurable: true });
  t.after(() => previous ? Object.defineProperty(globalThis, "localStorage", previous) : delete globalThis.localStorage);
  const events = [];
  let state = openTab(createWorkspace(), { id: "a", path: original, diskVersion: "old", doc });
  const tab = () => state.tabs[0];
  const agent = createAgentBridge({
    tab, agentScopesRef: { current: new Map() }, draftsDuringScan: { current: null },
    manualEditPending: () => false, label: (_, en) => en, errorMessage: error => error.message,
    currentDoc: item => item.doc, tell: message => events.push(message),
    commitAgentDrawing() {
      state = markDirty(state, "a", { doc: { ...doc, name: "edited" } });
      return { ok: true, value: tab().revision };
    },
    persistProject: async (_id, path, _doc, version, approved) => {
      events.push([path, version, approved]);
      return { ok: false, error: toAppError(upgrade) };
    },
    async saveTabRecovery(item) { events.push(item.doc.name); return { ok: true, value: "digest" }; },
    patchTab: (_id, update) => { state = { ...state, tabs: [update(tab())] }; },
    bridge: { tryClearRecoverySnapshot: async id => { events.push(id); return { ok: true }; } },
    retainAgentDraft: assert.fail, flagConflict: assert.fail,
  });
  const result = await agent.finishAgentStream(tab(), {
    info: { opCount: 1, label: "ink" }, strokes: { preview: doc }, target: {}, retire() {}, recoveryId: "agent-copy",
  });
  assert.equal(result.value.autosave.kind, "recovery");
  assert.deepEqual(events.slice(0, 3), [[original, "old", undefined], "edited", "agent-copy"]);
  assert.match(events[3], /PXP v2.*−Y.*v1/);
  assert.equal(tab().agentRecoveryRevision, 1);
  assert.equal(tab().diskVersion, "old");
  assert.ok(isTabDirty(tab()));
});

test("a later edit cannot inherit upgrade approval, and unrelated conflicts are never approval prompts", async t => {
  const w = setup(t, () => { w.edit(); return "overwrite"; });
  const result = await w.write("a", { as: false });
  assert.equal(result.error.code, "REVISION_CONFLICT");
  assert.equal(w.writes.length, 1);
  assert.ok(isTabDirty(w.tab()));
  assert.deepEqual(w.completed, []);
  const en = (_, text) => text;
  assert.deepEqual(archiveUpgradeReasons(toAppError(upgrade), en), ["−Y source normals", "Per-frame attachment order"]);
  assert.equal(archiveUpgradeReasons(toAppError({ code: "CONFLICT", message: "archiveUpgrade" }), en), undefined);
});

function importPacket(clippedFrames) {
  const source = new Uint8Array(bridge.encodeProjectPacket(doc));
  const size = new DataView(source.buffer).getUint32(4, true);
  const manifest = JSON.parse(new TextDecoder().decode(source.subarray(8, 8 + size)));
  const header = new TextEncoder().encode(JSON.stringify({ ...manifest, clippedFrames }));
  const pixels = source.slice(8 + Math.ceil(size / 4) * 4);
  const packet = new Uint8Array(8 + Math.ceil(header.length / 4) * 4 + pixels.length);
  packet.set(source.slice(0, 4));
  new DataView(packet.buffer).setUint32(4, header.length, true);
  packet.set(header, 8);
  packet.set(pixels, packet.length - pixels.length);
  return packet.buffer;
}

test("Aseprite review distinguishes duplicate layer names, waits before opening and can skip a single file", async t => {
  const open = [], prompts = [], reads = [];
  ipc(t, (command, { path }) => {
    assert.equal(command, "import_aseprite");
    reads.push(path);
    return importPacket(path === "clean.ase" ? undefined : { 0: [0, 1, 2, 4], 1: [3] });
  });
  const files = ["cancel.aseprite", "crop.ase", "clean.ase"];
  const failed = await runImportQueue(files, async path => {
    const imported = await bridge.importAseprite(path, async layers => {
      assert.deepEqual(open, []);
      prompts.push(layers);
      return path === "crop.ase";
    });
    if (imported) {
      open.push(path);
      assert.deepEqual(imported.celStore.get("p"), doc.celStore.get("p"));
      assert.ok(!("clippedFrames" in imported));
    }
  });
  assert.deepEqual(failed, []);
  assert.deepEqual(reads, files);
  assert.deepEqual(open, ["crop.ase", "clean.ase"]);
  assert.equal(prompts.length, 2);
  assert.deepEqual(prompts[0], [{ layer: 1, name: "山", frames: "1–3, 5" }, { layer: 2, name: "山", frames: "4" }]);
  assert.throws(() => clippedLayers(doc, { 1: [5] }), { code: "INVALID_RESPONSE" });
});
