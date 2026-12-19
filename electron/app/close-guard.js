// @ts-check
/**
 * 关闭前脏数据守卫（close guard）。
 *
 * 流程：主进程发现有待保存修改 → 向渲染进程发 app:close-guard:request 询问脏状态 →
 * 有脏数据时弹窗确认 → 要求渲染进程 flush → 全部成功才允许退出/切换工作目录。
 * 每次请求带 requestId + 超时兜底，响应通道 app:close-guard:response 必须校验来源
 * 是主窗口 webContents（阻止其它 frame 伪造响应）。
 */
import { ipcMain, dialog } from 'electron';
import { getMainWindow } from './windowRef.js';
import { CLOSE_GUARD_REQUEST_TIMEOUT_MS } from './paths.js';

/** @typedef {import('../../src/shared/ipc/contract.ts').CloseGuardRequestMessage} CloseGuardRequestMessage */
/** @typedef {{ hasDirty: boolean, dirtyTabIds: string[] }} CloseGuardDirtyState */
/** @typedef {{ ok: boolean, hasDirty: boolean, failedTabId: string | null, error: string | null }} CloseGuardFlushResult */

let closeGuardRequestSeq = 0;
/** @type {Map<string, { resolve: (payload: any) => void, timer: ReturnType<typeof setTimeout>, type: CloseGuardRequestMessage['type'] }>} */
const pendingCloseGuardRequests = new Map();

/** @param {any} result @returns {CloseGuardDirtyState} */
function sanitizeCloseGuardDirtyState(result) {
  const dirtyTabIds = Array.isArray(result && result.dirtyTabIds)
    ? result.dirtyTabIds.filter(function(/** @type {unknown} */ tabId) { return typeof tabId === 'string'; })
    : [];
  return {
    hasDirty: !!(result && result.hasDirty),
    dirtyTabIds,
  };
}

/** @param {any} result @returns {CloseGuardFlushResult} */
function sanitizeCloseGuardFlushResult(result) {
  return {
    ok: !!(result && result.ok),
    hasDirty: result && typeof result.hasDirty === 'boolean' ? result.hasDirty : true,
    failedTabId: result && typeof result.failedTabId === 'string' ? result.failedTabId : null,
    error: result && typeof result.error === 'string' ? result.error : null,
  };
}

/** @param {string} requestId @param {any} payload */
function resolveCloseGuardRequest(requestId, payload) {
  const pending = pendingCloseGuardRequests.get(requestId);
  if (!pending) return;
  if (pending.timer) clearTimeout(pending.timer);
  pendingCloseGuardRequests.delete(requestId);
  pending.resolve(payload);
}

/** 窗口已销毁时一次性失败所有在途请求（'closed' 事件里调用，避免调用方挂到超时）。 */
/** @param {any} payload */
export function failAllPendingCloseGuardRequests(payload) {
  for (const requestId of pendingCloseGuardRequests.keys()) {
    resolveCloseGuardRequest(requestId, payload);
  }
}

/** @param {CloseGuardRequestMessage['type']} type @returns {Promise<any>} */
function requestRendererCloseGuard(type) {
  const win = getMainWindow();
  if (!win || win.isDestroyed()) {
    if (type === 'get-dirty-state') {
      return Promise.resolve({ hasDirty: false, dirtyTabIds: [] });
    }
    return Promise.resolve({ ok: true, hasDirty: false, failedTabId: null, error: null });
  }

  const requestId = 'close-guard-' + (++closeGuardRequestSeq);
  return new Promise(function(resolve) {
    const timer = setTimeout(function() {
      pendingCloseGuardRequests.delete(requestId);
      if (type === 'get-dirty-state') {
        resolve({ hasDirty: true, dirtyTabIds: [] });
        return;
      }
      resolve({ ok: false, hasDirty: true, failedTabId: null, error: 'close-guard-timeout' });
    }, CLOSE_GUARD_REQUEST_TIMEOUT_MS);

    pendingCloseGuardRequests.set(requestId, { resolve, timer, type });
    win.webContents.send('app:close-guard:request', { requestId, type });
  });
}

async function readRendererDirtyState() {
  try {
    const result = await requestRendererCloseGuard('get-dirty-state');
    return sanitizeCloseGuardDirtyState(result);
  } catch {
    return { hasDirty: true, dirtyTabIds: [] };
  }
}

async function flushRendererDirtyTabs() {
  try {
    const dirtyState = await readRendererDirtyState();
    if (!dirtyState.hasDirty) {
      return { ok: true, hasDirty: false, failedTabId: null, error: null };
    }
    const result = await requestRendererCloseGuard('flush-dirty-tabs');
    return sanitizeCloseGuardFlushResult({ ...result, hasDirty: true });
  } catch (e) {
    return { ok: false, hasDirty: true, failedTabId: null, error: e instanceof Error ? e.message : String(e) };
  }
}

/** @param {string} [reason] @returns {Promise<{ ok: boolean, hasDirty?: boolean, cancelled?: boolean, failed?: boolean }>} */
export async function confirmAndFlushBeforeExit(reason) {
  const win = getMainWindow();
  if (!win || win.isDestroyed()) return { ok: true };

  const dirtyState = await readRendererDirtyState();

  if (!dirtyState?.hasDirty) {
    return { ok: true, hasDirty: false };
  }

  const message = reason === 'switch-workdir'
    ? '当前有未保存修改，确认后会先保存所有改动，再切换工作目录。是否继续？'
    : '当前有未保存修改，确认后会先保存所有改动，再关闭应用。是否继续？';

  const response = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['确认继续', '取消'],
    defaultId: 1,
    cancelId: 1,
    title: reason === 'switch-workdir' ? '切换工作目录' : '关闭应用',
    message,
    detail: '只有所有修改成功写入磁盘后，操作才会继续。',
  });

  if (response.response !== 0) {
    return { ok: false, cancelled: true };
  }

  const flushResult = await flushRendererDirtyTabs();
  if (!flushResult.ok) {
    const errorResponse = await dialog.showMessageBox(win, {
      type: 'error',
      buttons: ['取消', '强制退出(可能丢失修改)'],
      defaultId: 0,
      cancelId: 0,
      title: '保存失败',
      message: `存在修改未能成功写入磁盘。\n\n错误信息: ${flushResult.error || '未知错误'}`,
    });
    if (errorResponse.response === 1) {
      return { ok: true, hasDirty: true };
    }
    return { ok: false, failed: true };
  }

  return { ok: true, hasDirty: true };
}

/** 注册渲染层对守卫请求的响应通道（只接受主窗口 webContents 发来的响应）。 */
export function registerCloseGuardIpc() {
  ipcMain.on('app:close-guard:response', function(event, payload) {
    const win = getMainWindow();
    if (!win || win.isDestroyed()) return;
    if (event.sender.id !== win.webContents.id) return;
    if (!payload || typeof payload !== 'object') return;
    const requestId = typeof payload.requestId === 'string' ? payload.requestId : '';
    if (!requestId) return;
    const pending = pendingCloseGuardRequests.get(requestId);
    if (!pending) return;
    if (pending.type === 'get-dirty-state') {
      resolveCloseGuardRequest(requestId, sanitizeCloseGuardDirtyState(payload.result));
      return;
    }
    resolveCloseGuardRequest(requestId, sanitizeCloseGuardFlushResult(payload.result));
  });
}
