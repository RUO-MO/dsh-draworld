// 图层组：自由建组、层跨组移动、组序上下移、删组 force、组内顺序在重载后保持。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply } from '../index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(here, '.group-canvas');
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });

const stroke = (seq) => ({ id: `s${seq}`, seq, color: '#111111', size: 4, opacity: 1, mode: 'brush', points: [[10, 10], [20, 20]] });
fs.writeFileSync(path.join(dir, 'doc.json'), JSON.stringify({
  version: 3,
  width: 100,
  height: 100,
  background: '#ffffff',
  seq: 2,
  redo: [],
  groups: [],
  layers: [
    { id: 'l1', name: '绘画', role: 'base', groupId: 'g_color', strokes: [stroke(1)] },
    { id: 'l2', name: '精线稿', role: 'line', groupId: 'g_lineart', strokes: [stroke(2)] },
  ],
}));

const makeCtx = () => {
  let definition = null;
  const services = {
    tools: { register: (d) => { definition = d; return () => {}; } },
    systemPrompt: { section: () => () => {} },
    agents: { get: () => null, list: () => [] },
    webServer: null,
  };
  const dispose = apply({ get: (name) => services[name] || null, on: () => () => {} }, { dir, toolScope: 'global', updateCheck: false });
  return { run: (args) => definition.execute(args), dispose };
};

const fail = (msg) => { throw new Error(msg); };
const state = async () => { const d = await run({ action: 'doc' }); return { groups: d.groups, layers: d.layers }; };

let ctx = makeCtx();
let run = ctx.run;

/** 不变式：layers[] 里同组必须连续，且组块顺序与 groups[] 一致。 */
const checkInvariant = (res, tag) => {
  const order = (res.groups || []).map((g) => g.id);
  const seen = new Set();
  let prev = -1;
  for (const layer of res.layers) {
    const gi = order.indexOf(layer.groupId);
    if (gi < 0) fail(`${tag}: 层挂在未知组上：${layer.name} -> ${layer.groupId}`);
    if (gi === prev) continue;
    if (seen.has(gi)) fail(`${tag}: 组块被打散（${order[gi]} 出现两次）`);
    if (gi < prev) fail(`${tag}: 组块顺序与 groups[] 不一致 | groups=${order.join(",")} | layers=${res.layers.map((l) => `${l.name}@${l.groupId}`).join(",")}`);
    seen.add(gi);
    prev = gi;
  }
};

let res = await run({ action: 'group', groupOp: 'list' });
console.log('初始组:', res.groups.map((g) => `${g.kind}:${g.name}`).join(' | '));
if (res.groups.length !== 5) fail('骨架组不是 5 个');
checkInvariant(await state(), '初始');

// 建自定义组，默认压最顶
res = await run({ action: 'group', groupOp: 'add', name: '特效层' });
const custom = res.group;
console.log('新组:', custom.id, custom.kind);
if (custom.kind !== 'custom') fail('自定义组 kind 不是 custom');
const list = await run({ action: 'group', groupOp: 'list' });
if (list.groups[list.groups.length - 1].id !== custom.id) fail('新组没压在最顶');

// 层移进自定义组
res = await run({ action: 'layer', layerOp: 'set', layer: '精线稿', groupId: custom.id });
if (res.layer.groupId !== custom.id) fail('层没移进自定义组');
checkInvariant(await state(), '移层后');

// 「组/层」路径能找回
res = await run({ action: 'layer', layerOp: 'select', layer: '特效层/精线稿' });
if (res.active !== 'l2') fail(`「组/层」路径没解析到：${res.active}`);

// 组下移 → 上移，组块始终保持连续
res = await run({ action: 'group', groupOp: 'move', groupId: custom.id, offset: -1 });
checkInvariant(await state(), '组下移后');
res = await run({ action: 'group', groupOp: 'move', groupId: custom.id, offset: 1 });
checkInvariant(await state(), '组上移后');

// 组属性
res = await run({ action: 'group', groupOp: 'set', groupId: custom.id, opacity: 0.4, visible: false, name: '特效' });
if (Math.abs(res.group.opacity - 0.4) > 1e-6 || res.group.visible !== false || res.group.name !== '特效') fail('组属性没生效');

// 层组内重排
res = await run({ action: 'layer', layerOp: 'add', name: '副线', role: 'line' });
const added = res.layer.id;
res = await run({ action: 'group', groupOp: 'moveLayer', layer: added, groupId: 'g_lineart', index: 0 });
checkInvariant(await state(), 'moveLayer index=0');
const lineartNames = (await run({ action: 'doc' })).layers.filter((l) => l.groupId === 'g_lineart').map((l) => l.name);
console.log('线稿组:', lineartNames.join(' → '));
if (lineartNames[0] !== '副线') fail(`index=0 没落到组内最底：${lineartNames}`);

// 骨架组不许删；自定义组 force 删，层并到相邻组
const guarded = await run({ action: 'group', groupOp: 'remove', groupId: 'g_lineart' });
if (guarded.ok !== false) fail(`骨架组竟然被删掉了：${JSON.stringify(guarded)}`);
console.log('骨架组保护:', guarded.error);
res = await run({ action: 'group', groupOp: 'remove', groupId: custom.id, force: true });
checkInvariant(await state(), '删组后');
if ((res.groups || []).some((x) => x.id === custom.id)) fail('自定义组没删掉');
const movedBack = (await run({ action: 'doc' })).layers.find((l) => l.id === 'l2');
if (!movedBack || movedBack.groupId === custom.id) fail('组内层没被并到相邻组');

// 写盘后重载：组序与层序都保持（不再被 roleIndex 重排）
const doc = JSON.parse(fs.readFileSync(path.join(dir, 'doc.json'), 'utf8'));
if (doc.version !== 3) fail('写盘 version 不是 3');
const groupOrder = doc.groups.map((x) => x.id).join(',');
const layerOrder = doc.layers.map((l) => l.id).join(',');
ctx.dispose();
ctx = makeCtx();
run = ctx.run;
const reloaded = await run({ action: 'doc' });
if (reloaded.groups.map((x) => x.id).join(',') !== groupOrder) fail('重载后组序变了');
if (reloaded.layers.map((l) => l.id).join(',') !== layerOrder) fail('重载后组内层序变了');
console.log('重载后层序:', reloaded.layers.map((l) => l.name).join(' → '));
checkInvariant(await state(), '重载后');

console.log('group tests passed');
ctx.dispose();
process.exit(0);
