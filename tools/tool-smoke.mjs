// 工具层冒烟：用假的 cordis ctx 把 paint_canvas 注册出来，实际跑 new → copy paint → view/doc。
// 验证：五步各成一层、computedBy=host、返回体是「无损 JSON」（没有 -0/NaN/undefined）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply } from '../index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(here, '.smoke-canvas');
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(path.join(dir, 'images'), { recursive: true });

let definition = null;
const toolService = {
  register(def) {
    definition = def;
    return () => {};
  },
};
const promptService = { section: () => () => {} };
const services = {
  tools: toolService,
  systemPrompt: promptService,
  agents: { get: () => null, list: () => [] },
  webServer: null,
};
const ctx = {
  get: (name) => services[name] || null,
  on: () => () => {},
};
const dispose = apply(ctx, { dir, toolScope: 'global', updateCheck: false });
if (!definition) throw new Error('工具没注册上');

function assertLossless(value, at = 'value') {
  if (value === null) return;
  const t = typeof value;
  if (t === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0)) throw new Error(`${at} 不是无损数字：${value}`);
    return;
  }
  if (t === 'string' || t === 'boolean') return;
  if (t === 'undefined') throw new Error(`${at} 是 undefined`);
  if (t !== 'object') throw new Error(`${at} 是 ${t}`);
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertLossless(v, `${at}[${i}]`));
    return;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) throw new Error(`${at} 不是普通对象`);
  for (const k of Object.keys(value)) assertLossless(value[k], `${at}.${k}`);
}

const ref = path.resolve(process.cwd(), process.argv[2] || '参考图-炎帝.png');
const t0 = Date.now();
const made = await definition.execute({ action: 'new', path: ref });
if (!made.ok) throw new Error(`new 失败：${made.error}`);
console.log('new:', made.width, made.height, made.layers.map((l) => l.kind + ':' + l.name).join(', '));

const copied = await definition.execute({
  action: 'copy',
  style: 'paint',
  paintStep: 10,
  maxStrokes: 3000,
});
console.log('copy:', copied.ok, 'computedBy', copied.computedBy, 'ms', Date.now() - t0);
console.log('created:', JSON.stringify(copied.paintLayers));
console.log('paintStats:', JSON.stringify(copied.paintStats && copied.paintStats.stages));
console.log('metrics:', JSON.stringify({ coveragePct: copied.metrics && copied.metrics.coveragePct, meanColorDiff: copied.metrics && copied.metrics.meanColorDiff, meanDeltaE: copied.metrics && copied.metrics.meanDeltaE }));
if (!copied.ok) throw new Error(copied.error);
assertLossless(copied, 'copy');
if (copied.computedBy !== 'host') throw new Error('computedBy 不是 host');
// 闭环四阶段：草稿 → 色稿-*（按部件拆）→ 成稿-*（多轮补笔）→ 线稿（最后落，防止被宽笔盖掉）
const closedMode = copied.paintStats && copied.paintStats.mode === 'closed-loop';
if (closedMode) {
  if (!copied.paintLayers || copied.paintLayers.length < 7) throw new Error(`闭环层数不够：${copied.paintLayers && copied.paintLayers.length}`);
  const seq = copied.paintLayers.map((l) => l.name);
  const at = (n) => seq.findIndex((x) => x === n);
  if (at('草稿') !== 0) throw new Error('闭环第一层必须是草稿');
  if (at('线稿') < 0 || at('成稿-收形') < 0) throw new Error('闭环缺线稿/成稿阶段');
  if (!(at('草稿') < at('成稿-收形') && at('成稿-收形') < at('线稿'))) throw new Error(`闭环顺序不对：${seq.join(' → ')}`);
  if (at('线稿') !== seq.length - 1) throw new Error('线稿必须在最上层');
  const draftLayer = copied.paintLayers.find((l) => l.name === '草稿');
  if (!draftLayer || draftLayer.items < 10) throw new Error(`草稿太简：${draftLayer && draftLayer.items}`);
  const proc = copied.paintStats && copied.paintStats.process;
  if (!proc || proc[0] !== '草稿') throw new Error('缺人类流程日志');
  const pi = proc.indexOf('线稿');
  const fi = proc.findIndex((n) => String(n).startsWith('色稿-'));
  const fni = proc.findIndex((n) => String(n).startsWith('成稿-'));
  if (!(pi > 0 && pi < fi && fi < fni)) throw new Error(`人类流程顺序不对：${proc.join(' → ')}`);
  console.log('流程:', proc.join(' → '));
  if (!(copied.paintStats.lineClippedFills > 0)) throw new Error('色稿没有按线稿切');
  if (!copied.paintLayers.some((l) => l.kind === 'fill')) throw new Error('闭环缺色稿色块');
  if (!(copied.metrics.meanColorDiff !== undefined)) throw new Error('闭环缺色差指标');
  console.log('闭环阶段顺序:', seq.join(' → '));
} else {
  if (!copied.paintLayers || copied.paintLayers.length < 14) throw new Error(`层数不够：${copied.paintLayers && copied.paintLayers.length}`);
  for (const role of ['base', 'line', 'shadow1', 'shadow2', 'highlight', 'sketch', 'lineColor', 'occlusion', 'lightblock', 'texture', 'iridescent', 'atmosphere', 'grade']) {
    if (!copied.paintLayers.some((l) => l.role === role)) throw new Error(`缺 role：${role}`);
  }
  for (const name of ['固有色-脸', '固有色-头发', '固有色-上装', '固有色-下装', '固有色-手', '固有色-道具']) {
    if (!copied.paintLayers.some((l) => l.name === name)) throw new Error(`缺 06 部件：${name}`);
  }
}
const lineLayer = (copied.paintLayers || []).find((l) => l.name === '线稿');
if (!lineLayer || lineLayer.items < 300) throw new Error(`线稿结构线不够：${lineLayer && lineLayer.items}`);
if (copied.paintLayers[copied.paintLayers.length - 1].name !== '线稿') throw new Error('线稿层不在最上面，会被成稿宽笔盖掉');
if (copied.metrics.meanColorDiff > 34) throw new Error(`色差没降下来：${copied.metrics.meanColorDiff}`);
console.log('line:', lineLayer.items, 'strokes (top layer)');

