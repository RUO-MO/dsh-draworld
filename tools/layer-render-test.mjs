// v3 层缓冲合成的验收：multiply 只压一次、clipTo 出界、hue 只改本层、组显隐。
import { rasterDoc } from '../pixels.js';

const W = 120;
const H = 120;
const docOf = (layers, groups = []) => ({ width: W, height: H, background: '#ffffff', groups, layers });
const px = (surf, x, y) => {
  const i = (y * surf.w + x) * 4;
  return [surf.data[i], surf.data[i + 1], surf.data[i + 2], surf.data[i + 3]];
};
const eq = (a, b, label) => {
  if (a.join(',') !== b.join(',')) throw new Error(`${label}: ${a} != ${b}`);
  console.log('ok', label, a);
};
const fullFill = (id, role, color, rect = [0, 0, W, H], extra = {}) => ({
  id, name: id, role, groupId: 'g_color', blend: 'normal', visible: true, opacity: 1, ...extra,
  strokes: [{ mode: 'fill', color, size: 1, opacity: 1, points: [[rect[0], rect[1]], [rect[0] + rect[2], rect[1]], [rect[0] + rect[2], rect[1] + rect[3]], [rect[0], rect[1] + rect[3]]] }],
});
const vstroke = (color) => ({ mode: 'brush', color, size: 24, opacity: 1, points: [[60, 10], [60, 110]] });

// 1) 同一层 20 笔 multiply = 单次压暗
const one = await rasterDoc(docOf([
  fullFill('b', 'base', '#808080'),
  { id: 's', name: 's', role: 'shadow1', blend: 'multiply', visible: true, opacity: 1, strokes: [vstroke('#808080')] },
]), { resolve: () => '' });
const many = await rasterDoc(docOf([
  fullFill('b', 'base', '#808080'),
  { id: 's', name: 's', role: 'shadow1', blend: 'multiply', visible: true, opacity: 1, strokes: Array.from({ length: 20 }, () => vstroke('#808080')) },
]), { resolve: () => '' });
eq(px(one, 60, 60), px(many, 60, 60), '20 笔 multiply 只压一次');

// 2) clipTo 出界被裁掉
const clipped = await rasterDoc(docOf([
  fullFill('b', 'base', '#ff0000', [0, 0, 60, 120]),
  fullFill('t', 'texture', '#00ff00', [0, 0, 120, 120], { clipTo: 'b' }),
]), { resolve: () => '' });
if (px(clipped, 90, 60)[3] !== 0) throw new Error(`clipTo 出界：${px(clipped, 90, 60)}`);
console.log('ok clipTo 出界透明', px(clipped, 90, 60));

// 3) hue 只改本层
const hueDoc = await rasterDoc(docOf([
  fullFill('b', 'base', '#ff0000'),
  fullFill('h', 'highlight', '#ff0000', [0, 0, 60, 120], { blend: 'normal', hue: 120 }),
]), { resolve: () => '' });
const huePx = px(hueDoc, 30, 60);
const basePx = px(hueDoc, 90, 60);
if (huePx[0] === basePx[0] && huePx[1] === basePx[1]) throw new Error(`hue 没生效：${huePx} vs ${basePx}`);
console.log('ok hue 只改本层', huePx, basePx);

// 4) 组显隐
const hidden = await rasterDoc(docOf([
  fullFill('b', 'base', '#ff0000'),
], [{ id: 'g_color', kind: 'color', visible: false, opacity: 1 }]), { resolve: () => '' });
if (px(hidden, 60, 60)[3] !== 0) throw new Error(`组隐藏没生效：${px(hidden, 60, 60)}`);
console.log('ok 组隐藏', px(hidden, 60, 60));

// 5) clipTo role:base 取所有固有色部件的并集
const unionClip = await rasterDoc(docOf([
  fullFill('b1', 'base', '#ff0000', [0, 0, 50, 120]),
  fullFill('b2', 'base', '#ff0000', [70, 0, 50, 120]),
  fullFill('t', 'texture', '#00ff00', [0, 0, 120, 120], { clipTo: 'role:base' }),
]), { resolve: () => '' });
if (px(unionClip, 60, 60)[3] !== 0 || px(unionClip, 20, 60)[3] === 0) throw new Error(`role:base clip 不对：${px(unionClip, 60, 60)} ${px(unionClip, 20, 60)}`);
console.log('ok clipTo role:base 并集', px(unionClip, 20, 60), px(unionClip, 60, 60));

// 6) 调色层只影响它下面的合成
const plainGray = await rasterDoc(docOf([fullFill('b', 'base', '#808080')]), { resolve: () => '' });
const graded = await rasterDoc(docOf([
  fullFill('b', 'base', '#808080'),
  { id: 'g', name: 'g', role: 'grade', groupId: 'g_final', visible: true, opacity: 1, grade: { brightness: 0.2, contrast: 1, saturation: 1, hue: 0 }, strokes: [] },
]), { resolve: () => '' });
if (!(px(graded, 60, 60)[0] > px(plainGray, 60, 60)[0])) throw new Error(`调色层没生效：${px(graded, 60, 60)}`);
console.log('ok grade 提亮', px(graded, 60, 60));

// 7) 组不透明度对整组合成结果乘一次，不是逐层乘
const groupOne = await rasterDoc(docOf([
  fullFill('b1', 'base', '#ff0000'),
], [{ id: 'g_color', kind: 'color', visible: true, opacity: 0.5 }]), { resolve: () => '' });
const groupTwo = await rasterDoc(docOf([
  fullFill('b1', 'base', '#ff0000'),
  { ...fullFill('b2', 'base', '#ff0000'), id: 'b2' },
], [{ id: 'g_color', kind: 'color', visible: true, opacity: 0.5 }]), { resolve: () => '' });
const a1 = px(groupOne, 60, 60)[3];
const a2 = px(groupTwo, 60, 60)[3];
if (Math.abs(a1 - 128) > 12 || Math.abs(a2 - 128) > 12) throw new Error(`组不透明度不对：单层 ${a1}，双层 ${a2}（应都≈128）`);
console.log('ok 组 opacity 只乘一次', a1, a2);

console.log('all layer tests passed');
