// 分区色差诊断：脸/手/火焰 等区域，参考 vs 成品的平均 RGB、亮度差、色差
import { loadImage, makeSurface, blitImage } from '../pixels.js';
import { compositeWhiteInPlace } from './eval-common.mjs';

const outPath = process.argv[2];
const refPath = process.argv[3] || '参考图-炎帝.png';
const ra = await loadImage(refPath);
const rb = await loadImage(outPath);
const w = Math.min(ra.width, rb.width);
const h = Math.min(ra.height, rb.height);
const A = makeSurface(w, h); blitImage(A, ra, 0, 0, ra.width, ra.height);
const B = makeSurface(w, h); blitImage(B, rb, 0, 0, rb.width, rb.height);
compositeWhiteInPlace(B);

const regions = {
  cheek: { x: 495, y: 545, w: 42, h: 46 },
  forehead: { x: 495, y: 500, w: 40, h: 26 },
  neck: { x: 495, y: 640, w: 40, h: 30 },
  palm: { x: 700, y: 830, w: 70, h: 60 },
  coat: { x: 350, y: 900, w: 80, h: 80 },
  flame: { x: 180, y: 150, w: 70, h: 70 },
};

const rows = [];
for (const [name, box] of Object.entries(regions)) {
  let sa = [0, 0, 0], sb = [0, 0, 0], n = 0, diff = 0;
  for (let y = box.y; y < box.y + box.h; y += 1) {
    for (let x = box.x; x < box.x + box.w; x += 1) {
      if (y >= h || x >= w) continue;
      const i = (y * w + x) * 4;
      // 参考图白底不计
      if (A.data[i] > 244 && A.data[i + 1] > 244 && A.data[i + 2] > 244) continue;
      n += 1;
      for (let k = 0; k < 3; k += 1) { sa[k] += A.data[i + k]; sb[k] += B.data[i + k]; }
      diff += Math.abs(A.data[i] - B.data[i]) + Math.abs(A.data[i + 1] - B.data[i + 1]) + Math.abs(A.data[i + 2] - B.data[i + 2]);
    }
  }
  if (!n) { rows.push({ region: name, n: 0 }); continue; }
  const ma = sa.map((v) => Math.round(v / n));
  const mb = sb.map((v) => Math.round(v / n));
  const lumA = Math.round(0.299 * ma[0] + 0.587 * ma[1] + 0.114 * ma[2]);
  const lumB = Math.round(0.299 * mb[0] + 0.587 * mb[1] + 0.114 * mb[2]);
  rows.push({ region: name, n, ref: ma, out: mb, refLum: lumA, outLum: lumB, dLum: lumB - lumA, colorDiff: Math.round((diff / n / 3) * 10) / 10 });
}
console.log(JSON.stringify({ file: outPath.split(/[\\/]/).pop(), regions: rows }, null, 2));
