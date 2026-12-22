// @ts-check
/**
 * app:* IPC 通道（11 个）——工作区进入/切换/回首页、打开文件/外链、窗口控制与底色同步。
 *
 * 窗口尺寸恢复与约束统一委托 app/window.js::restoreWorkspaceWindowState，
 * 退出/切换前的脏数据确认统一委托 app/close-guard.js::confirmAndFlushBeforeExit。
 */
import { app, ipcMain, dialog } from 'electron';
import nodePath from 'path';
import nodeFs from 'fs';
import { requireValidWorkDir, closeAllDatabases, openDatabase, scheduleDatabaseIntegrityCheck } from '../db-service.js';
import LogService from '../log-service.js';
import { mainLog } from '../main-log.js';
import { sanitizeOpenFileDialogOptions, sanitizeExternalUrl, openExternalSafely } from '../app/security.js';
import { getMainWindow } from '../app/windowRef.js';
import { confirmAndFlushBeforeExit } from '../app/close-guard.js';
import {
  requestSafeQuit,
  getWindowControlsState,
  resetMainWindowToSetup,
  restoreWorkspaceWindowState,
} from '../app/window.js';

/**
 * 工作区打开后的后台完整性校验：放到独立工作线程，正常延迟 5s 避开首屏；
 * 上次会话异常退出（可能留下半写/损坏页）时提前到 500ms 仅做只读检查。
 * @param {string} workDir
 */
function scheduleWorkspaceIntegrityCheck(workDir) {
  var recoveredFromCrash = Boolean(LogService.getSessionInfo()?.recoveredFrom);
  scheduleDatabaseIntegrityCheck(workDir, { delayMs: recoveredFromCrash ? 500 : 5000 })
    .then(function(result) {
      if (result.ok) {
        mainLog.info('workspace', '数据库完整性校验通过', {
          durationMs: result.durationMs,
          schemaVersion: result.schemaVersion,
        });
        return;
      }
      mainLog.error('workspace', '数据库完整性校验失败', {
        durationMs: result.durationMs,
        integrity: result.integrity,
        schemaVersion: result.schemaVersion,
      }, result.error || result.integrity || '完整性校验失败');
    })
    .catch(function(error) {
      mainLog.error('workspace', '数据库完整性校验异常', {}, error);
    });
}

export function registerAppHandlers() {
  // ----- App handlers -----
  ipcMain.handle('app:navigateHome', function() {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      // 如果有工作目录，尝试读取其保存的状态
      let currentWorkDir = null;
      try {
        currentWorkDir = LogService.getCurrentWorkDir();
      } catch (err) {
        // eslint-disable-next-line no-console -- 读窗口状态失败兜底日志（与 window.js 同口径）
        console.error('[window-state] Failed to read window state in navigateHome:', err);
      }
      restoreWorkspaceWindowState(currentWorkDir);
    }
  });
  ipcMain.handle('app:enterWorkDir', function(e, workDir) {
    var normalizedWorkDir;
    try {
      normalizedWorkDir = requireValidWorkDir(workDir);
    } catch (err) {
      mainLog.error('workspace', '进入工作目录失败', { workDir, ok: false }, err, 'workspace.open_failed');
      return { ok: false, error: err instanceof Error && err.message ? err.message : '工作目录无效' };
    }
    // 工作区切换即 SQLite 连接切换：先关旧库（checkpoint），再打开新库。
    closeAllDatabases();
    openDatabase(normalizedWorkDir);
    var ok = LogService.enterWorkDir(normalizedWorkDir);
    scheduleWorkspaceIntegrityCheck(normalizedWorkDir);
    // D5：minidump 尽量跟随当前工作目录。Electron 在 crashReporter.start 之后
    // 切换 crashDumps 不保证对所有后续 dump 生效，故诊断包会汇总两个目录。
    try {
      var workCrashDumps = nodePath.join(normalizedWorkDir, 'logs', 'crashes');
      nodeFs.mkdirSync(workCrashDumps, { recursive: true });
      app.setPath('crashDumps', workCrashDumps);
    } catch { /* 目标不可写时保留启动兜底目录 */ }
    restoreWorkspaceWindowState(normalizedWorkDir);
    // enterWorkDir 内部已写 workspace.enter，这里不再重复记录。
    return { ok };
  });
  ipcMain.handle('app:switchWorkDir', async function() {
    const win = getMainWindow();
    if (!win || win.isDestroyed()) return { ok: false, cancelled: true };

    const guardResult = await confirmAndFlushBeforeExit('switch-workdir');
    if (!guardResult.ok) {
      return { ok: false, cancelled: !!guardResult.cancelled };
    }

    closeAllDatabases();
    LogService.leaveWorkDir();
    resetMainWindowToSetup();
    return { ok: true };
  });
  ipcMain.handle('app:openFileDialog', async function(e, options) {
    const win = getMainWindow();
    if (!win || win.isDestroyed()) return undefined;
    const result = await dialog.showOpenDialog(win, sanitizeOpenFileDialogOptions(options));
    return result.canceled ? undefined : result.filePaths;
  });
  ipcMain.handle('app:openExternal', async function(e, url) {
    var target = sanitizeExternalUrl(url);
    if (!target) return false;
    return openExternalSafely(target);
  });
  ipcMain.handle('app:window:getState', function() {
    return getWindowControlsState();
  });
  ipcMain.handle('app:window:setBackgroundColor', function(e, color) {
    // 只接受 6 位 hex：渲染层传入值不得跨进程进原生窗口属性，避免任意字符串注入。
    if (typeof color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(color)) return;
    const win = getMainWindow();
    if (win && !win.isDestroyed()) win.setBackgroundColor(color);
  });
  ipcMain.handle('app:window:minimize', function() {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) win.minimize();
    return getWindowControlsState();
  });
  ipcMain.handle('app:window:toggleMaximize', function() {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      // macOS 在 resizable:false 时 maximize() 会静默失败。工作区本应已由
      // applyWorkspaceWindowConstraints() 打开，这里再兜一次底，避免切换工作目录
      // 等路径残留的尺寸锁让最大化按钮点了没反应。setup 视图不兜底，保持固定窗口。
      if (LogService.getCurrentWorkDir() && !win.isResizable()) {
        win.setResizable(true);
      }
      if (win.isMaximized()) {
        win.unmaximize();
      } else {
        win.maximize();
      }
    }
    return getWindowControlsState();
  });
  ipcMain.handle('app:window:toggleDevTools', function() {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.toggleDevTools();
    }
  });
  ipcMain.handle('app:window:close', async function() {
    await requestSafeQuit('quit-app');
    return getWindowControlsState();
  });
}
