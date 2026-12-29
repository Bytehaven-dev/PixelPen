import { spawnSync } from "node:child_process";
import { globSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Node accepts a glob that matches zero files. Explicit local runs should flag
// a missing suite, especially when only the shared JSON fixtures are present.
export function localTests(root, agentOnly) {
  const files = globSync("tests/**/*.test.mjs", {
    cwd: root,
    exclude: ["tests/**/node_modules/**", "tests/**/target/**", "tests/**/.cache/**",
      "tests/**/*_cache/**", "tests/**/fixtures/**", "tests/**/benchmarks/**"],
  }).map(file => file.replaceAll("\\", "/")).sort();
  if (!files.length) throw new Error("Local tests are missing. Run npm test for the repository suite.");
  if (!agentOnly) return files;

  const required = ["tests/audit2_agent.test.mjs", "tests/audit2_playback.test.mjs"];
  const missing = required.filter(file => !files.includes(file));
  if (missing.length) throw new Error("Missing local Agent tests: " + missing.join(", "));
  return files.filter(file => /(?:^|[/_-])agent[^/]*\.test\.mjs$/i.test(file) || required.includes(file));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(import.meta.dirname, "..");
  const files = localTests(root, process.argv[2] === "--agent");
  const result = spawnSync(process.execPath, [
    "--unhandled-rejections=strict", "--trace-uncaught",
    "--import", "./scripts/test-rejections.mjs", "--import", "./src/core/drawing/testSetup.mjs",
    "--test", ...files,
  ], { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
