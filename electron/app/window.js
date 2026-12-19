// @ts-check
/**
 * 主窗口生命周期：创建、安全退出（先 flush 再退）、窗口状态持久化、
 * 工作区/设置视图的窗口约束与尺寸恢复。
 *
 * 窗口引用放在 windowRef.js 单例里，供 close-guard / ipc/* 读取；本模块只负责
 * 创建与销毁。所有事件回调仍以局部 `win` 为准，销毁后 getMainWindow() 返回 null。
 */
import { app, BrowserWindow, screen } from 'electron';
import nodePath from 'path';
import { dbService } from '../db-service.js';
import { mainLog, mainLifecycle } from '../main-log.js';
import LogService from '../log-service.js';
import {
  IS_DEV,
  RENDERER_SCHEME,
  DIST_ELECTRON_DIR,
  APP_PATH,
  SETUP_WINDOW_WIDTH,
  SETUP_WINDOW_HEIGHT,
  WORKSPACE_MIN_WIDTH,
  WORKSPACE_MIN_HEIGHT,
  HOME_WINDOW_WIDTH,
  HOME_WINDOW_HEIGHT,
  WINDOW_BACKGROUND_COLOR,
} from './paths.js';
import { getMainWindow, setMainWindow } from './windowRef.js';
import { confirmAndFlushBeforeExit, failAllPendingCloseGuardRequests } from './close-guard.js';
import { sanitizeExternalUrl, openExternalSafely, isTrustedAppUrl } from './security.js';
import { buildMenu } from './menu.js';

/** @type {ReturnType<typeof setTimeout> | null} */
let windowStateSaveTimeout = null;
let _isQuittingAfterFlush = false;
let _isSafeQuitInProgress = false;

export function isQuittingAfterFlush() {
  return _isQuittingAfterFlush;
}

/** @param {string} [reason] */
export async function requestSafeQuit(reason) {
  if (_isSafeQuitInProgress) {
    return { ok: false, inProgress: true };
  }
  _isSafeQuitInProgress = true;
  try {
    mainLifecycle('quit.requested', { reason: reason || 'quit-app' }, 'app.quit');
    const guardResult = await confirmAndFlushBeforeExit(reason || 'quit-app');
    mainLifecycle('close-guard.done', { ok: Boolean(guardResult.ok) });
    if (!guardResult.ok) {
      return guardResult;
    }
    // 必须在 drain() 之前写完最后一条生命周期日志：drain 之后进程随即退出，
    // 新日志来不及进写队列（P2 关闭链路埋点约束）。
    mainLifecycle('quit.approved', { reason: reason || 'quit-app' }, 'app.quit');
    // 退出前确认日志写队列已排空，避免「accepted:true 但进程已经没了」。
    try { await LogService.drain(); } catch { /* 日志落盘失败不阻断退出 */ }
    // P3：drain 之后才把 session.json 标记为 clean，否则异常退出会被误判。
    try { LogService.markSessionClean(); } catch { /* 状态写入失败不阻断退出 */ }
    _isQuittingAfterFlush = true;
    app.quit();
    return { ok: true };
  } finally {
    _isSafeQuitInProgress = false;
  }
}

export function getWindowControlsState() {
  const win = getMainWindow();
  if (!win || win.isDestroyed()) {
    return { isMaximized: false, isFocused: false };
  }
  return {
    isMaximized: win.isMaximized(),
    isFocused: win.isFocused(),
  };
}

export function sendWindowControlsState() {
  const win = getMainWindow();
  if (!win || win.isDestroyed()) return;
  win.webContents.send('app:window-state-change', getWindowControlsState());
}

