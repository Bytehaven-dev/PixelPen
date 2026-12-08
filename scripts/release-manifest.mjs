/**
 * Builds a deterministic multi-platform Tauri v2 updater manifest (`latest.json`)
 * from uploaded GitHub Release assets and their `.sig` signature contents.
 *
 * When `repo` and `tag` are provided, canonical public download URLs are constructed
 * so assets read from a draft release never leak temporary `untagged-*` URLs.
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
    notes: notes ?? "",
    pub_date: pubDate,
    platforms: {
      "windows-x86_64": winNsis,
      "windows-x86_64-nsis": winNsis,
      "darwin-aarch64": macApp,
      "darwin-aarch64-app": macApp,
    },
  };
}
