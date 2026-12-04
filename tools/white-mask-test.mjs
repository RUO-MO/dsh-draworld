// whiteMask 全路径回归测试。
//
// 背景：whiteMask（彩稿白底遮罩）从 0.1.89 引入后，连续四个版本各漏一条路径：
//   0.1.92  SVG 不吃像素遮罩
//   0.1.93  JSON 序列化逐像素键值对，doc.json 涨到 16.7MB
//   0.1.94  migrateDoc 逐字段重建，restore 后字段丢失
// 这个测试把「重建 / 序列化 / 渲染 / 导出」四条路径全部覆盖，避免第五次漏网。
//
// 用法：node tools/white-mask-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { apply } from '../index.js';
import { loadImage } from '../pixels.js';

const failures = [];
const check = (name, ok, detail) => {
  if (ok) console.log('  ok  ', name, detail === undefined ? '' : detail);
  else {
    console.log('  FAIL', name, detail === undefined ? '' : detail);
    failures.push(name);
  }
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmt-'));
let def = null;
apply({
  get: (n) => (n === 'tools' ? { register(d) { def = d; return () => {}; } }
    : n === 'systemPrompt' ? { section: () => () => {} }
      : n === 'agents' ? { get: () => null, list: () => [] } : null),
  on: () => () => {},
}, { dir, toolScope: 'global', updateCheck: false });

const transparentPct = async (p) => {
  const im = await loadImage(p);
  let tr = 0;
  for (let i = 0; i < im.width * im.height; i += 1) if (im.data[i * 4 + 3] < 20) tr += 1;
  return tr / (im.width * im.height) * 100;
};

console.log('# 准备画布');
await def.execute({ action: 'new', path: '参考图-炎帝.png' });
await def.execute({ action: 'copy', style: 'paint', maxStrokes: 3000, autoCheck: false });

const docPath = path.join(dir, 'doc.json');
const doc = () => JSON.parse(fs.readFileSync(docPath, 'utf8'));

console.log('\n# 1. 重建路径（doc.json 落盘形态）');
const d1 = doc();
check('whiteMask 存在', typeof d1.whiteMask === 'string');
check('是 RLE 格式', String(d1.whiteMask).startsWith(`rle:${d1.width}x${d1.height}:`));
const docSize = fs.statSync(docPath).size;
check('doc.json < 3MB（RLE 生效）', docSize < 3 * 1024 * 1024, `${(docSize / 1024 / 1024).toFixed(2)}MB`);

console.log('\n# 2. 序列化路径（RLE 编解码互逆）');
{
  const m = String(d1.whiteMask).match(/^rle:(\d+)x(\d+):(.*)$/);
  const runs = m[3].split(',').map(Number);
  const sum = runs.reduce((a, b) => a + b, 0);
  check('run 长度和 == 画布像素', sum === d1.width * d1.height, `${sum} vs ${d1.width * d1.height}`);
}

console.log('\n# 3. 渲染路径（PNG 透明）');
{
  const r = await def.execute({ action: 'export', format: 'png', transparent: true });
  const p = r.path || (r.files && r.files[0] && r.files[0].path);
  const pct = await transparentPct(p);
  check('导出 PNG 透明 30~40%', pct > 30 && pct < 40, `${pct.toFixed(1)}%`);
}

console.log('\n# 4. 导出路径（SVG 带 mask）');
{
  const r = await def.execute({ action: 'export', format: 'svg' });
  const p = r.path || (r.files && r.files[0] && r.files[0].path);
  const s = fs.readFileSync(p, 'utf8');
  check('SVG 含 <mask>', /<mask/.test(s));
  check('SVG 有 mask=url(#wm)', /mask="url\(#wm\)"/.test(s));
}

console.log('\n# 5. 快照/恢复路径（不被 migrateDoc 丢弃）');
{
  const snap = await def.execute({ action: 'snapshot', label: 'wm' });
  await def.execute({ action: 'canvas', background: '#eeeeee' });
  await def.execute({ action: 'restore', snapshotId: snap.id });
  const d2 = doc();
  check('恢复后 whiteMask 保留', typeof d2.whiteMask === 'string');
  check('恢复后 background 回滚', d2.background === '#ffffff', d2.background);
  const r = await def.execute({ action: 'export', format: 'png', transparent: true });
  const p = r.path || (r.files && r.files[0] && r.files[0].path);
  const pct = await transparentPct(p);
  check('恢复后遮罩仍生效', pct > 30 && pct < 40, `${pct.toFixed(1)}%`);
}

console.log('\n# 6. 逐层导出路径（pngs）');
{
  const r = await def.execute({ action: 'export', format: 'pngs', transparent: true });
  const layerDir = r.files[0].path;
  const composite = path.join(layerDir, '00-composite.png');
  if (fs.existsSync(composite)) {
    const pct = await transparentPct(composite);
    check('逐层导出的合成图带遮罩', pct > 30 && pct < 40, `${pct.toFixed(1)}%`);
  } else {
    check('逐层导出合成图存在', false);
  }
}

console.log('\n# 7. 导出不能包含参考图层（0.2.2 / 0.2.4 覆盖 PNG+PSD）');
{
  // 参考图层是作画对照，不是作品。之前导出默认把它一起渲染了，
  // 导致导出的 PNG 里直接露出原图（SSIM 从 0.548 虚高到 0.568）。
  const r = await def.execute({ action: 'export', format: 'png', transparent: true });
  const p = r.path || (r.files && r.files[0] && r.files[0].path);
  const pctExcl = await transparentPct(p);
  const r2 = await def.execute({ action: 'export', format: 'png', transparent: true, includeRef: true });
  const p2 = r2.path || (r2.files && r2.files[0] && r2.files[0].path);
  const pctIncl = await transparentPct(p2);
  check('PNG 默认导出不含参考图（透明占比更高）', pctExcl > pctIncl + 0.3, `默认 ${pctExcl.toFixed(1)}% vs 含参考 ${pctIncl.toFixed(1)}%`);

  // PSD 也要一致（0.2.4 修的：之前 buildPsd 的条件会放行图片层）
  const psdLayers = (f) => {
    if (!f || !fs.existsSync(f)) return -1;
    const b = fs.readFileSync(f);
    const str = Buffer.from(b).toString('latin1');
    return (str.match(/8BIMluni/g) || []).length;
  };
  const r3 = await def.execute({ action: 'export', format: 'psd' });
  const f3 = r3.path || (r3.files && r3.files[0] && r3.files[0].path);
  const r4 = await def.execute({ action: 'export', format: 'psd', includeRef: true });
  const f4 = r4.path || (r4.files && r4.files[0] && r4.files[0].path);
  const nExcl = psdLayers(f3);
  const nIncl = psdLayers(f4);
  check('PSD 默认不含参考图（层数更少）', nExcl > 0 && nIncl > nExcl, `默认 ${nExcl} 层 vs 含参考 ${nIncl} 层`);
}

console.log('');
if (failures.length) {
  console.log(`FAILED ${failures.length}: ${failures.join(', ')}`);
  process.exit(1);
} else {
  console.log('all whiteMask paths passed');
}
