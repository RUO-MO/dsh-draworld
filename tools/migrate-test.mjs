// v2 → v3 迁移：旧层按名字映射 role，并按 GROUP_ORDER → ROLE_ORDER 归位。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply } from '../index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(here, '.migrate-canvas');
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });
const stroke = (seq) => ({ id: `s${seq}`, seq, color: '#111111', size: 4, opacity: 1, mode: 'brush', points: [[10, 10], [20, 20]] });
const legacy = {
  version: 2,
  width: 100,
  height: 100,
  background: '#ffffff',
  activeLayer: 'l3',
  seq: 5,
  redo: [],
  layers: [
    { id: 'l1', name: '点睛', visible: true, opacity: 1, blend: 'normal', strokes: [stroke(1)] },
    { id: 'l2', name: '铺底', visible: true, opacity: 1, blend: 'normal', strokes: [stroke(2)] },
    { id: 'l3', name: '收边', visible: true, opacity: 1, blend: 'normal', strokes: [stroke(3)] },
    { id: 'l4', name: '塑形', visible: true, opacity: 1, blend: 'normal', strokes: [stroke(4)] },
    { id: 'l5', name: '过渡', visible: true, opacity: 1, blend: 'normal', strokes: [stroke(5)] },
  ],
};
fs.writeFileSync(path.join(dir, 'doc.json'), JSON.stringify(legacy));

let definition = null;
const services = {
  tools: { register: (d) => { definition = d; return () => {}; } },
  systemPrompt: { section: () => () => {} },
  agents: { get: () => null, list: () => [] },
  webServer: null,
};
const ctx = { get: (name) => services[name] || null, on: () => () => {} };
const dispose = apply(ctx, { dir, toolScope: 'global', updateCheck: false });

const docResult = await definition.execute({ action: 'doc' });
const names = docResult.layers.map((l) => l.name);
const roles = docResult.layers.map((l) => l.role);
const blends = docResult.layers.map((l) => l.blend);
console.log('order:', names.join(' → '));
console.log('roles:', roles.join(' → '));
console.log('blends:', blends.join(' → '));
console.log('groups:', docResult.groups.length, 'version:', docResult.version);
// 组顺序 = 绘制顺序，0.1.77 起把「线稿」放在最后（最上层），
// 否则分组之后线稿组会跑到色稿下面被整片盖掉。
if (names.join(',') !== ['铺底', '塑形', '过渡', '点睛', '收边'].join(',')) throw new Error(`迁移后顺序不对：${names}`);
if (roles.join(',') !== ['base', 'shadow1', 'shadow2', 'highlight', 'line'].join(',')) throw new Error(`role 映射不对：${roles}`);
if (blends.join(',') !== ['normal', 'multiply', 'multiply', 'screen', 'multiply'].join(',')) throw new Error(`默认混合模式不对：${blends}`);
if (docResult.groups.length !== 5) throw new Error('没有建 5 个默认组');
if (docResult.version !== 3) throw new Error('version 不是 3');
// 按层分文件：主 doc.json 不扛笔迹，layers/*.json 每层一份
const disk = JSON.parse(fs.readFileSync(path.join(dir, 'doc.json'), 'utf8'));
if (!disk.layers.every((l) => Array.isArray(l.strokes) && l.strokes.length === 0 && l.file)) throw new Error('主文档还在扛笔迹');
const layerFiles = fs.readdirSync(path.join(dir, 'layers')).filter((f) => f.endsWith('.json'));
if (layerFiles.length !== 5) throw new Error(`层文件数不对：${layerFiles.length}`);
const totalDiskStrokes = layerFiles.reduce((n, f) => n + JSON.parse(fs.readFileSync(path.join(dir, 'layers', f), 'utf8')).strokes.length, 0);
if (totalDiskStrokes !== 5) throw new Error(`层文件笔迹总数不对：${totalDiskStrokes}`);
console.log('split layers:', layerFiles.length, 'files,', totalDiskStrokes, 'strokes');
console.log('migration ok');
dispose();
process.exit(0);
