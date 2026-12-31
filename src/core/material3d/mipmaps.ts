const SRGB_TO_LINEAR = Float32Array.from({ length: 256 }, (_, i) => (i / 255) ** 2.2);

/** Stop before adjacent atlas cells mix. For odd-sized cells the last safe
 * level is the last one with an integral number of texels per cell. */
export function atlasMipmaps(data: Uint8Array, width: number, height: number, size: number, srgb: boolean) {
  const levels = [{ data, width, height }];
  const linear = srgb ? SRGB_TO_LINEAR : null;
  while (size > 1 && !(size % 2) && !(width % 2) && !(height % 2)) {
    const next = new Uint8Array(width * height);
    for (let y = 0; y < height; y += 2) {
      for (let x = 0; x < width; x += 2) {
        for (let c = 0; c < 4; c++) {
          const i = (y * width + x) * 4 + c, j = i + width * 4;
          const a = data[i], b = data[i + 4], d = data[j], e = data[j + 4];
          next[y * width + 2 * x + c] = Math.round(linear && c < 3
            ? 255 * ((linear[a] + linear[b] + linear[d] + linear[e]) / 4) ** (1 / 2.2)
            : (a + b + d + e) / 4);
        }
      }
    }
    size /= 2; width /= 2; height /= 2;
    data = next;
    levels.push({ data, width, height });
  }
  return levels;
}
