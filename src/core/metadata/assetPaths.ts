function splitPath(path: string) {
  const slashes = path.replaceAll("\\", "/");
  const root = /^(?:[a-z]:\/|\/\/[^/]+\/[^/]+(?:\/|$)|\/)/i.exec(slashes)?.[0];
  if (!root) return null;
  const parts: string[] = [];
  for (const part of slashes.slice(root.length).split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return { root: root.endsWith("/") ? root : root + "/", parts };
}

export function resolveProjectAssetPath(path: string, projectPath?: string | null): string {
  const absolute = splitPath(path);
  if (absolute) return absolute.root + absolute.parts.join("/");
  const project = projectPath && splitPath(projectPath);
  if (!project) return path;
  const joined = splitPath(project.root + [...project.parts.slice(0, -1), path].join("/"));
  return joined ? joined.root + joined.parts.join("/") : path;
}

/** Returns undefined for separate Windows drives or network shares. */
export function projectRelativeAssetPath(projectPath: string, assetPath: string): string | undefined {
  const project = splitPath(projectPath), asset = splitPath(assetPath);
  if (!project || !asset) return;
  const directory = project.parts.slice(0, -1);
  const windows = project.root !== "/";
  const fold = (value: string) => windows ? value.toLowerCase() : value;
  if (fold(project.root) !== fold(asset.root)) return;
  let shared = 0;
  while (shared < directory.length && shared < asset.parts.length
    && fold(directory[shared]) === fold(asset.parts[shared])) shared++;
  const relative = ["../".repeat(directory.length - shared), asset.parts.slice(shared).join("/")].join("");
  return relative || undefined;
}
