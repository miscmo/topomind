// @ts-check
/**
 * 主窗口单例引用。
 *
 * 拆成独立模块是为了打断 window.js（持有窗口创建/关闭链路）与 close-guard.js /
 * ipc/*（需要发消息给主窗口）之间的循环依赖：双方都只依赖这里的读写函数。
 * 窗口销毁后引用会被置回 null，调用方必须继续按 `!win || win.isDestroyed()` 防御。
 */
/** @type {Electron.BrowserWindow | null} */
let mainWindow = null;

/** @returns {Electron.BrowserWindow | null} */
export function getMainWindow() {
  return mainWindow;
}

/** @param {Electron.BrowserWindow | null} next */
export function setMainWindow(next) {
  mainWindow = next;
}
