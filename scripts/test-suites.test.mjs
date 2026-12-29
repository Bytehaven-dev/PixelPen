import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { localTests } from "./local-tests.mjs";
import { fixture } from "./test-fixture.mjs";

test("shared pixel fixtures are available even without the local regression scripts", () => {
  for (const name of ["blend-fixtures", "blend-v4-fixtures", "blend-grid", "smart-slice"]) {
    const file = new URL(`../tests/fixtures/${name}.json`, import.meta.url);
    const data = JSON.parse(readFileSync(file, "utf8"));
    assert.ok((data.vectors ?? data.modes ?? data.cases)?.length, name);
  }
});

test("a checkout with fixtures alone cannot report success for a requested local run", t => {
  const root = fixture(t, { "tests/fixtures/blend-grid.json": "{}" });
  assert.throws(() => localTests(root), /Local tests are missing/);
  assert.throws(() => localTests(root, true), /Local tests are missing/);
});

test("local discovery includes nested suites once and leaves manual scripts and build output alone", t => {
  const files = ["tests/agent_stream.test.mjs", "tests/audit2_agent.test.mjs",
    "tests/audit2_playback.test.mjs", "tests/release/case.test.mjs", "tests/release_08_agent.test.mjs"];
  const ignored = ["tests/manual.mjs", "tests/fixtures/skip.test.mjs", "tests/benchmarks/skip.test.mjs",
    "tests/tool/target/skip.test.mjs", "tests/node_modules/tool/skip.test.mjs", "tests/run_cache/skip.test.mjs"];
  const root = fixture(t, Object.fromEntries([...files, ...ignored].map(file => [file, ""])));
  assert.deepEqual(localTests(root), files);
  assert.deepEqual(localTests(root, true), files.filter(file => !file.includes("/case.")));
  const partial = fixture(t, { "tests/audit2_agent.test.mjs": "" });
  assert.throws(() => localTests(partial, true), /audit2_playback/);
});
