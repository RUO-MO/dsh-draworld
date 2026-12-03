// 复刻质量客观评测：不只看 meanColorDiff，还看结构保真（SSIM 近似）、边缘保真、细节量。
// 用法：node tools/eval-quality.mjs <成品.png> [参考图.png]
import fs from 'node:fs';
import path from 'node:path';
import { loadImage, makeSurface, blitImage } from '../pixels.js';

const outPath = process.argv[2];
const refPath = process.argv[3] || '参考图-炎帝.png';

const imgA = await loadImage(refPath);
const imgB = await loadImage(outPath);
const w = Math.min(imgA.width, imgB.width);
const h = Math.min(imgA.height, imgB.height);
const A = makeSurface(w, h);
const B = makeSurface(w, h);
blitImage(A, imgA, 0, 0, imgA.width, imgA.height);
blitImage(B, imgB, 0, 0, imgB.width, imgB.height);
// **必须把成品合成到白底**：导出的 PNG 是透明底，blitImage 后透明像素的 RGB 还是 0（黑）。
// 不合成的话，任何「挖白洞 / 留透明」的改动都会被评测当成「画了一堆黑」，色差暴涨、SSIM 崩掉——
// 这个坑在 §7.5 记过（当时实测出 46 万个幽灵黑像素），但这个脚本一直漏了修。
// 参考图恒有不透明白底（原画是白底画），所以两边都按白底合成，比较才是同一口径。
const compositeWhite = (s) => {
  for (let p = 0, i = 0; p < w * h; p += 1, i += 4) {
    const a = s.data[i + 3] / 255;
    if (a >= 1) { s.data[i + 3] = 255; continue; }
    s.data[i] = Math.round(s.data[i] * a + 255 * (1 - a));
    s.data[i + 1] = Math.round(s.data[i + 1] * a + 255 * (1 - a));
    s.data[i + 2] = Math.round(s.data[i + 2] * a + 255 * (1 - a));
    s.data[i + 3] = 255;
  }
};
compositeWhite(B);

const lum = (s) => {
  const L = new Float32Array(w * h);
  for (let p = 0, i = 0; p < w * h; p += 1, i += 4) L[p] = 0.299 * s.data[i] + 0.587 * s.data[i + 1] + 0.114 * s.data[i + 2];
  return L;
};
const LA = lum(A);
const LB = lum(B);

// 有内容的区域：参考图非白
const mask = new Uint8Array(w * h);
let total = 0;
for (let p = 0, i = 0; p < w * h; p += 1, i += 4) {
  const r = A.data[i], g = A.data[i + 1], b = A.data[i + 2];
  if (r < 244 || g < 244 || b < 244) { mask[p] = 1; total += 1; }
}

// 1) 全局 SSIM 近似（8×8 块，均值/方差/协方差）
const ssimBlock = 8;
let ssimSum = 0; let ssimN = 0;
const C1 = (0.01 * 255) ** 2, C2 = (0.03 * 255) ** 2;
for (let by = 0; by + ssimBlock <= h; by += ssimBlock) {
  for (let bx = 0; bx + ssimBlock <= w; bx += ssimBlock) {
    let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, on = 0;
    for (let y = by; y < by + ssimBlock; y += 1) {
      for (let x = bx; x < bx + ssimBlock; x += 1) {
        const p = y * w + x;
        if (!mask[p]) continue;
        on += 1;
        n += 1; sa += LA[p]; sb += LB[p];
        saa += LA[p] * LA[p]; sbb += LB[p] * LB[p]; sab += LA[p] * LB[p];
      }
    }
    if (n < ssimBlock * ssimBlock * 0.5 || on === 0) continue;
    const ma = sa / n, mb = sb / n;
    const va = Math.max(0, saa / n - ma * ma), vb = Math.max(0, sbb / n - mb * mb);
    const cov = sab / n - ma * mb;
    ssimSum += ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2));
    ssimN += 1;
  }
}
const ssim = ssimN ? ssimSum / ssimN : 0;

