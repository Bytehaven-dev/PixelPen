const CHANGELOG_HEADING_RE = /^(#{1,6})\s+[^\p{L}\p{N}]*(?:changelog|更新日志)(?=$|[\s:：])/iu;
const DOWNLOADS_HEADING_RE = /^(#{1,6})\s+[^\p{L}\p{N}]*(?:downloads?|下载(?:说明)?)(?=$|[\s:：])/iu;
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

  // Some release bodies embed the original ### categories at the same level
  // as the wrapper. The Downloads marker is the explicit end in that format.
  const downloads = lines.findIndex((line, i) => i >= start && DOWNLOADS_HEADING_RE.test(line.trim()));
  const end = downloads < 0 ? lines.length : downloads;
  let i = start;
  for (; i < end; i++) {
    const heading = ANY_HEADING_RE.exec(lines[i].trim());
    if (heading && (heading[1].length < headingLevel || (downloads < 0 && heading[1].length === headingLevel))) break;
  }
  return lines.slice(start, i).join("\n").trim().replace(/(?:^|\n)-{3,}$/, "").trim();
}
