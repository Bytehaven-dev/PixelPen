import type { DownloadEvent, Update } from "@tauri-apps/plugin-updater";
import { toAppError } from "./errors";
import { detectDesktopPlatform } from "./windowState";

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

export { extractChangelogSection as extractChangelogNotes } from "./releaseNotes.mjs";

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
  const failure = toAppError(error);
  const raw = failure.message.trim();
  const lower = raw.toLowerCase();
  if (failure.code === "INTERNAL" || !raw) {
    return english ? "The update could not be completed. Please try again." : "未能完成更新操作，请重试。";
  }
  if (lower.includes("signature") || lower.includes("minisign") || lower.includes("pubkey")
    || lower.includes("the update was signed for version")) {
    return english
      ? "Update signature verification failed. Installation was stopped."
      : "更新包数字签名校验失败，已中止安装。";
  }
  if (lower.includes("download request failed with status")) {
    return english
      ? "Could not download the update package. Try again later or check GitHub Releases."
      : "无法下载更新包，请稍后重试或前往 GitHub 发布页查看。";
  }
  if (lower.includes("in the response `platforms` object") || lower.includes("binary for the current target not found")) {
    return english
      ? "No compatible update package was found for this platform. Check GitHub Releases."
      : "未找到适用于当前平台的更新包，请前往 GitHub 发布页查看。";
  }
  if (/\b404\b/.test(lower) || lower === "not found" || lower.includes("could not fetch a valid release json")) {
    return english
      ? "Could not read the update manifest (latest.json). Try again later or check GitHub Releases."
      : "无法读取更新清单（latest.json），请稍后重试或前往 GitHub 发布页查看。";
  }
  if (failure.code === "TIMEOUT" || lower.includes("timed out") || lower.includes("timeout") || lower.includes("dns")
    || lower.includes("connect") || lower.includes("network") || lower.includes("error sending request")) {
    return english
      ? "Could not reach GitHub Releases. Please check your network connection or try again later."
      : "无法连接到 GitHub Releases，请检查网络连接或稍后重试。";
  }
  return raw;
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
  // Channel delivery can lag behind the command result, including a failed
  // signature check. A late event must not lock the dialog again.
  let active = true;
  try {
    await update.download((event) => {
      if (!active) return;
      progress = advanceDownloadProgress(progress, event);
      onProgress(progress);
    }, { timeout });
  } finally {
    active = false;
  }
}

export async function installUpdateAndRestart(update: Update): Promise<void> {
  const platform = detectDesktopPlatform();
  await update.install({ restartAfterInstall: true });
  // Tauri exits after handing off to NSIS, which restarts the updated app.
  if (platform === "windows") return;
  const { relaunch } = await import("@tauri-apps/plugin-process");
  await relaunch();
}
