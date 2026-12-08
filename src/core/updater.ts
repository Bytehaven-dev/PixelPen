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

const OFFICIAL_RELEASES_BASE = "https://github.com/Bytehaven-dev/PixelPen/releases";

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
