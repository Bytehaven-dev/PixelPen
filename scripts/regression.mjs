// Full local run. Reuse Cargo's compiled dependencies, never a previous run's pixels.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { localTests } from "./local-tests.mjs";

const root = resolve(import.meta.dirname, "..");
const target = resolve(root, process.env.CARGO_TARGET_DIR || "src-tauri/target");
const env = { ...process.env, CARGO_TARGET_DIR: target };
const node = process.execPath;
const npm = process.env.npm_execpath;
if (!npm) throw new Error("Run with npm run test:regression.");
localTests(root, true);
for (const file of ["tests/blend-parity.mjs", "tests/slot-order06-native/Cargo.toml",
  "tests/slot-order06.test.mjs"]) {
  if (!existsSync(join(root, file))) throw new Error(`Missing local regression file: ${file}`);
}

// Some Windows checkouts use a project-local Rust installation.
const localCargo = join(root, ".cache/cargo/bin");
if (process.platform === "win32" && existsSync(join(localCargo, "cargo.exe")) &&
    spawnSync("cargo", ["--version"], { stdio: "ignore" }).error?.code === "ENOENT") {
  env.CARGO_HOME ??= join(root, ".cache/cargo");
  env.RUSTUP_HOME ??= join(root, ".cache/rustup");
  env.PATH = localCargo + delimiter + process.env.PATH;
}

function run(command, args, capture = false) {
  const result = spawnSync(command, args, {
    cwd: root, env, encoding: "utf8", stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"],
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.signal ?? result.status})`);
  return result.stdout;
}

const temp = join(target, "tmp");
mkdirSync(temp, { recursive: true });
const work = mkdtempSync(join(temp, "pixelpen-regression-"));
try {
  Object.assign(env, {
    TEMP: work, TMP: work, TMPDIR: work,
    PIXELPEN_LIVE_SESSION_FILE: join(work, "isolated-session.json"),
    PIXELPEN_PLAYBACK_FIXTURES: work, PIXELPEN_BLEND_FIXTURES: work, PIXELPEN_ROLE2_PARITY: "1",
  });
  run("cargo", ["test", "--locked", "--manifest-path", "src-tauri/Cargo.toml"]);
  const messages = run("cargo", ["build", "--locked", "--manifest-path", "tests/slot-order06-native/Cargo.toml",
    "--message-format=json-render-diagnostics"], true);
  const binary = messages.trim().split(/\r?\n/).map(line => JSON.parse(line))
    .find(m => m.reason === "compiler-artifact" && m.target.name === "slot-order06" && m.executable);
  if (!binary) throw new Error("Cargo did not produce the slot order test executable.");
  env.PP_ORDER06_NATIVE = binary.executable;
  run(node, [npm, "run", "test:all"]);
  run(node, ["tests/blend-parity.mjs"]);
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
