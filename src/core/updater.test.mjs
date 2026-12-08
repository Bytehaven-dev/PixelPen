import test from "node:test";
import assert from "node:assert/strict";
import {
  advanceDownloadProgress,
  formatBytes,
  friendlyUpdateError,
  INITIAL_DOWNLOAD_PROGRESS,
  releaseTagUrl,
} from "./updater.ts";

test("advanceDownloadProgress computes clamped percentages and finish state", () => {
  let state = advanceDownloadProgress(INITIAL_DOWNLOAD_PROGRESS, {
    event: "Started",
    data: { contentLength: 2000 },
  });
  assert.deepEqual(state, { downloaded: 0, total: 2000, percent: 0, finished: false });

  state = advanceDownloadProgress(state, { event: "Progress", data: { chunkLength: 500 } });
  assert.deepEqual(state, { downloaded: 500, total: 2000, percent: 25, finished: false });

  state = advanceDownloadProgress(state, { event: "Progress", data: { chunkLength: 2500 } });
  assert.deepEqual(state, { downloaded: 3000, total: 2000, percent: 100, finished: false });

  state = advanceDownloadProgress(state, { event: "Finished" });
  assert.equal(state.finished, true);
  assert.equal(state.percent, 100);
});

test("advanceDownloadProgress handles indeterminate contentLength", () => {
  let state = advanceDownloadProgress(INITIAL_DOWNLOAD_PROGRESS, {
    event: "Started",
    data: {},
  });
  assert.equal(state.total, null);
  assert.equal(state.percent, null);

  state = advanceDownloadProgress(state, { event: "Progress", data: { chunkLength: 1024 } });
  assert.equal(state.downloaded, 1024);
  assert.equal(state.percent, null);
});

test("formatBytes formats B, KB, and MB cleanly", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(3 * 1024 * 1024), "3.00 MB");
});

test("releaseTagUrl validates semver tags and rejects unsafe input", () => {
  assert.equal(
    releaseTagUrl("1.2.0"),
    "https://github.com/Bytehaven-dev/PixelPen/releases/tag/v1.2.0",
  );
  assert.equal(
    releaseTagUrl("v1.2.0-beta.1"),
    "https://github.com/Bytehaven-dev/PixelPen/releases/tag/v1.2.0-beta.1",
  );
  assert.equal(
    releaseTagUrl("../../evil"),
    "https://github.com/Bytehaven-dev/PixelPen/releases/latest",
  );
});

test("friendlyUpdateError localizes manifest, signature, and network failures", () => {
  assert.match(friendlyUpdateError(new Error("Could not fetch a valid release JSON"), false), /latest\.json/);
  assert.match(friendlyUpdateError(new Error("Invalid signature"), true), /signature/i);
  assert.match(friendlyUpdateError(new Error("request timed out"), false), /网络/);
});
