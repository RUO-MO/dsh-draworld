/**
 * 画界桌面版的后端：一个只监听 127.0.0.1 的小 http 服务。
 *
 * 干三件事：
 *   1. 用 host-shim 把 index.js 这个 DSH 插件跑起来，拿到它注册的 /canvas-api 路由；
 *   2. 托管前端静态文件（index.html / boot.js / client.js / vendor）；
 *   3. 同源分发，于是 client.js 里那 16 个 fetch('/canvas-api/...') 一行都不用改。
 */

import http from "node:http";
import { readFile, stat, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHost, matchRoute } from "./host-shim.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

async function sendFile(res, file) {
  try {
    const st = await stat(file);
    if (!st.isFile()) throw new Error("not a file");
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      "content-type": MIME[ext] || "application/octet-stream",
      "content-length": st.size,
      "cache-control": "no-cache",
    });
    res.end(await readFile(file));
    return true;
  } catch {
    return false;
  }
}

/**
 * 静态路径 → 磁盘文件。只允许白名单，避免把仓库里其它文件暴露出去。
 * 返回 null 表示不认识这个路径。
 */
function resolveStatic(pathname) {
  if (pathname === "/" || pathname === "/index.html") {
    return path.join(__dirname, "renderer", "index.html");
  }
  if (pathname === "/boot.js") return path.join(__dirname, "renderer", "boot.js");
  if (pathname === "/replay.js") return path.join(__dirname, "renderer", "replay.js");
  if (pathname === "/client.js") return path.join(ROOT, "client.js");
  if (pathname === "/icon.svg") return path.join(ROOT, "icon.svg");
  if (pathname.startsWith("/vendor/")) {
    const name = pathname.slice("/vendor/".length);
    if (!/^[\w.-]+$/.test(name)) return null;
    return path.join(__dirname, "vendor", name);
  }
  return null;
}

/**
 * 启动服务。返回 { origin, port, host, close }。
 * port 被占就往后找，直到 43130。
 */
export async function startServer({ dir, port = 43117, log = () => {} } = {}) {
  await mkdir(dir, { recursive: true });

  const originRef = { value: "http://127.0.0.1:0" };
  const host = createHost({ dir, log, originRef });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");

      const hit = matchRoute(host.routes, req);
      if (hit) {
        await hit.handler(req, res);
        return;
      }

      if (req.method === "GET" || req.method === "HEAD") {
        const file = resolveStatic(url.pathname);
        if (file && (await sendFile(res, file))) return;
      }

      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: `没有这个路径：${url.pathname}` }));
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      }
      res.end(JSON.stringify({ ok: false, error: String((err && err.message) || err) }));
    }
  });

  let bound = null;
  for (let p = port; p < port + 14; p += 1) {
    const ok = await new Promise((resolve) => {
      const onError = () => resolve(false);
      server.once("error", onError);
      server.listen(p, "127.0.0.1", () => {
        server.off("error", onError);
        resolve(true);
      });
    });
    if (ok) {
      bound = p;
      break;
    }
  }
  if (bound === null) throw new Error("找不到可用端口");

  const origin = `http://127.0.0.1:${bound}`;
  // 插件 mount() 时要读到真实 origin（它会把 origin 写进 endpoint.json）
  originRef.value = origin;

  // 端口定下来之后再 apply：插件一 mount 就能拿到正确 origin，不会写错端口
  const mod = await import(pathToFileURL(path.join(ROOT, "index.js")).href);
  await mod.apply(host.ctx, {
    dir,
    toolScope: "global",
    // 独立版不做 GitHub 版本自检（没有插件热更新这回事）
    updateCheck: false,
  });
  log(`插件已加载：${host.routes.length} 条路由，${host.tools.size} 个工具`);

  log(`画界桌面版后端：${origin}`);
  return {
    origin,
    port: bound,
    host,
    server,
    close: () =>
      new Promise((resolve) => {
        host.dispose();
        server.close(() => resolve());
      }),
  };
}
