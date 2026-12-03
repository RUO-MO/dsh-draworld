// 复刻管线基准：走真实工具路径（index.js 的 paint_canvas），输出指标 + 整幅/局部裁剪。
// 用法：
//   node tools/bench-paint.mjs [参考图] [--tag=名字] [--step=10] [--colors=12] [--blocks=220] [--strokes=4000]
//   --no-refine  关掉成稿补笔（环境变量 DSH_NO_REFINE=1），看色稿+线稿的裸底
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply } from '../index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flags = Object.fromEntries(argv.filter((a) => a.startsWith('--')).map((a) => {
  const [k, v] = a.replace(/^--/, '').split('=');
  return [k, v === undefined ? true : v];
}));
const refPath = path.resolve(process.cwd(), argv.find((a) => !a.startsWith('--')) || '参考图-炎帝.png');
const tag = String(flags.tag || 'bench');
if (flags['no-refine']) process.env.DSH_NO_REFINE = '1';

const dir = path.join(here, '.bench-canvas');
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(path.join(dir, 'images'), { recursive: true });

let definition = null;
const ctx = {
  get: (name) => (name === 'tools' ? { register(def) { definition = def; return () => {}; } }
    : name === 'systemPrompt' ? { section: () => () => {} }
      : name === 'agents' ? { get: () => null, list: () => [] } : null),
  on: () => () => {},
};
apply(ctx, { dir, toolScope: 'global', updateCheck: false });
if (!definition) throw new Error('工具没注册上');

const made = await definition.execute({ action: 'new', path: refPath });
if (!made.ok) throw new Error(`new 失败：${made.error}`);

const t0 = Date.now();
const copied = await definition.execute({
  action: 'copy',
  style: 'paint',
  // 不传就走库默认值（同 paintColors/maxStrokes 的教训：写死默认值会让「改了库默认
  // 却测不出来」重演）
  paintStep: flags.step === undefined ? undefined : Number(flags.step),
  // 不传就走库里的默认值（别在这里写死 12，否则库默认值改了这边还按旧值跑，
  // 会出现「改了默认值但指标纹丝不动」的假象）
  paintColors: flags.colors === undefined ? undefined : Number(flags.colors),
  paintBlocks: flags.blocks === undefined ? undefined : Number(flags.blocks),
  paintBaseMinArea: flags.minarea === undefined ? undefined : Number(flags.minarea),
  maxStrokes: flags.strokes === undefined ? undefined : Number(flags.strokes),
  autoCheck: false,
});
const ms = Date.now() - t0;
if (!copied.ok) throw new Error(copied.error);

const outDir = path.join(here, '.bench');
fs.mkdirSync(outDir, { recursive: true });

const { rasterDoc, encodePng, loadImage, makeSurface, blitImage, cropSurface, zoomSurface } = await import('../pixels.js');
const savedDoc = JSON.parse(fs.readFileSync(path.join(dir, 'doc.json'), 'utf8'));
for (const layer of savedDoc.layers || []) {
  if (!layer.file || (layer.strokes || []).length) continue;
  const part = JSON.parse(fs.readFileSync(path.join(dir, layer.file), 'utf8'));
  layer.strokes = part.strokes || [];
  if (part.fills) layer.fills = part.fills;
}
// 参考图层不参与光栅化，避免把底图当成品
savedDoc.layers = (savedDoc.layers || []).filter((l) => !l.image);
const surf = await rasterDoc(savedDoc, { resolve: (f) => path.join(dir, f) });
fs.writeFileSync(path.join(outDir, `${tag}.png`), encodePng(surf.data, surf.w, surf.h));

// 局部裁剪对比：脸、手、整体火焰
const boxes = {
  face: { x: 410, y: 460, w: 210, h: 200 },
  hand: { x: 640, y: 780, w: 260, h: 260 },
  flame: { x: 120, y: 60, w: 300, h: 300 },
};
const img = await loadImage(refPath);
const refSurf = makeSurface(img.width, img.height);
blitImage(refSurf, img, 0, 0, img.width, img.height);
for (const [name, box] of Object.entries(boxes)) {
  const a = zoomSurface(cropSurface(surf, box), 3);
  fs.writeFileSync(path.join(outDir, `${tag}-${name}.png`), encodePng(a.data, a.w, a.h));
  const b = zoomSurface(cropSurface(refSurf, box), 3);
  fs.writeFileSync(path.join(outDir, `${tag}-${name}-ref.png`), encodePng(b.data, b.w, b.h));
}

const st = copied.paintStats || {};
console.log(JSON.stringify({
  tag,
  ms,
  metrics: copied.metrics,
  strokeTotal: st.strokeTotal,
  meanErr: st.meanErr,
  rounds: (st.rounds || []).map((r) => `${r.name}:${r.strokes} ${r.before}->${r.after}`),
  stages: (st.stages || []).map((s) => `${s.name}:${s.items}`),
  out: path.join(outDir, `${tag}.png`),
}, null, 2));