// 把工具产出的真实文档用宿主 rasterDoc 渲一张，检查 v3 层缓冲合成效果
const { rasterDoc, encodePng } = await import('../pixels.js');
const savedDoc = JSON.parse(fs.readFileSync(path.join(dir, 'doc.json'), 'utf8'));
// 0.1.51 起笔迹按层分文件，直接读 doc.json 要先把 layers/*.json 并回来
for (const layer of savedDoc.layers || []) {
  if (!layer.file || (layer.strokes || []).length) continue;
  const part = JSON.parse(fs.readFileSync(path.join(dir, layer.file), 'utf8'));
  layer.strokes = part.strokes || [];
}
const previewSurf = await rasterDoc(savedDoc, { resolve: (f) => path.join(dir, f) });
fs.writeFileSync('tools/layer-preview.png', encodePng(previewSurf.data, previewSurf.w, previewSurf.h));
console.log('preview: tools/layer-preview.png');

const viewed = await definition.execute({ action: 'view' });
assertLossless(viewed, 'view');
console.log('view:', viewed.ok, 'layers', viewed.layersSummary.length, 'preview', Boolean(viewed.preview));

// 关层自检：至少返回每层 impact 与 06 覆盖率
const checked = await definition.execute({ action: 'check' });
assertLossless(checked, 'check');
console.log('check:', checked.ok, 'layers', checked.layers.length, 'baseCoveragePct', checked.baseCoveragePct, 'warnings', checked.warnings.length);
if (!checked.ok || !checked.layers.length) throw new Error('check 没返回层自检');
if (checked.baseCoveragePct < 85) throw new Error(`06 覆盖率没到 85：${checked.baseCoveragePct}`);
if (checked.warnings.length) throw new Error(`还有自检警告：${checked.warnings.join(' / ')}`);

// fix 应该识别出这是 paint 画布并拒绝描线补漏
const fixed = await definition.execute({ action: 'fix' });
console.log('fix:', fixed.ok, (fixed.error || '').slice(0, 40));
if (fixed.ok) throw new Error('fix 不该在 paint 画布上描线');

// maxStrokes 必须真的是参数：0.1.71 及以前闭环里五轮上限硬编码合计 2480，
// 预算恒大于它，maxStrokes=4000 和 12000 出图逐字节相同（工具却回显「已加到 12000」）。
// 这条断言就是防它再悄悄失效。
const smallBudget = await definition.execute({ action: 'copy', style: 'paint', maxStrokes: 4000 });
const bigBudget = await definition.execute({ action: 'copy', style: 'paint', maxStrokes: 16000 });
const countOf = (r) => (r.paintStats && r.paintStats.strokeTotal) || 0;
console.log('maxStrokes 生效: 4000 →', countOf(smallBudget), '笔; 16000 →', countOf(bigBudget), '笔');
if (!(countOf(bigBudget) > countOf(smallBudget) * 1.5)) {
  throw new Error(`maxStrokes 没生效：4000 出 ${countOf(smallBudget)} 笔，16000 出 ${countOf(bigBudget)} 笔`);
}

