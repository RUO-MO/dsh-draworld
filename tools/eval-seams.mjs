// 白缝量化：成品上「参考图有内容、但成品接近纯白」的像素 = 漏白（画家不会留白缝）
import path from 'node:path';
import { loadImage, makeSurface, blitImage } from '../pixels.js';
import { compositeWhiteInPlace } from './eval-common.mjs';

const outPath = process.argv[2];
const refPath = process.argv[3] || '参考图-炎帝.png';
const imgA = await loadImage(refPath);
const imgB = await loadImage(outPath);
const w = Math.min(imgA.width, imgB.width);
const h = Math.min(imgA.height, imgB.height);
const A = makeSurface(w, h); blitImage(A, imgA, 0, 0, imgA.width, imgA.height);
const B = makeSurface(w, h); blitImage(B, imgB, 0, 0, imgB.width, imgB.height);
compositeWhiteInPlace(B);

let subject = 0, seam = 0, seamDeep = 0;
const bad = [];
for (let y = 0; y < h; y += 1) {
  for (let x = 0; x < w; x += 1) {
    const i = (y * w + x) * 4;
    const r = A.data[i], g = A.data[i + 1], b = A.data[i + 2];
    const isSubject = r < 244 || g < 244 || b < 244;
    if (!isSubject) continue;
    subject += 1;
    const br = B.data[i], bg = B.data[i + 1], bb = B.data[i + 2];
    const outWhite = br > 250 && bg > 250 && bb > 250;
    if (!outWhite) continue;
    seam += 1;
    // 参考图这块是深色（<150）却画成纯白 = 严重漏白
    const lumA = 0.299 * r + 0.587 * g + 0.114 * b;
    if (lumA < 150) { seamDeep += 1; if (bad.length < 8) bad.push([x, y, Math.round(lumA)]); }
  }
}
console.log(JSON.stringify({
  file: path.basename(outPath),
  subjectPixels: subject,
  whiteSeamPixels: seam,
  whiteSeamPct: Math.round((seam / Math.max(1, subject)) * 1000) / 10,
  deepSeamPixels: seamDeep,
  deepSeamPct: Math.round((seamDeep / Math.max(1, subject)) * 1000) / 10,
  samples: bad,
}, null, 2));
