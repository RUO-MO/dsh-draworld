/**
 * 预加载：只暴露"存到哪 / 数据目录"这类无害能力。
 * 画布本身的读写全走同源 http，不经过这里。
 */

import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("xenraDesktop", {
  isDesktop: true,
  saveDialog: (opts) => ipcRenderer.invoke("xenra:save-dialog", opts),
  paths: () => ipcRenderer.invoke("xenra:paths"),
});
