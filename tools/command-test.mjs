// /replicate 斜杠命令的测试：模拟宿主 commands 服务，验证注册、解析、真实出图。
// 运行：node tools/command-test.mjs [参考图路径]
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { apply } from '../index.js';

const ref = process.argv[2] || path.join(process.cwd(), '参考图-线稿3.png');
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'draworld-cmd-'));
const refBytes = fs.readFileSync(path.resolve(ref));

let definition = null;
const registered = [];
const services = {
  tools: { register: (d) => { definition = d; return () => {}; } },
  systemPrompt: { section: () => () => {} },
  agents: { get: () => null, list: () => [] },
  webServer: null,
  commands: {
    register: (def) => {
      registered.push(def);
      return () => {};
    },
  },
  // 模拟附件服务：命令只拿到 ref，readImage 才给字节
  attachments: {
    readImage: async (refObj) => ({ ref: refObj, data: new Uint8Array(refBytes) }),
  },
};

const dispose = apply({ get: (n) => services[n] || null, on: () => () => {} }, { dir: workDir, toolScope: 'global', updateCheck: false });

// 1) 注册面
assert.ok(registered.length >= 2, '应该注册 replicate 与 rep 两条命令');
const names = registered.map((d) => d.name);
assert.deepEqual(names.slice(0, 2), ['replicate', 'rep']);
for (const d of registered) {
  assert.match(d.name, /^[a-z][a-z0-9_-]*$/, `命令名必须是小写字母：${d.name}`);
  assert.ok(d.description, `${d.name} 缺说明`);
  assert.equal(typeof d.handler, 'function');
}
console.log(`✓ 注册 ${names.join(' / ')}`);

const main = registered.find((d) => d.name === 'replicate');

// 2) 无参数 → 用法
const usage = await main.handler({ rawInput: '   ' });
assert.equal(usage.kind, 'success');
assert.match(usage.text, /用法：/);
console.log('✓ 空参数给用法');

// 3) 带空格路径 + 引号
const spaced = path.join(workDir, '带 空格 的参考.png');
fs.copyFileSync(path.resolve(ref), spaced);
const quoted = await main.handler({ rawInput: `  "${spaced}"  --style lineart  --no-check` });
assert.equal(quoted.kind, 'success', `带引号路径应成功，得到：${quoted.text}`);
assert.match(quoted.text, /复刻完成/);
console.log('✓ 引号路径 + --style lineart 跑通');
console.log(quoted.text.split('\n').map((l) => '    ' + l).join('\n'));

// 4) 不存在的图 → error
const missing = await main.handler({ rawInput: '"D:\\没有这张图.png"' });
assert.equal(missing.kind, 'error');
assert.match(missing.text, /找不到|复刻失败|出错/);
console.log('✓ 不存在的图报 error');

// 5) 参数解析：rect 与数值
const auto = await main.handler({ rawInput: `--path "${spaced}" --rect 10,10,120,90 --strokes 300 --step 6 --no-check` });
assert.equal(auto.kind, 'success');
const rectHit = /\d+ 笔/.test(auto.text);
assert.ok(rectHit, '应报告笔数');
console.log('✓ --path / --rect / --strokes / --step 解析通过');

// 6) 附件：不带路径，只拖图进来（/rep 那张截图里的用法）
assert.equal(main.input.attachments, true, '命令必须声明 input.attachments，否则输入框会拒绝附件');
const viaAtt = await main.handler({
  rawInput: '  ',
  attachments: [{ type: 'image', attachment: { attachmentId: 'sha256:test', mediaType: 'image/png', bytes: refBytes.length, width: 1080, height: 1440 } }],
});
assert.equal(viaAtt.kind, 'success', `附件复刻应成功：${viaAtt.text}`);
assert.match(viaAtt.text, /复刻完成/);
const pastedDir = path.join(workDir, 'attachments');
assert.ok(fs.existsSync(pastedDir), '附件应该被落盘到 attachments/');
const pasted = fs.readdirSync(pastedDir).filter((f) => f.startsWith('paste-'));
assert.ok(pasted.length >= 1, '应该有一个 paste-*.png');
console.log(`✓ 附件直接复刻（落盘 ${pasted[0]}）`);
console.log(viaAtt.text.split('\n').map((l) => '    ' + l).join('\n'));

dispose();
fs.rmSync(workDir, { recursive: true, force: true });
console.log('\n全部通过');
