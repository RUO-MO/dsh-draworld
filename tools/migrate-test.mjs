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
if (names.join(',') !== ['收边', '铺底', '塑形', '过渡', '点睛'].join(',')) throw new Error(`迁移后顺序不对：${names}`);
if (roles.join(',') !== ['line', 'base', 'shadow1', 'shadow2', 'highlight'].join(',')) throw new Error(`role 映射不对：${roles}`);
if (blends.join(',') !== ['multiply', 'normal', 'multiply', 'multiply', 'screen'].join(',')) throw new Error(`默认混合模式不对：${blends}`);
if (docResult.groups.length !== 5) throw new Error('没有建 5 个默认组');
if (docResult.version !== 3) throw new Error('version 不是 3');
console.log('migration ok');
dispose();
process.exit(0);
