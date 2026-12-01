// 逐层渲染最近一次 bench 的画布：node tools/dump-layers.mjs [tag]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rasterDoc, encodePng, loadImage, makeSurface, blitImage, cropSurface, zoomSurface } from '../pixels.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const tag = process.argv[2] || 'base';
const dir = path.join(here, '.bench-canvas');
const outDir = path.join(here, '.bench');
const doc = JSON.parse(fs.readFileSync(path.join(dir, 'doc.json'), 'utf8'));
for (const layer of doc.layers || []) {
  if (!layer.file || (layer.strokes || []).length) continue;
  const part = JSON.parse(fs.readFileSync(path.join(dir, layer.file), 'utf8'));
  layer.strokes = part.strokes || [];
  if (part.fills) layer.fills = part.fills;
}
const layers = (doc.layers || []).filter((l) => !l.image);
const boxes = {
  face: { x: 410, y: 460, w: 210, h: 200 },
  hand: { x: 640, y: 780, w: 260, h: 260 },
};

const img = await loadImage(path.resolve(process.cwd(), process.argv[3] || '参考图-炎帝.png'));
const refSurf = makeSurface(img.width, img.height);
blitImage(refSurf, img, 0, 0, img.width, img.height);
for (const [name, box] of Object.entries(boxes)) {
  const b = zoomSurface(cropSurface(refSurf, box), 3);
  fs.writeFileSync(path.join(outDir, `${tag}-${name}-ref.png`), encodePng(b.data, b.w, b.h));
}

const idx = [];
for (let i = 0; i < layers.length; i += 1) {
  const one = { ...doc, layers: [layers[i]] };
  const surf = await rasterDoc(one, { resolve: (f) => path.join(dir, f) });
  // 铺到白底上，否则透明层看不见
  const flat = makeSurface(surf.w, surf.h);
  flat.data.fill(255);
  for (let p = 0, o = 0; p < surf.w * surf.h; p += 1, o += 4) {
    const a = surf.data[o + 3] / 255;
    flat.data[o] = Math.round(surf.data[o] * a + 255 * (1 - a));
    flat.data[o + 1] = Math.round(surf.data[o + 1] * a + 255 * (1 - a));
    flat.data[o + 2] = Math.round(surf.data[o + 2] * a + 255 * (1 - a));
  }
  const safe = layers[i].name.replace(/[\\/:*?"<>|]/g, '_');
  fs.writeFileSync(path.join(outDir, `${tag}-L${String(i).padStart(2, '0')}-${safe}.png`), encodePng(flat.data, flat.w, flat.h));
  for (const [name, box] of Object.entries(boxes)) {
    const c = zoomSurface(cropSurface(flat, box), 3);
    fs.writeFileSync(path.join(outDir, `${tag}-L${String(i).padStart(2, '0')}-${safe}-${name}.png`), encodePng(c.data, c.w, c.h));
  }
  idx.push(`${String(i).padStart(2, '0')} ${layers[i].name}`);
}
console.log(idx.join('\n'));
