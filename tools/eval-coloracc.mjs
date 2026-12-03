// 逐部件颜色准确度：每个色稿层覆盖区域内，成品色 vs 参考色的偏差统计
// 用来找出「色相完全跑偏」的块（比如红火焰画成灰紫那种）
import fs from 'node:fs';
import path from 'node:path';
import { apply } from '../index.js';
import { rasterDoc, loadImage, makeSurface, blitImage } from '../pixels.js';

const refPath = process.argv[2] || '参考图-炎帝.png';
const dir = path.join(process.cwd(), 'tools', '.coloracc');
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(path.join(dir, 'images'), { recursive: true });

let definition = null;
apply({
  get: (n) => (n === 'tools' ? { register(d) { definition = d; return () => {}; } }
    : n === 'systemPrompt' ? { section: () => () => {} }
      : n === 'agents' ? { get: () => null, list: () => [] } : null),
  on: () => () => {},
}, { dir, toolScope: 'global', updateCheck: false });

await definition.execute({ action: 'new', path: refPath });
await definition.execute({ action: 'copy', style: 'paint', autoCheck: false });

const doc = JSON.parse(fs.readFileSync(path.join(dir, 'doc.json'), 'utf8'));
for (const l of doc.layers || []) {
  if (!l.file || (l.strokes || []).length) continue;
  const p = JSON.parse(fs.readFileSync(path.join(dir, l.file), 'utf8'));
  l.strokes = p.strokes || [];
}
const layers = (doc.layers || []).filter((l) => !l.image && /^色稿/.test(l.name));

const img = await loadImage(refPath);
const w = Math.min(img.width, doc.width);
const h = Math.min(img.height, doc.height);
const A = makeSurface(w, h);
blitImage(A, img, 0, 0, img.width, img.height);

// 色相环上的距离（0-180 度）
function hueOf(r, g, b) {
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const d = mx - mn;
  if (!d) return -1;
  let hh;
  if (mx === r) hh = ((g - b) / d) % 6;
  else if (mx === g) hh = (b - r) / d + 2;
  else hh = (r - g) / d + 4;
  hh *= 60;
  return hh < 0 ? hh + 360 : hh;
}
const hueDist = (h1, h2) => {
  if (h1 < 0 || h2 < 0) return -1;
  const d = Math.abs(h1 - h2);
  return d > 180 ? 360 - d : d;
};

const rows = [];
for (const layer of layers) {
  const one = { ...doc, whiteMask: null, layers: [layer] };
  const surf = await rasterDoc(one, { resolve: (f) => path.join(dir, f) });
  let n = 0;
  let hueBad = 0;
  let darkBad = 0;
  const hueHist = [];
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4;
      if (surf.data[i + 3] < 30) continue;
      // 参考纯白跳过
      const ar = A.data[i], ag = A.data[i + 1], ab = A.data[i + 2];
      const al = 0.299 * ar + 0.587 * ag + 0.114 * ab;
      if (al >= 250 && Math.max(ar, ag, ab) - Math.min(ar, ag, ab) <= 8) continue;
      const pr = surf.data[i], pg = surf.data[i + 1], pb = surf.data[i + 2];
      n += 1;
      const hA = hueOf(ar, ag, ab);
      const hP = hueOf(pr, pg, pb);
      const cA = Math.max(ar, ag, ab) - Math.min(ar, ag, ab);
      const cP = Math.max(pr, pg, pb) - Math.min(pr, pg, pb);
      // 参考有色（chroma>=40）但成品几乎无色 → 色相丢失
      if (cA >= 40 && cP < 20) { hueBad += 1; continue; }
      const d = hueDist(hA, hP);
      if (d > 60) { hueBad += 1; hueHist.push(Math.round(d)); }
      else if (d >= 0) hueHist.push(Math.round(d));
      const pl = 0.299 * pr + 0.587 * pg + 0.114 * pb;
      if (Math.abs(pl - al) > 70) darkBad += 1;
    }
  }
  hueHist.sort((a, b) => a - b);
  rows.push({
    层: layer.name,
    覆盖: n,
    色相跑偏: hueBad,
    色相跑偏率: n ? `${(hueBad / n * 100).toFixed(1)}%` : '-',
    色相距离中位: hueHist.length ? hueHist[Math.floor(hueHist.length / 2)] : null,
    亮度偏离70: n ? `${(darkBad / n * 100).toFixed(1)}%` : '-',
  });
}
rows.sort((a, b) => parseFloat(b.色相跑偏率) - parseFloat(a.色相跑偏率));
console.log(JSON.stringify(rows, null, 2));
