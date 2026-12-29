import { zlibSync } from "fflate";
import { projectError } from "../projectErrors";

// Canvas stores premultiplied colors. A round trip through putImageData/toBlob
// loses RGB precision at low coverage, including in GLTFExporter's PNGs.
const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
  return n;
});

export function rgbaPng(width: number, height: number, pixels: Uint8Array | Uint8ClampedArray) {
  const stride = width * 4;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      pixels.length !== stride * height) throw projectError("INTERNAL", "材质图像尺寸无效。", "Invalid material image dimensions.");
  // One unfiltered scanline per row. Keep every byte, even under zero alpha.
  const rows = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    rows.set(pixels.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const data = zlibSync(rows, { level: 3 });
  const png = new Uint8Array(8 + 3 * 12 + 13 + data.length);
  const view = new DataView(png.buffer);
  png.set([137, 80, 78, 71, 13, 10, 26, 10]);
  let offset = 8;
  function chunk(type: string, bytes: Uint8Array) {
    view.setUint32(offset, bytes.length);
    for (let i = 0; i < 4; i++) png[offset + 4 + i] = type.charCodeAt(i);
    png.set(bytes, offset + 8);
    const end = offset + 8 + bytes.length;
    let crc = 0xffffffff;
    for (let i = offset + 4; i < end; i++) crc = crcTable[(crc ^ png[i]) & 255] ^ (crc >>> 8);
    view.setUint32(end, ~crc);
    offset = end + 4;
  }
  const header = new DataView(new ArrayBuffer(13));
  header.setUint32(0, width);
  header.setUint32(4, height);
  header.setUint8(8, 8);
  header.setUint8(9, 6); // Truecolor with alpha
  chunk("IHDR", new Uint8Array(header.buffer));
  chunk("IDAT", data);
  chunk("IEND", new Uint8Array(0));
  return png;
}
