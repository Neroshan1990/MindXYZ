// Renders the app icons in public/ from the same design as public/favicon.svg (a blue rounded
// square with a white ">_" prompt). No dependencies: a tiny anti-aliased rasterizer plus a
// PNG encoder. Run with `pnpm --filter @mindxyz/web icons` after changing the design.
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const BLUE = [0x3b, 0x6f, 0xd8];
const WHITE = [0xff, 0xff, 0xff];
// Design units match favicon.svg's 32x32 viewBox.
const SEGMENTS = [
  [9, 11, 14, 16],
  [14, 16, 9, 21],
  [16, 22, 23, 22],
];
const STROKE_HALF = 1.3;
const RADIUS = 7;
const GLYPH_CENTER = [16, 16.5];
const SAMPLES = 4;

function distToSegment(px, py, [x1, y1, x2, y2]) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function insideRoundedRect(x, y) {
  const cx = Math.min(Math.max(x, RADIUS), 32 - RADIUS);
  const cy = Math.min(Math.max(y, RADIUS), 32 - RADIUS);
  return x >= 0 && x <= 32 && y >= 0 && y <= 32 && Math.hypot(x - cx, y - cy) <= RADIUS;
}

/**
 * @param size output pixels
 * @param fullBleed square background without rounded corners (maskable / Apple icons, which
 *   the OS masks itself)
 * @param glyphScale shrink the prompt to keep it inside a mask's safe zone
 */
function render(size, { fullBleed = false, glyphScale = 1 } = {}) {
  const rgba = Buffer.alloc(size * size * 4);
  const [gx, gy] = GLYPH_CENTER;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const u = ((px + (sx + 0.5) / SAMPLES) * 32) / size;
          const v = ((py + (sy + 0.5) / SAMPLES) * 32) / size;
          if (!fullBleed && !insideRoundedRect(u, v)) continue;
          const gu = gx + (u - gx) / glyphScale;
          const gv = gy + (v - gy) / glyphScale;
          const onGlyph = SEGMENTS.some((s) => distToSegment(gu, gv, s) <= STROKE_HALF);
          const c = onGlyph ? WHITE : BLUE;
          r += c[0];
          g += c[1];
          b += c[2];
          a += 1;
        }
      }
      const i = (py * size + px) * 4;
      const n = SAMPLES * SAMPLES;
      if (a > 0) {
        rgba[i] = Math.round(r / a);
        rgba[i + 1] = Math.round(g / a);
        rgba[i + 2] = Math.round(b / a);
      }
      rgba[i + 3] = Math.round((a / n) * 255);
    }
  }
  return encodePng(size, size, rgba);
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function encodePng(width, height, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  const rows = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) {
    rows[y * (width * 4 + 1)] = 0; // filter: none
    rgba.copy(rows, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const out = new URL('../public/', import.meta.url);
const icons = {
  'icon-192.png': render(192),
  'icon-512.png': render(512),
  // Maskable icons are cropped to a circle or squircle: keep the prompt in the central 80%.
  'icon-maskable-512.png': render(512, { fullBleed: true, glyphScale: 0.8 }),
  'apple-touch-icon.png': render(180, { fullBleed: true, glyphScale: 0.9 }),
};
for (const [name, png] of Object.entries(icons)) {
  writeFileSync(new URL(name, out), png);
  console.log(`${name}  ${png.length} bytes`);
}
