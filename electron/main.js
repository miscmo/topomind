// @ts-check
/**
 * Electron 主进程入口（只做启动编排，不承载业务实现）。
 *
 * 拆分后的职责边界：
 *   - electron/app/*   启动副作用、路径、窗口/协议/菜单/安全边界/关闭守卫
 *   - electron/ipc/*   按域注册 IPC 通道（db:* / app:* / log:* / storage:* / ai:* / pi:* / monitor:open）
 *   - electron/db、electron/services 等既有服务模块保持不动
 *
 * 所有业务逻辑委托给独立模块：
 *   - db-service.js      — SQLite 唯一真源能力门面
 *   - log-service.js     — 日志服务
 */
// 必须是第一条 import：兜底日志 / crashReporter / 全局异常接管先于其它模块副作用执行。
import './app/startup.js';
import { app, BrowserWindow } from 'electron';
import { closeAllDatabases } from './db-service.js';
import { disposePiHost } from './services/pi-agent-host.js';
import { mainLog, mainLifecycle } from './main-log.js';
import { registerIPC } from './ipc/register.js';
import { registerCustomSchemes, registerProtocolHandlers, setDockIcon } from './app/protocols.js';
import { createWindow, requestSafeQuit, isQuittingAfterFlush } from './app/window.js';
import { buildMenu } from './app/menu.js';

// App ready：特权 scheme 必须在 ready 之前注册。
registerCustomSchemes();

app.whenReady().then(function() {
  // BrowserWindow.icon 在 macOS 上被 Electron 忽略；dev 模式跑的是 Electron 自带 bundle，
  // Dock 默认显示 Electron 图标。必须显式设置运行时 Dock 图标才会显示自定义图标。
  setDockIcon();

  // 渲染进程主协议 + local-file 协议（SQLite 文档字节 / HTML 卡片 / 工作区白名单文件）。
  registerProtocolHandlers();

  mainLifecycle('app.ready');
  registerIPC();
  buildMenu(true);
  mainLifecycle('ipc.registered');
  createWindow();
  mainLifecycle('window.created');
  app.on('activate', function() { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

// P3：GPU / utility 子进程异常退出也纳入崩溃监控（error 类同步落盘 + dumpRef）。
app.on('child-process-gone', function(_event, details) {
  mainLog.error('app', '子进程异常退出', {
    type: details?.type ?? 'unknown',
    reason: details?.reason ?? 'unknown',
    exitCode: details?.exitCode ?? null,
  }, null, 'app.crash');
});

// Quit when all windows are closed (except on macOS)
app.on('window-all-closed', function() {
  mainLifecycle('window.all-closed');
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', async function(event) {
  if (isQuittingAfterFlush()) {
    return;
  }

  event.preventDefault();
  mainLifecycle('quit.before-quit');
  // SQLite：flush 完成后 checkpoint + close，绝不留下未合并的 WAL。
  closeAllDatabases();
  // 阶段 1：释放所有在途 pi AgentSession，避免退出时还有后台 loop / 工具请求挂着。
  disposePiHost();
  await requestSafeQuit('quit-app');
});
