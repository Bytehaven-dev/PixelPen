import test from "node:test";
import assert from "node:assert/strict";
import {
  extractCargoPackageVersion,
  isValidSemver,
  syncCargoLock,
  syncCargoToml,
  syncPackageLock,
} from "./sync-version.mjs";

test("isValidSemver accepts standard semver and rejects arbitrary strings", () => {
  assert.equal(isValidSemver("1.0.1"), true);
  assert.equal(isValidSemver("2.3.4-beta.1"), true);
  assert.equal(isValidSemver("v1.0.1"), false);
  assert.equal(isValidSemver("1.0"), false);
});

test("syncCargoToml updates only [package] version and preserves dependency versions", () => {
  const sample = [
    "[package]",
    'name = "pixelpen"',
    'version = "1.0.0"',
    'edition = "2024"',
    "",
    "[dependencies]",
    'serde = { version = "1.0.0", features = ["derive"] }',
    "",
  ].join("\n");

  const updated = syncCargoToml(sample, "1.0.1");
  assert.equal(extractCargoPackageVersion(updated), "1.0.1");
  assert.match(updated, /serde = \{ version = "1\.0\.0"/);
});

test("syncCargoLock updates only the pixelpen package entry", () => {
  const sample = [
    "[[package]]",
    'name = "other"',
    'version = "1.0.0"',
    "",
    "[[package]]",
    'name = "pixelpen"',
    'version = "1.0.0"',
    "",
  ].join("\n");

  const updated = syncCargoLock(sample, "pixelpen", "1.0.1");
  assert.match(updated, /name = "other"\nversion = "1\.0\.0"/);
  assert.match(updated, /name = "pixelpen"\nversion = "1\.0\.1"/);
});

test("syncPackageLock updates root and self package versions", () => {
  const sample = JSON.stringify({
    name: "pixelpen",
    version: "1.0.0",
    packages: {
      "": { name: "pixelpen", version: "1.0.0" },
      "node_modules/foo": { version: "1.0.0" },
    },
  }, null, 2);

  const updated = JSON.parse(syncPackageLock(sample, "1.0.1"));
  assert.equal(updated.version, "1.0.1");
  assert.equal(updated.packages[""].version, "1.0.1");
  assert.equal(updated.packages["node_modules/foo"].version, "1.0.0");
});
