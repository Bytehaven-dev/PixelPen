import test from "node:test";
import assert from "node:assert/strict";
import { createRequestSequence } from "./requestSequence.ts";

test("quick create wins over a sample opened immediately before it", async () => {
  const requests = createRequestSequence();
  const chosen = [];
  const sampleRequest = requests.start();
  const sample = Promise.resolve().then(() => {
    if (requests.isCurrent(sampleRequest)) chosen.push("sample");
  });

  requests.invalidate();
  chosen.push("quick-create");
  await sample;

  assert.deepEqual(chosen, ["quick-create"]);
});
