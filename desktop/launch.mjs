/**
 * 画界 桌面版启动器。
 *
 * 结构：node 起后端（127.0.0.1）→ 用系统 Edge/Chrome 的 --app 模式开一个
 * 没有地址栏、没有标签页的窗口指向它 → 窗口关掉就把后端一起收掉。
 *
 * 为什么不用 Electron：这台机器上 electron.exe 一进 GUI 层就 0xC0000005 崩
 * （连 10 行的最小窗口都崩，ELECTRON_RUN_AS_NODE=1 却正常），所以改成
 * 「chromium 应用模式 + 自己的后端」，用户看到的是同一个独立窗口。
 *
 * 用法：
 *   node desktop/launch.mjs                 # 正常启动（找已运行实例，没有就新开）
 *   node desktop/launch.mjs --no-window     # 只起后端，打印地址，方便自己开浏览器
 *   node desktop/launch.mjs --dir <path>    # 换数据目录
 *   node desktop/launch.mjs --port 43117    # 指定起始端口
 */

import { spawn, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { startServer } from "./server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const out = { dir: null, port: 43117, window: true, size: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--no-window") out.window = false;
    else if (a === "--dir") out.dir = argv[++i];
    else if (a === "--port") out.port = Number(argv[++i]) || 43117;
    else if (a === "--size") out.size = argv[++i];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

/** 数据目录：%APPDATA%\XenraDraworld，可用 XENRA_DRAWORLD_DIR / --dir 覆盖。 */
function dataDir() {
  if (args.dir) return path.resolve(args.dir);
  if (process.env.XENRA_DRAWORLD_DIR) return path.resolve(process.env.XENRA_DRAWORLD_DIR);
  const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  return path.join(appData, "XenraDraworld");
}

const DIR = dataDir();
fs.mkdirSync(DIR, { recursive: true });

const LOG = path.join(DIR, "desktop.log");
function log(...parts) {
  const line = `[${new Date().toISOString()}] ${parts.join(" ")}`;
  try {
    fs.appendFileSync(LOG, line + "\n");
  } catch { /* 日志写不进去也不该挡住启动 */ }
  if (process.stdout.isTTY) console.log(line);
}

/** 已有实例：instance.json 里的地址还能响应 diagnostics 就直接开窗口复用。 */
async function findRunning() {
  const file = path.join(DIR, "instance.json");
  try {
    const info = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!info || !info.origin) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 900);
    const r = await fetch(`${info.origin}/canvas-api/diagnostics`, { signal: ctrl.signal });
    clearTimeout(timer);
    if (r.ok) return info.origin;
  } catch { /* 没跑或已经死了 */ }
  return null;
}

/** 找 chromium 系浏览器：优先 Edge，其次 Chrome。 */
function findBrowser() {
  const candidates = [
    process.env.XENRA_BROWSER,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch { /* 下一个 */ }
  }
  return null;
}

/**
 * 主屏工作区的物理像素尺寸。
 *
 * 为什么不用注册表里的 AppliedDPI：Win10 之后它常年停在 96，靠在 150% 屏上
 * 拿它算窗口会得到一个只有 1067 CSS 像素宽的窗口，三栏布局直接被挤掉右栏。
 * 所以让一个 DPI aware 的 PowerShell 去问真正的数字。
 */
function screenSize() {
  const script = path.join(__dirname, "screen-size.ps1");
  for (const shell of ["pwsh", "powershell"]) {
    try {
      const out = execSync(`${shell} -NoProfile -ExecutionPolicy Bypass -File "${script}"`, {
        encoding: "utf8",
        windowsHide: true,
        timeout: 10000,
      });
      const m = /(\d{3,5})\s*x\s*(\d{3,5})/.exec(out);
      if (m) return { w: Number(m[1]), h: Number(m[2]) };
    } catch { /* 换下一个 shell */ }
  }
  return null;
}

/**
 * 开一个应用窗口。返回子进程；拿不到浏览器时返回 null。
 * 独立 user-data-dir 保证不会并进用户日常浏览器的进程里 ——
 * 否则子进程会立刻退出，窗口却还开着，「关窗即退」就判断不了了。
 */