export function saveWindowStateDebounced() {
  const win = getMainWindow();
  if (!win || win.isDestroyed()) return;
  const currentWorkDir = LogService.getCurrentWorkDir();
  if (!currentWorkDir) return;

  if (windowStateSaveTimeout) {
    clearTimeout(windowStateSaveTimeout);
  }

  windowStateSaveTimeout = setTimeout(() => {
    if (!win || win.isDestroyed()) return;
    try {
      const bounds = win.getBounds();
      const isMaximized = win.isMaximized();
      dbService.writeWindowState(currentWorkDir, {
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        isMaximized
      });
    } catch (e) {
      // eslint-disable-next-line no-console -- 窗口状态写盘失败兜底日志（与 createWindow 处同口径）
      console.error('[window-state] Failed to save window state:', e);
    }
  }, 1000);
}

export function createWindow() {
  const preloadPath = nodePath.join(DIST_ELECTRON_DIR, 'preload.js');
  const isMac = process.platform === 'darwin';

  const win = new BrowserWindow({
    width: SETUP_WINDOW_WIDTH, height: SETUP_WINDOW_HEIGHT,
    useContentSize: true,
    // setup 阶段固定窗口只用 resizable:false 表达。绝不要用 minWidth===maxWidth、
    // minHeight===maxHeight 去"锁"尺寸：AppKit 会把窗口尺寸夹死，导致工作区里
    // 鼠标拖边缘看似无效、win.maximize() 也被夹回 setup 尺寸（macOS 尤其明显）。
    // 进入工作区时由 applyWorkspaceWindowConstraints() 打开 resizable 并设最小尺寸。
    resizable: false,
    // macOS: frame:false 无边框窗口没有原生 resize handle；用 hidden 标题栏保留
    // 原生窗口边框的 resize/zoom 能力，视觉上仍无标题栏。Windows/Linux 维持原样。
    ...(isMac
      ? { titleBarStyle: 'hidden' }
      : { frame: false }),
    center: true,
    show: false,
    backgroundColor: WINDOW_BACKGROUND_COLOR,
    title: 'TopoMind',
    icon: nodePath.join(APP_PATH, 'build', 'icon.png'),
    webPreferences: {
      preload: preloadPath,
      nodeIntegration: false,
      contextIsolation: true,
      // 开启渲染进程 OS 级沙箱：即使渲染进程出现 XSS，也无法借 preload 暴露的
      // fs:* IPC 越权读写本地文件。preload 仅使用 contextBridge/ipcRenderer，
      // 二者在沙箱内可用，故不影响现有 IPC 桥。若启动白屏请移除此项回滚。
      sandbox: true,
    },
  });
  setMainWindow(win);

  // titleBarStyle:'hidden' 下 macOS 仍会显示原生红绿灯，它会盖住自定义标题栏左上角的
  // logo/菜单。窗口控制已由 CustomTitleBar 的三个按钮 + 双击标题栏接管，故隐藏原生按钮。
  if (isMac && typeof win.setWindowButtonVisibility === 'function') {
    win.setWindowButtonVisibility(false);
  }

  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (IS_DEV && devServerUrl) {
    win.loadURL(devServerUrl);
  } else {
    // 用自定义特权协议加载，规避 file:// 下 ES module (crossorigin) 被 CORS 拦截导致的白屏。
    win.loadURL(`${RENDERER_SCHEME}://./index.html`);
  }
  // 渲染进程 console 输出量大：只在开发构建接回日志，并按秒节流，避免自我放大。
  let consoleLogWindowStart = 0;
  let consoleLogCount = 0;
  win.webContents.on('console-message', ({ level, message, lineNumber, sourceId }) => {
    if (!IS_DEV) return;
    const now = Date.now();
    if (now - consoleLogWindowStart > 1000) { consoleLogWindowStart = now; consoleLogCount = 0; }
    if (consoleLogCount++ > 20) return;
    mainLog.debug('app', `[Browser Console] ${message}`, { level, sourceId, lineNumber });
  });
  win.webContents.on('did-fail-load', function(e, errorCode, errorDescription, validatedURL, isMainFrame) {
    mainLog.error('app', '页面加载失败', { errorCode, errorDescription, validatedURL, isMainFrame }, null, 'app.error');
  });
  win.webContents.on('did-finish-load', function() {
    const currentUrl = win && !win.isDestroyed() ? win.webContents.getURL() : '';
    mainLog.debug('app', '页面加载完成', { url: currentUrl });
  });
  win.webContents.setWindowOpenHandler(function(details) {
    var target = sanitizeExternalUrl(details.url);
    if (target) {
      void openExternalSafely(target);
    }
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', function(event, targetUrl) {
    if (isTrustedAppUrl(targetUrl)) return;
    event.preventDefault();
    var target = sanitizeExternalUrl(targetUrl);
    if (target) {
      void openExternalSafely(target);
    }
  });
  // 导入型 HTML 阅读器是 iframe：sandbox 已禁掉顶层导航与弹窗，但 iframe 内部的
  // <a> / location.href / 表单提交仍会把外部页面塞进阅读区。这里只拦截「来自
  // local-file://.../_docs/_files/ 的 frame」对外链 http(s) 的导航，改用系统浏览器打开。
  // 远程 <img>/<script>/<link>/fetch 属于子资源请求，不触发本事件，照常联网加载。
  // Electron 41 的 will-frame-navigate 回调只传一个 details 对象（Event<WebContentsWillFrameNavigateEventParams>），
  // preventDefault 与 url/isMainFrame/frame 都在同一对象上；曾按 (event, details) 两参接，运行时 details 恒为 undefined。
  win.webContents.on('will-frame-navigate', function(details) {
    if (details.isMainFrame) return;
    var target = sanitizeExternalUrl(details.url);
    if (!target) return;
    var frameUrl = details.frame && details.frame.url ? String(details.frame.url) : '';
    if (!/^local-file:\/\//i.test(frameUrl) || frameUrl.indexOf('/_docs/_files/') < 0) return;
    details.preventDefault();
    void openExternalSafely(target);
  });
  win.once('ready-to-show', function() {
    if (win && !win.isDestroyed()) {
      win.show();
    }
  });
  win.webContents.on('render-process-gone', function(e, details) {
    mainLog.error('app', '渲染进程退出', { reason: details?.reason, exitCode: details?.exitCode }, null, 'app.crash');
  });
  win.on('unresponsive', function() {
    mainLog.error('app', '窗口无响应', {}, null, 'app.error');
  });

  win.on('resize', saveWindowStateDebounced);
  win.on('move', saveWindowStateDebounced);
  win.on('maximize', saveWindowStateDebounced);
  win.on('unmaximize', saveWindowStateDebounced);
  win.on('maximize', sendWindowControlsState);
  win.on('unmaximize', sendWindowControlsState);
  win.on('restore', sendWindowControlsState);
  win.on('focus', sendWindowControlsState);
  win.on('blur', sendWindowControlsState);

  win.on('close', function(event) {
    if (!_isQuittingAfterFlush) {
      event.preventDefault();
      void requestSafeQuit('quit-app');
      return;
    }

    if (!win || win.isDestroyed()) return;
    const currentWorkDir = LogService.getCurrentWorkDir();
    if (currentWorkDir) {
      if (windowStateSaveTimeout) {
        clearTimeout(windowStateSaveTimeout);
      }
      try {
        const bounds = win.getBounds();
        const isMaximized = win.isMaximized();
        dbService.writeWindowState(currentWorkDir, {
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
          isMaximized
        });
      } catch (e) {
        // eslint-disable-next-line no-console -- 关闭时窗口状态写盘失败兜底日志
        console.error('[window-state] Failed to save window state on close:', e);
      }
    }
  });

  win.on('closed', function() {
    failAllPendingCloseGuardRequests({ ok: false, hasDirty: true, failedTabId: null, error: 'window-closed' });
    setMainWindow(null);
  });
}

/**
 * 进入工作区时解除 setup 窗口的尺寸锁。
 *
 * 只做两件确定的事：打开 resizable、设置工作区最小尺寸。全程不调用
 * setMaximumSize —— 旧实现靠 setMaximumSize(0, 0) 去"解除"构造时写死的
 * maxWidth/maxHeight，这个 0 是否被 AppKit 当作「无限制」是平台/版本相关的
 * 隐式行为，正是 macOS 上拖不动、maximize() 无效的根因。现在构造时根本不设
 * 最大尺寸，也就没有任何需要解除的约束。
 */
export function applyWorkspaceWindowConstraints() {
  const win = getMainWindow();
  if (!win || win.isDestroyed()) return;
  win.setResizable(true);
  win.setMinimumSize(WORKSPACE_MIN_WIDTH, WORKSPACE_MIN_HEIGHT);
  if (IS_DEV) {
    // eslint-disable-next-line no-console -- 仅开发构建输出的窗口约束诊断
    console.log('[window:constraints] workspace', {
      platform: process.platform,
      resizable: win.isResizable(),
      minSize: win.getMinimumSize(),
      maxSize: typeof win.getMaximumSize === 'function' ? win.getMaximumSize() : null,
      maximizable: typeof win.isMaximizable === 'function' ? win.isMaximizable() : null,
    });
  }
}

export function resetMainWindowToSetup() {
  const win = getMainWindow();
  if (!win || win.isDestroyed()) return;

  if (win.isMaximized()) {
    win.unmaximize();
  }

  win.setResizable(false);
  win.setMinimumSize(SETUP_WINDOW_WIDTH, SETUP_WINDOW_HEIGHT);
  win.setContentSize(SETUP_WINDOW_WIDTH, SETUP_WINDOW_HEIGHT);
  win.center();

  buildMenu(true);
  win.webContents.send('app:reset-session');
}

/**
 * 恢复工作区窗口状态（app:navigateHome / app:enterWorkDir 共用）。
 *
 * 拆分前这两处各有一份完全相同的「读状态 → 多屏可见性校验 → setBounds/居中 →
 * buildMenu(false)」实现；搬运时合一，行为保持逐字一致。
 */
/** @param {string | null} [workDir] */
export function restoreWorkspaceWindowState(workDir) {
  const win = getMainWindow();
  if (!win || win.isDestroyed()) return;

  applyWorkspaceWindowConstraints();

  // 尝试读取已保存的窗口状态
  let state = null;
  if (workDir) {
    try {
      state = dbService.readWindowState(workDir);
    } catch (err) {
      // eslint-disable-next-line no-console -- 窗口状态读取失败兜底日志
      console.error('[window-state] Failed to read window state:', err);
    }
  }

  if (state && typeof state.width === 'number' && typeof state.height === 'number') {
    // 验证坐标是否在可见屏幕范围内（防止多屏断开导致窗口丢失）
    const displays = screen.getAllDisplays();
    const isVisible = displays.some(display => {
      const bounds = display.bounds;
      // 修改越界判断：只要窗口有 100x100 的区域在屏幕内就认为可见，不要要求整个窗口都在屏幕内
      return (
        state.x + state.width > bounds.x + 100 &&
        state.x < bounds.x + bounds.width - 100 &&
        state.y + state.height > bounds.y + 100 &&
        state.y < bounds.y + bounds.height - 100
      );
    });

    if (isVisible) {
      win.setBounds({
        x: state.x,
        y: state.y,
        width: state.width,
        height: state.height
      });
    } else {
      // 状态存在但坐标不可见（越界），仅恢复大小并居中
      win.setContentSize(state.width, state.height);
      win.center();
    }

    if (state.isMaximized) {
      win.maximize();
    }
  } else {
    // 首次打开或无状态：设置默认大小并居中
    win.setContentSize(HOME_WINDOW_WIDTH, HOME_WINDOW_HEIGHT);
    win.center();
  }

  buildMenu(false);
}
