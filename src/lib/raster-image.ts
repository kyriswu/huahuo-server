export const rasterImageMime = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' } as const;

export function rasterImageFormat(bytes: Buffer, fileSize = bytes.length): keyof typeof rasterImageMime | undefined {
  if (bytes.length >= 33 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    && bytes.readUInt32BE(8) === 13 && bytes.toString('latin1', 12, 16) === 'IHDR') return 'png';
  if (bytes.length > 4 && bytes.readUInt16BE(0) === 0xffd8 && bytes[2] === 0xff) return 'jpg';
  if (bytes.length >= 20 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.readUInt32LE(4) === fileSize - 8
    && bytes.toString('latin1', 8, 12) === 'WEBP' && ['VP8 ', 'VP8L', 'VP8X'].includes(bytes.toString('latin1', 12, 16))) return 'webp';
}
