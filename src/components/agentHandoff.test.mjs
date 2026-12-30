import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { agentWriteRejection } from "../core/agentDrawing.ts";
import { agentScopeInfo, captureAgentScope } from "../core/agentWriteScope.ts";

// Exercise the two pure clipboard builders without loading the TSX UI or desktop IPC.
function builder(file, name, lang) {
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  const start = source.indexOf(`function ${name}(`);
  const end = source.indexOf("\n}", start);
  assert.ok(start >= 0 && end > start, name);
  return runInNewContext(`(${stripTypeScriptTypes(source.slice(start, end + 2))})`, {
    label: (zh, en) => lang === "en" ? en : zh,
    agentWriteRejection, agentScopeInfo, tabTitle: item => item.doc.name,
  });
}

const tab = {
  id: "background-tab", revision: 17, activeFrame: 1, activeLayer: 0,
  doc: { name: 'A "test"', width: 3, height: 1, frames: [{ id: "a" }, { id: "b" }],
    layers: [{ id: "ink", kind: "raster", locked: false, parentId: null }] },
  selection: { bounds: { x: 0, y: 0, w: 3, h: 1 }, mask: Uint8Array.of(1, 0, 1) },
};
const scope = captureAgentScope(tab, ["a", "b"], "ink");
const unlocked = new Set(["other-tab"]);

function checkGuide(text, lang) {
  assert.match(text, /pixelpen_live_status.*artGuide\.guide[\s\S]*pixelpen_art_guide[\s\S]*pixelpen_live_inspect/);
  assert.deepEqual(JSON.parse(text.match(/pixelpen_live_status\((\{[^}]+\})\)/)[1]), { lang });
  const examples = [...text.matchAll(/\{"lang":"\w+","topics?":[^}]+\}/g)].map(m => JSON.parse(m[0]));
  assert.deepEqual(examples, [
    { lang, topic: "light" },
    { lang, topics: ["character", "style", "light"], includeOverview: false },
  ]);
  assert.match(text, /只在需要专题时|only as needed/);
  assert.match(text, /guideVersion/);
  assert.match(text, /tools\/list.*\{\}/);
  assert.doesNotMatch(text, /SKILL\.md|AGENTS\.md|pixel-art-workshop|pixelpen_live_create/);
}

for (const lang of ["zh", "en"]) {
  const handoff = builder("AgentDrawing.tsx", "agentHandoff", lang);
  const verify = builder("AgentConnectDialog.tsx", "verificationPrompt", lang);

  test(`${lang} drawing and refinement use the status overview before inspection and preserve brush and selection limits`, () => {
    for (const selection of [undefined, scope]) for (const approval of [false, true]) {
      const text = handoff(tab, false, unlocked, selection, approval);
      checkGuide(text, lang);
      const first = text.split("\n")[0];
      const context = JSON.parse(first.slice(first.indexOf("{")));
      assert.equal(context.tabId, tab.id);
      assert.equal(context.expectedRevision, tab.revision);
      assert.deepEqual(context.writeScope, agentScopeInfo(tab.doc, selection));
      assert.match(text, /pixelpen_live_inspect.*\n.*pixelpen_live_stream.*begin.*expectedRevision/);
      assert.match(text, /brushPolicy.*suggestedBrushes.*maxBrushes/);
      assert.match(text, /batches=\[\{brushId,ops\}\].*stopped.*brushes\[\]\.applied/);
      if (selection) assert.match(text, /pixelpen_live_inspect.*regionMask/);
      if (approval) assert.match(text, /(?:空|empty) begin.*streamId.*writeScope/);
      if (selection || approval) assert.doesNotMatch(text, /addLayer|addFrame|setTags/);
    }
  });

  test(`${lang} read-only, locked and invalid-scope handoffs allow critique without any write instructions`, () => {
    const resized = { ...tab, doc: { ...tab.doc, width: 4 } };
    for (const text of [handoff(tab, true, unlocked), handoff(tab, false, new Set([tab.id])),
      handoff(resized, false, unlocked, scope, true)]) {
      checkGuide(text, lang);
      assert.match(text, /pixelpen_live_inspect[\s\S]*pixelpen_live_preview/);
      assert.doesNotMatch(text, /pixelpen_live_stream|begin|append|finish|brushPolicy/);
    }
  });

  test(`${lang} connection checks only request status with or without a selected tab`, () => {
    for (const target of [undefined, tab]) {
      const text = verify(target);
      assert.deepEqual(text.match(/pixelpen_\w+/g), ["pixelpen_live_status"]);
      assert.match(text, /session\.tabs.*version.*mcpVersion/);
      assert.equal(text.includes(tab.id), !!target);
      assert.doesNotMatch(text, /artGuide|tools\/list|begin/);
    }
  });
}
