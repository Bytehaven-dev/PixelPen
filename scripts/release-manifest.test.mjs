import test from "node:test";
import assert from "node:assert/strict";
import { buildLatestManifest } from "./release-manifest.mjs";

test("buildLatestManifest merges Windows NSIS and macOS Apple Silicon entries with canonical tag URLs", () => {
  const manifest = buildLatestManifest({
    version: "1.0.2",
    notes: "Release notes",
    pubDate: "2026-12-08T15:30:00.000Z",
    repo: "Bytehaven-dev/PixelPen",
    tag: "v1.0.2",
    assets: [
      {
        name: "PixelPen_1.0.2_x64-setup.exe",
        browser_download_url: "https://github.com/Bytehaven-dev/PixelPen/releases/download/untagged-abc123/PixelPen_1.0.2_x64-setup.exe",
      },
      {
        name: "PixelPen_1.0.2_x64-setup.exe.sig",
        browser_download_url: "https://github.com/Bytehaven-dev/PixelPen/releases/download/untagged-abc123/PixelPen_1.0.2_x64-setup.exe.sig",
      },
      {
        name: "PixelPen_aarch64.app.tar.gz",
        browser_download_url: "https://github.com/Bytehaven-dev/PixelPen/releases/download/untagged-abc123/PixelPen_aarch64.app.tar.gz",
      },
      {
        name: "PixelPen_aarch64.app.tar.gz.sig",
        browser_download_url: "https://github.com/Bytehaven-dev/PixelPen/releases/download/untagged-abc123/PixelPen_aarch64.app.tar.gz.sig",
      },
      {
        name: "PixelPen_1.0.2_aarch64.dmg",
        browser_download_url: "https://github.com/Bytehaven-dev/PixelPen/releases/download/untagged-abc123/PixelPen_1.0.2_aarch64.dmg",
      },
    ],
    signatures: new Map([
      ["PixelPen_1.0.2_x64-setup.exe.sig", "WIN_SIG\n"],
      ["PixelPen_aarch64.app.tar.gz.sig", "MAC_SIG\n"],
    ]),
  });

  assert.equal(manifest.version, "1.0.2");
  assert.equal(manifest.pub_date, "2026-12-08T15:30:00.000Z");
  assert.deepEqual(manifest.platforms["windows-x86_64"], {
    url: "https://github.com/Bytehaven-dev/PixelPen/releases/download/v1.0.2/PixelPen_1.0.2_x64-setup.exe",
    signature: "WIN_SIG",
  });
  assert.deepEqual(manifest.platforms["windows-x86_64-nsis"], manifest.platforms["windows-x86_64"]);
  assert.deepEqual(manifest.platforms["darwin-aarch64"], {
    url: "https://github.com/Bytehaven-dev/PixelPen/releases/download/v1.0.2/PixelPen_aarch64.app.tar.gz",
    signature: "MAC_SIG",
  });
  assert.deepEqual(manifest.platforms["darwin-aarch64-app"], manifest.platforms["darwin-aarch64"]);
});

test("buildLatestManifest throws when either platform signature is missing", () => {
  assert.throws(() => buildLatestManifest({
    version: "1.0.2",
    notes: "",
    assets: [
      { name: "PixelPen_1.0.2_x64-setup.exe", browser_download_url: "https://example.test/win.exe" },
      { name: "PixelPen_1.0.2_x64-setup.exe.sig", browser_download_url: "https://example.test/win.exe.sig" },
    ],
    signatures: new Map([["PixelPen_1.0.2_x64-setup.exe.sig", "WIN_SIG"]]),
  }), /macOS Apple Silicon/);
});
