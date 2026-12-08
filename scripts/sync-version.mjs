import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function isValidSemver(value) {
  return typeof value === "string" && SEMVER_RE.test(value.trim());
}

export function extractCargoPackageVersion(toml) {
  const match = toml.match(/(^|\r?\n)\[package\]\r?\n([\s\S]*?)(?=\r?\n\[|$)/);
  if (!match) return null;
  const ver = match[2].match(/(?:^|\r?\n)version\s*=\s*"([^"]+)"/);
  return ver ? ver[1] : null;
}

export function syncCargoToml(toml, version) {
  const pkgRe = /(^|\r?\n)(\[package\]\r?\n)([\s\S]*?)(?=\r?\n\[|$)/;
  const match = pkgRe.exec(toml);
  if (!match) throw new Error("Could not find [package] section in src-tauri/Cargo.toml.");
  const [full, lead, header, body] = match;
  const verRe = /(^|\r?\n)(version\s*=\s*)"[^"]+"/;
  if (!verRe.test(body)) throw new Error("Could not find version field under [package] in src-tauri/Cargo.toml.");
  const nextBody = body.replace(verRe, `$1$2"${version}"`);
  return toml.slice(0, match.index) + lead + header + nextBody + toml.slice(match.index + full.length);
}

export function syncCargoLock(lock, packageName, version) {
  const escaped = packageName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const entryRe = new RegExp(`(\\[\\[package\\]\\]\\r?\\nname = "${escaped}"\\r?\\nversion = )"[^"]+"`);
  if (!entryRe.test(lock)) return lock;
  return lock.replace(entryRe, `$1"${version}"`);
}

export function syncPackageLock(rawJson, version) {
  const parsed = JSON.parse(rawJson);
  parsed.version = version;
  if (parsed.packages && parsed.packages[""]) {
    parsed.packages[""].version = version;
  }
  const eol = rawJson.includes("\r\n") ? "\r\n" : "\n";
  const trailing = rawJson.endsWith("\n") ? eol : "";
  return JSON.stringify(parsed, null, 2).replaceAll("\n", eol) + trailing;
}

export function writeIfChanged(filePath, nextContent) {
  const prev = fs.readFileSync(filePath, "utf8");
  if (prev === nextContent) return false;
  fs.writeFileSync(filePath, nextContent, "utf8");
  return true;
}

function runCli(argv) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const pkgPath = path.join(root, "package.json");
  const pkgLockPath = path.join(root, "package-lock.json");
  const cargoTomlPath = path.join(root, "src-tauri", "Cargo.toml");
  const cargoLockPath = path.join(root, "src-tauri", "Cargo.lock");
  const tauriConfPath = path.join(root, "src-tauri", "tauri.conf.json");

  const args = argv.slice(2);
  const checkOnly = args.includes("--check");
  const explicitVersion = args.find((arg) => !arg.startsWith("-"));

  const rawPkg = fs.readFileSync(pkgPath, "utf8");
  const pkg = JSON.parse(rawPkg);
  let targetVersion = pkg.version;

  if (explicitVersion) {
    const cleaned = explicitVersion.trim().replace(/^v/i, "");
    if (!isValidSemver(cleaned)) {
      throw new Error(`Invalid semver version: "${explicitVersion}". Expected format like 1.0.1.`);
    }
    targetVersion = cleaned;
  } else if (!isValidSemver(targetVersion)) {
    throw new Error(`Invalid version in package.json: "${targetVersion}".`);
  }

  const cargoToml = fs.readFileSync(cargoTomlPath, "utf8");
  const tauriConf = JSON.parse(fs.readFileSync(tauriConfPath, "utf8"));

  if (checkOnly) {
    const problems = [];
    const cargoVersion = extractCargoPackageVersion(cargoToml);
    if (cargoVersion !== targetVersion) {
      problems.push(`src-tauri/Cargo.toml (${cargoVersion ?? "missing"}) != package.json (${targetVersion})`);
    }
    const tauriVersion = tauriConf.version;
    if (tauriVersion !== "../package.json" && tauriVersion !== targetVersion) {
      problems.push(`src-tauri/tauri.conf.json (${tauriVersion ?? "missing"}) != "../package.json" or ${targetVersion}`);
    }
    if (problems.length > 0) {
      console.error("Version mismatch detected:\n - " + problems.join("\n - "));
      console.error("Run 'npm run version:sync' to synchronize from package.json.");
      process.exitCode = 1;
      return;
    }
    console.log(`Version check passed: ${targetVersion} (SSOT: package.json)`);
    return;
  }

  const updated = [];

  if (explicitVersion && pkg.version !== targetVersion) {
    pkg.version = targetVersion;
    const eol = rawPkg.includes("\r\n") ? "\r\n" : "\n";
    const trailing = rawPkg.endsWith("\n") ? eol : "";
    const nextPkg = JSON.stringify(pkg, null, 2).replaceAll("\n", eol) + trailing;
    if (writeIfChanged(pkgPath, nextPkg)) updated.push("package.json");
  }

  const nextCargoToml = syncCargoToml(cargoToml, targetVersion);
  if (writeIfChanged(cargoTomlPath, nextCargoToml)) updated.push("src-tauri/Cargo.toml");

  if (fs.existsSync(cargoLockPath)) {
    const cargoLock = fs.readFileSync(cargoLockPath, "utf8");
    const nextCargoLock = syncCargoLock(cargoLock, "pixelpen", targetVersion);
    if (writeIfChanged(cargoLockPath, nextCargoLock)) updated.push("src-tauri/Cargo.lock");
  }

  if (fs.existsSync(pkgLockPath)) {
    const pkgLock = fs.readFileSync(pkgLockPath, "utf8");
    const nextPkgLock = syncPackageLock(pkgLock, targetVersion);
    if (writeIfChanged(pkgLockPath, nextPkgLock)) updated.push("package-lock.json");
  }

  if (tauriConf.version !== "../package.json") {
    const rawTauri = fs.readFileSync(tauriConfPath, "utf8");
    tauriConf.version = "../package.json";
    const eol = rawTauri.includes("\r\n") ? "\r\n" : "\n";
    const trailing = rawTauri.endsWith("\n") ? eol : "";
    const nextTauri = JSON.stringify(tauriConf, null, 2).replaceAll("\n", eol) + trailing;
    if (writeIfChanged(tauriConfPath, nextTauri)) updated.push("src-tauri/tauri.conf.json");
  }

  console.log(
    updated.length
      ? `Synced version ${targetVersion} -> ${updated.join(", ")}`
      : `All version files already synced at ${targetVersion}`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv);
}
