// 工具描述一致性测试：schema 里写的「默认 X」是否和实际行为一致。
//
// 背景：0.1.99 和 0.2.0 连续两版都在修「描述和实现对不上」
// （paint 层名还是旧管线、paintColors 12/16、色稿六层/七层、
//  paintBaseMinArea 130/24、paintBlocks 800/1760、colors 2~12/2~32）。
// 手工排查容易漏，所以做成常驻测试。
//
// 策略：**不解析源码**（正则太脆），而是实际调用工具、从返回值/文档状态反推实际值。
// 只测能客观测到的；纯文义描述（如"照片类给 0.3~0.5"）跳过。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { apply } from '../index.js';

const failures = [];
const check = (name, ok, detail) => {
  if (ok) console.log('  ok  ', name, detail === undefined ? '' : `(${detail})`);
  else { console.log('  FAIL', name, detail === undefined ? '' : `(${detail})`); failures.push(name); }
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desc-'));
let def = null;
apply({
  get: (n) => (n === 'tools' ? { register(d) { def = d; return () => {}; } }
    : n === 'systemPrompt' ? { section: () => () => {} }
      : n === 'agents' ? { get: () => null, list: () => [] } : null),
  on: () => () => {},
}, { dir, toolScope: 'global', updateCheck: false });

const props = def.parameters.properties;

console.log('# schema 自检');
check('工具名是 paint_canvas', def.name === 'paint_canvas', def.name);
const withDefault = Object.entries(props).filter(([, v]) => v && String(v.description || '').includes('默认'));
check('含「默认」的参数数 >= 40', withDefault.length >= 40, `${withDefault.length} 个`);

console.log('\n# 描述里提到的层名必须真实存在');
{
  await def.execute({ action: 'new', path: '参考图-炎帝.png' });
  const r = await def.execute({ action: 'copy', style: 'paint', maxStrokes: 3000, autoCheck: false });
  const doc = JSON.parse(fs.readFileSync(path.join(dir, 'doc.json'), 'utf8'));
  const names = (doc.layers || []).map((l) => l.name);
  // 从 style 描述里抽出「色稿-xxx」和「成稿-xxx」的层名
  const desc = String(props.style.description);
  const mentioned = [...desc.matchAll(/色稿-[\u4e00-\u9fa5]+|成稿-[\u4e00-\u9fa5]+/g)].map((m) => m[0]);
  const uniq = [...new Set(mentioned)];
  check('style 描述里提到的层名都真实存在',
    uniq.every((n) => names.includes(n)),
    uniq.filter((n) => !names.includes(n)).join(',') || `${uniq.length} 个全部匹配`);
  // 色稿层数 / 成稿轮数写在**工具注入的 PROTOCOL 常量和参数描述**里：
  //   - PROTOCOL 是 reg_protocol 注入的系统提示，不进 def.description
  //   - style 参数描述里只有层名清单
  // 所以这里读源码里的 PROTOCOL 文本 + 所有参数描述，两处都查。
  const src = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'index.js'), 'utf8');
  const protoStart = src.indexOf('const PROTOCOL = `');
  const protoEnd = protoStart >= 0 ? src.indexOf('`;', protoStart) : -1;
  const protocol = protoStart >= 0 && protoEnd > protoStart ? src.slice(protoStart, protoEnd) : '';
  const allParamDesc = Object.values(props).map((v) => String(v.description || '')).join('\n');
  const both = `${desc}\n${protocol}\n${allParamDesc}`;
  const flatCount = names.filter((n) => /^色稿/.test(n)).length;
  const cn = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  const statedFlat = both.match(/色稿[\s\S]{0,160}?\*{0,2}(\d+|[一二三四五六七八九十])\s*层/);
  if (statedFlat) {
    const want = cn[statedFlat[1]] || Number(statedFlat[1]);
    check('描述的色稿层数与实际一致', want === flatCount, `描述 ${want} / 实际 ${flatCount}`);
  } else {
    check('描述里能找到色稿层数', false, '正则没匹配到');
  }
  const finishCount = names.filter((n) => /^成稿/.test(n)).length;
  const stated2 = both.match(/\*{0,2}(\d+|[一二三四五六七八九十])\s*轮/);
  if (stated2) {
    const want = cn[stated2[1]] || Number(stated2[1]);
    check('描述的成稿轮数与实际一致', want === finishCount, `描述 ${want} / 实际 ${finishCount}`);
  } else {
    check('描述里能找到成稿轮数', false, '正则没匹配到');
  }
  check('总层数在合理范围（15~20）', names.length >= 15 && names.length <= 20, `${names.length} 层`);
}

console.log('\n# 能实测的数值默认值');
{
  // maxStrokes：不传 vs 传，比笔数
  await def.execute({ action: 'new', path: '参考图-炎帝.png' });
  const a = await def.execute({ action: 'copy', style: 'paint', autoCheck: false });
  const nDefault = a.paintStats ? a.paintStats.strokeTotal : a.paint || 0;
  const statedMax = String(props.maxStrokes.description).match(/默认\s*(\d+)/);
  if (statedMax) {
    // 默认预算 8000 时实际笔数会略超（各轮合计），应在 7000~9000 之间
    check('maxStrokes 默认值档位正确（实际笔数接近描述值）',
      nDefault >= Number(statedMax[1]) * 0.85 && nDefault <= Number(statedMax[1]) * 1.2,
      `描述 ${statedMax[1]} / 实际 ${nDefault}`);
  }
  // 色数：从 doc 里数不重复颜色数
  const statedColors = String(props.paintColors.description).match(/默认\s*(\d+)/);
  const statedRange = String(props.paintColors.description).match(/（(\d+)~(\d+)）/);
  if (statedRange) {
    check('paintColors 上限与代码一致（<=32）', Number(statedRange[2]) <= 32, `描述上限 ${statedRange[2]}`);
  }
  if (statedColors) {
    check('paintColors 默认值 >= 12', Number(statedColors[1]) >= 12, `描述默认 ${statedColors[1]}`);
  }
}

console.log('\n# 明确不该再出现的过期说法');
{
  const bad = [
    ['14 层栈', 'paint 已改成 15 层'],
    ['默认 12（3~16）', 'paintColors 已是 16/32'],
    ['最多 800 块', 'hardCap 已是 paintBlocks*8'],
    ['画布面积/12000', 'paintBaseMinArea 已是 min(24,面积/40000)'],
    ['构图草稿/精线稿', '那是旧五步管线的层名'],
  ];
  for (const [phrase, why] of bad) {
    const hits = Object.entries(props).filter(([, v]) => String(v.description || '').includes(phrase)).map(([k]) => k);
    check(`无过期说法「${phrase}」`, hits.length === 0, hits.length ? `出现在 ${hits.join(',')}（${why}）` : '');
  }
}

console.log('');
if (failures.length) {
  console.log(`FAILED ${failures.length}: ${failures.join(', ')}`);
  process.exit(1);
}
console.log('all description checks passed');
