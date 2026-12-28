import { extractChangelogSection } from "../src/core/releaseNotes.mjs";

export { extractChangelogSection };
const ANY_HEADING_RE = /^(#{1,6})\s+/;

/**
 * Extracts a version section (e.g. `## [1.0.2]` or `## v1.0.2`) from CHANGELOG.md.
 */
export function extractVersionChangelog(changelogMd, version) {
  if (typeof changelogMd !== "string" || !version) return "";
  const clean = version.trim().replace(/^v/i, "");
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const targetRe = new RegExp(`^(#{1,3})\\s+\\[?v?${escaped}\\]?(?=\\s|$|[·–—:])`, "i");
  const lines = changelogMd.replace(/\r\n/g, "\n").split("\n");

  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i++) {
    const match = targetRe.exec(lines[i].trim());
    if (match) {
      start = i + 1;
      level = match[1].length;
      break;
    }
  }
  if (start === -1) return "";

  const collected = [];
  for (let i = start; i < lines.length; i++) {
    const heading = ANY_HEADING_RE.exec(lines[i].trim());
    if (heading && heading[1].length <= level) break;
    collected.push(lines[i]);
  }
  return collected.join("\n").trim();
}

/** Only an unpublished draft created for this exact checkout is reusable. */
export function requireDraft(release, tag, commit) {
  if (release.tag_name !== tag || release.draft !== true) {
    throw new Error(`Refusing to modify a published release or different tag (expected ${tag}).`);
  }
  if (!commit || release.target_commitish !== commit) {
    throw new Error(`Draft ${tag} targets ${release.target_commitish}, expected commit ${commit}.`);
  }
}

export function releaseNames(version) {
  return {
    installer: `PixelPen_${version}_x64-setup.exe`,
    portable: "PixelPen.exe",
    dmg: `PixelPen_${version}_aarch64.dmg`,
    macArchive: `PixelPen_${version}_aarch64.app.tar.gz`,
    plugins: `PixelPen-${version}-Engine-Plugins.zip`,
  };
}

function uniqueAsset(assets, name, label) {
  const matches = assets.filter((item) => item.name === name);
  if (matches.length !== 1) throw new Error(`Expected one ${label} "${name}", found ${matches.length}.`);
  const asset = matches[0];
  if (asset.size === 0 || (asset.state && asset.state !== "uploaded")) {
    throw new Error(`Incomplete release asset "${name}".`);
  }
  return asset;
}

export function releaseDownloads(assets, version) {
  const { installer, portable, dmg, plugins } = releaseNames(version);
  return [installer, portable, dmg, plugins].sort().map((name) => uniqueAsset(assets, name, "download"));
}

/**
 * Builds a deterministic multi-platform Tauri v2 updater manifest (`latest.json`)
 * from uploaded GitHub Release assets and their `.sig` signature contents.
 *
 * Only the Changelog section of `notes` is included in `latest.json` so in-app
 * update dialogs stay focused on what changed.
 */
export function buildLatestManifest({
  version,
  notes,
  pubDate = new Date().toISOString(),
  assets,
  signatures,
  repo,
  tag,
}) {
  if (tag && tag !== `v${version}`) throw new Error(`Release tag ${tag} does not match version ${version}.`);
  const names = releaseNames(version);
  const canonicalUrl = (asset) => {
    if (repo && tag) {
      return `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(asset.name)}`;
    }
    return asset.browser_download_url;
  };

  const findPair = (name, label) => {
    const asset = uniqueAsset(assets, name, label);
    const sigName = `${asset.name}.sig`;
    uniqueAsset(assets, sigName, `${label} signature`);
    const signature = (signatures.get(sigName) ?? "").trim();
    if (!signature) {
      throw new Error(`Empty signature contents for "${sigName}".`);
    }
    return { url: canonicalUrl(asset), signature };
  };

  const winNsis = findPair(names.installer, "Windows NSIS installer");
  // The original 1.0.x releases used an unversioned archive alongside the versioned DMG.
  const legacyMac = /^1\.0\.\d+$/.test(version) && assets.some(item => item.name === names.dmg)
    && !assets.some(item => item.name === names.macArchive);
  const macApp = findPair(legacyMac ? "PixelPen_aarch64.app.tar.gz" : names.macArchive, "macOS Apple Silicon app archive");
  const changelog = extractChangelogSection(notes);
  if (!changelog) throw new Error(`Empty updater changelog for ${version}.`);

  return {
    version,
    notes: changelog,
    pub_date: pubDate,
    platforms: {
      "windows-x86_64": winNsis,
      "windows-x86_64-nsis": winNsis,
      "darwin-aarch64": macApp,
      "darwin-aarch64-app": macApp,
    },
  };
}
