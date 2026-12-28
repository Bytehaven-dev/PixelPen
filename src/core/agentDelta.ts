import type { PixelDocument } from "./types";

async function gzip(buffer: ArrayBuffer) {
  const stream = new Response(buffer).body!.pipeThrough(new CompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}

/** Sample the current packet, not its tab or an earlier draft. Spread the
 * windows across the payload so a compressible JSON prefix cannot dominate. */
function snapshotSample(packet: ArrayBuffer) {
  const windows = 8, size = 4096;
  const sample = new Uint8Array(windows * size);
  for (let i = 0; i < windows; i++) {
    const offset = Math.floor((i + 0.5) * packet.byteLength / windows) - size / 2;
    sample.set(new Uint8Array(packet, offset, size), i * size);
  }
  return sample.buffer;
}

/** Only the internal stream and draft IPC accept gzip. Keep portable PXP1
 * unchanged, skip small documents, and bound extra memory on huge canvases. */
export async function packAgentSnapshot(packet: ArrayBuffer): Promise<ArrayBuffer> {
  if (packet.byteLength < 512 * 1024 || packet.byteLength > 64 * 1024 * 1024 ||
      typeof CompressionStream === "undefined") return packet;
  try {
    const sample = snapshotSample(packet);
    if ((await gzip(sample)).byteLength >= sample.byteLength * 0.98) return packet;
    const packed = await gzip(packet);
    return packed.byteLength < packet.byteLength ? packed : packet;
  } catch {
    return packet;
  }
}

const decoder = new TextDecoder("utf-8", { fatal: true });
const invalid = () => { throw new Error("Agent 草稿增量无效。"); };

/** PXD1 is local IPC only. Apply a checked span per changed cel to an immutable
 * base. Full projects, including macro and batch edits, still use PXP1. */
export function readAgentDelta(doc: PixelDocument, packet: ArrayBuffer) {
  const bytes = new Uint8Array(packet);
  if (bytes.length < 8 || new DataView(packet).getUint32(0) !== 0x50584431) return null;
  const end = 8 + new DataView(packet).getUint32(4, true);
  let cursor = Math.ceil(end / 4) * 4;
  if (cursor > bytes.length || bytes.subarray(end, cursor).some(x => x !== 0)) return invalid();
  const { updates, bindings, tip } = JSON.parse(decoder.decode(bytes.subarray(8, end))) as {
    updates: [string, number, number][]; bindings: [number, string, string][]; tip: string | null;
  };
  if (!Array.isArray(updates) || !Array.isArray(bindings) || (tip !== null && typeof tip !== "string")) return invalid();
  const size = doc.width * doc.height;
  const celStore = updates.length ? new Map(doc.celStore) : doc.celStore;
  const added = new Set<string>();
  for (const [id, start, count] of updates) {
    const previous = doc.celStore.get(id);
    if (!id || typeof id !== "string" || celStore.get(id) !== previous ||
      !Number.isInteger(start) || !Number.isInteger(count) || start < 0 || count <= 0 || start + count > size ||
      cursor + count * 4 > bytes.length || (previous ? previous.length !== size * 4 : count !== size)) return invalid();
    const pixels = previous && count !== size ? previous.slice() : new Uint8ClampedArray(size * 4);
    pixels.set(bytes.subarray(cursor, cursor + count * 4), start * 4);
    celStore.set(id, pixels);
    if (!previous) added.add(id);
    cursor += count * 4;
  }
  if (cursor !== bytes.length) return invalid();
  const frames = bindings.length ? doc.frames.slice() : doc.frames;
  for (const [index, layer, id] of bindings) {
    const frame = frames[index];
    if (!Number.isInteger(index) || !frame || !added.delete(id) ||
      !doc.layers.some(l => l.id === layer && l.kind === "raster")) return invalid();
    frames[index] = { ...frame, cels: { ...frame.cels, [layer]: id } };
  }
  if (added.size) return invalid();
  return { candidate: updates.length ? { ...doc, frames, celStore } : doc, strokes: tip ?? undefined };
}
