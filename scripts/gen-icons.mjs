// アイコンPNG（案B：¥エンブレム）を依存ライブラリなしでアンチエイリアス生成する: node scripts/gen-icons.mjs
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc(body));
  return Buffer.concat([len, body, sum]);
};

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** 点 (px, py) から線分 (x1, y1)-(x2, y2) までの距離 */
function distSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : clamp01(((px - x1) * dx + (py - y1) * dy) / len2);
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function blend(bg, fg, alpha) {
  const a = clamp01(alpha);
  return [
    bg[0] + (fg[0] - bg[0]) * a,
    bg[1] + (fg[1] - bg[1]) * a,
    bg[2] + (fg[2] - bg[2]) * a,
  ];
}

const WHITE_SEGMENTS = [
  [174, 148, 256, 254],
  [338, 148, 256, 254],
  [256, 254, 256, 368],
  [186, 270, 326, 270],
];
const MINT_SEGMENT = [186, 320, 326, 320];

/** 512x512 座標系での1サンプル色評価 */
function sampleColor(u, v) {
  // 背景の斜めグラデーション (#1f7963 -> #104437)
  const g = clamp01((u + v) / 1024);
  let col = [
    0x1f + (0x10 - 0x1f) * g,
    0x79 + (0x44 - 0x79) * g,
    0x63 + (0x37 - 0x63) * g,
  ];

  // 中央の薄い円盤とリング
  const r = Math.hypot(u - 256, v - 256);
  if (r <= 168) {
    col = blend(col, [255, 255, 255], 0.08);
  }
  if (Math.abs(r - 168) <= 5) {
    col = blend(col, [255, 255, 255], 0.24);
  }

  // 下段の横棒（淡いミント #a6e3d2）
  const dMint = distSegment(u, v, ...MINT_SEGMENT);
  if (dMint <= 15) {
    col = [0xa6, 0xe3, 0xd2];
  }

  // 白い本体（V字・縦棒・上段横棒）
  let dWhite = Infinity;
  for (const seg of WHITE_SEGMENTS) {
    const d = distSegment(u, v, ...seg);
    if (d < dWhite) dWhite = d;
  }
  if (dWhite <= 15) {
    col = [255, 255, 255];
  }

  return col;
}

function png(size) {
  const ss = 4; // 4x4 スーパーサンプリングで滑らかに描画
  const raw = Buffer.alloc(size * (size * 3 + 1));
  const scale = 512 / size;
  for (let y = 0; y < size; y++) {
    const row = y * (size * 3 + 1);
    for (let x = 0; x < size; x++) {
      let sr = 0;
      let sg = 0;
      let sb = 0;
      for (let sy = 0; sy < ss; sy++) {
        const v = (y + (sy + 0.5) / ss) * scale;
        for (let sx = 0; sx < ss; sx++) {
          const u = (x + (sx + 0.5) / ss) * scale;
          const [r, g, b] = sampleColor(u, v);
          sr += r;
          sg += g;
          sb += b;
        }
      }
      const n = ss * ss;
      raw.set([Math.round(sr / n), Math.round(sg / n), Math.round(sb / n)], row + 1 + x * 3);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

for (const size of [192, 512]) writeFileSync(`public/icon-${size}.png`, png(size));
