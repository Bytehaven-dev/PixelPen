import test from "node:test";
import assert from "node:assert/strict";
import {
  detectDesktopPlatform,
  formatWindowTitle,
  isInteractiveDragTarget,
  MENU_COLLAPSE_BREAKPOINT,
  shouldCollapseMenuBar,
  shouldDoubleClickMaximize,
  shouldReserveTrafficLightSpace,
  shouldShowWindowControls,
} from "./windowState.ts";

test("detectDesktopPlatform identifies macOS, Windows, and Linux from navigator hints", () => {
  assert.equal(detectDesktopPlatform({ platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh)" }), "macos");
  assert.equal(detectDesktopPlatform({ userAgentData: { platform: "macOS" }, platform: "MacIntel" }), "macos");
  assert.equal(detectDesktopPlatform({ platform: "Win32", userAgent: "Windows NT 10.0" }), "windows");
  assert.equal(detectDesktopPlatform({ platform: "Linux x86_64", userAgent: "X11; Linux x86_64" }), "linux");
});

test("window chrome visibility and traffic-light spacing respect runtime, platform, and fullscreen", () => {
  assert.equal(shouldShowWindowControls(false, "windows"), false);
  assert.equal(shouldShowWindowControls(true, "windows"), true);
  assert.equal(shouldShowWindowControls(true, "linux"), true);
  assert.equal(shouldShowWindowControls(true, "macos"), false);

  assert.equal(shouldReserveTrafficLightSpace(false, "macos", false), false);
  assert.equal(shouldReserveTrafficLightSpace(true, "windows", false), false);
  assert.equal(shouldReserveTrafficLightSpace(true, "macos", false), true);
  assert.equal(shouldReserveTrafficLightSpace(true, "macos", true), false);

  assert.equal(shouldDoubleClickMaximize(false, "windows"), false);
  assert.equal(shouldDoubleClickMaximize(true, "windows"), true);
  assert.equal(shouldDoubleClickMaximize(true, "macos"), false);
});

test("formatWindowTitle omits dirty indicator and handles empty workspace", () => {
  assert.equal(formatWindowTitle("hero", true), "hero — PixelPen");
  assert.equal(formatWindowTitle("hero", false), "PixelPen");
  assert.equal(formatWindowTitle("  ", true), "PixelPen");
});

test("shouldCollapseMenuBar collapses strictly below 1160px", () => {
  assert.equal(shouldCollapseMenuBar(MENU_COLLAPSE_BREAKPOINT), false);
  assert.equal(shouldCollapseMenuBar(MENU_COLLAPSE_BREAKPOINT - 1), true);
  assert.equal(shouldCollapseMenuBar(1320), false);
});

test("isInteractiveDragTarget excludes interactive controls and handles text nodes", () => {
  const button = { closest: (sel) => (sel.includes("button") ? {} : null) };
  const plain = { closest: () => null };
  const textInsideButton = { parentElement: button };
  assert.equal(isInteractiveDragTarget(button), true);
  assert.equal(isInteractiveDragTarget(textInsideButton), true);
  assert.equal(isInteractiveDragTarget(plain), false);
  assert.equal(isInteractiveDragTarget(null), false);
});
