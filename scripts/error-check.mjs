// Run from the checkout or CI. Neither Git history nor the ignored tests/ tree
// is required. --stats reports the same scan without applying the exit gate.
import { createHash } from "node:crypto";
import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { scanRust } from "./error-rust.mjs";
import { scanTypescript } from "./error-typescript.mjs";
import { fallbacks, writers, legacy } from "./error-allowlist.mjs";

export function scan(root) {
  const files = pattern => globSync(pattern, { cwd: root }).map(p => p.replaceAll("\\", "/")).sort();
  const tsFiles = files("src/**/*.{ts,tsx,mts,cts}").filter(p => !/\.d\.[cm]?ts$/.test(p));
  const rsFiles = files("src-tauri/src/**/*.rs");
  if (!tsFiles.length || !rsFiles.length) throw new Error("Expected PixelPen TS and Rust source trees");

  const sites = [];
  function report(file, source, offset, owner, rule, code) {
    const line = source.slice(0, offset).split("\n").length;
    const id = createHash("sha256").update(code.replaceAll("\r\n", "\n")).digest("hex").slice(0, 16);
    sites.push({ file, line, owner, rule, id, code: code.replace(/\s+/g, " ").slice(0, 150) });
  }
  const typescript = scanTypescript(root, tsFiles, report);
  const rust = scanRust(new Map(rsFiles.map(p => [p, readFileSync(resolve(root, p), "utf8")])), report);
  return { typescript, rust, sites };
}

export function review(sites, ledger = { fallbacks, writers, legacy }) {
  const entries = [];
  for (const [category, rows] of Object.entries(ledger)) {
    for (const [file, owner, rule, ids, reason] of rows) {
      if (!reason?.trim() || !ids.length) throw new Error("Missing site id or rationale in " + file);
      for (const id of ids) entries.push({ file, owner, rule, id, reason, category });
    }
  }
  // Consume each exemption exactly once. Removing X never pays for Y, even
  // within the same function, and copying a permitted line still fails.
  const findings = sites.map(site => {
    const index = entries.findIndex(row => row.file === site.file && row.owner === site.owner
      && row.rule === site.rule && row.id === site.id);
    return index < 0 ? site : { ...site, ...entries.splice(index, 1)[0] };
  });
  return { findings, violations: findings.filter(item => !item.category), stale: entries };
}

function printSite(site) {
  const { file, line, owner, rule, id, category, code, reason } = site;
  console.log(file + (line ? ":" + line : ""), owner, rule, id, category ?? "UNREVIEWED", code ?? "", reason ?? "");
}

if (import.meta.main ?? (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))) {
  const flags = process.argv.slice(2);
  if (flags.some(arg => !["--stats", "--list", "--json"].includes(arg))) {
    throw new Error("Use node scripts/error-check.mjs [--stats] [--list] [--json]");
  }
  const { typescript, rust, sites } = scan(resolve(import.meta.dirname, ".."));
  const { findings, violations, stale } = review(sites);
  if (flags.includes("--json")) {
    console.log(JSON.stringify({ typescript, rust, findings, violations, stale }, null, 2));
  } else {
    console.log("TypeScript (src) — throw statements and silent handlers");
    console.table(typescript);
    console.log("Rust (src-tauri/src) — occurrences before macro expansion across " + rust.files + " files");
    console.table({ production: rust.production, tests: rust.tests });
    const totals = { fallbacks: 0, writers: 0, legacy: 0 };
    for (const site of findings) if (site.category) totals[site.category]++;
    console.log("Reviewed sites", totals, "| unreviewed", violations.length, "| stale", stale.length);
    (flags.includes("--list") ? findings : violations).forEach(printSite);
    if (stale.length) {
      console.log("Remove obsolete ids from scripts/error-allowlist.mjs:");
      stale.forEach(printSite);
    }
    if (violations.length) console.log("Use AppError, observable failure handling or a fallible Rust operation. Review intentional fallbacks per site.");
  }
  if (!flags.includes("--stats") && (violations.length || stale.length)) process.exitCode = 1;
}
