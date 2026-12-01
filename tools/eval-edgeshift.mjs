// 边缘偏移诊断：把参考图轮廓和成品轮廓对齐比，测系统性偏移方向与幅度
// 用法：node tools/eval-edgeshift.mjs <成品.png> [参考图.png]
import { loadImage, makeSurface, blitImage } from '../pixels.js';

const outPath = process.argv[2];
const refPath = process.argv[3] || '参考图-炎帝.png';
const a = await loadImage(refPath);
const b = await loadImage(outPath);
const w = Math.min(a.width, b.width);
const h = Math.min(a.height, b.height);
const A = makeSurface(w, h); blitImage(A, a, 0, 0, a.width, a.height);
// 成品是透明底 PNG：必须先合成到白底再比较。
// 直接 blitImage 会把透明区当成 #000000（RGB=0），统计出「46 万纯黑多画」这种假结论。
const Braw = makeSurface(w, h); blitImage(Braw, b, 0, 0, b.width, b.height);
const B = makeSurface(w, h);
B.data.fill(255);
for (let p = 0, o = 0; p < w * h; p += 1, o += 4) {
  const al = Braw.data[o + 3] / 255;
  for (let k = 0; k < 3; k += 1) B.data[o + k] = Math.round(Braw.data[o + k] * al + 255 * (1 - al));
}

const lum = (s) => {
  const L = new Float32Array(w * h);
  for (let p = 0, i = 0; p < w * h; p += 1, i += 4) L[p] = 0.299 * s.data[i] + 0.587 * s.data[i + 1] + 0.114 * s.data[i + 2];
  return L;
};
// 「主体/背景」二值图：白底 = 0
const foreground = (s) => {
  const m = new Uint8Array(w * h);
  for (let p = 0, i = 0; p < w * h; p += 1, i += 4) {
    m[p] = (s.data[i] > 244 && s.data[i + 1] > 244 && s.data[i + 2] > 244) ? 0 : 1;
  }
  return m;
};
const FA = foreground(A);
const FB = foreground(B);

// 对每个「参考是前景、成品是背景」的像素（漏画），找最近的前景像素方向
let miss = 0;
const dirCount = new Map();
const distHist = [0, 0, 0, 0, 0, 0];
for (let y = 2; y < h - 2; y += 2) {
  for (let x = 2; x < w - 2; x += 2) {
    const p = y * w + x;
    if (!FA[p] || FB[p]) continue;
    miss += 1;
    // 5×5 内找最近的前景（成品）
    let found = false;
    for (let r = 1; r <= 3 && !found; r += 1) {
      for (let dy = -r; dy <= r && !found; dy += 1) {
        for (let dx = -r; dx <= r; dx += 1) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          if (FB[ny * w + nx]) {
            const key = `${Math.sign(dx)},${Math.sign(dy)}`;
            dirCount.set(key, (dirCount.get(key) || 0) + 1);
            distHist[Math.min(5, r)] += 1;
            found = true;
            break;
          }
        }
      }
    }
    if (!found) distHist[0] += 1;
  }
}

const total = miss;
const dirs = [...dirCount.entries()]
  .map(([k, v]) => ({ dir: k, n: v, pct: Math.round((v / total) * 1000) / 10 }))
  .sort((p, q) => q.n - p.n)
  .slice(0, 8);

console.log(JSON.stringify({
  file: outPath.split(/[\\/]/).pop(),
  missingPixels: total,
  // dir 是「从漏画点指向最近成品前景」的方向：+1,+1 = 右下
  topDirections: dirs,
  distHistogram: { notFound: distHist[0], d1: distHist[1], d2: distHist[2], d3: distHist[3] },
}, null, 2));