// 只跑两步：五步开关生效
const partial = await definition.execute({ action: 'copy', style: 'paint', paintStages: 'base,accent', maxStrokes: 1000 });
assertLossless(partial, 'partial');
console.log('paintStages=base,accent →', JSON.stringify(partial.paintLayers));
if (!partial.paintLayers || !partial.paintLayers.some((l) => l.role === 'highlight') || partial.paintLayers.some((l) => l.role === 'line')) throw new Error('paintStages 没生效');

// posterize 在面板路径下不再报「未知像素任务」：固定走宿主
const post = await definition.execute({ action: 'posterize', colors: 6, maxFills: 200 });
assertLossless(post, 'posterize');
console.log('posterize:', post.ok, 'computedBy', post.computedBy, 'created', JSON.stringify(post.created));
if (!post.ok) throw new Error(post.error);

const doc = await definition.execute({ action: 'doc' });
assertLossless(doc, 'doc');
console.log('doc:', doc.ok, 'strokes', doc.strokes, 'layers', doc.layers.map((l) => l.name).join(' / '));
console.log('layers detail:', JSON.stringify(doc.layers.map((l) => ({ name: l.name, strokes: l.strokes, bbox: l.bbox }))));

// -0 回归：x=0、size=1 的一笔会让 bounds 的 minX=-0.5 → Math.round 得 -0。
// 工具出口必须洗成 0，否则 DSH 会以「value is not lossless JSON」拒掉整次 doc/view。
await definition.execute({ action: 'new', width: 100, height: 100 });
const drawn = await definition.execute({ action: 'draw', layer: '回归', points: [[0, 20], [20, 20]], size: 1 });
assertLossless(drawn, 'draw');
const doc2 = await definition.execute({ action: 'doc' });
assertLossless(doc2, 'doc2');
if (doc2.bounds.x !== 0) throw new Error(`-0 没洗掉：bounds.x=${doc2.bounds.x}`);
console.log('minus-zero guard: bounds', JSON.stringify(doc2.bounds));

// v3 锁定透明像素：空层先关着画一笔，锁上后画到别处应被裁掉
const lockedLayer = await definition.execute({ action: 'layer', layerOp: 'add', name: '锁透明', lockAlpha: true, blend: 'normal' });
const lockId = lockedLayer.layer.id;
const blocked = await definition.execute({ action: 'draw', layer: lockId, points: [[10, 10], [20, 10]], size: 4 });
if (blocked.ok) throw new Error('空 lockAlpha 层不该能落笔');
await definition.execute({ action: 'layer', layerOp: 'set', layer: lockId, lockAlpha: false });
await definition.execute({ action: 'draw', layer: lockId, points: [[10, 10], [40, 10]], size: 6 });
await definition.execute({ action: 'layer', layerOp: 'set', layer: lockId, lockAlpha: true });
const lockBefore = (await definition.execute({ action: 'doc' })).layers.find((l) => l.id === lockId).strokes;
await definition.execute({ action: 'draw', layer: lockId, points: [[80, 80], [90, 80]], size: 4 });
const lockAfter = (await definition.execute({ action: 'doc' })).layers.find((l) => l.id === lockId).strokes;
console.log('lockAlpha:', lockBefore, '->', lockAfter);
if (lockAfter !== lockBefore) throw new Error('lockAlpha 越画越界了');

// v3 组显隐：隐藏 g_color 后该组层 visible 仍 true，但渲染应跳过；这里查组状态
const groupOff = await definition.execute({ action: 'layer', layerOp: 'group', groupId: 'g_color', visible: false });
if (!groupOff.ok || groupOff.groups.find((g) => g.id === 'g_color').visible !== false) throw new Error('组显隐没生效');
await definition.execute({ action: 'layer', layerOp: 'group', groupId: 'g_color', visible: true });
console.log('group ok:', groupOff.groups.length);

// 导出三格式：PNG / 分层 SVG / 逐层 PNG（PSD 不做验证）
const exported = await definition.execute({ action: 'export', format: 'all' });
console.log('export:', JSON.stringify(exported.files));
if (!exported.ok || exported.files.length !== 3) throw new Error('导出格式不全');
const svgFile = exported.files.find((f) => f.format === 'svg');
const pngsFile = exported.files.find((f) => f.format === 'pngs');
if (!fs.readFileSync(svgFile.path, 'utf8').startsWith('<svg')) throw new Error('SVG 不对');
if (!fs.existsSync(`${pngsFile.path}/00-composite.png`)) throw new Error('PNG 序列缺合成图');
console.log('export ok: svg', fs.statSync(svgFile.path).size, 'pngs', pngsFile.count);

dispose();
process.exit(0);
