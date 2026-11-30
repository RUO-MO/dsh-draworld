// 五步 paint 管线预览：跑一遍宿主侧引擎，把每一层和合成图落成 PNG，肉眼验笔法。
// 用法：node tools/paint-lab.mjs [参考图] [画布宽] [画布高]
import fs from 'node:fs';
import path from 'node:path';
import { runHeadless } from '../pixelops.js';
import { rasterDoc, encodePng } from '../pixels.js';

const file = process.argv[2] || '参考图-炎帝.png';
const width = Number(process.argv[3]) || 1080;
const height = Number(process.argv[4]) || 1440;
const doc = {
  width,
  height,
  layers: [{ id: 'ref', name: '参考图', visible: true, strokes: [], image: { file, x: 0, y: 0, w: width, h: height } }],
};
const resolve = (f) => path.resolve(process.cwd(), f);
const rect = { x: 0, y: 0, w: width, h: height };

const t0 = Date.now();
const out = await runHeadless('copy', {
  rect,
  style: 'paint',
  layer: 'ref',
  paintStep: 10,
  maxStrokes: 2000,
  paintStages: 'base,block,blend,edge,accent',
}, doc, resolve);
console.log('ok', out.ok, 'total', out.paint, 'ms', Date.now() - t0);
console.log('stats', JSON.stringify(out.paintStats, null, 1));

const layers = [];
const toStrokes = (stage) => {
  if (stage.kind === 'fill') {
    return stage.fills.map((f) => ({ mode: 'fill', color: f.color, size: 1, opacity: 1, points: f.points, holes: f.holes || [] }));
  }
  return stage.strokes.map((s) => ({ mode: 'brush', color: s.color, size: s.size, opacity: s.opacity, points: s.points }));
};
const PAINT_ROLE = { base: 'base', block: 'shadow1', blend: 'shadow2', edge: 'line', accent: 'highlight' };
const PAINT_BLEND = { base: 'normal', block: 'multiply', blend: 'multiply', edge: 'multiply', accent: 'screen' };
for (const stage of out.paintStages) {
  const strokes = toStrokes(stage);
  const role = PAINT_ROLE[stage.key] || 'base';
  layers.push({ id: stage.key, name: stage.name, role, groupId: role === 'line' ? 'g_lineart' : 'g_color', blend: PAINT_BLEND[stage.key] || 'normal', visible: true, opacity: 1, strokes });
  const surf = await rasterDoc({ width, height, layers: [{ ...layers[layers.length - 1] }] }, { resolve, withImages: false });
  const name = `tools/lab-${stage.key}.png`;
  fs.writeFileSync(name, encodePng(surf.data, surf.w, surf.h));
  console.log(name, stage.kind, strokes.length);
}
const composite = await rasterDoc({ width, height, layers }, { resolve, withImages: false });
fs.writeFileSync('tools/lab-composite.png', encodePng(composite.data, composite.w, composite.h));
console.log('tools/lab-composite.png', layers.length, 'layers');
fs.writeFileSync('tools/lab-stages.json', JSON.stringify({
  width,
  height,
  stages: out.paintStages.map((stage) => ({
    key: stage.key,
    name: stage.name,
    kind: stage.kind,
    brush: stage.brush,
    taper: stage.taper === true,
    minSize: stage.minSize,
    fills: stage.fills || null,
    strokes: stage.strokes || null,
  })),
}));
console.log('tools/lab-stages.json');
