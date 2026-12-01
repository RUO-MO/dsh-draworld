// 一条命令复刻：node tools/replicate.mjs --ref 参考图.png
// 判型 → 跑管线 → 收敛 → 自检 → 导出 → 打印报告。不需要开 DSH。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { apply } from '../index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};
const flag = (name) => argv.includes(`--${name}`);

const refArg = arg('ref', argv.find((a) => /\.(png|jpe?g|webp|gif)$/i.test(a)) || '');
if (!refArg) {
  console.error('用法：node tools/replicate.mjs --ref 参考图.png [--style auto|paint|flat|lineart] [--strokes 4000] [--step 10] [--target 0.95] [--rounds 3] [--rect x,y,w,h] [--out 成品.png] [--formats png,svg,pngs]');
  process.exit(1);
}
const ref = path.resolve(refArg);
if (!fs.existsSync(ref)) {
  console.error(`找不到参考图：${ref}`);
  process.exit(1);
}

const style = arg('style', 'auto');
const maxStrokes = Number(arg('strokes', '4000')) || 4000;
const paintStep = Number(arg('step', '10')) || 10;
const target = Number(arg('target', '0')) || 0;
const rounds = Number(arg('rounds', '3')) || 3;
// 这几个是 paint 管线的调参入口，以前 CLI 只认 strokes/step，
// 传 --paintColors 之类会被静默丢掉，命令行和工具报的数值对不上
const numArg = (name) => {
  const raw = arg(name, '');
  if (raw === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
};
const paintOpts = {
  paintColors: numArg('paintColors') !== undefined ? numArg('paintColors') : numArg('colors'),
  paintBlocks: numArg('paintBlocks'),
  paintBaseMinArea: numArg('paintBaseMinArea'),
  paintEdgeMinLength: numArg('paintEdgeMinLength'),
  paintEdgeMaxLines: numArg('paintEdgeMaxLines'),
  paintMinLum: numArg('paintMinLum'),
  paintStages: arg('paintStages', '') || undefined,
};
for (const k of Object.keys(paintOpts)) if (paintOpts[k] === undefined) delete paintOpts[k];
const rectArg = arg('rect', '');
const rect = rectArg ? rectArg.split(',').map(Number) : undefined;
const formats = String(arg('formats', 'png')).split(',').map((s) => s.trim()).filter(Boolean);
const outArg = arg('out', '');
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'draworld-replicate-'));

let definition = null;
const services = {
  tools: { register: (d) => { definition = d; return () => {}; } },
  systemPrompt: { section: () => () => {} },
  agents: { get: () => null, list: () => [] },
  webServer: null,
};
const dispose = apply({ get: (n) => services[n] || null, on: () => () => {} }, { dir: workDir, toolScope: 'global', updateCheck: false });

const t0 = Date.now();
const res = await definition.execute({
  action: 'replicate',
  path: ref,
  style,
  maxStrokes,
  paintStep,
  autoCheck: !flag('no-check'),
  autoFix: flag('autofix') || target > 0,
  target,
  maxRounds: rounds,
  rect,
  ...paintOpts,
});
if (!res || res.ok === false) {
  console.error(`复刻失败：${(res && res.error) || '未知错误'}`);
  process.exit(1);
}

const previewFile = path.join(workDir, 'preview.png');
let outPath = '';
if (outArg) {
  outPath = path.resolve(outArg);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  if (fs.existsSync(previewFile)) {
    fs.copyFileSync(previewFile, outPath);
  } else {
    const exported = await definition.execute({ action: 'export' });
    const picked = (exported && (exported.path || exported.file)) || '';
    if (picked && fs.existsSync(picked)) fs.copyFileSync(picked, outPath);
    else outPath = '';
  }
}

const extraFormats = formats.filter((f) => f !== 'png');
let exportFiles = [];
if (extraFormats.length) {
  const exp = await definition.execute({
    action: 'export',
    format: extraFormats.join(','),
    outDir: outArg ? path.dirname(path.resolve(outArg)) : undefined,
    transparent: flag('transparent'),
  });
  if (exp && exp.ok) exportFiles = exp.files || [];
  else console.error(`导出失败：${(exp && exp.error) || '未知错误'}`);
}

const m = res.metrics || {};
const lines = [
  '',
  `参考图   ${ref}`,
  `判型     ${res.style}${res.styleSource === 'detected' ? '（自动）' : '（指定）'}  ·  色数 ${res.detect.colorCount}  白底 ${(res.detect.whiteFrac * 100).toFixed(0)}%  墨 ${(res.detect.inkFrac * 100).toFixed(0)}%  边缘 ${(res.detect.edgeDensity * 100).toFixed(0)}%`,
  `画布     ${res.canvas.width}×${res.canvas.height}`,
  `图层     ${res.layers.length} 个 · ${res.strokes} 笔`,
  ...(res.process ? [`过程     ${res.process.join(" → ")}`] : []),
  `覆盖率   ${m.coveragePct === undefined ? '—' : `${m.coveragePct}%`}${res.inkCoveragePct === undefined || res.inkCoveragePct === null ? '' : `（相对墨迹 ${res.inkCoveragePct}%）`}${m.extraPct === undefined ? '' : `  多画 ${m.extraPct}%`}${m.meanColorDiff === undefined ? '' : `  色差 ${m.meanColorDiff}`}${m.meanDeltaE === undefined ? '' : `（ΔE≈${m.meanDeltaE}）`}`,
];
if (process.env.DSH_DEBUG_METRICS === '1') lines.push(`metrics   ${Object.keys(m).join(',')}`);
if (res.convergence) {
  const c = res.convergence;
  const fmt = (v) => (v === undefined || v === null ? '—' : String(v));
  const aim = c.aimFullPct === undefined ? Math.round(c.target * 100) : c.aimFullPct;
  const overAim = c.overAim ? `（目标 ${Math.round(c.target * 100)}% 超过可画上限，按 ${aim}% 追）` : '';
  const blank = c.blankPct === undefined ? '' : `（白底 ${c.blankPct}% 不落笔）`;
  lines.push(`收敛     整幅 ${fmt(c.fullCoveragePct)}% / 目标 ${aim}%  ·  ${c.reached ? '已达标' : '未达标'}  ·  ${c.rounds} 轮${overAim}${blank}  ·  非白区 ${fmt(c.inkCoveragePct)}%`);
}
if (res.check) {
  lines.push(`自检     06 固有色覆盖 ${res.check.baseCoveragePct}%${res.check.warnings.length ? `  ·  ${res.check.warnings.join(' / ')}` : '  ·  没有层超载'}`);
}
if (outPath) lines.push(`成品     ${outPath}`);
for (const f of exportFiles) lines.push(`导出     ${f.format}  ${f.path}`);
lines.push(`耗时     ${((Date.now() - t0) / 1000).toFixed(1)}s`);
if (res.next && res.next.length) {
  lines.push('', '下一步建议：');
  for (const n of res.next) lines.push(`  · ${n}`);
}
console.log(lines.join('\n'));
console.log('');
console.log('图层明细：');
for (const l of res.layers) {
  console.log(`  ${String(l.role || '-').padEnd(11)} ${String(l.name).padEnd(14)} ${String(l.kind).padEnd(6)} ${String(l.items).padStart(5)}  ${l.blend || 'normal'}${l.clipTo ? `  ↳${l.clipTo}` : ''}${l.approx ? '  ~近似' : ''}`);
}

dispose();
fs.rmSync(workDir, { recursive: true, force: true });
process.exit(0);
