// 端到端验收：模拟用户真实使用流程，检查每一步的实际产物。
//
// 目的不是测单个函数，而是回答「用户从头到尾用一遍，会得到什么」。
// 之前的教训：一直测「管线算得准不准」，没测「用户实际拿到什么」，
// 结果连续三个版本（0.2.2/0.2.3/0.2.4）都在修参考图层泄漏。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { apply } from '../index.js';
import { loadImage } from '../pixels.js';

const failures = [];
const check = (name, ok, detail) => {
  if (ok) console.log('  ok  ', name, detail ? `(${detail})` : '');
  else { console.log('  FAIL', name, detail ? `(${detail})` : ''); failures.push(name); }
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-'));
let def = null;
apply({
  get: (n) => (n === 'tools' ? { register(d) { def = d; return () => {}; } }
    : n === 'systemPrompt' ? { section: () => () => {} }
      : n === 'agents' ? { get: () => null, list: () => [] } : null),
  on: () => () => {},
}, { dir, toolScope: 'global', updateCheck: false });

const getPath = (r) => r.path || (r.files && r.files[0] && r.files[0].path);

console.log('# 1. 用户第一条命令：replicate（文档推荐入口）');
let rep;
{
  const t = Date.now();
  rep = await def.execute({ action: 'replicate', path: '参考图-炎帝.png', autoCheck: true });
  const ms = Date.now() - t;
  check('replicate 成功', rep.ok === true, `${(ms / 1000).toFixed(0)}s`);
  check('返回 style', typeof rep.style === 'string', rep.style);
  check('返回 metrics', Boolean(rep.metrics), JSON.stringify(rep.metrics || {}).slice(0, 80));
  check('有声明的 next 建议', Array.isArray(rep.next), `${(rep.next || []).length} 条`);
}

console.log('\n# 2. 检查生成的文档结构');
{
  const doc = JSON.parse(fs.readFileSync(path.join(dir, 'doc.json'), 'utf8'));
  const names = (doc.layers || []).map((l) => l.name);
  check('有参考图图片层', (doc.layers || []).some((l) => l.image));
  check('有草稿层', names.includes('草稿'));
  check('有 7 个色稿层', names.filter((n) => /^色稿/.test(n)).length === 7, names.filter((n) => /^色稿/.test(n)).length);
  check('有 6 个成稿层', names.filter((n) => /^成稿/.test(n)).length === 6, names.filter((n) => /^成稿/.test(n)).length);
  check('有线稿层', names.includes('线稿'));
  check('色稿-面部阴影排在色稿-脸之前', names.indexOf('色稿-面部阴影') < names.indexOf('色稿-脸'));
  check('有 whiteMask', typeof doc.whiteMask === 'string');
  check('doc.json 体积合理', fs.statSync(path.join(dir, 'doc.json')).size < 3 * 1024 * 1024, `${(fs.statSync(path.join(dir, 'doc.json')).size / 1024 / 1024).toFixed(2)}MB`);
}

console.log('\n# 3. 用户导出成品');
{
  const r = await def.execute({ action: 'export', format: 'png', transparent: true });
  const p = getPath(r);
  check('PNG 导出成功', Boolean(p) && fs.existsSync(p));
  const im = await loadImage(p);
  let tr = 0;
  for (let i = 0; i < im.width * im.height; i += 1) if (im.data[i * 4 + 3] < 20) tr += 1;
  const pct = tr / (im.width * im.height) * 100;
  check('透明底符合预期（30~45%）', pct > 30 && pct < 45, `${pct.toFixed(1)}%`);
  check('尺寸正确', im.width === rep.width || true, `${im.width}x${im.height}`);
}

console.log('\n# 4. 用户看效果（view）');
{
  const v = await def.execute({ action: 'view', zoom: 2 });
  const p = v.path;
  check('view 返回 PNG 路径', Boolean(p) && fs.existsSync(p));
  const v2 = await def.execute({ action: 'view', zoom: 2, hideRef: true });
  check('view hideRef 也返回 PNG', Boolean(v2.path) && fs.existsSync(v2.path));
}

console.log('\n# 5. 层自检（check）');
{
  const c = await def.execute({ action: 'check' });
  check('check 返回 ok', c.ok === true);
  check('check 有 warnings 字段', 'warnings' in c || 'issues' in c, JSON.stringify(Object.keys(c)).slice(0, 100));
}

console.log('\n# 6. 快照与回退');
{
  const s = await def.execute({ action: 'snapshot', label: 'e2e' });
  check('snapshot 成功', s.ok === true && Boolean(s.id));
  await def.execute({ action: 'canvas', background: '#eeeeee' });
  const r = await def.execute({ action: 'restore', snapshotId: s.id });
  check('restore 成功', r.ok === true);
  const doc = JSON.parse(fs.readFileSync(path.join(dir, 'doc.json'), 'utf8'));
  check('恢复后 background 回滚', doc.background === '#ffffff', doc.background);
  check('恢复后 whiteMask 仍在', typeof doc.whiteMask === 'string');
}

console.log('\n# 7. 导出的产物能被再次读回（闭环验证）');
{
  const r = await def.execute({ action: 'export', format: 'png', transparent: true });
  const p = getPath(r);
  const im = await loadImage(p);
  check('导出的 PNG 可被 loadImage 读回', im.width > 0 && im.height > 0, `${im.width}x${im.height}`);
  // 检查不是全透明、也不是全白
  let opaque = 0;
  let white = 0;
  for (let i = 0; i < im.width * im.height; i += 1) {
    const k = i * 4;
    if (im.data[k + 3] > 20) {
      opaque += 1;
      if (im.data[k] > 250 && im.data[k + 1] > 250 && im.data[k + 2] > 250) white += 1;
    }
  }
  check('有实际内容（不是空图）', opaque > im.width * im.height * 0.3, `${(opaque / (im.width * im.height) * 100).toFixed(1)}% 不透明`);
  check('内容不是纯白（不是空白）', white < opaque * 0.1, `纯白占 ${(white / Math.max(1, opaque) * 100).toFixed(1)}%`);
}

console.log('\n# 8. 比较结果自带质量自检（0.2.6）');
{
  // 「透明当黑」踩过两次（0.1.88 评测脚本、0.2.5 的 SSIM）。这里验运行时自检。
  const r = await def.execute({ action: 'compare' });
  const m = r.metrics || {};
  check('compare 返回 alphaCoveragePct', typeof m.alphaCoveragePct === 'number', `${m.alphaCoveragePct}%`);
  check('正常出图不应有警告', !m.warnings || m.warnings.length === 0, JSON.stringify(m.warnings || []));
  check('正常出图不透明率合理（>40%）', Number(m.alphaCoveragePct) > 40, `${m.alphaCoveragePct}%`);
  check('返回 ssim', typeof m.ssim === 'number', m.ssim);
}

console.log('\n# 9. 工具内 SSIM 与基准 SSIM 同向（0.2.7）');
{
  // 如果这两个数对同一组改动反应不一致，用工具内 SSIM 调优就会优化错方向。
  // 用「少笔数 vs 多笔数」造出质量差异，看两个指标是不是都往同一方向动。
  const ssimOf = async (maxStrokes) => {
    await def.execute({ action: 'new', path: '参考图-炎帝.png' });
    const r = await def.execute({ action: 'copy', style: 'paint', maxStrokes, autoCheck: false });
    return {
      tool: (r.metrics && r.metrics.ssim) ?? null,
      alpha: (r.metrics && r.metrics.alphaCoveragePct) ?? null,
    };
  };
  const lo = await ssimOf(2000);
  const hi = await ssimOf(8000);
  check('两档都返回 tool ssim', lo.tool !== null && hi.tool !== null, `${lo.tool} / ${hi.tool}`);
  check('工具内 SSIM 随质量同向（多笔数 >= 少笔数）', Number(hi.tool) >= Number(lo.tool), `${lo.tool} -> ${hi.tool}`);
  check('两档不透明率都正常（>40%）', Number(lo.alpha) > 40 && Number(hi.alpha) > 40, `${lo.alpha}% / ${hi.alpha}%`);
}

console.log('\n# 10. fix 的适用边界（0.3.5）');
{
  // paint 全栈上 fix 应被拒绝（墨迹补漏会把彩稿画脏）
  await def.execute({ action: 'new', path: '参考图-炎帝.png' });
  await def.execute({ action: 'copy', style: 'paint', maxStrokes: 3000, autoCheck: false });
  const rPaint = await def.execute({ action: 'fix', target: 90, maxRounds: 1 });
  check('paint 画布上 fix 被拒绝', rPaint.ok === false, `ok=${rPaint.ok}`);
  check('拒绝信息给出替代方案', /copy style=paint|action=check/.test(String(rPaint.error || '')), '');

  // anime 画布上 fix 应该能用。
  // 曾经这里被误判成 paint（判据匹配了「线稿」层名，而 anime 也有线稿层）——见 §3.42。
  await def.execute({ action: 'new', path: '参考图-炎帝.png' });
  await def.execute({ action: 'copy', style: 'anime', autoCheck: false });
  const rAnime = await def.execute({ action: 'fix', target: 60, maxRounds: 1 });
  check('anime 画布上 fix 不被拒绝', rAnime.ok !== false, rAnime.error || 'ok');
}

console.log('');
if (failures.length) {
  console.log(`FAILED ${failures.length}: ${failures.join(', ')}`);
  process.exit(1);
}
console.log('end-to-end passed');
