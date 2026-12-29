import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { review, scan } from "./error-check.mjs";
import { scanRust } from "./error-rust.mjs";
import { fixture } from "./test-fixture.mjs";

test("TypeScript checks typed string throws and inline empty handlers in TSX and core", t => {
  const root = fixture(t, {
    "tsconfig.json": '{"include":["src"], "compilerOptions":{"strict":true,"jsx":"preserve","target":"ES2022"}}',
    "src-tauri/src/main.rs": "fn main() {}",
    "src/core/reasons.ts": `
      export const code = "REJECTED";
      export function fail(x: string) { throw x; }
      export function maybeString(x: string | Error) { throw x; }
      export class AppError extends Error {
        constructor(readonly code: string, message: string) { super(message); }
      }
      const conflict = Object.freeze(new AppError("RECOVERY_CHANGED", "PIXELPEN_RECOVERY_CHANGED"));
      export function verify(changed: AppError, ok: boolean) {
        if (!ok) throw changed;
        throw conflict;
      }
    `,
    "src/core/only.test.ts": 'throw "test";',
    "src/window.tsx": `
      import { AppError, code } from "./core/reasons";
      // throw new Error("BUSY: comment");
      const dummy = <span>throw "text"</span>;
      function enter(p: Promise<void>, flag: boolean) {
        const message = "INVALID_ARGS: value";
        if (flag) throw "raw";
        if (flag) throw (code as string);
        if (flag) throw \`dynamic \${code}\`;
        if (flag) throw new Error(
          "REVISION_CONFLICT: " + code);
        if (flag) throw Error(\`EXPIRED: \${code}\`);
        if (flag) throw new Error(flag ? "BUSY: waiting" : "ordinary");
        if (flag) throw new Error(message);
        if (flag) throw new AppError("BUSY", "waiting");
        try { log(); } catch (error) { throw error; }
        try { save(); } catch { /* not a waiver */ }
        try { read(); } catch { return []; }
        try { save(); } catch (err) { record(err); }
        p.catch(() => {});
        p?.catch(async () => (null));
        p["catch"](function () { /* no action */ return undefined; });
        p.then(undefined, () => void 0);
        p.catch(() => false);
        p.catch(() => []);
        p.catch(err => void record(err));
        p.catch(err => { record(err); return null; });
      }
    `,
  });
  const { typescript: { ui, core, tests }, sites } = scan(root);
  assert.deepEqual(ui, { files: 1, throws: 9, error: 3, rangeError: 0,
    rawString: 3, codedThrow: 4, emptyCatch: 2, emptyRejection: 6 });
  assert.equal(core.rawString, 2);
  assert.ok(!sites.some(site => site.owner === "verify"));
  assert.equal(tests.rawString, 1);
  assert.equal(sites.length, 17);
  assert.ok(sites.some(s => s.owner === "enter" && s.file === "src/window.tsx" && s.line === 7));
  assert.ok(sites.every(s => !s.file.endsWith(".test.ts")));
});

test("Rust counts occurrences, closes test scopes and distinguishes raw strings, literals and comments", () => {
  const sources = new Map([
    ["src-tauri/src/ops/tests.rs", "fn helper() { x.unwrap(); }"],
    ["src-tauri/src/ops.rs", `
      #[cfg(test)] mod tests;
      #[cfg(test)] fn helper<'a>(a: &'a str) { a.parse().unwrap(); }
      #[test] #[should_panic] fn isolated() { panic!("}"); }
      #[cfg(test)] mod inline { fn nested() { x.expect("}"); x.unwrap().unwrap(); } }
      // panic!() }
      /* nested /* unreachable!() */ x.unwrap() */
      fn run<'a>() {
        let s = r##" } panic!() " x.expect("foo") { "##;
        let b = b'}';
        x.unwrap().unwrap(); x /* why */ . expect ("bad");
        std::panic!["fatal"]; unreachable! { "branch" }
      }
      #[cfg(not(test))] fn other() { Option::unwrap(x); }
      mod fixtures { #![cfg(test)] fn init() { panic!(); } }
      fn after() { x.unwrap(); }
    `],
    ["src-tauri/src/tests.rs", "fn prod() { x.unwrap(); }"],
  ]);
  const owners = [];
  const result = scanRust(sources, (_file, _src, _pos, owner) => owners.push(owner));
  assert.deepEqual(result.production, { unwrap: 5, expect: 1, panic: 1, unreachable: 1 });
  assert.deepEqual(result.tests, { unwrap: 4, expect: 1, panic: 2, unreachable: 0 });
  assert.ok(owners.includes("after") && owners.includes("prod") && owners.includes("other"));
  assert.throws(() => scanRust(new Map([["bad.rs", "fn x() {"]]), () => {}), /unclosed/);
});

test("an exemption is specific to one file, owner, rule, site and occurrence", () => {
  const site = { file: "src/window.tsx", owner: "color", rule: "emptyCatch", id: "abc", line: 3 };
  const ledger = { fallbacks: [[site.file, site.owner, site.rule, [site.id], "Partial hex input keeps the last swatch."]] };
  const shifted = { ...site, line: 82 };
  assert.equal(review([shifted], ledger).violations.length, 0);
  assert.equal(review([site, shifted], ledger).violations.length, 1);
  for (const change of [{ owner: "save" }, { file: "src/core/other.ts" }, { rule: "rawString" }, { id: "def" }]) {
    const result = review([{ ...site, ...change }], ledger);
    assert.equal(result.violations.length, 1);
    assert.equal(result.stale.length, 1);
  }
  assert.throws(() => review([], { fallbacks: [["file", "fn", "rule", ["abc"], " "]] }), /rationale/);
});

test("the CI monitor identifies a rejected promise without swallowing the failure", () => {
  const run = spawnSync(process.execPath, [
    "--unhandled-rejections=strict", "--import", new URL("./test-rejections.mjs", import.meta.url).href,
    "--eval", "Promise.reject(new Error('intentional-rejection-probe'))",
  ], { encoding: "utf8", windowsHide: true });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /\[unhandledRejection\]/);
  assert.match(run.stderr, /intentional-rejection-probe/);
});
