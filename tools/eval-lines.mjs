// 线稿质量评测：precision / recall 对照「参考图真实暗边」，以及是否比不画线更好。
// 用法：node tools/eval-lines.mjs <线稿层png> [参考图]
import path from 'node:path';
import { loadImage, makeSurface, blitImage } from '../pixels.js';
import { compositeWhiteInPlace } from './eval-common.mjs';

const linePath = process.argv[2];
const refPath = process.argv[3] || '参考图-炎帝.png';
const ra = await loadImage(refPath);
const rb = await loadImage(linePath);
const w = Math.min(ra.width, rb.width);
const h = Math.min(ra.height, rb.height);
const A = makeSurface(w, h); blitImage(A, ra, 0, 0, ra.width, ra.height);
const B = makeSurface(w, h); blitImage(B, rb, 0, 0, rb.width, rb.height);
compositeWhiteInPlace(B);

const lumOf = (s, p) => 0.299 * s.data[p * 4] + 0.587 * s.data[p * 4 + 1] + 0.114 * s.data[p * 4 + 2];

// 参考图「真实暗边」：局部暗脊 —— 比 8px 邻域均值暗 >=12 且自身较暗
const refEdge = new Uint8Array(w * h);
let edgeN = 0;
const R = 4;
for (let y = R; y < h - R; y += 1) {
  for (let x = R; x < w - R; x += 1) {
    const p = y * w + x;
    const L = lumOf(A, p);
    if (L > 235) continue;
    let sum = 0, n = 0;
    for (let dy = -R; dy <= R; dy += 2) for (let dx = -R; dx <= R; dx += 2) { sum += lumOf(A, (y + dy) * w + (x + dx)); n += 1; }
    const mean = sum / n;
    if (mean - L >= 14 && L < 170) { refEdge[p] = 1; edgeN += 1; }
  }
}

// 画出来的线
const drawn = new Uint8Array(w * h);
let drawnN = 0;
for (let p = 0; p < w * h; p += 1) {
  const i = p * 4;
  if (B.data[i + 3] > 40 && lumOf(B, p) < 200) { drawn[p] = 1; drawnN += 1; }
}

const dilate = (m, r) => {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (!m[y * w + x]) continue;
      for (let dy = -r; dy <= r; dy += 1) for (let dx = -r; dx <= r; dx += 1) {
        const nx = x + dx, ny = y + dy;
        if (nx >= 0 && ny >= 0 && nx < w && ny < h) out[ny * w + nx] = 1;
      }
    }
  }
  return out;
};
const drawnDil = dilate(drawn, 2);
const refDil = dilate(refEdge, 2);

let hit = 0;
for (let p = 0; p < w * h; p += 1) if (drawn[p] && refDil[p]) hit += 1;
let cov = 0;
for (let p = 0; p < w * h; p += 1) if (refEdge[p] && drawnDil[p]) cov += 1;

console.log(JSON.stringify({
  file: path.basename(linePath),
  refEdgePixels: edgeN,
  drawnLinePixels: drawnN,
  precision: drawnN ? Math.round((hit / drawnN) * 1000) / 1000 : null,
  recall: edgeN ? Math.round((cov / edgeN) * 1000) / 1000 : null,
  drawnToRefRatio: edgeN ? Math.round((drawnN / edgeN) * 100) / 100 : null,
}, null, 2));
