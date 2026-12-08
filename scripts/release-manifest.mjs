const CHANGELOG_HEADING_RE = /^(#{1,6})\s+(?:[^\p{L}\p{N}]*\s*)?(?:changelog|更新日志)\b/iu;
const DOWNLOADS_HEADING_RE = /^(#{1,6})\s+(?:[^\p{L}\p{N}]*\s*)?(?:downloads?|下载(?:说明)?)\b/iu;
const ANY_HEADING_RE = /^(#{1,6})\s+/;

/**
 * Extracts only the Changelog section from a GitHub Release markdown body.
 * Falls back to empty string if the body only contains download instructions.
 */
export function extractChangelogSection(markdown) {
  if (typeof markdown !== "string" || !markdown.trim()) return "";
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let start = -1;
  let headingLevel = 0;

  for (let i = 0; i < lines.length; i++) {
    const match = CHANGELOG_HEADING_RE.exec(lines[i].trim());
    if (match) {
      start = i + 1;
      headingLevel = match[1].length;
      break;
    }
  }

  if (start === -1) {
    return lines.some((line) => DOWNLOADS_HEADING_RE.test(line.trim())) ? "" : markdown.trim();
  }

  const collected = [];
  for (let i = start; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const heading = ANY_HEADING_RE.exec(trimmed);
    if (heading && heading[1].length <= headingLevel) break;
    if (/^-{3,}$/.test(trimmed)) {
      const nextNonEmpty = lines.slice(i + 1).find((line) => line.trim() !== "");
      if (!nextNonEmpty || ANY_HEADING_RE.test(nextNonEmpty.trim())) break;
    }
    collected.push(lines[i]);
  }
  return collected.join("\n").trim();
}

/**
 * Extracts a version section (e.g. `## [1.0.2]` or `## v1.0.2`) from CHANGELOG.md.
 */
export function extractVersionChangelog(changelogMd, version) {
  if (typeof changelogMd !== "string" || !version) return "";
  const clean = version.trim().replace(/^v/i, "");
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const targetRe = new RegExp(`^(#{1,3})\\s+\\[?v?${escaped}\\]?(?:\\b|\\s|$)`, "i");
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
  const byName = new Map(assets.map((asset) => [asset.name, asset]));
  const canonicalUrl = (asset) => {
    if (repo && tag) {
      return `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(asset.name)}`;
    }
    return asset.browser_download_url;
  };

  const findPair = (matcher, label) => {
    const asset = assets.find((item) => matcher(item.name));
    if (!asset) throw new Error(`Missing release asset for ${label}.`);
    const sigName = `${asset.name}.sig`;
    if (!byName.has(sigName)) {
      throw new Error(`Missing signature asset "${sigName}" for ${label}.`);
    }
    const signature = (signatures.get(sigName) ?? "").trim();
    if (!signature) {
      throw new Error(`Empty signature contents for "${sigName}".`);
    }
    return { url: canonicalUrl(asset), signature };
  };

  const winNsis = findPair((name) => /-setup\.exe$/i.test(name), "Windows NSIS installer");
  const macApp = findPair((name) => /\.app\.tar\.gz$/i.test(name), "macOS Apple Silicon app archive");

  return {
    version,
    notes: extractChangelogSection(notes ?? ""),
    pub_date: pubDate,
    platforms: {
      "windows-x86_64": winNsis,
      "windows-x86_64-nsis": winNsis,
      "darwin-aarch64": macApp,
      "darwin-aarch64-app": macApp,
    },
  };
}
