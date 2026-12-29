# Error handling checks

Run these from the repository root after `npm ci`. The checker uses the installed TypeScript compiler and Node. It needs neither a Rust toolchain nor a Git base revision.

| Command | Purpose |
| --- | --- |
| `npm run errors:check` | Fail on new sites and obsolete exemptions. |
| `npm run errors:stats -- --list` | Print counts, locations, site ids, code excerpts and rationales without failing on findings. |
| `node scripts/error-check.mjs --stats --json` | Emit machine-readable statistics and findings. |
| `npm run errors:codes` | Check the error registry and generated outputs. |
| `npm run test:ci` | Run versioned Node tests, including the checker's regression cases. Strict promise rejections fail the run and log the test filename with `[unhandledRejection]`. |

## Scope

- Count each TypeScript throw statement in `src` once. UI includes all non-core production sources. Declaration files are excluded. The TS test column covers `*.test.*`, `*.spec.*` and `__tests__` TypeScript files. JavaScript test suites are run separately.
- Flag thrown strings (including statically typed string variables), machine-code message prefixes at the throw site, empty catch blocks and inline rejection callbacks in `.catch` or `.then`. A comment or a sole return of a literal, `undefined`, `void 0`, `[]` or `{}` still needs review. Dynamic messages, arbitrary wrapper functions and referenced callbacks require human review.
- Count individual Rust `unwrap`, `expect`, `panic!` and `unreachable!` occurrences in `src-tauri/src`. Lex before macro expansion, skip comments and literals, and separate `#[test]`, `#[cfg(test)]` items and directly declared standard external test modules. Build scripts and integration tests are outside this metric. The scan cannot evaluate arbitrary conditional compilation, aliases or generated code. CI also runs Clippy and Rust tests.

## Review

The gate scans the complete source tree and enforces changes per occurrence. Each id is the first 16 hex digits of SHA-256 over the relevant TypeScript source or Rust token sequence, normalized to LF. The path, function and rule also have to match. Moving a line is harmless. A duplicated site, changed expression or missing entry requires review.

Keep unexpected failures observable, use structured errors and propagate fallible Rust operations. For a deliberate fallback, explain the recovery behavior at the call site and record the exact id and rationale in `error-allowlist.mjs`. Retire stale ids when repairing older code. In-memory formatters and pre-existing assertions are listed separately from user-facing fallback paths. Changing one does not grant credit against another.
