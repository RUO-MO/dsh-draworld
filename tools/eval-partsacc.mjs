// 部件准确度诊断：每个色稿层覆盖的区域，与参考图上该区域的实际颜色是否吻合
// 用法：node tools/eval-partsacc.mjs [参考图.png]
import fs from 'node:fs';
import path from 'node:path';
import { apply } from '../index.js';

const refPath = process.argv[2] || '参考图-炎帝.png';
const dir = path.join(process.cwd(), 'tools', '.partsacc');
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(path.join(dir, 'images'), { recursive: true });

let definition = null;
const ctx = {
  get: (n) => (n === 'tools' ? { register(d) { definition = d; return () => {}; } }
    : n === 'systemPrompt' ? { section: () => () => {} }
      : n === 'agents' ? { get: () => null, list: () => [] } : null),
  on: () => () => {},
};
apply(ctx, { dir, toolScope: 'global', updateCheck: false });

await definition.execute({ action: 'new', path: refPath });
await definition.execute({ action: 'copy', style: 'paint', autoCheck: false });

const { rasterDoc, loadImage, makeSurface, blitImage } = await import('../pixels.js');
const doc = JSON.parse(fs.readFileSync(path.join(dir, 'doc.json'), 'utf8'));
for (const layer of doc.layers || []) {
  if (!layer.file || (layer.strokes || []).length) continue;
  const part = JSON.parse(fs.readFileSync(path.join(dir, layer.file), 'utf8'));
  layer.strokes = part.strokes || [];
}
const layers = (doc.layers || []).filter((l) => !l.image && /^色稿/.test(l.name));

const img = await loadImage(refPath);
const w = Math.min(img.width, doc.width);
const h = Math.min(img.height, doc.height);
const A = makeSurface(w, h);
blitImage(A, img, 0, 0, img.width, img.height);

const isWhite = (i) => A.data[i] > 252 && A.data[i + 1] > 252 && A.data[i + 2] > 252;

// 每个部件：统计它覆盖的像素里，参考图的实际颜色统计
const rows = [];
for (const layer of layers) {
  const one = { ...doc, layers: [layer] };
  const surf = await rasterDoc(one, { resolve: (f) => path.join(dir, f) });
  let n = 0;
  let sr = 0, sg = 0, sb = 0;
  let lumSum = 0;
  let darkCount = 0;
  let onWhite = 0;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4;
      if (surf.data[i + 3] < 30) continue;
      n += 1;
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minY = Math.min(minY, y); maxY = Math.max(maxY, y);
      if (isWhite(i)) { onWhite += 1; continue; }
      sr += A.data[i]; sg += A.data[i + 1]; sb += A.data[i + 2];
      const L = 0.299 * A.data[i] + 0.587 * A.data[i + 1] + 0.114 * A.data[i + 2];
      lumSum += L;
      if (L < 70) darkCount += 1;
    }
  }
  const nn = Math.max(1, n - onWhite);
  rows.push({
    层: layer.name,
    覆盖像素: n,
    在白底: `${Math.round((onWhite / Math.max(1, n)) * 100)}%`,
    参考均值色: `#${[sr / nn, sg / nn, sb / nn].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`,
    参考均亮度: Math.round(lumSum / nn),
    参考暗部占比: `${Math.round((darkCount / nn) * 100)}%`,
    外框: `${Math.round(minX)},${Math.round(minY)} ${Math.round(maxX - minX + 1)}x${Math.round(maxY - minY + 1)}`,
  });
}
console.log(JSON.stringify(rows, null, 2));
