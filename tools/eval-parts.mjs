// 部件分色诊断：把色稿各部件染成固定色叠起来，直观看部件标签分对没有
// 用法：node tools/eval-parts.mjs [参考图.png]
import fs from 'node:fs';
import path from 'node:path';
import { apply } from '../index.js';

const refPath = process.argv[2] || '参考图-炎帝.png';
const dir = path.join(process.cwd(), 'tools', '.parts-canvas');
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
await definition.execute({ action: 'copy', style: 'paint', maxStrokes: 8000, autoCheck: false });

const { rasterDoc, encodePng, loadImage, makeSurface, blitImage } = await import('../pixels.js');
const doc = JSON.parse(fs.readFileSync(path.join(dir, 'doc.json'), 'utf8'));
for (const layer of doc.layers || []) {
  if (!layer.file || (layer.strokes || []).length) continue;
  const part = JSON.parse(fs.readFileSync(path.join(dir, layer.file), 'utf8'));
  layer.strokes = part.strokes || [];
  if (part.fills) layer.fills = part.fills;
}
const layers = (doc.layers || []).filter((l) => !l.image);

// 每个部件一个醒目颜色
const TINT = {
  '色稿-头发': '#ff2d55',
  '色稿-上装': '#2d9cff',
  '色稿-下装': '#00d18f',
  '色稿-道具': '#ffd400',
  '色稿-手': '#b04dff',
  '色稿-脸': '#ff8a3d',
};
const w = doc.width;
const h = doc.height;
const out = makeSurface(w, h);
out.data.fill(255);

for (const layer of layers) {
  if (!TINT[layer.name]) continue;
  const one = { ...doc, layers: [layer] };
  const surf = await rasterDoc(one, { resolve: (f) => path.join(dir, f) });
  const tint = TINT[layer.name];
  const tr = parseInt(tint.slice(1, 3), 16);
  const tg = parseInt(tint.slice(3, 5), 16);
  const tb = parseInt(tint.slice(5, 7), 16);
  for (let p = 0, i = 0; p < w * h; p += 1, i += 4) {
    const a = surf.data[i + 3] / 255;
    if (a < 0.05) continue;
    out.data[i] = Math.round(out.data[i] * (1 - a) + tr * a);
    out.data[i + 1] = Math.round(out.data[i + 1] * (1 - a) + tg * a);
    out.data[i + 2] = Math.round(out.data[i + 2] * (1 - a) + tb * a);
    out.data[i + 3] = 255;
  }
}
const file = path.join('tools', '.bench', 'parts-tint.png');
fs.writeFileSync(file, encodePng(out.data, out.w, out.h));

// 并排参考图
const img = await loadImage(refPath);
const refSurf = makeSurface(img.width, img.height);
blitImage(refSurf, img, 0, 0, img.width, img.height);
fs.writeFileSync(path.join('tools', '.bench', 'parts-ref.png'), encodePng(refSurf.data, refSurf.w, refSurf.h));

console.log(JSON.stringify({
  out: file,
  legend: Object.entries(TINT).map(([k, v]) => `${k}=${v}`),
}, null, 2));
