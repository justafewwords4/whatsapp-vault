#!/usr/bin/env node
/**
 * Generates crisp anti-aliased RGBA PNG icons (16, 32, 48, 128) for ChatVault
 * using only Node.js built-in modules (fs, path, zlib).
 *
 * Design: Distinctive teal-indigo rounded-square badge with a stylized
 * chat bubble + downward export arrow (original artwork, trademark-safe).
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const SIZES = [16, 32, 48, 128];
const OUT_DIR = path.resolve(process.cwd(), 'icons');

// CRC32 table for PNG chunks
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePNG(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// Signed Distance Field helpers in normalized [-1, 1] coordinates
function sdRoundedBox(px, py, bx, by, r) {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  return (
    Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
    Math.min(Math.max(qx, qy), 0) -
    r
  );
}

function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = Math.max(0, Math.min(1, (pax * bax + pay * bay) / (bax * bax + bay * bay)));
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function sdTriangle(px, py, p0x, p0y, p1x, p1y, p2x, p2y) {
  const e0x = p1x - p0x, e0y = p1y - p0y;
  const e1x = p2x - p1x, e1y = p2y - p1y;
  const e2x = p0x - p2x, e2y = p0y - p2y;

  const v0x = px - p0x, v0y = py - p0y;
  const v1x = px - p1x, v1y = py - p1y;
  const v2x = px - p2x, v2y = py - p2y;

  const dot = (ax, ay, bx, by) => ax * bx + ay * by;
  const clamp01 = (v) => Math.max(0, Math.min(1, v));

  const t0 = clamp01(dot(v0x, v0y, e0x, e0y) / dot(e0x, e0y, e0x, e0y));
  const pq0x = v0x - e0x * t0, pq0y = v0y - e0y * t0;

  const t1 = clamp01(dot(v1x, v1y, e1x, e1y) / dot(e1x, e1y, e1x, e1y));
  const pq1x = v1x - e1x * t1, pq1y = v1y - e1y * t1;

  const t2 = clamp01(dot(v2x, v2y, e2x, e2y) / dot(e2x, e2y, e2x, e2y));
  const pq2x = v2x - e2x * t2, pq2y = v2y - e2y * t2;

  const s = Math.sign(e0x * e2y - e0y * e2x);
  const d0x = dot(pq0x, pq0y, pq0x, pq0y);
  const d0y = s * (v0x * e0y - v0y * e0x);
  const d1x = dot(pq1x, pq1y, pq1x, pq1y);
  const d1y = s * (v1x * e1y - v1y * e1x);
  const d2x = dot(pq2x, pq2y, pq2x, pq2y);
  const d2y = s * (v2x * e2y - v2y * e2x);

  const dx = Math.min(d0x, d1x, d2x);
  const dy = Math.min(d0y, d1y, d2y);
  return -Math.sqrt(dx) * Math.sign(dy);
}

function blend(dst, r, g, b, a) {
  const srcA = Math.max(0, Math.min(1, a));
  const outA = srcA + dst[3] * (1 - srcA);
  if (outA <= 0) return [0, 0, 0, 0];
  return [
    (r * srcA + dst[0] * dst[3] * (1 - srcA)) / outA,
    (g * srcA + dst[1] * dst[3] * (1 - srcA)) / outA,
    (b * srcA + dst[2] * dst[3] * (1 - srcA)) / outA,
    outA,
  ];
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  // 4x4 supersampling for razor-sharp edges at 16px too
  const SS = 4;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let accR = 0, accG = 0, accB = 0, accA = 0;

      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const nx = ((x + (sx + 0.5) / SS) / size) * 2 - 1;
          const ny = ((y + (sy + 0.5) / SS) / size) * 2 - 1;

          let col = [0, 0, 0, 0];

          // 1. Background rounded square with rich teal-to-emerald-slate gradient
          const dBg = sdRoundedBox(nx, ny, 0.90, 0.90, 0.34);
          if (dBg < 0) {
            const t = Math.max(0, Math.min(1, (nx + ny + 1.8) / 3.6));
            const r = 13 + t * (15 - 13);
            const g = 148 + t * (118 - 148);
            const b = 136 + t * (166 - 136);
            col = blend(col, r, g, b, 1);

            // Subtle top sheen
            const sheen = Math.max(0, (0.35 - ny) * 0.22);
            col = blend(col, 255, 255, 255, sheen);
          }

          // 2. White chat bubble (rounded rectangle + bottom-left tail)
          const dBubbleBody = sdRoundedBox(nx, ny + 0.06, 0.54, 0.42, 0.20);
          const dTail = sdTriangle(nx, ny, -0.36, 0.28, -0.10, 0.32, -0.50, 0.54);
          const dBubble = Math.min(dBubbleBody, dTail);
          if (dBubble < 0) {
            col = blend(col, 255, 255, 255, 0.98);
          }

          // 3. Download arrow carved in deep teal inside bubble
          const stroke = size <= 16 ? 0.095 : 0.075;
          const dStem = sdSegment(nx, ny, 0, -0.24, 0, 0.09) - stroke;
          const dLeft = sdSegment(nx, ny, -0.20, -0.05, 0, 0.14) - stroke;
          const dRight = sdSegment(nx, ny, 0.20, -0.05, 0, 0.14) - stroke;
          const dTray = sdSegment(nx, ny, -0.24, 0.24, 0.24, 0.24) - stroke * 0.85;
          const dArrow = Math.min(dStem, dLeft, dRight, dTray);
          if (dArrow < 0 && dBubble < 0) {
            col = blend(col, 15, 118, 110, 1);
          }

          accR += col[0] * col[3];
          accG += col[1] * col[3];
          accB += col[2] * col[3];
          accA += col[3];
        }
      }

      const samples = SS * SS;
      const outA = accA / samples;
      const idx = (y * size + x) * 4;
      if (outA > 0) {
        rgba[idx] = Math.round(accR / accA);
        rgba[idx + 1] = Math.round(accG / accA);
        rgba[idx + 2] = Math.round(accB / accA);
        rgba[idx + 3] = Math.round(outA * 255);
      } else {
        rgba[idx] = 0;
        rgba[idx + 1] = 0;
        rgba[idx + 2] = 0;
        rgba[idx + 3] = 0;
      }
    }
  }

  return encodePNG(size, size, rgba);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  const png = renderIcon(size);
  const filePath = path.join(OUT_DIR, `icon-${size}.png`);
  fs.writeFileSync(filePath, png);
  console.log(`Generated ${filePath} (${size}x${size}, ${png.length} bytes)`);
}
