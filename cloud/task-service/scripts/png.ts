// Tiny PNG writer (no dependencies) for test reference images we draw ourselves,
// so no third-party picture (and no copyright question) is involved.
import { deflateSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** RGB image; pixel(x, y) returns [r, g, b] in 0..255. */
export function makePng(width: number, height: number, pixel: (x: number, y: number) => [number, number, number]): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let o = 0;
  for (let y = 0; y < height; y++) {
    raw[o++] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(x, y);
      raw[o++] = r; raw[o++] = g; raw[o++] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * The phase-0 reference picture: a rainbow arc over green hills under a blue sky,
 * with a yellow sun. 1280x720 (16:9). Drawn from scratch.
 */
export function rainbowScene(width = 1280, height = 720): Buffer {
  const bands: [number, number, number][] = [[228, 3, 3], [255, 140, 0], [255, 237, 0], [0, 128, 38], [36, 64, 142], [115, 41, 130]];
  const cx = width / 2; const cy = height * 0.95; const outer = height * 0.75; const band = height * 0.045;
  const sunX = width * 0.82; const sunY = height * 0.2; const sunR = height * 0.08;
  return makePng(width, height, (x, y) => {
    const hill = height * 0.78 + Math.sin(x / width * Math.PI * 3) * height * 0.04;
    if (y > hill) return [46 + ((x * 7 + y * 3) % 9), 139, 60];
    if ((x - sunX) ** 2 + (y - sunY) ** 2 < sunR ** 2) return [255, 214, 64];
    const d = Math.sqrt((x - cx) ** 2 + (y - cy) ** 2);
    const i = Math.floor((outer - d) / band);
    if (d <= outer && i >= 0 && i < bands.length) return bands[i];
    const t = y / height;
    return [Math.round(110 + 90 * t), Math.round(170 + 60 * t), 245];
  });
}

if (import.meta.main) {
  const out = process.argv[2];
  if (!out) throw new Error('usage: node scripts/png.ts <out.png>');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(out, rainbowScene());
  console.log(`wrote ${out}`);
}
