import type { GameMetadata, PixelDocument } from "../types";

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

/** A detached copy has no save target. Keep a resolved address until it gets one. */
function rebaseAsset(path: string, from: string | null, to: string | null): string {
  const absolute = resolveProjectAssetPath(path, from);
  if (!splitPath(absolute)) return path;
  return to ? projectRelativeAssetPath(to, absolute) ?? absolute : absolute;
}

export function rebaseAttachments(meta: GameMetadata, from: string | null, to: string | null): GameMetadata {
  if (from === to || !meta.socketAttachments?.length) return meta;
  let changed = false;
  const socketAttachments = meta.socketAttachments.map(item => {
    const sourcePath = rebaseAsset(item.sourcePath, from, to);
    if (sourcePath === item.sourcePath) return item;
    changed = true;
    return { ...item, sourcePath };
  });
  return changed ? { ...meta, socketAttachments } : meta;
}

/** Also accepts sparse undo patches. Never add fields that the edit did not touch. */
export function withRebasedAttachments<T extends Partial<Pick<PixelDocument, "metadata" | "audioTrack" | "layers">>>(
  doc: T, from: string | null, to: string | null,
): T {
  if (from === to) return doc;
  let next = doc;
  if (doc.metadata) {
    const metadata = rebaseAttachments(doc.metadata, from, to);
    if (metadata !== doc.metadata) next = { ...doc, metadata };
  }
  if (doc.audioTrack) {
    const path = rebaseAsset(doc.audioTrack.path, from, to);
    if (path !== doc.audioTrack.path) next = { ...next, audioTrack: { ...doc.audioTrack, path } };
  }
  if (doc.layers) {
    let layers = doc.layers;
    for (const [index, layer] of doc.layers.entries()) {
      const image = layer.refImage;
      if (!image?.path || /^data:/i.test(image.path)) continue;
      const path = rebaseAsset(image.path, from, to);
      if (path === image.path) continue;
      if (layers === doc.layers) layers = layers.slice();
      layers[index] = { ...layer, refImage: { ...image, path } };
    }
    if (layers !== doc.layers) next = { ...next, layers };
  }
  return next;
}
