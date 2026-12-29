import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import test from "node:test";
import { ERROR_CODES, isErrorCode } from "../src/core/errorCodes.ts";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path.replaceAll("\\", "/"), root), "utf8");

test("error codes preserve the original live schema in order and reject arbitrary words", () => {
  const published = [
    "REVISION_CONFLICT", "OUT_OF_ORDER", "CANCELLED", "DRAFT_SAVE_FAILED", "DRAFT_CLEAR_FAILED",
    "READ_ONLY", "WRITE_SCOPE", "BUSY", "EXPIRED", "TARGET_MISMATCH", "TAB_NOT_FOUND",
    "EDIT_REJECTED", "NO_BASELINE", "NOT_FOUND", "PAYLOAD_TOO_LARGE", "DESKTOP_UNAVAILABLE",
    "INVALID_ARGS", "TIMEOUT", "ERROR",
  ];
  assert.deepEqual(ERROR_CODES.slice(0, published.length), published);
  assert.equal(new Set(ERROR_CODES).size, ERROR_CODES.length);
  for (const code of ERROR_CODES) assert.equal(isErrorCode(code), true, code);
  for (const value of [null, false, {}, [], 0, "FOO", "cancelled", " CANCELLED", "CANCELLED: stop", "toString"]) {
    assert.equal(isErrorCode(value), false);
  }
});

test("literal protocol producers and published agent error codes are registered", () => {
  const check = (path, code) => assert.ok(isErrorCode(code), `${path} emits unregistered code ${code}`);
  const files = globSync(["src/**/*.{ts,tsx}", "src-tauri/src/**/*.rs"], { cwd: root });
  assert.ok(files.some(path => path.endsWith("mcp.rs")) && files.some(path => path.endsWith("errors.ts")));
  for (const path of files) {
    if (/(?:^|[\\/])tests\.rs$|\.test\.tsx?$/.test(path)) continue;
    // Exclude Rust unit-test modules, including ones in the middle of a file.
    const source = read(path).replace(/^#\[cfg\(test\)\]\s*mod \w+\s*\{[\s\S]*?^\}/gm, "");
    const patterns = [
      /["'`]([A-Z][A-Z_0-9]{1,39}):[ \t]/g,
      /(?:\b(?:code|errorCode)"?\s*:\s*(?:Some\()?|new AppError\(\s*|toAppError\([^,\r\n]*,\s*)["']([A-Z][A-Z0-9_]+)["']/g,
      /agent_errors::envelope\([^;]*?,\s*"([A-Z][A-Z0-9_]+)"\s*,?\s*\)/g,
    ];
    if (/project_io[\\/]error\.rs$/.test(path)) patterns.push(/=> "([A-Z][A-Z_0-9]+)"/g);
    for (const pattern of patterns) {
      for (const [, code] of source.matchAll(pattern)) check(path, code);
    }
  }
  const catalog = [...read("docs/error-codes.md").matchAll(/^\| `([A-Z][A-Z0-9_]+)` \|/gm)];
  assert.deepEqual(catalog.map(([, code]) => code), ERROR_CODES);
  for (const line of read("docs/ai-agent-integration.md").split("\n")) {
    if (!line.includes("稳定错误码") && !line.includes("(error-codes.md)")) continue;
    for (const [, code] of line.matchAll(/`([A-Z][A-Z0-9_]+)`/g)) check("docs/ai-agent-integration.md", code);
  }
});
