// 核实 0.1.51 的两件事：
// 1) 导出的 PNG 里到底有没有「原始参考图」在兜底（样张可信度）
// 2) 真实 24 层画布导出 PSD / SVG / pngs 的结构是否成立
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { apply } from '../index.js';
import { loadImage } from '../pixels.js';

const refPath = process.argv[2] || 'D:\\DATA\\DOUBAOdata\\约稿任务沟通 (2).png';
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-0151-'));

let definition = null;
const services = {
  tools: { register: (d) => { definition = d; return () => {}; } },
  systemPrompt: { section: () => () => {} },
  agents: { get: () => null, list: () => [] },
  webServer: null,
  commands: { register: () => () => {} },
};
const dispose = apply({ get: (n) => services[n] || null, on: () => () => {} }, { dir: workDir, toolScope: 'global', updateCheck: false });

const t0 = Date.now();
const rep = await definition.execute({ action: 'replicate', path: refPath, autoCheck: true });
if (!rep || rep.ok === false) throw new Error(`replicate 失败：${rep && rep.error}`);
console.log(`replicate  style=${rep.style} layers=${rep.layers.length} strokes=${rep.strokes} cov=${rep.metrics.coveragePct}% ink=${rep.inkCoveragePct}% ΔE=${rep.metrics.meanDeltaE} ${((Date.now() - t0) / 1000).toFixed(1)}s`);
console.log(`check      baseCoverage=${rep.check && rep.check.baseCoveragePct}% warnings=${(rep.check && rep.check.warnings || []).length}`);
for (const w of (rep.check && rep.check.warnings) || []) console.log(`  · ${w}`);

const docInfo = await definition.execute({ action: 'doc' });
const imageLayer = (docInfo.layers || []).find((l) => l.image) || (docInfo.layers || []).find((l) => /图片|参考/.test(l.name));
console.log(`图像层     ${imageLayer ? imageLayer.name + ' (' + imageLayer.id + ')' : '没有'}`);

// --- 1) 导出：含参考层 vs 隐藏参考层 ---
const filesOf = (r) => (r && Array.isArray(r.files) ? r.files : (Array.isArray(r) ? r : []));
const withRef = await definition.execute({ action: 'export', format: 'png' });
const pathA = filesOf(withRef).find((f) => f.format === 'png').path;
if (imageLayer) {
  await definition.execute({ action: 'layer', layerOp: 'set', layer: imageLayer.id, visible: false });
}
const withoutRef = await definition.execute({ action: 'export', format: 'png' });
const pathB = filesOf(withoutRef).find((f) => f.format === 'png').path;

const load = async (f) => {
  const s = await loadImage(f);
  const px = s.data || s.pixels || s.imageData || null;
  return { w: s.width, h: s.height, data: px };
};
const a = await load(pathA);
const b = await load(pathB);
const o = await load(refPath);
console.log(`尺寸       A=${a.w}x${a.h} B=${b.w}x${b.h} ref=${o.w}x${o.h} dataLen=${a.data ? a.data.length : 'null'}`);

const diff = (x, y) => {
  if (!x.data || !y.data) return null;
  const n = Math.min(x.data.length, y.data.length);
  let sum = 0, cnt = 0, de = 0;
  for (let i = 0; i < n; i += 4) {
    const dr = x.data[i] - y.data[i], dg = x.data[i + 1] - y.data[i + 1], db = x.data[i + 2] - y.data[i + 2];
    sum += (Math.abs(dr) + Math.abs(dg) + Math.abs(db)) / 3;
    de += Math.sqrt(dr * dr * 0.3 + dg * dg * 0.59 + db * db * 0.11);
    cnt += 1;
  }
  return { mad: +(sum / cnt).toFixed(2), dE: +(de / cnt).toFixed(2), n: cnt };
};
const dA = diff(a, o);
const dB = diff(b, o);
console.log(`含参考层   vs 原图  MAD=${dA && dA.mad}  ΔE≈${dA && dA.dE}`);
console.log(`隐参考层   vs 原图  MAD=${dB && dB.mad}  ΔE≈${dB && dB.dE}`);

// --- 2) 全格式导出结构 ---
const all = await definition.execute({ action: 'export', format: 'all' });
const byFmt = Object.fromEntries(filesOf(all).map((x) => [x.format, x]));
for (const [fmt, info] of Object.entries(byFmt)) {
  const st = info.path && fs.existsSync(info.path) ? fs.statSync(info.path) : null;
  console.log(`export ${fmt.padEnd(5)} ${st ? (st.isDirectory() ? 'dir  ' : 'file ') + (st.size || '') : 'missing'} ${info.path || ''}${info.count !== undefined ? ` (${info.count} 个)` : ''}`);
}
if (byFmt.psd && fs.existsSync(byFmt.psd.path)) {
  const buf = fs.readFileSync(byFmt.psd.path);
  const sig = buf.toString('ascii', 0, 4);
  const ver = buf.readUInt16BE(4);
  const channels = buf.readUInt16BE(12);
  const h = buf.readUInt32BE(14);
  const w = buf.readUInt32BE(18);
  const depth = buf.readUInt16BE(22);
  const mode = buf.readUInt16BE(24);
  // 层信息在 color mode data + image resources 之后
  let off = 26;
  const cmLen = buf.readUInt32BE(off); off += 4 + cmLen;
  const irLen = buf.readUInt32BE(off); off += 4 + irLen;
  const lmLen = buf.readUInt32BE(off); off += 4;
  const layerInfoLen = lmLen ? buf.readUInt32BE(off) : 0;
  const layerCount = layerInfoLen ? Math.abs(buf.readInt16BE(off + 4)) : 0;
  console.log(`PSD 头     ${sig} v${ver} ${w}x${h} depth=${depth} mode=${mode} channels=${channels} 层数=${layerCount} layerInfoLen=${layerInfoLen}`);
}
if (byFmt.svg && fs.existsSync(byFmt.svg.path)) {
  const svg = fs.readFileSync(byFmt.svg.path, 'utf8');
  const g = (svg.match(/<g\b/g) || []).length;
  const poly = (svg.match(/<polyline/g) || []).length;
  const paths = (svg.match(/<path/g) || []).length;
  const img = (svg.match(/<image/g) || []).length;
  console.log(`SVG        ${(svg.length / 1024).toFixed(0)}KB g=${g} polyline=${poly} path=${paths} image=${img}`);
}
if (byFmt.pngs && fs.existsSync(byFmt.pngs.path)) {
  const files = fs.readdirSync(byFmt.pngs.path);
  console.log(`PNG 序列   ${files.length} 个：${files.slice(0, 4).join(' / ')}${files.length > 4 ? ' …' : ''}`);
}

dispose();
console.log(`\n产物目录 ${workDir}`);
