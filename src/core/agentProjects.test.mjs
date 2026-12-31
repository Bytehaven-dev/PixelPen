import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { agentFailure, canSaveAgentProject, resolveAgentTarget } from "./agentDrawing.ts";
import { closeTab, createWorkspace, isTabDirty, openTab } from "./workspace.ts";
import { normalizeDurationMs } from "./timeline/playback.ts";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith("/src/app/agentBridge.ts") && specifier.startsWith("../core/") && !specifier.endsWith(".ts")) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});
const { createAgentBridge } = await import("../app/agentBridge.ts");
hooks.deregister();

const drawing = { intent: "firstDrawing", expectedTabIds: [], kind: "sprite", width: 32, height: 24, name: "星" };
const file = "E:/art/work.pxp";
const ok = value => ({ ok: true, value });
const freshDocument = (name, width, height, fps = 8) => ({
  name, width, height, fps, activeFrame: 0, activeLayer: 0, celStore: new Map(),
  frames: [{ id: "frm_0", durationMs: normalizeDurationMs(1000 / fps), cels: {}, events: [] }],
  layers: [{ id: "lyr_0", kind: "raster" }],
});

function desktop({ confirm = false, readOnly = false } = {}) {
  const prompts = [], reads = [], claims = [], replies = [], errors = [];
  const workspace = { current: createWorkspace() };
  let serial = 0;
  const ctx = {
    workspace, agent: { assigned: null }, closeState: { current: { closing: null, quitting: false, finalizing: false } },
    agentConfirmWritesRef: { current: confirm }, agentReadOnlyRef: { current: readOnly }, agentWorkspaceEpoch: { current: 0 },
    tab: id => workspace.current.tabs.find(t => t.id === id), pathKey: path => path.toLowerCase(),
    agentPhase() {}, now: Date.now, label: (zh, en) => en, freshDocument,
    askAgentWriteConfirmation: async prompt => { prompts.push(prompt); return true; },
    addAgentTab(doc, path, diskVersion) {
      const id = "id-" + workspace.current.tabs.length;
      workspace.current = openTab(workspace.current, { id, doc, path, diskVersion, dirty: !path, background: true });
      const { revision, history } = workspace.current.tabs.find(item => item.id === id);
      return ok({ id, revision, point: history.point });
    },
    removeAgentTab(id, revision) {
      const item = workspace.current.tabs.find(tab => tab.id === id);
      if (!item || item.revision !== revision) return false;
      workspace.current = closeTab(workspace.current, id);
      return true;
    },
    async openFile(path) {
      reads.push(path);
      return ok({ doc: freshDocument("opened", 16, 16), destination: path, diskVersion: "v1" });
    },
    bridge: {
      async confirmAgentRequest(_, reply) { replies.push(reply); },
      async rejectAgentOpRequest(_, message, { code }) { errors.push({ code, message }); },
      async checkAgentWrite(_, commit) { claims.push(commit); },
    },
  };
  const { handleAgentOpRequest } = createAgentBridge(ctx);
  const send = (body, signal) => handleAgentOpRequest({ requestId: String(++serial), readOnly: false,
    checkWrite: true, expiresAtMs: Date.now() + 5000, ...body }, signal);
  const create = (options, signal) => send({ create: { ...drawing, ...options } }, signal);
  const open = signal => send({ open: true, path: file }, signal);
  return { ctx, workspace, replies, errors, claims, prompts, reads, send, open, create };
}

test("empty status/inspection never creates a canvas, first drawing is dirty and has no disk destination", async () => {
  const d = desktop();
  assert.equal((await d.send({ readOnly: true, checkWrite: false })).code, "TAB_NOT_FOUND");
  assert.equal(d.workspace.current.tabs.length, 0);
  assert.equal((await d.create()).status, "ok");
  const [item] = d.workspace.current.tabs;
  assert.equal(d.workspace.current.activeTabId, item.id);
  assert.deepEqual(d.replies, [{ tabId: item.id, revision: 0, path: null, created: true }]);
  assert.equal(item.doc.name, "星");
  assert.equal(isTabDirty(item), true);
  assert.equal(canSaveAgentProject(item, false), false);
  assert.deepEqual(d.reads, []);
  assert.deepEqual(d.claims, [true]);
  assert.equal((await d.create()).code, "TARGET_MISMATCH");
  assert.equal((await d.create({ intent: "newProject" })).code, "TARGET_MISMATCH");
  assert.equal(d.workspace.current.tabs.length, 1);
});

