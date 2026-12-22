// @ts-check
/**
 * 主进程路径与窗口常量（单一真源）。
 *
 * 拆分前这些值定义在 electron/main.js 顶部；搬到 electron/app/ 后仍在模块加载期
 * （app ready 之前）同步求值，保证路径探测结果与拆分前逐字一致。
 */
import { app } from 'electron';
import nodePath from 'path';
import nodeFs from 'fs';
import { fileURLToPath } from 'url';

// 兼容生产运行以及 dev 模式。
export const APP_PATH = app.getAppPath();
// 拆分前这里是 main.js 所在目录（electron/）；搬到 app/ 后必须显式回到上一级，
// 否则 DIST_ELECTRON_DIR / DIST_RENDERER_DIR 的候选目录会整体偏移一级。
export const CURRENT_SCRIPT_DIR = nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), '..');
export const DIST_ELECTRON_DIR = [
  nodePath.join(APP_PATH, 'dist-electron'),
  CURRENT_SCRIPT_DIR,
  nodePath.join(CURRENT_SCRIPT_DIR, '..', 'dist-electron'),
].find((dir) => nodeFs.existsSync(nodePath.join(dir, 'preload.js')))
  || nodePath.join(APP_PATH, 'dist-electron');
export const DIST_RENDERER_DIR = [
  nodePath.join(APP_PATH, 'dist'),
  nodePath.join(process.cwd(), 'dist'),
  nodePath.join(nodePath.dirname(DIST_ELECTRON_DIR), 'dist'),
  nodePath.join(CURRENT_SCRIPT_DIR, '..', 'dist'),
].find((dir) => nodeFs.existsSync(nodePath.join(dir, 'index.html')))
  || nodePath.join(APP_PATH, 'dist');
export const SETUP_WINDOW_WIDTH = 680;
export const SETUP_WINDOW_HEIGHT = 420;
export const WORKSPACE_MIN_WIDTH = 900;
export const WORKSPACE_MIN_HEIGHT = 600;
export const HOME_WINDOW_WIDTH = 1400;
export const HOME_WINDOW_HEIGHT = 900;
// 初始窗口底色（创建期渲染进程尚未恢复主题时的兜底）。渲染进程 applyTheme 会通过
// app:window:setBackgroundColor 同步当前主题对应的窗口底色（见 src/stores/themeStore.ts）。
export const WINDOW_BACKGROUND_COLOR = '#ffffff';
export const IS_DEV = !!process.env.VITE_DEV_SERVER_URL;
export const CLOSE_GUARD_REQUEST_TIMEOUT_MS = 5000;

// 渲染进程主协议：用自定义特权协议提供 dist/，规避 file:// 下 ES module (crossorigin)
// 被 CORS 拦截导致白屏（dev 用 http://localhost 无此问题）。standard+secure 让模块按同源加载。
export const RENDERER_SCHEME = 'topomind';

/**
 * 解析 macOS Dock 图标路径。
 * - dev: APP_PATH 指向仓库根，build/icon.png 可直接读取。
 * - packaged: build/ 不进 asar，electron-builder 会把图标落到 Contents/Resources。
 * 找不到就返回 null（打包后 .app bundle 自带图标，无需运行时再设）。
 */
export function resolveDockIconPath() {
  const resourceDir = process.resourcesPath || '';
  const candidates = [
    nodePath.join(APP_PATH, 'build', 'icon.png'),
    nodePath.join(resourceDir, 'icon.png'),
    nodePath.join(resourceDir, 'icon.icns'),
    nodePath.join(resourceDir, 'electron.icns'),
  ];
  return candidates.find((p) => p && nodeFs.existsSync(p)) || null;
}
