// 亮部偏差诊断：成品在「参考亮度>=160」区域的系统性亮度偏移
// 用法：node tools/eval-brightbias.mjs <成品.png> [参考图.png]
import { loadImage, makeSurface, blitImage } from '../pixels.js';

const outPath = process.argv[2];
const refPath = process.argv[3] || '参考图-炎帝.png';
const a = await loadImage(refPath);
const b = await loadImage(outPath);
const w = Math.min(a.width, b.width);
const h = Math.min(a.height, b.height);
const A = makeSurface(w, h); blitImage(A, a, 0, 0, a.width, a.height);
// 成品是透明底 PNG，必须先合成到白底
const Br = makeSurface(w, h); blitImage(Br, b, 0, 0, b.width, b.height);
const B = makeSurface(w, h); B.data.fill(255);
for (let p = 0, o = 0; p < w * h; p += 1, o += 4) {
  const al = Br.data[o + 3] / 255;
  for (let k = 0; k < 3; k += 1) B.data[o + k] = Math.round(Br.data[o + k] * al + 255 * (1 - al));
}
const isW = (x, y) => { const i = (y * w + x) * 4; return A.data[i] > 252 && A.data[i + 1] > 252 && A.data[i + 2] > 252; };

const bands = [[0, 63], [64, 95], [96, 127], [128, 159], [160, 191], [192, 223], [224, 255]];
const rows = bands.map(([lo, hi]) => ({ range: `${lo}-${hi}`, n: 0, bias: 0, absErr: 0 }));
for (let y = 2; y < h - 2; y += 1) {
  for (let x = 2; x < w - 2; x += 1) {
    const i = (y * w + x) * 4;
    if (isW(x, y)) continue;
    const L = 0.299 * A.data[i] + 0.587 * A.data[i + 1] + 0.114 * A.data[i + 2];
    const LB = 0.299 * B.data[i] + 0.587 * B.data[i + 1] + 0.114 * B.data[i + 2];
    const bi = bands.findIndex(([lo, hi]) => L >= lo && L <= hi);
    if (bi < 0) continue;
    rows[bi].n += 1;
    rows[bi].bias += LB - L;
    rows[bi].absErr += Math.abs(A.data[i] - B.data[i]) + Math.abs(A.data[i + 1] - B.data[i + 1]) + Math.abs(A.data[i + 2] - B.data[i + 2]);
  }
}
console.log(JSON.stringify({
  file: outPath.split(/[\\/]/).pop(),
  bands: rows.map((r) => ({
    range: r.range,
    pixels: r.n,
    lumBias: r.n ? Math.round((r.bias / r.n) * 10) / 10 : null,
    meanAbsErr: r.n ? Math.round((r.absErr / r.n) * 10) / 10 : null,
  })),
}, null, 2));
