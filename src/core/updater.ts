import type { DownloadEvent, Update } from "@tauri-apps/plugin-updater";

export type DownloadProgress = {
  downloaded: number;
  total: number | null;
  percent: number | null;
  finished: boolean;
};

export type UpdateDialogState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "upToDate" }
  | { kind: "available"; version: string; currentVersion: string; date?: string; body?: string }
  | { kind: "downloading"; version: string; progress: DownloadProgress }
  | { kind: "installing"; version: string }
  | { kind: "error"; message: string };

export const INITIAL_DOWNLOAD_PROGRESS: DownloadProgress = {
  downloaded: 0,
  total: null,
  percent: null,
  finished: false,
};

export const OFFICIAL_RELEASES_BASE = "https://github.com/Bytehaven-dev/PixelPen/releases";
const CHANGELOG_HEADING_RE = /^(#{1,6})\s+(?:[^\p{L}\p{N}]*\s*)?(?:changelog|更新日志)\b/iu;
const DOWNLOADS_HEADING_RE = /^(#{1,6})\s+(?:[^\p{L}\p{N}]*\s*)?(?:downloads?|下载(?:说明)?)\b/iu;
const ANY_HEADING_RE = /^(#{1,6})\s+/;

export type ChangelogEntry = {
  version: string;
  title?: string;
  body: string;
};

export type ChangelogBlock =
  | { kind: "heading"; text: string }
  | { kind: "bullet"; text: string }
  | { kind: "text"; text: string };

export type InlineSpan =
  | { kind: "text"; text: string }
  | { kind: "strong"; text: string }
  | { kind: "code"; text: string };

const VERSION_HEADING_RE = /^##\s+\[?v?([0-9]+(?:\.[0-9]+){1,3}(?:-[0-9A-Za-z.-]+)?)\]?(?:\s*[·\-–—:]\s*(.+))?$/i;

/**
 * Splits a CHANGELOG.md document into per-version entries (preserving file order).
 */
export function parseChangelogEntries(markdown: string): ChangelogEntry[] {
  if (!markdown || !markdown.trim()) return [];
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const entries: ChangelogEntry[] = [];
  const seen = new Set<string>();
  let current: { version: string; title?: string; lines: string[] } | null = null;

  const flush = () => {
    if (!current) return;
    const key = current.version.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      entries.push({
        version: current.version,
        ...(current.title ? { title: current.title } : {}),
        body: current.lines.join("\n").trim(),
      });
    }
    current = null;
  };

  for (const raw of lines) {
    const trimmed = raw.trim();
    const versionMatch = VERSION_HEADING_RE.exec(trimmed);
    if (versionMatch) {
      flush();
      const title = versionMatch[2]?.trim();
      current = { version: versionMatch[1], title: title || undefined, lines: [] };
      continue;
    }
    const heading = ANY_HEADING_RE.exec(trimmed);
    if (heading && heading[1].length <= 2) {
      flush();
      continue;
    }
    if (current) current.lines.push(raw);
  }
  flush();
  return entries;
}

/**
 * Extracts only the Changelog section from release notes so in-app update dialogs
 * never display GitHub download tables or installation instructions.
 */
export function extractChangelogNotes(body?: string): string {
  if (!body || !body.trim()) return "";
  const lines = body.replace(/\r\n/g, "\n").split("\n");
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
    return lines.some((line) => DOWNLOADS_HEADING_RE.test(line.trim())) ? "" : body.trim();
  }

  const collected: string[] = [];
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

export function parseChangelogBlocks(notes: string): ChangelogBlock[] {
  const blocks: ChangelogBlock[] = [];
  for (const raw of notes.replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.trim();
    if (!line || /^-{3,}$/.test(line)) continue;
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    if (heading) {
      blocks.push({ kind: "heading", text: heading[1].trim() });
      continue;
    }
    const bullet = /^[-*•]\s+(.+)$/.exec(line);
    if (bullet) {
      blocks.push({ kind: "bullet", text: bullet[1].trim() });
      continue;
    }
    blocks.push({ kind: "text", text: line });
  }
  return blocks;
}

export function parseInlineSpans(text: string): InlineSpan[] {
  const spans: InlineSpan[] = [];
  const tokenRe = /\*\*([^*]+)\*\*|`([^`]+)`/g;
  let last = 0;
  for (const match of text.matchAll(tokenRe)) {
    const index = match.index ?? 0;
    if (index > last) spans.push({ kind: "text", text: text.slice(last, index) });
    if (match[1] !== undefined) spans.push({ kind: "strong", text: match[1] });
    else if (match[2] !== undefined) spans.push({ kind: "code", text: match[2] });
    last = index + match[0].length;
  }
  if (last < text.length) spans.push({ kind: "text", text: text.slice(last) });
  return spans;
}

export function advanceDownloadProgress(previous: DownloadProgress, event: DownloadEvent): DownloadProgress {
  if (event.event === "Started") {
    const total = typeof event.data.contentLength === "number" && event.data.contentLength > 0
      ? event.data.contentLength
      : null;
    return {
      downloaded: 0,
      total,
      percent: total ? 0 : null,
      finished: false,
    };
  }
  if (event.event === "Progress") {
    const chunk = Number.isFinite(event.data.chunkLength) && event.data.chunkLength > 0
      ? event.data.chunkLength
      : 0;
    const downloaded = previous.downloaded + chunk;
    const percent = previous.total
      ? Math.min(100, Math.round((downloaded / previous.total) * 100))
      : null;
    return { ...previous, downloaded, percent };
  }
  return {
    ...previous,
    percent: previous.total ? 100 : previous.percent,
    finished: true,
  };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function releaseTagUrl(version: string, fallbackUrl = `${OFFICIAL_RELEASES_BASE}/latest`): string {
  const cleaned = version.trim().replace(/^v/i, "");
  if (!/^[0-9]+(?:\.[0-9]+){1,3}(?:-[0-9A-Za-z.-]+)?$/.test(cleaned)) {
    return fallbackUrl;
  }
  return `${OFFICIAL_RELEASES_BASE}/tag/v${cleaned}`;
}

export function friendlyUpdateError(error: unknown, english: boolean): string {
  const raw = error instanceof Error ? error.message : String(error);
  const lower = raw.toLowerCase();
  if (lower.includes("404") || lower.includes("not found") || lower.includes("could not fetch a valid release json")) {
    return english
      ? "No signed updater manifest (latest.json) was found on the latest GitHub Release yet. You can check GitHub Releases directly."
      : "最新 GitHub Release 尚未提供签名更新清单（latest.json），可直接前往 GitHub Releases 查看下载。";
  }
  if (lower.includes("signature") || lower.includes("minisign") || lower.includes("pubkey")) {
    return english
      ? `Update signature verification failed. The download was rejected for safety (${raw}).`
      : `更新包数字签名校验失败，已出于安全原因中止安装（${raw}）。`;
  }
  if (lower.includes("timed out") || lower.includes("timeout") || lower.includes("dns")
    || lower.includes("connect") || lower.includes("network") || lower.includes("error sending request")) {
    return english
      ? "Could not reach GitHub Releases. Please check your network connection or try again later."
      : "无法连接到 GitHub Releases，请检查网络连接或稍后重试。";
  }
  return raw || (english ? "Failed to check for updates." : "检查更新失败。");
}

export function shouldShowUpdateToast(options: {
  state: UpdateDialogState;
  dismissedVersion: string | null;
  splashOpen: boolean;
  tourOpen: boolean;
  updateModalOpen: boolean;
}): boolean {
  if (options.state.kind !== "available") return false;
  if (options.dismissedVersion === options.state.version) return false;
  if (options.splashOpen || options.tourOpen || options.updateModalOpen) return false;
  return true;
}

export async function checkForUpdate(timeout = 15_000): Promise<Update | null> {
  const { check } = await import("@tauri-apps/plugin-updater");
  return check({ timeout });
}

export async function downloadUpdate(
  update: Update,
  onProgress: (progress: DownloadProgress) => void,
  timeout = 120_000,
): Promise<void> {
  let progress: DownloadProgress = { ...INITIAL_DOWNLOAD_PROGRESS };
  onProgress(progress);
  await update.download((event) => {
    progress = advanceDownloadProgress(progress, event);
    onProgress(progress);
  }, { timeout });
}

export async function installUpdateAndRestart(update: Update): Promise<void> {
  await update.install({ restartAfterInstall: true });
  const { relaunch } = await import("@tauri-apps/plugin-process");
  await relaunch();
}
