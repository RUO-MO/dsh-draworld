// SSIM 误差热图：按 64px 网格算分块 SSIM，找出损失集中在哪
// 用法：node tools/eval-ssimmap.mjs <成品.png> [参考图.png]
import fs from 'node:fs';
import path from 'node:path';
import { loadImage, makeSurface, blitImage, encodePng } from '../pixels.js';
import { compositeWhiteInPlace } from './eval-common.mjs';

const outPath = process.argv[2];
const refPath = process.argv[3] || '参考图-炎帝.png';
const a = await loadImage(refPath);
const b = await loadImage(outPath);
const w = Math.min(a.width, b.width);
const h = Math.min(a.height, b.height);
const A = makeSurface(w, h); blitImage(A, a, 0, 0, a.width, a.height);
const B = makeSurface(w, h); blitImage(B, b, 0, 0, b.width, b.height);
compositeWhiteInPlace(B);

const lum = (s) => {
  const L = new Float32Array(w * h);
  for (let p = 0, i = 0; p < w * h; p += 1, i += 4) L[p] = 0.299 * s.data[i] + 0.587 * s.data[i + 1] + 0.114 * s.data[i + 2];
  return L;
};
const LA = lum(A);
const LB = lum(B);
const mask = new Uint8Array(w * h);
for (let p = 0, i = 0; p < w * h; p += 1, i += 4) {
  if (A.data[i] < 244 || A.data[i + 1] < 244 || A.data[i + 2] < 244) mask[p] = 1;
}
const C1 = (0.01 * 255) ** 2;
const C2 = (0.03 * 255) ** 2;
const CELL = 64;
const cw = Math.ceil(w / CELL);
const ch = Math.ceil(h / CELL);
const score = new Float32Array(cw * ch);
const weight = new Float32Array(cw * ch);

for (let by = 0; by < h; by += CELL) {
  for (let bx = 0; bx < w; bx += CELL) {
    let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
    for (let y = by; y < Math.min(h, by + CELL); y += 1) {
      for (let x = bx; x < Math.min(w, bx + CELL); x += 1) {
        const p = y * w + x;
        if (!mask[p]) continue;
        n += 1; sa += LA[p]; sb += LB[p];
        saa += LA[p] * LA[p]; sbb += LB[p] * LB[p]; sab += LA[p] * LB[p];
      }
    }
    const c = Math.floor(by / CELL) * cw + Math.floor(bx / CELL);
    if (n < 200) { score[c] = -1; continue; }
    const ma = sa / n, mb = sb / n;
    const va = Math.max(0, saa / n - ma * ma), vb = Math.max(0, sbb / n - mb * mb);
    const cov = sab / n - ma * mb;
    score[c] = ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2));
    weight[c] = n;
  }
}

// 热图：红=差 绿=好
const heat = makeSurface(w, h);
for (let y = 0; y < h; y += 1) {
  for (let x = 0; x < w; x += 1) {
    const c = Math.floor(y / CELL) * cw + Math.floor(x / CELL);
    const s = score[c];
    const i = (y * w + x) * 4;
    if (s < 0) { heat.data[i] = 255; heat.data[i + 1] = 255; heat.data[i + 2] = 255; heat.data[i + 3] = 255; continue; }
    const t = Math.max(0, Math.min(1, (s - 0.2) / 0.6));
    heat.data[i] = Math.round(255 * (1 - t));
    heat.data[i + 1] = Math.round(255 * t);
    heat.data[i + 2] = 40;
    heat.data[i + 3] = 255;
  }
}
const out = path.join('tools', '.bench', `ssimmap-${path.basename(outPath, '.png')}.png`);
fs.writeFileSync(out, encodePng(heat.data, heat.w, heat.h));

const cells = [];
for (let c = 0; c < cw * ch; c += 1) if (score[c] >= 0) cells.push({ c, s: score[c], n: weight[c] });
cells.sort((p, q) => p.s - q.s);
const worst = cells.slice(0, 10).map(({ c, s }) => {
  const cx = (c % cw) * CELL;
  const cy = Math.floor(c / cw) * CELL;
  return { x: cx, y: cy, ssim: Math.round(s * 1000) / 1000 };
});
const avg = cells.reduce((n, q) => n + q.s, 0) / Math.max(1, cells.length);
console.log(JSON.stringify({
  file: path.basename(outPath),
  meanCellSsim: Math.round(avg * 1000) / 1000,
  cells: cells.length,
  worst,
  heatmap: out,
}, null, 2));