test("animation has independent empty frames, material reuses the seven-channel factory", async () => {
  const d = desktop({ confirm: true });
  assert.equal((await d.create({ kind: "animation", frames: 6, fps: 12 })).status, "ok");
  const first = d.workspace.current.tabs[0];
  assert.equal(first.doc.frames.length, 6);
  assert.equal(new Set(first.doc.frames.map(f => f.id)).size, 6);
  assert.equal(new Set(first.doc.frames.map(f => f.cels)).size, 6);
  assert.ok(first.doc.frames.every(f => f.durationMs === 83));
  assert.match(d.prompts[0].label, /32×24.*6.*12 FPS/);
  d.ctx.agent.assigned = first.id;
  const material = { intent: "newProject", expectedTabIds: [first.id], kind: "material3d", tileSize: 8 };
  assert.equal((await d.create(material)).status, "ok");
  const { tabs, activeTabId } = d.workspace.current;
  assert.equal(activeTabId, first.id);
  assert.equal(tabs[1].doc.layers.length, 7);
  assert.equal(tabs[1].doc.material3d.tileSize, 8);
  assert.equal(tabs[1].doc.material3d.atlas, true);
  assert.equal(d.replies[1].tabId, tabs[1].id);
  assert.equal(resolveAgentTarget(tabs, tabs[1].id, d.ctx.agent.assigned, {}, d.ctx.pathKey), first);
  assert.equal((await d.create(material)).code, "TARGET_MISMATCH");
  assert.equal(d.prompts.length, 2);
  const tile = desktop();
  assert.equal((await tile.create({ kind: "material3d" })).status, "ok");
  assert.equal(tile.workspace.current.tabs[0].doc.tileConfig.wrapX, true);
});

test("refusal, expiry, read-only and a session change leave no placeholder", async () => {
  const d = desktop({ confirm: true });
  d.ctx.askAgentWriteConfirmation = async () => false;
  assert.equal((await d.create()).code, "CANCELLED");
  assert.equal((await d.open()).code, "CANCELLED");
  assert.deepEqual(d.reads, []);
  assert.equal((await d.send({ create: drawing, expiresAtMs: Date.now() })).code, "EXPIRED");
  d.ctx.agentReadOnlyRef.current = true;
  assert.equal((await d.create()).code, "READ_ONLY");
  d.ctx.agentReadOnlyRef.current = false;
  d.ctx.askAgentWriteConfirmation = async () => { d.ctx.agentWorkspaceEpoch.current++; return true; };
  assert.equal((await d.create()).code, "CANCELLED");
  d.ctx.closeState.current.quitting = true;
  assert.equal((await d.create()).code, "BUSY");
  assert.equal(d.workspace.current.tabs.length, 0);
  assert.deepEqual(d.replies, []);
});

test("concurrent first requests and user action during approval or commit cannot produce a second tab", async () => {
  const d = desktop();
  const outcomes = await Promise.all([d.create(), d.create()]);
  assert.equal(outcomes.filter(v => v.status === "ok").length, 1);
  assert.equal(outcomes.filter(v => v.code === "TARGET_MISMATCH").length, 1);
  assert.equal(d.workspace.current.tabs.length, 1);
  for (const during of ["approval", "claim"]) {
    const race = desktop({ confirm: true });
    const add = () => race.ctx.addAgentTab(freshDocument("manual", 12, 12), null);
    if (during === "approval") race.ctx.askAgentWriteConfirmation = async () => { add(); return true; };
    else race.ctx.bridge.checkAgentWrite = async (_, commit) => { if (commit) add(); };
    assert.equal((await race.create()).code, "TARGET_MISMATCH");
    assert.deepEqual(race.workspace.current.tabs.map(t => t.doc.name), ["manual"]);
  }
});

