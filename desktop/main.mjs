/**
 * 画界桌面版主进程。
 *
 * 启动顺序：先把本地后端跑起来拿到 origin，再开窗口加载它。
 * 数据目录放在系统的 appData 下，和 DSH 插件那份 .dsh-draworld 互不干扰，
 * 想共用就设环境变量 XENRA_DRAWORLD_DIR。
 */

import { app, BrowserWindow, Menu, dialog, shell, ipcMain } from "electron";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { startServer } from "./server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isDev = process.env.XENRA_DEV === "1";

let backend = null;
let win = null;

function dataDir() {
  const custom = process.env.XENRA_DRAWORLD_DIR;
  if (custom) return path.resolve(custom);
  return path.join(app.getPath("appData"), "XenraDraworld");
}

function logTo(file, line) {
  try {
    fs.appendFileSync(file, `[${new Date().toISOString()}] ${line}\n`, "utf8");
  } catch {
    /* 日志写不了不影响运行 */
  }
}

async function createWindow() {
  const dir = dataDir();
  const logFile = path.join(dir, "desktop.log");

  backend = await startServer({
    dir,
    port: Number(process.env.XENRA_PORT) || 43117,
    log: (m) => {
      console.log("[画界]", m);
      logTo(logFile, m);
    },
  });

  win = new BrowserWindow({
    width: 1560,
    height: 980,
    minWidth: 1080,
    minHeight: 700,
    backgroundColor: "#ffffff",
    title: "画界",
    show: false,
    autoHideMenuBar: true,
    icon: path.join(__dirname, "..", "icon.svg"),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, "preload.mjs"),
      spellcheck: false,
      // 画布要读本地图片（导入的参考图走 http，不需要放开 file 协议）
      webSecurity: true,
    },
  });

  win.once("ready-to-show", () => {
    win.show();
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url) && !url.startsWith(backend.origin)) shell.openExternal(url);
    return { action: "deny" };
  });

  win.webContents.on("render-process-gone", (_e, details) => {
    logTo(logFile, `渲染进程退出：${JSON.stringify(details)}`);
  });

  await win.loadURL(backend.origin);

  // 自检用：XENRA_SHOT=<png 路径> 时截一张图就退出，方便在无人值守下验证界面
  if (process.env.XENRA_SHOT) {
    win.webContents.once("did-finish-load", () => {
      setTimeout(async () => {
        try {
          const img = await win.webContents.capturePage();
          fs.writeFileSync(path.resolve(process.env.XENRA_SHOT), img.toPNG());
          logTo(logFile, "已截图");
        } catch (err) {
          logTo(logFile, `截图失败：${err && err.message}`);
        }
        app.exit(0);
      }, Number(process.env.XENRA_SHOT_DELAY) || 3500);
    });
  }

  if (isDev) win.webContents.openDevTools({ mode: "detach" });
}

function buildMenu() {
  const template = [
    {
      label: "文件",
      submenu: [
        {
          label: "数据目录",
          click: () => shell.openPath(dataDir()),
        },
        {
          label: "重新加载界面",
          accelerator: "CmdOrCtrl+R",
          click: () => win && win.reload(),
        },
        { type: "separator" },
        {
          label: "退出",
          accelerator: "CmdOrCtrl+Q",
          click: () => app.quit(),
        },
      ],
    },
    {
      label: "视图",
      submenu: [
        { role: "resetZoom", label: "实际大小" },
        { role: "zoomIn", label: "放大" },
        { role: "zoomOut", label: "缩小" },
        { type: "separator" },
        {
          label: "开发者工具",
          accelerator: "F12",
          click: () => win && win.webContents.toggleDevTools(),
        },
      ],
    },
    {
      label: "帮助",
      submenu: [
        {
          label: `版本 ${app.getVersion()}`,
          enabled: false,
        },
        {
          label: "后端地址",
          click: () => {
            if (!backend) return;
            dialog.showMessageBox({
              type: "info",
              message: "本地后端",
              detail: `${backend.origin}\n数据目录：${dataDir()}`,
            });
          },
        },
        { type: "separator" },
        {
          label: "打开仓库",
          click: () => shell.openExternal("https://github.com/RUO-MO/dsh-draworld"),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// 渲染进程要存"回放导出"之类的文件时，统一走这里弹保存框（不放开 node 权限）
ipcMain.handle("xenra:save-dialog", async (_e, { defaultName, filters } = {}) => {
  if (!win) return null;
  const r = await dialog.showSaveDialog(win, {
    defaultPath: path.join(os.homedir(), "Pictures", defaultName || "画界.png"),
    filters: filters || [{ name: "PNG 图片", extensions: ["png"] }],
  });
  return r.canceled ? null : r.filePath;
});

ipcMain.handle("xenra:paths", () => ({
  dataDir: dataDir(),
  pictures: path.join(os.homedir(), "Pictures"),
  origin: backend ? backend.origin : null,
}));

app.whenReady().then(async () => {
  try {
    await createWindow();
    buildMenu();
  } catch (err) {
    dialog.showErrorBox("画界启动失败", String((err && err.stack) || err));
    app.quit();
  }
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", async () => {
  if (backend) await backend.close();
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", async () => {
  if (backend) {
    const b = backend;
    backend = null;
    await b.close().catch(() => {});
  }
});
