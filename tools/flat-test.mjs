// flat 判型 + 管线实测：造一张平涂图（白底、两个色块、硬边），走 action=replicate。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { apply } from '../index.js';
import { makeSurface, encodePng } from '../pixels.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'draworld-flat-'));
const W = 240;
const H = 160;
const surf = makeSurface(W, H);
const put = (x, y, r, g, b) => {
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const i = (y * W + x) * 4;
  surf.data[i] = r; surf.data[i + 1] = g; surf.data[i + 2] = b; surf.data[i + 3] = 255;
};
for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) put(x, y, 255, 255, 255);
// 左红块、右蓝块、黑硬边
for (let y = 20; y < 140; y += 1) {
  for (let x = 20; x < 110; x += 1) put(x, y, 220, 70, 60);
  for (let x = 130; x < 220; x += 1) put(x, y, 70, 120, 220);
}
for (let y = 20; y < 140; y += 1) {
  for (let t = 0; t < 3; t += 1) {
    put(20 + t, y, 20, 20, 24); put(109 - t, y, 20, 20, 24);
    put(130 + t, y, 20, 20, 24); put(219 - t, y, 20, 20, 24);
  }
}
for (let x = 20; x < 220; x += 1) {
  for (let t = 0; t < 3; t += 1) {
    put(x, 20 + t, 20, 20, 24); put(x, 139 - t, 20, 20, 24);
  }
}
const ref = path.join(tmp, 'flat.png');
fs.writeFileSync(ref, encodePng(surf.data, W, H));

let definition = null;
const services = {
  tools: { register: (d) => { definition = d; return () => {}; } },
  systemPrompt: { section: () => () => {} },
  agents: { get: () => null, list: () => [] },
  webServer: null,
};
const dispose = apply({ get: (n) => services[n] || null, on: () => () => {} }, { dir: tmp, toolScope: 'global', updateCheck: false });
const res = await definition.execute({ action: 'replicate', path: ref, style: 'auto', maxStrokes: 800, autoCheck: false, target: 0.9, maxRounds: 2 });
console.log('replicate:', res.ok, 'style', res.style, 'source', res.styleSource, 'detect', JSON.stringify(res.detect));
console.log('layers:', res.layers.map((l) => `${l.role}:${l.items}`).join(' / '));
console.log('coverage:', res.metrics && res.metrics.coveragePct, 'ink', res.inkCoveragePct, 'convergence', JSON.stringify(res.convergence));
if (!res.ok) throw new Error(res.error);
if (res.style !== 'flat' && res.style !== 'anime') throw new Error(`判型不是 flat：${res.style}`);
if (!res.layers.some((l) => l.role === 'base')) throw new Error('flat 没出固有色层');
if (!(res.inkCoveragePct > 60)) throw new Error(`覆盖率太低：${res.inkCoveragePct}`);
console.log('flat ok（flat 只出区域色块，线稿交给 lineart/anime）');
dispose();
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(0);