test("disk approval shows the path, reusing a background tab preserves unsaved changes without reloading", async () => {
  const d = desktop({ confirm: true });
  d.ctx.addAgentTab(freshDocument("active", 8, 8), null);
  assert.equal((await d.open()).status, "ok");
  const [a, b] = d.workspace.current.tabs;
  assert.equal(d.prompts[0].path, file);
  assert.equal(d.prompts[0].source, "open");
  assert.equal(d.prompts[0].tabId, null);
  b.revision = 9;
  assert.equal((await d.open()).status, "ok");
  assert.equal(d.workspace.current.activeTabId, a.id);
  assert.equal(d.prompts.length, 1);
  assert.deepEqual(d.reads, [file]);
  assert.deepEqual(d.replies[1], { tabId: b.id, path: file, revision: 9, created: false });
});

test("withdrawing during file read or losing the native claim cannot publish a late tab", async () => {
  const d = desktop();
  const read = Promise.withResolvers(), control = new AbortController();
  d.ctx.openFile = () => read.promise;
  const task = d.open(control.signal);
  control.abort("cancelRequest");
  assert.equal((await task).code, "CANCELLED");
  read.resolve(ok({ doc: freshDocument("late", 8, 8) }));
  await new Promise(resolve => setImmediate(resolve));
  d.ctx.bridge.checkAgentWrite = async () => { throw agentFailure("CANCELLED", "Withdrawn").error; };
  assert.equal((await d.create()).code, "CANCELLED");
  assert.equal(d.workspace.current.tabs.length, 0);
});

for (const edited of [false, true]) test("withdrawing during publication " + (edited ? "keeps an edited tab" : "rolls back an untouched tab"), async () => {
  const d = desktop();
  const control = new AbortController();
  const published = new Promise(resolve => { d.ctx._releaseAgentTab = resolve; });
  const add = d.ctx.addAgentTab;
  d.ctx.addAgentTab = async (...args) => {
    const result = await add(...args);
    await published;
    return result;
  };
  const task = d.create({}, control.signal);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(d.workspace.current.tabs.length, 1);
  if (edited) d.workspace.current.tabs[0].revision++;
  control.abort("cancelRequest");
  d.ctx._releaseAgentTab();
  assert.equal((await task).code, "CANCELLED");
  assert.equal(d.workspace.current.tabs.length, edited ? 1 : 0);
});

test("a late native confirmation remains pending without sending a misleading rejection", async () => {
  const d = desktop();
  let resolve;
  d.ctx.bridge.confirmAgentRequest = () => new Promise(done => { resolve = done; });
  const outcome = await d.create();
  assert.equal(outcome.status, "pending");
  assert.equal(d.errors.length, 0);
  resolve();
  await new Promise(done => setImmediate(done));
});

test("a late native confirmation failure releases the pending request", async () => {
  const d = desktop();
  let reject;
  d.ctx.bridge.confirmAgentRequest = () => new Promise((_, fail) => { reject = fail; });
  const outcome = await d.create();
  assert.equal(outcome.status, "pending");
  reject(new Error("transport lost"));
  await new Promise(done => setImmediate(done));
  assert.equal(d.errors.length, 1);
});

test("a different destination after approval is rejected and a concurrent open reuses the original", async () => {
  const d = desktop({ confirm: true });
  const doc = freshDocument("disk", 32, 32);
  d.ctx.openFile = async () => ok({ doc, destination: "E:/other.pxp" });
  assert.equal((await d.open()).code, "TARGET_MISMATCH");
  assert.equal(d.workspace.current.tabs.length, 0);
  d.ctx.openFile = async () => {
    d.ctx.addAgentTab(doc, file, "v1");
    return ok({ doc, destination: file });
  };
  assert.equal((await d.open()).status, "ok");
  assert.equal(d.replies[0].created, false);
  assert.equal(d.workspace.current.tabs.length, 1);
});
