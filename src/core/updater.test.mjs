import test from "node:test";
import assert from "node:assert/strict";
import {
  advanceDownloadProgress,
  extractChangelogNotes,
  formatBytes,
  friendlyUpdateError,
  INITIAL_DOWNLOAD_PROGRESS,
  parseChangelogBlocks,
  parseChangelogEntries,
  parseInlineSpans,
  releaseTagUrl,
  shouldShowUpdateToast,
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

test("extractChangelogNotes keeps only the Changelog section and drops Downloads", () => {
  const full = [
    "## PixelPen v1.0.2",
    "",
    "### 📝 Changelog",
    "- Added **macOS Apple Silicon** support",
    "- Fixed `latest.json` URLs",
    "",
    "### 📦 Downloads",
    "- PixelPen_1.0.2_x64-setup.exe",
  ].join("\n");

  const extracted = extractChangelogNotes(full);
  assert.equal(extracted, "- Added **macOS Apple Silicon** support\n- Fixed `latest.json` URLs");
  assert.equal(extractChangelogNotes("### 📦 Downloads\n- setup.exe"), "");
  assert.equal(extractChangelogNotes("- Standalone bullet"), "- Standalone bullet");
});

test("parseChangelogEntries splits CHANGELOG.md into deduplicated per-version entries", () => {
  const md = [
    "# PixelPen 更新日志",
    "",
    "## v1.5.0",
    "",
    "- 新增多帧素材库",
    "",
    "## [1.4.9] · 油漆桶与魔棒",
    "- 支持实时预览",
    "",
    "## v1.4.9",
    "- 重复版本应忽略",
    "",
    "## 附录",
    "- 非版本段落应停止收集",
  ].join("\r\n");

  assert.deepEqual(parseChangelogEntries(md), [
    { version: "1.5.0", body: "- 新增多帧素材库" },
    { version: "1.4.9", title: "油漆桶与魔棒", body: "- 支持实时预览" },
  ]);
  assert.deepEqual(parseChangelogEntries(""), []);
});

test("parseChangelogBlocks and parseInlineSpans produce structured UI items", () => {
  const blocks = parseChangelogBlocks("#### Features\n- Added **macOS** `dmg`\nPlain line");
  assert.deepEqual(blocks, [
    { kind: "heading", text: "Features" },
    { kind: "bullet", text: "Added **macOS** `dmg`" },
    { kind: "text", text: "Plain line" },
  ]);
  assert.deepEqual(parseInlineSpans("Added **macOS** `dmg`"), [
    { kind: "text", text: "Added " },
    { kind: "strong", text: "macOS" },
    { kind: "text", text: " " },
    { kind: "code", text: "dmg" },
  ]);
});

test("shouldShowUpdateToast only shows when an undismissed update is available and unobstructed", () => {
  const available = { kind: "available", version: "1.0.5", currentVersion: "1.0.4" };
  assert.equal(shouldShowUpdateToast({ state: available, dismissedVersion: null, splashOpen: false, tourOpen: false, updateModalOpen: false }), true);
  assert.equal(shouldShowUpdateToast({ state: available, dismissedVersion: "1.0.5", splashOpen: false, tourOpen: false, updateModalOpen: false }), false);
  assert.equal(shouldShowUpdateToast({ state: available, dismissedVersion: "1.0.4", splashOpen: false, tourOpen: false, updateModalOpen: false }), true);
  assert.equal(shouldShowUpdateToast({ state: available, dismissedVersion: null, splashOpen: true, tourOpen: false, updateModalOpen: false }), false);
  assert.equal(shouldShowUpdateToast({ state: available, dismissedVersion: null, splashOpen: false, tourOpen: true, updateModalOpen: false }), false);
  assert.equal(shouldShowUpdateToast({ state: available, dismissedVersion: null, splashOpen: false, tourOpen: false, updateModalOpen: true }), false);
  assert.equal(shouldShowUpdateToast({ state: { kind: "idle" }, dismissedVersion: null, splashOpen: false, tourOpen: false, updateModalOpen: false }), false);
});
