// 把当前仓库装进本机的 DeepSeek Harness profile（插件形态）。
//
// 做的是插件管理「本地目录安装」等价的事：把 package.json `files` 白名单里的文件
// 复制到 <profile>/node_modules/@xenra/dsh-draworld，旧版本改名留作备份。
// 不跑 pnpm（不改 profile 的依赖与 lockfile），所以不会动到别的插件。
//
// 用法：
//   node tools/install-to-dsh.mjs                # 自动找 DSH_HOME 与 desktop profile
//   node tools/install-to-dsh.mjs --dry-run      # 只打印会做什么
//   node tools/install-to-dsh.mjs --dsh-home D:\DSH\DSHdata\.dsh
//   node tools/install-to-dsh.mjs --profile D:\DSH\DSHdata\.dsh\profiles\desktop
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const NAME = PKG.name; // @xenra/dsh-draworld

function parseArgs(argv) {
  const out = { dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--dry-run") out.dryRun = true;
    else if (a === "--dsh-home") out.dshHome = argv[++i];
    else if (a === "--profile") out.profile = argv[++i];
    else if (a === "--help" || a === "-h") out.help = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(`把 ${NAME}@${PKG.version} 装进本机 DSH profile

  node tools/install-to-dsh.mjs [--dry-run] [--dsh-home <dir>] [--profile <dir>]

  --dsh-home  DSH_HOME（默认取环境变量，再试 D:\\DSH\\DSHdata\\.dsh、%USERPROFILE%\\.dsh）
  --profile   直接指定某个 profile 目录（跳过自动探测）
  --dry-run   只打印，不写文件`);
  process.exit(0);
}

function exists(p) {
  try { return fs.existsSync(p); } catch { return false; }
}

/** DSH_HOME 的候选：显式参数 > 环境变量 > 常见位置。 */
function candidateHomes() {
  const list = [];
  if (args.dshHome) list.push(args.dshHome);
  if (process.env.DSH_HOME) list.push(process.env.DSH_HOME);
  list.push("D:\\DSH\\DSHdata\\.dsh");
  list.push(path.join(os.homedir(), ".dsh"));
  return [...new Set(list.map((p) => path.resolve(p)))];
}

/** profile 目录要满足：有 package.json，且 dsh.profile.bundles 里列了我们。 */
function profileLooksLikeDsh(dir) {
  const pkgFile = path.join(dir, "package.json");
  if (!exists(pkgFile)) return false;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
    const bundles = (pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles) || [];
    return Array.isArray(bundles);
  } catch {
    return false;
  }
}

function collectProfiles(home) {
  const out = [];
  const pdir = path.join(home, "profiles");
  if (!exists(pdir)) return out;
  for (const name of fs.readdirSync(pdir)) {
    const dir = path.join(pdir, name);
    let st;
    try { st = fs.statSync(dir); } catch { continue; }
    if (!st.isDirectory()) continue;
    if (profileLooksLikeDsh(dir)) out.push(dir);
  }
  return out;
}

function findProfile() {
  if (args.profile) {
    const dir = path.resolve(args.profile);
    if (!profileLooksLikeDsh(dir)) {
      throw new Error(`不是 DSH profile（缺 package.json 或 dsh.profile.bundles）：${dir}`);
    }
    return dir;
  }
  const found = [];
  for (const home of candidateHomes()) {
    if (!exists(home)) continue;
    for (const p of collectProfiles(home)) found.push({ home, profile: p });
  }
  if (!found.length) return null;
  // 装了我们的 profile 优先；再按名字 desktop 优先
  const withUs = found.filter(({ profile }) => {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(profile, "package.json"), "utf8"));
      const deps = pkg.dependencies || {};
      return Object.prototype.hasOwnProperty.call(deps, NAME);
    } catch { return false; }
  });
  const pool = withUs.length ? withUs : found;
  pool.sort((a, b) => (path.basename(b.profile) === "desktop" ? 1 : 0) - (path.basename(a.profile) === "desktop" ? 1 : 0));
  return pool[0];
}

/** package.json files 白名单 → 真正要复制的相对路径（支持目录与 * 通配）。 */
function wantedFiles() {
  const files = PKG.files || [];
  const out = new Set(["package.json"]);
  for (const entry of files) {
    if (!entry.includes("*")) {
      const p = path.join(ROOT, entry);
      if (exists(p) && fs.statSync(p).isFile()) out.add(entry);
      continue;
    }
    // 只支持 "dir/*.ext" 这种单层通配
    const dir = path.dirname(entry);
    const pattern = new RegExp("^" + path.basename(entry).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
    const full = path.join(ROOT, dir);
    if (!exists(full)) continue;
    for (const name of fs.readdirSync(full)) {
      if (pattern.test(name)) out.add(path.join(dir, name).replace(/\\/g, "/"));
    }
  }
  // 文档里点名的两份说明（历史安装也有，保留一致性）
  for (const extra of ["能力边界.md", "纹理色稿方案.md"]) {
    if (exists(path.join(ROOT, extra))) out.add(extra);
  }
  return [...out].sort();
}

function copyOne(rel, destRoot) {
  const src = path.join(ROOT, rel);
  const dest = path.join(destRoot, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  return fs.statSync(dest).size;
}

const target = findProfile();
if (!target) {
  console.error("没找到 DSH profile。先确认 DSH 装过并启动过一次，或显式传 --profile <目录>。");
  console.error("试过的 DSH_HOME：", candidateHomes().join(" | "));
  process.exit(1);
}

const { home, profile } = target;
const scopeDir = path.join(profile, "node_modules", ...NAME.split("/"));
const files = wantedFiles();

console.log(`DSH_HOME   ${home}`);
console.log(`profile    ${profile}`);
console.log(`目标       ${scopeDir}`);
console.log(`版本       ${PKG.version}`);
console.log(`文件       ${files.length} 个`);

let oldVersion = null;
if (exists(path.join(scopeDir, "package.json"))) {
  try {
    oldVersion = JSON.parse(fs.readFileSync(path.join(scopeDir, "package.json"), "utf8")).version;
  } catch { /* 读不出就当没有 */ }
  console.log(`现有       ${oldVersion || "未知版本"}`);
}

if (args.dryRun) {
  console.log("\n[dry-run] 会做：");
  console.log(`  1. 现有目录改名为 ${path.basename(scopeDir)}.bak-${oldVersion || "old"}`);
  console.log(`  2. 新建目录并写入 ${files.length} 个文件`);
  files.forEach((f) => console.log(`     + ${f}`));
  process.exit(0);
}

// 1) 备份旧的（同名备份已存在就不覆盖，加时间戳）
if (exists(scopeDir)) {
  const tag = oldVersion || "old";
  let bak = path.join(path.dirname(scopeDir), `dsh-draworld.bak-${tag}`);
  if (exists(bak)) bak = `${bak}-${Date.now()}`;
  fs.renameSync(scopeDir, bak);
  console.log(`旧版本已备份 → ${bak}`);
}

// 2) 写新版本
fs.mkdirSync(scopeDir, { recursive: true });
let total = 0;
for (const rel of files) total += copyOne(rel, scopeDir);

console.log(`已安装 ${NAME}@${PKG.version}（${files.length} 个文件，${(total / 1024).toFixed(0)} KB）`);
console.log(`
下一步：重启 DeepSeek Harness（Node 的 ESM 模块有缓存，停用再启用不生效）。
重启后打开画界，看右列「版本」卡显示 ${PKG.version}；
或访问 <origin>/canvas-api/diagnostics，version 应为 ${PKG.version}。`);
