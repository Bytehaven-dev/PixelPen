import { pathKey } from "./projectAssets";

/** Only collisions need a label. Count suffixes by path identity, preserving the user's spelling. */
export function projectFolders(paths: readonly string[]) {
  const counts = new Map<string, number>();
  const unique = new Map(paths.map(path => [pathKey(path), path]));
  const labels = new Map<string, string>();
  for (const key of unique.keys()) {
    const parts = key.split(/[\\/]/);
    for (let i = parts.length - 1; i >= 0; i--) {
      const suffix = parts.slice(i).join("/");
      counts.set(suffix, (counts.get(suffix) ?? 0) + 1);
    }
  }
  for (const [key, path] of unique) {
    const parts = key.split(/[\\/]/);
    let i = parts.length - 1;
    if (counts.get(parts[i]) === 1) continue;
    while (i > 0 && counts.get(parts.slice(i).join("/")) !== 1) i--;
    const folder = path.split(/[\\/]/).slice(i, -1).join("/");
    labels.set(path, folder || (path.startsWith("/") ? "/" : "."));
  }
  return labels;
}
