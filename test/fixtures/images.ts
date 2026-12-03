// Invented raster bytes, assembled locally; no uploaded or third-party images.
import { deflateSync } from 'node:zlib';
function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const b of bytes) { crc ^= b; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type), data]);
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
export function png(width = 1, height = 1): Buffer {
  const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  const pixels = Buffer.alloc(height * (width * 3 + 1));
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const bar = x > width * .1 && x < width * .9 && y > height * .3 && y < height * .7;
    const i = y * (width * 3 + 1) + x * 3 + 1;
    pixels.set(bar ? [228, 96, 54] : [237, 230, 212], i);
  }
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}
export function jpeg(): Buffer {
  // A one-pixel baseline grayscale JPEG: DC=0, EOB, one-bit Huffman codes.
  const segment = (marker: number, data: number[]) => { const len = data.length + 2; return Buffer.from([255, marker, len >> 8, len & 255, ...data]); };
  const counts = [1, ...Array(15).fill(0), 0];
  return Buffer.concat([Buffer.from([255,216]), segment(219, [0, ...Array(64).fill(1)]), segment(192, [8,0,1,0,1,1,1,17,0]), segment(196, [0,...counts,16,...counts]), segment(218, [1,1,0,0,63,0]), Buffer.from([63,255,217])]);
}
