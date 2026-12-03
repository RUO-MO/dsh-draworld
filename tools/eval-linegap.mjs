// 线稿连续性诊断：看线稿笔迹的长度分布、端点密度、以及断口间距
// 用法：node tools/eval-linegap.mjs [参考图.png]
import fs from 'node:fs';
import path from 'node:path';
import { apply } from '../index.js';

const refPath = process.argv[2] || '参考图-炎帝.png';
const dir = path.join(process.cwd(), 'tools', '.gap-canvas');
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

const doc = JSON.parse(fs.readFileSync(path.join(dir, 'doc.json'), 'utf8'));
for (const layer of doc.layers || []) {
  if (!layer.file || (layer.strokes || []).length) continue;
  const part = JSON.parse(fs.readFileSync(path.join(dir, layer.file), 'utf8'));
  layer.strokes = part.strokes || [];
}
const line = (doc.layers || []).find((l) => l.name === '线稿');
if (!line) throw new Error('没有线稿层');
const strokes = line.strokes || [];

const lenOf = (s) => {
  let n = 0;
  for (let i = 1; i < s.points.length; i += 1) {
    n += Math.hypot(s.points[i][0] - s.points[i - 1][0], s.points[i][1] - s.points[i - 1][1]);
  }
  return n;
};
const lens = strokes.map(lenOf).sort((a, b) => a - b);
const q = (p) => Math.round(lens[Math.floor(lens.length * p)] || 0);
const ends = [];
for (const s of strokes) {
  if (s.points.length < 2) continue;
  ends.push(s.points[0], s.points[s.points.length - 1]);
}
// 端点配对：找「很近但不在同一笔里」的断口
let dangling = 0;
let paired = 0;
const nearGaps = [];
for (let i = 0; i < ends.length; i += 1) {
  let best = Infinity;
  for (let j = 0; j < ends.length; j += 1) {
    if (i === j) continue;
    if (Math.floor(i / 2) === Math.floor(j / 2)) continue;
    const d = Math.hypot(ends[i][0] - ends[j][0], ends[i][1] - ends[j][1]);
    if (d < best) best = d;
  }
  if (best <= 6) { paired += 1; nearGaps.push(best); }
  else dangling += 1;
}
nearGaps.sort((a, b) => a - b);

console.log(JSON.stringify({
  线稿笔数: strokes.length,
  长度_中位: q(0.5),
  长度_p10: q(0.1),
  长度_p90: q(0.9),
  长度_最长: Math.round(lens[lens.length - 1] || 0),
  平均长度: Math.round(lens.reduce((a, b) => a + b, 0) / Math.max(1, lens.length)),
  端点总数: ends.length,
  端点_6px内有配对: paired,
  端点_悬空: dangling,
  断口间距中位: nearGaps.length ? Math.round(nearGaps[Math.floor(nearGaps.length / 2)] * 10) / 10 : null,
  断口间距p90: nearGaps.length ? Math.round(nearGaps[Math.floor(nearGaps.length * 0.9)] * 10) / 10 : null,
}, null, 2));
