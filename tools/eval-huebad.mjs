// 只统计「参考有明显颜色（chroma>=30）且成品色相偏差大」的像素——
// 排除暗部（chroma<15）的无效色相，找出真正值得修的颜色错误。
import fs from 'node:fs';
import path from 'node:path';
import { apply } from '../index.js';
import { rasterDoc, loadImage, makeSurface, blitImage } from '../pixels.js';

const refPath = process.argv[2] || '参考图-炎帝.png';
const dir = path.join(process.cwd(), 'tools', '.huebad');
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(path.join(dir, 'images'), { recursive: true });

let def = null;
apply({
  get: (n) => (n === 'tools' ? { register(d) { def = d; return () => {}; } }
    : n === 'systemPrompt' ? { section: () => () => {} }
      : n === 'agents' ? { get: () => null, list: () => [] } : null),
  on: () => () => {},
}, { dir, toolScope: 'global', updateCheck: false });

await def.execute({ action: 'new', path: refPath });
await def.execute({ action: 'copy', style: 'paint', autoCheck: false });

const doc = JSON.parse(fs.readFileSync(path.join(dir, 'doc.json'), 'utf8'));
for (const l of doc.layers || []) {
  if (!l.file || (l.strokes || []).length) continue;
  const p = JSON.parse(fs.readFileSync(path.join(dir, l.file), 'utf8'));
  l.strokes = p.strokes || [];
}
doc.layers = (doc.layers || []).filter((l) => !l.image);

const img = await loadImage(refPath);
const w = Math.min(img.width, doc.width);
const h = Math.min(img.height, doc.height);
const A = makeSurface(w, h);
blitImage(A, img, 0, 0, img.width, img.height);

const hueOf = (r, g, b) => {
  const mx = Math.max(r, g, b); const mn = Math.min(r, g, b); const d = mx - mn;
  if (!d) return -1;
  let x;
  if (mx === r) x = ((g - b) / d) % 6;
  else if (mx === g) x = (b - r) / d + 2;
  else x = (r - g) / d + 4;
  x *= 60;
  return x < 0 ? x + 360 : x;
};

const out = await rasterDoc({ ...doc, whiteMask: null }, { resolve: (f) => path.join(dir, f) });
let strong = 0;
let bad = 0;
const grid = new Map();
const items = [];
for (let y = 0; y < h; y += 1) {
  for (let x = 0; x < w; x += 1) {
    const i = (y * w + x) * 4;
    if (out.data[i + 3] < 30) continue;
    const ar = A.data[i]; const ag = A.data[i + 1]; const ab = A.data[i + 2];
    const cA = Math.max(ar, ag, ab) - Math.min(ar, ag, ab);
    if (cA < 30) continue; // 只看参考有明显色的地方
    const al = 0.299 * ar + 0.587 * ag + 0.114 * ab;
    if (al >= 250 && cA <= 8) continue;
    strong += 1;
    const pr = out.data[i]; const pg = out.data[i + 1]; const pb = out.data[i + 2];
    const hA = hueOf(ar, ag, ab);
    const hP = hueOf(pr, pg, pb);
    if (hP < 0) {
      // 成品无色（灰）——参考有色，这也算错
    } else {
      let d = Math.abs(hA - hP);
      if (d > 180) d = 360 - d;
      if (d <= 45) continue;
    }
    bad += 1;
    const k = `${Math.floor(x / 120) * 120},${Math.floor(y / 120) * 120}`;
    grid.set(k, (grid.get(k) || 0) + 1);
    if (items.length < 300) items.push({ x, y });
  }
}
console.log(`参考有明显色(chroma>=30)且成品有内容: ${strong}`);
console.log(`其中色相偏差 >45 度或成品变灰: ${bad} (${(bad / Math.max(1, strong) * 100).toFixed(1)}%)`);
const top = [...grid.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
console.log('集中区域(120px 网格):', top);
if (top.length) {
  const [cell] = top;
  const [cx, cy] = cell[0].split(',').map(Number);
  // 打印该格几个样本
  const s = items.filter((p) => p.x >= cx && p.x < cx + 120 && p.y >= cy && p.y < cy + 120).slice(0, 5);
  for (const p of s) {
    const i = (p.y * w + p.x) * 4;
    console.log(`  ${p.x},${p.y} 参考 #${[A.data[i], A.data[i + 1], A.data[i + 2]].map((v) => v.toString(16).padStart(2, '0')).join('')} -> 成品 #${[out.data[i], out.data[i + 1], out.data[i + 2]].map((v) => v.toString(16).padStart(2, '0')).join('')}`);
  }
}
