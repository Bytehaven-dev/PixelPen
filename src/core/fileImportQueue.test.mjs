import test from "node:test";
import assert from "node:assert/strict";
import { runImportQueue } from "./fileImportQueue.ts";

test("imports are serial, retain the first spelling and continue after failures", async () => {
  const paths = ["C:\\Art\\hero.pxp", "c:/art/HERO.pxp", "bad.png", "bad.png", "/Hero.pxp", "/hero.pxp", "end.gif"];
  const calls = [];
  let open = 0, peak = 0;
  const failed = new Error("invalid file");
  const result = await runImportQueue(paths, async path => {
    calls.push(path);
    peak = Math.max(peak, ++open);
    await Promise.resolve();
    open--;
    if (path === "bad.png") throw failed;
    if (path === "/hero.pxp") throw "missing";
  });
  assert.equal(peak, 1);
  assert.deepEqual(calls, [paths[0], "bad.png", "/Hero.pxp", "/hero.pxp", "end.gif"]);
  assert.deepEqual(result, [{ path: "bad.png", error: failed }, { path: "/hero.pxp", error: "missing" }]);
});

test("an empty batch is idle and later batches may retry the same path", async () => {
  assert.deepEqual(await runImportQueue([], assert.fail), []);
  const failure = await runImportQueue(["a.pxp"], () => { throw "retry"; });
  assert.deepEqual(failure, [{ path: "a.pxp", error: "retry" }]);
  assert.deepEqual(await runImportQueue(["a.pxp"], async () => {}), []);
});