// 2) 边缘保真：参考图强梯度处，成品是否也强
const grad = (L) => {
  const G = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const p = y * w + x;
      if (!mask[p]) continue;
      const gx = L[p + 1] - L[p - 1];
      const gy = L[p + w] - L[p - w];
      G[p] = Math.hypot(gx, gy);
    }
  }
  return G;
};
const GA = grad(LA);
const GB = grad(LB);
// 参考图的高梯度分位（前 10%）当作「结构边缘」
const gvals = [];
for (let p = 0; p < w * h; p += 1) if (mask[p] && GA[p] > 0) gvals.push(GA[p]);
gvals.sort((a, b) => b - a);
const gThr = gvals.length ? gvals[Math.floor(gvals.length * 0.10)] : 0;
let edgeRecall = 0, edgeN = 0, edgeRatio = 0;
for (let p = 0; p < w * h; p += 1) {
  if (!mask[p] || GA[p] < gThr) continue;
  edgeN += 1;
  if (GB[p] >= gThr * 0.5) edgeRecall += 1;
  edgeRatio += Math.min(2, GB[p] / Math.max(1, GA[p]));
}
edgeRecall = edgeN ? edgeRecall / edgeN : 0;
edgeRatio = edgeN ? edgeRatio / edgeN : 0;

// 3) 细节量：成品的平均梯度 / 参考图平均梯度（1.0 表示细节量相当）
let gsumA = 0, gsumB = 0, gn = 0;
for (let p = 0; p < w * h; p += 1) if (mask[p]) { gsumA += GA[p]; gsumB += GB[p]; gn += 1; }
const detailRatio = gn && gsumA ? gsumB / gsumA : 0;

// 4) 分区域（脸/手/整体）的结构保真
const regions = { face: { x: 410, y: 460, w: 210, h: 200 }, hand: { x: 640, y: 780, w: 260, h: 260 } };
const regionSsim = async (box) => {
  let s = 0, n = 0;
  for (let y = box.y; y < box.y + box.h; y += ssimBlock) {
    for (let x = box.x; x < box.x + box.w; x += ssimBlock) {
      if (y + ssimBlock > h || x + ssimBlock > w) continue;
      let nn = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, on = 0;
      for (let yy = y; yy < y + ssimBlock; yy += 1) {
        for (let xx = x; xx < x + ssimBlock; xx += 1) {
          const p = yy * w + xx;
          if (!mask[p]) continue;
          on += 1; nn += 1; sa += LA[p]; sb += LB[p];
          saa += LA[p] * LA[p]; sbb += LB[p] * LB[p]; sab += LA[p] * LB[p];
        }
      }
      if (on < ssimBlock * ssimBlock * 0.5) continue;
      const ma = sa / nn, mb = sb / nn;
      const va = Math.max(0, saa / nn - ma * ma), vb = Math.max(0, sbb / nn - mb * mb);
      const cov = sab / nn - ma * mb;
      s += ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2));
      n += 1;
    }
  }
  return n ? s / n : 0;
};

// 5) 色差（与 compare 一致的算法：仅非白区）
let diff = 0, dn = 0;
for (let p = 0, i = 0; p < w * h; p += 1, i += 4) {
  if (!mask[p]) continue;
  diff += Math.abs(A.data[i] - B.data[i]) + Math.abs(A.data[i + 1] - B.data[i + 1]) + Math.abs(A.data[i + 2] - B.data[i + 2]);
  dn += 1;
}
const meanColorDiff = dn ? Math.round((diff / dn) * 10) / 10 : null;

const out = {
  file: path.basename(outPath),
  ssim: Math.round(ssim * 1000) / 1000,
  edgeRecall: Math.round(edgeRecall * 1000) / 1000,
  edgeRatio: Math.round(edgeRatio * 1000) / 1000,
  detailRatio: Math.round(detailRatio * 1000) / 1000,
  meanColorDiff,
  faceSsim: Math.round((await regionSsim(regions.face)) * 1000) / 1000,
  handSsim: Math.round((await regionSsim(regions.hand)) * 1000) / 1000,
};
console.log(JSON.stringify(out, null, 2));