function openWindow(origin, profileDir) {
  const exe = findBrowser();
  if (!exe) {
    log("没找到 Edge / Chrome，请手动打开：", origin);
    return null;
  }
  const profile = profileDir || path.join(DIR, "browser-profile");
  fs.mkdirSync(profile, { recursive: true });
  let winSize;
  if (args.size) {
    winSize = args.size.replace("x", ",");
  } else {
    const screen = screenSize();
    // 留一圈边，别贴满屏幕 —— 窗口贴边时拖动手感很差
    winSize = screen
      ? `${Math.round(screen.w * 0.94)},${Math.round(screen.h * 0.94)}`
      : "1500,940";
  }
  const flags = [
    `--app=${origin}`,
    `--user-data-dir=${profile}`,
    `--window-size=${winSize}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate,MediaRouter",
    "--disable-background-mode",
    "--disable-sync",
  ];
  log("窗口：", `${winSize}`, exe);
  // detached + unref：后端已经在跑时 launch 会马上退出，
  // 不脱钩的话 Edge 会被父进程的作业对象一起带走（表现为"窗口闪一下没了"）
  const child = spawn(exe, flags, { detached: true, stdio: "ignore" });
  child.on("error", (e) => log("浏览器启动失败：", String(e && e.message)));
  child.unref();
  return child;
}

/**
 * 开窗口，带一次自愈：Edge 被强杀 / 断电后 `browser-profile` 里会留下坏锁，
 * 再启动时进程秒退、窗口根本不出来（表现就是"双击没反应"）。
 * 发现启动后很快退出，就把 profile 改名备份，用干净的目录再试一次。
 */
function openWindowWithHeal(origin, onExit) {
  const profile = path.join(DIR, "browser-profile");
  const first = openWindow(origin, profile);
  if (!first) return null;
  const startedAt = Date.now();
  let healed = false;
  first.on("exit", (code) => {
    if (healed) return;
    if (Date.now() - startedAt > 1500) {
      healed = true;
      if (onExit) onExit();
      return;
    }
    healed = true;
    const bak = `${profile}.bak-${Date.now()}`;
    log("窗口启动就退出（code", code, "），重建 profile 后重试，旧目录备份到：", bak);
    // Edge 可能还握着文件句柄，改名失败就干脆换个新目录启（旧的原样留着）
    let nextProfile = profile;
    try {
      fs.rmSync(bak, { recursive: true, force: true });
      fs.renameSync(profile, bak);
    } catch (e) {
      nextProfile = `${profile}-${Date.now()}`;
      log("备份旧 profile 失败（", String(e && e.message), "），改用新目录：", nextProfile);
    }
    const second = openWindow(origin, nextProfile);
    if (second && onExit) second.on("exit", () => onExit());
  });
  return first;
}

const main = async () => {
  const running = await findRunning();
  if (running) {
    log("已有实例在跑，直接开窗口：", running);
    if (args.window) {
      openWindowWithHeal(running, null);
      // 窗口秒退时要来得及自愈：等一小会儿再退出进程
      await new Promise((r) => setTimeout(r, 2600));
    } else {
      console.log(`ORIGIN=${running}`);
    }
    return;
  }

  const srv = await startServer({ dir: DIR, port: args.port, log });
  log(`后端就绪 ${srv.origin}  数据目录 ${DIR}`);
  console.log(`ORIGIN=${srv.origin}`);

  try {
    fs.writeFileSync(path.join(DIR, "instance.json"), JSON.stringify({
      origin: srv.origin,
      port: srv.port,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    }, null, 2));
  } catch (e) {
    log("写 instance.json 失败：", String(e && e.message));
  }

  const shutdown = async (why) => {
    log("退出：", why);
    try {
      fs.rmSync(path.join(DIR, "instance.json"), { force: true });
    } catch { /* ignore */ }
    await srv.close();
    process.exit(0);
  };

  if (args.window) {
    const win = openWindowWithHeal(srv.origin, () => shutdown("窗口已关闭"));
    if (!win) log("没有可用浏览器窗口，后端继续跑着，Ctrl+C 退出");
  } else {
    log("--no-window：后端保持运行，Ctrl+C 退出");
  }

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("uncaughtException", (e) => {
    log("未捕获异常：", (e && e.stack) || String(e));
  });
};

main().catch((e) => {
  log("启动失败：", (e && e.stack) || String(e));
  console.error("启动失败：", (e && e.stack) || String(e));
  process.exit(1);
});
