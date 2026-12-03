// 定位某层色相跑偏的空间分布
import fs from 'node:fs';
import path from 'node:path';
import { apply } from '../index.js';
import { rasterDoc, loadImage, makeSurface, blitImage } from '../pixels.js';

const targetLayer = process.argv[2] || '色稿-下装';
const refPath = process.argv[3] || '参考图-炎帝.png';
const dir = path.join(process.cwd(), 'tools', '.coloracc');
if (!fs.existsSync(path.join(dir, 'doc.json'))) {
  console.log('先跑 eval-coloracc.mjs 生成画布');
  process.exit(1);
}

const doc = JSON.parse(fs.readFileSync(path.join(dir, 'doc.json'), 'utf8'));
for (const l of doc.layers || []) {
  if (!l.file || (l.strokes || []).length) continue;
  const p = JSON.parse(fs.readFileSync(path.join(dir, l.file), 'utf8'));
  l.strokes = p.strokes || [];
}
const layer = (doc.layers || []).find((l) => l.name === targetLayer);
if (!layer) { console.log('找不到层', targetLayer); process.exit(1); }

const img = await loadImage(refPath);
const w = Math.min(img.width, doc.width);
const h = Math.min(img.height, doc.height);
const A = makeSurface(w, h);
blitImage(A, img, 0, 0, img.width, img.height);

function hueOf(r, g, b) {
  const mx = Math.max(r, g, b); const mn = Math.min(r, g, b); const d = mx - mn;
  if (!d) return -1;
  let hh;
  if (mx === r) hh = ((g - b) / d) % 6;
  else if (mx === g) hh = (b - r) / d + 2;
  else hh = (r - g) / d + 4;
  hh *= 60; return hh < 0 ? hh + 360 : hh;
}
const surf = await rasterDoc({ ...doc, whiteMask: null, layers: [layer] }, { resolve: (f) => path.join(dir, f) });
const grid = new Map();
let total = 0;
let bad = 0;
const samples = [];
for (let y = 0; y < h; y += 1) {
  for (let x = 0; x < w; x += 1) {
    const i = (y * w + x) * 4;
    if (surf.data[i + 3] < 30) continue;
    const ar = A.data[i], ag = A.data[i + 1], ab = A.data[i + 2];
    const al = 0.299 * ar + 0.587 * ag + 0.114 * ab;
    if (al >= 250 && Math.max(ar, ag, ab) - Math.min(ar, ag, ab) <= 8) continue;
    total += 1;
    const pr = surf.data[i], pg = surf.data[i + 1], pb = surf.data[i + 2];
    const cA = Math.max(ar, ag, ab) - Math.min(ar, ag, ab);
    const cP = Math.max(pr, pg, pb) - Math.min(pr, pg, pb);
    const hA = hueOf(ar, ag, ab);
    const hP = hueOf(pr, pg, pb);
    let d = -1;
    if (hA >= 0 && hP >= 0) { d = Math.abs(hA - hP); if (d > 180) d = 360 - d; }
    const isBad = (cA >= 40 && cP < 20) || d > 60;
    if (!isBad) continue;
    bad += 1;
    const k = `${Math.floor(x / 100) * 100},${Math.floor(y / 100) * 100}`;
    grid.set(k, (grid.get(k) || 0) + 1);
    if (samples.length < 12 && x % 13 === 0 && y % 13 === 0) {
      samples.push({ x, y, ref: `#${[ar, ag, ab].map((v) => v.toString(16).padStart(2, '0')).join('')}`, out: `#${[pr, pg, pb].map((v) => v.toString(16).padStart(2, '0')).join('')}`, hueA: Math.round(hA), hueP: Math.round(hP), chromaA: cA, chromaP: cP });
    }
  }
}
console.log(`${targetLayer}: 覆盖 ${total}，色相跑偏 ${bad}（${(bad / total * 100).toFixed(1)}%）`);
console.log('集中区域 top8:', [...grid.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8));
console.log('样本:');
for (const s of samples) console.log(' ', JSON.stringify(s));
