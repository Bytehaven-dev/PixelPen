import type { PixelDocument } from "./types";
import { AppError } from "./errors";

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
const invalid = () => { throw new AppError("INVALID_RESPONSE", "Agent 草稿增量无效。"); };

// The native encoder covers the header, padding and pixel spans together.
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let i = 0; i < 8; i++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});

function validChecksum(bytes: Uint8Array) {
  let crc = 0xffffffff;
  const end = bytes.length - 4;
  for (let i = 0; i < end; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255];
  return (crc ^ 0xffffffff) >>> 0 === new DataView(bytes.buffer, bytes.byteOffset).getUint32(end, true);
}

/** PXD1 is local IPC only. Apply a checked span per changed cel to an immutable
 * base. Full projects, including macro and batch edits, still use PXP1. */
export function readAgentDelta(doc: PixelDocument, packet: ArrayBuffer) {
  const bytes = new Uint8Array(packet);
  if (bytes.length < 8 || new DataView(packet).getUint32(0) !== 0x50584431) return null;
  const end = 8 + new DataView(packet).getUint32(4, true);
  let cursor = Math.ceil(end / 4) * 4;
  if (cursor > bytes.length || bytes.subarray(end, cursor).some(x => x !== 0)) return invalid();
  const { updates, bindings, tip, crc32 } = JSON.parse(decoder.decode(bytes.subarray(8, end))) as {
    updates: [string, number, number][]; bindings: [number, string, string][]; tip: string | null;
    crc32?: true;
  };
  if (crc32 !== undefined && (crc32 !== true || cursor > bytes.length - 4 || !validChecksum(bytes))) return invalid();
  const payloadEnd = bytes.length - (crc32 ? 4 : 0);
  if (!Array.isArray(updates) || !Array.isArray(bindings) || (tip !== null && typeof tip !== "string")) return invalid();
  if (tip !== null) {
    const position = JSON.parse(tip);
    if (typeof position?.cel !== "string" || !Number.isInteger(position.x) || !Number.isInteger(position.y)
      || position.x < 0 || position.x >= doc.width || position.y < 0 || position.y >= doc.height) return invalid();
  }
  const size = doc.width * doc.height;
  const celStore = updates.length ? new Map(doc.celStore) : doc.celStore;
  const added = new Set<string>();
  for (const update of updates) {
    if (!Array.isArray(update) || update.length !== 3) return invalid();
    const [id, start, count] = update;
    const previous = doc.celStore.get(id);
    if (!id || typeof id !== "string" || celStore.get(id) !== previous ||
      !Number.isInteger(start) || !Number.isInteger(count) || start < 0 || count <= 0 || start + count > size ||
      cursor + count * 4 > payloadEnd || (previous ? previous.length !== size * 4 : count !== size)) return invalid();
    const pixels = previous && count !== size ? previous.slice() : new Uint8ClampedArray(size * 4);
    pixels.set(bytes.subarray(cursor, cursor + count * 4), start * 4);
    celStore.set(id, pixels);
    if (!previous) added.add(id);
    cursor += count * 4;
  }
  if (cursor !== payloadEnd) return invalid();
  const frames = bindings.length ? doc.frames.slice() : doc.frames;
  for (const binding of bindings) {
    if (!Array.isArray(binding) || binding.length !== 3) return invalid();
    const [index, layer, id] = binding;
    const frame = frames[index];
    // A new ID cannot match the base. A second binding at the same address
    // would orphan the first newly added buffer.
    if (!Number.isInteger(index) || !frame || frame.cels[layer] !== doc.frames[index].cels[layer] || !added.delete(id) ||
      !doc.layers.some(l => l.id === layer && l.kind === "raster")) return invalid();
    frames[index] = { ...frame, cels: { ...frame.cels, [layer]: id } };
  }
  if (added.size) return invalid();
  return { candidate: updates.length ? { ...doc, frames, celStore } : doc, strokes: tip ?? undefined };
}
