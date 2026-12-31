const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let i = 0; i < 8; i++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});

export function crc32Update(crc: number, bytes: Uint8Array, start = 0, end = bytes.length): number {
  let value = crc >>> 0;
  for (let i = start; i < end; i++) {
    value = crcTable[(value ^ bytes[i]) & 255] ^ (value >>> 8);
  }
  return value >>> 0;
}

export function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  return (crc32Update(0xffffffff, bytes, start, end) ^ 0xffffffff) >>> 0;
}
