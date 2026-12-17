/**
 * Electron 主进程入口
 *
 * 职责：
 * 1. 注册所有 IPC 通道（db:* SQLite 能力、AI/pi、日志、应用）
 * 2. 管理窗口生命周期（主窗口、日志监控窗口）
 * 3. 构建应用菜单
 *
 * 所有业务逻辑委托给独立模块：
 *   - db-service.js      — SQLite 唯一真源能力门面
 *   - log-service.js     — 日志服务
 */
import { app, BrowserWindow, ipcMain, dialog, Menu, shell, screen, protocol, net, crashReporter, safeStorage } from 'electron';
import nodePath from 'path';
import nodeFs from 'fs';
import { fileURLToPath, pathToFileURL } from 'url';
import { dbService, requireValidWorkDir, openDatabase, closeAllDatabases, getActiveDatabase } from './db-service.js';
import { createAiIndexVirtualFs } from './db/ai-index-view.js';
import { configureStorageCredentials, getStorageFacade } from './services/storage/storage-runtime.js';
import { createStorageCredentialStore } from './services/storage/storage-credential-store.js';
import { REQUIRED_STORAGE_DRIVER, resolveStorageConfig } from './services/storage/storage-config.js';
import { testCosConnection } from './services/storage/storage-connectivity.js';
import { storageKeyFromAttachmentRef } from './services/storage/storage-key.js';
// 容器媒体扩展名/大小上限的唯一真源：导入对话框过滤器必须由它派生，
// 不得在 main.js 里再硬编码一份（漏改不会报错，但用户会直接选不到新格式）。
import { CARD_ASSET_RULES } from './services/card-asset-path.js';
// HTML 卡片文档的唯一真源：模板 / runtime / CSP 都在渲染层这一份里，主进程只负责
// 按 local-file://tm-card/<docId> 把它当真实响应吐出去（见 handler 里的说明）。
//
// 【为什么 import 的是生成物】主进程是纯 JS 边界，且 electron-builder 的 files 只打包
// dist/ / dist-electron/ / electron/ —— `src/` 不进 asar。直接 import 渲染层的 .ts 会让
// 安装版一启动就抛 ERR_MODULE_NOT_FOUND（2026-12-17 实测）。因此由
// `npm run gen:htmlcard` 从真源生成 `electron/htmlcard-srcdoc.generated.js`（入库），
// 门禁 verify-critical-regressions.mts 会逐字比对生成物与真源，过期即失败。
import { buildHtmlCardSrcDoc, HTMLCARD_CSP, HTMLCARD_SANDBOX } from './htmlcard-srcdoc.generated.js';
import { readAppConfigFile, patchAppConfigFile } from './services/workspace-config-io.js';
import { dialogService } from './dialog-service.js';
import LogService from './log-service.js';
import { mainLog, mainLifecycle } from './main-log.js';
import { createAiKeyStore } from './services/ai-key-store.js';
import { createAiAgentStore } from './services/ai-agent-store.js';
import { createAiMemoryStore } from './services/ai-memory-store.js';
import { createAiFeedbackStore } from './services/ai-feedback-store.js';
import { createAiIndexService } from './services/ai-index-service.js';
import {
  abortPiRun,
  disposePiHost,
  getPiAgentStatus,
  getPiSessionStore,
  initPiHost,
  probePiAgent,
  compactPiContext,
  inspectPiContext,
  probePiContextWindow,
  steerPiRun,
  clearPiQueue,
  listPiForkPoints,
  forkPiSession,
  resolvePatchDecision,
  resolveToolResponse,
  runPiDelegate,
  startPiRun,
  testPiConnection,
} from './services/pi-agent-host.js';

// 兼容生产运行以及 dev 模式。
const APP_PATH = app.getAppPath();
const CURRENT_SCRIPT_DIR = nodePath.dirname(fileURLToPath(import.meta.url));
const DIST_ELECTRON_DIR = [
  nodePath.join(APP_PATH, 'dist-electron'),
  CURRENT_SCRIPT_DIR,
  nodePath.join(CURRENT_SCRIPT_DIR, '..', 'dist-electron'),
].find((dir) => nodeFs.existsSync(nodePath.join(dir, 'preload.js')))
  || nodePath.join(APP_PATH, 'dist-electron');
const DIST_RENDERER_DIR = [
  nodePath.join(APP_PATH, 'dist'),
  nodePath.join(process.cwd(), 'dist'),
  nodePath.join(nodePath.dirname(DIST_ELECTRON_DIR), 'dist'),
  nodePath.join(CURRENT_SCRIPT_DIR, '..', 'dist'),
].find((dir) => nodeFs.existsSync(nodePath.join(dir, 'index.html')))
  || nodePath.join(APP_PATH, 'dist');
const SETUP_WINDOW_WIDTH = 680;
const SETUP_WINDOW_HEIGHT = 420;
const WORKSPACE_MIN_WIDTH = 900;
const WORKSPACE_MIN_HEIGHT = 600;
const HOME_WINDOW_WIDTH = 1400;
const HOME_WINDOW_HEIGHT = 900;
const WINDOW_BACKGROUND_COLOR = '#ffffff';
const IS_DEV = !!process.env.VITE_DEV_SERVER_URL;
const CLOSE_GUARD_REQUEST_TIMEOUT_MS = 5000;
let closeGuardRequestSeq = 0;
const pendingCloseGuardRequests = new Map();

// ----- 日志服务：app 启动即初始化（D1 兜底目录，进入工作目录后切换） -----
// TOPOMIND_LOG_FALLBACK=0 可一键回到「只在 enterWorkDir 初始化」的旧行为。
if (process.env.TOPOMIND_LOG_FALLBACK !== '0') {
  try {
    var fallbackLogDir = nodePath.join(app.getPath('userData'), 'logs');
    var crashDumpDir = nodePath.join(fallbackLogDir, 'crashes');
    var appVersion = null;
    try { appVersion = app.getVersion(); } catch { /* 版本不可读不影响日志 */ }
    try {
      // P3：crashReporter 必须在 app ready 之前 start，setPath 要在 start 之前；
      // uploadToServer:false 保证 minidump 只留本地，绝不远程上报（v3 §1 非目标）。
      nodeFs.mkdirSync(crashDumpDir, { recursive: true });
      app.setPath('crashDumps', crashDumpDir);
      crashReporter.start({
        productName: 'TopoMind',
        companyName: 'TopoMind',
        uploadToServer: false,
        compress: true,
      });
    } catch { /* minidump 不可用时 dumpRef 降级为 available:false，不阻断启动 */ }
    LogService.init({
      logDir: fallbackLogDir,
      level: IS_DEV ? 'DEBUG' : 'INFO',
      crashDumpDir: crashDumpDir,
      appVersion: appVersion,
    });
  } catch {
    // app.getPath 在极早期失败时退回进程工作目录，不让日志拖垮启动。
    LogService.init({ logDir: nodePath.join(process.cwd(), 'logs'), level: IS_DEV ? 'DEBUG' : 'INFO' });
  }
}

// ----- 主进程全局异常接管：记录后仍按原有退出策略处理，避免静默吞掉 ----- 
process.on('uncaughtException', (error) => {
  // P3：error 类已走同步落盘，这条崩溃日志在 throw 之前必定可读。
  try { mainLog.error('app', '主进程未捕获异常', {}, error, 'app.crash'); } catch { /* 日志不可用时仍要崩溃 */ }
  // 标记异常退出；下次启动据此生成 app.crash_recovered 恢复报告。
  try { LogService.markSessionCrashed(error?.message ?? 'uncaughtException'); } catch { /* 状态写入失败不阻断崩溃路径 */ }
  throw error;
});
process.on('unhandledRejection', (reason) => {
  mainLog.error('app', '主进程未处理的 Promise 拒绝', {}, reason, 'app.error');
});

function sanitizeOpenFileDialogOptions(options) {
  var input = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  var allowedProperties = new Set(['openFile', 'multiSelections']);
  var properties = Array.isArray(input.properties)
    ? input.properties.filter(function(item) { return allowedProperties.has(item); })
    : ['openFile'];
  if (properties.length === 0) properties = ['openFile'];
  var filters = Array.isArray(input.filters) ? input.filters.slice(0, 12).map(function(filter) {
    var safeFilter = filter && typeof filter === 'object' && !Array.isArray(filter) ? filter : {};
    var extensions = Array.isArray(safeFilter.extensions)
      ? safeFilter.extensions.map(function(ext) { return String(ext || '').replace(/[^a-z0-9*]/gi, '').slice(0, 16); }).filter(Boolean).slice(0, 20)
      : ['*'];
    if (extensions.length === 0) extensions = ['*'];
    return {
      name: typeof safeFilter.name === 'string' ? safeFilter.name.slice(0, 40) : 'Files',
      extensions,
    };
  }) : undefined;
  return {
    title: typeof input.title === 'string' ? input.title.slice(0, 80) : undefined,
    properties,
    filters,
  };
}

function sanitizeExternalUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  var target = rawUrl.trim();
  // eslint-disable-next-line no-control-regex -- 安全校验：有意拒绝含控制字符的外部 URL
  if (!target || target.length > 2048 || /[\x00-\x1F\x7F]/.test(target)) return null;
  try {
    var parsed = new URL(target);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

async function openExternalSafely(target) {
  try {
    await shell.openExternal(target);
    return true;
  } catch (e) {
    console.error('[openExternal]', e && e.message ? e.message : e);
    return false;
  }
}

function parseLocalFileUrl(urlString) {
  const url = new URL(urlString);
  let pathname = url.pathname || '';
  // Fully decode to handle any potential double-encoding by the browser
  while (pathname.includes('%')) {
    try {
      const decoded = decodeURIComponent(pathname);
      if (decoded === pathname) break;
      pathname = decoded;
    } catch {
      break;
    }
  }
  let host = url.host || '';
  while (host.includes('%')) {
    try {
      const decoded = decodeURIComponent(host);
      if (decoded === host) break;
      host = decoded;
    } catch {
      break;
    }
  }
  if (/^[A-Za-z]$/.test(host) && pathname.startsWith('/')) {
    return nodePath.normalize(host + ':' + pathname);
  }
  return nodePath.normalize(pathname.replace(/^\/([A-Za-z]:)/, '$1'));
}

function isPathWithinDir(parentDir, targetPath) {
  const relativePath = nodePath.relative(nodePath.resolve(parentDir), nodePath.resolve(targetPath));
  return relativePath === '' || (!relativePath.startsWith('..' + nodePath.sep) && relativePath !== '..' && !nodePath.isAbsolute(relativePath));
}

function normalizedPathForCompare(absPath) {
  var resolved = nodePath.resolve(absPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function requireActiveWorkDir(rootDir) {
  var requested = requireValidWorkDir(rootDir);
  var active = LogService.getCurrentWorkDir();
  if (!active) throw new Error('尚未进入工作目录');
  // 当前会话目录在 app:enterWorkDir / currentAiWorkDir 时已做过完整校验，且它不是
  // 渲染层传入的用户输入；这里只需规范化后比对路径，不再重复一次全库 integrity_check。
  // 配合 connection.js 的探测缓存，单次启动每个 db:* 通道不再反复整库扫描。
  var activeRoot = nodePath.resolve(active);
  if (normalizedPathForCompare(requested) !== normalizedPathForCompare(activeRoot)) {
    throw new Error('工作目录与当前会话不一致');
  }
  return activeRoot;
}

/**
 * AI 配置与密钥都按「当前会话的工作目录」隔离。渲染层不传目录参数，
 * 因此不存在跨工作区读写或会话切换后残留配置的窗口。
 */
function currentAiWorkDir() {
  var active = LogService.getCurrentWorkDir();
  if (!active) throw new Error('尚未进入工作目录');
  return requireValidWorkDir(active);
}

function isAllowedLocalFilePath(workDir, targetPath) {
  const resolvedWorkDir = nodePath.resolve(workDir);
  const resolvedTargetPath = nodePath.resolve(targetPath);
  if (!isPathWithinDir(resolvedWorkDir, resolvedTargetPath)) return false;
  const realWorkDir = nodeFs.realpathSync(resolvedWorkDir);
  if (!nodeFs.existsSync(resolvedTargetPath)) return false;
  const targetStat = nodeFs.lstatSync(resolvedTargetPath);
  if (targetStat.isSymbolicLink() || !targetStat.isFile()) return false;
  const realTargetPath = nodeFs.realpathSync(resolvedTargetPath);
  if (!isPathWithinDir(realWorkDir, realTargetPath)) return false;
  const relativePath = nodePath.relative(realWorkDir, realTargetPath);
  const parts = relativePath.split(nodePath.sep).filter(Boolean);
  const attachIndex = parts.indexOf('_attach');
  if (attachIndex >= 0 && attachIndex < parts.length - 1) return true;
  // 导入型文档载荷：<card>/_docs/_files/<file>。与 assets 同级、同样只放行
  // 直接子目录中的单个文件；tree.json / 引用 JSON / 文档正文都不在暴露面内。
  if (isImportedPayloadParts(parts)) return true;
  // 容器媒体资源（CardSpec 组件、图片容器）：<card>/_docs/assets/<file>。
  // 只放行 _docs 的直接 assets 子目录里的单个文件，绝不通读 tree.json / 文档正文，
  // 也不允许 assets/ 下的子目录，保持 local-file 协议的最小暴露面。
  const docsIndex = parts.indexOf('_docs');
  return docsIndex >= 0
    && parts[docsIndex + 1] === 'assets'
    && docsIndex + 2 === parts.length - 1;
}

/** 工作目录相对路径段是否命中 `<card>/_docs/_files/<file>`。 */
function isImportedPayloadParts(parts) {
  const docsIndex = parts.indexOf('_docs');
  return docsIndex >= 0
    && parts[docsIndex + 1] === '_files'
    && docsIndex + 2 === parts.length - 1;
}

/** 载荷文件的 Content-Type；HTML 故意不带 charset，让文档自己的 <meta charset> 生效。 */
function importedPayloadMimeType(filePath) {
  const ext = nodePath.extname(filePath).toLowerCase();
  if (ext === '.html' || ext === '.htm') return 'text/html';
  const map = {
    '.pdf': 'application/pdf',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.css': 'text/css',
    '.js': 'text/javascript',
    '.json': 'application/json',
  };
  return map[ext] || 'application/octet-stream';
}

function isTrustedAppUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const devOrigin = process.env.VITE_DEV_SERVER_URL ? new URL(process.env.VITE_DEV_SERVER_URL).origin : '';
    if (IS_DEV && devOrigin && parsed.origin === devOrigin) return true;
    return parsed.protocol === 'file:' && isPathWithinDir(DIST_RENDERER_DIR, fileURLToPath(rawUrl));
  } catch {
    return false;
  }
}

function sanitizeCloseGuardDirtyState(result) {
  const dirtyTabIds = Array.isArray(result && result.dirtyTabIds)
    ? result.dirtyTabIds.filter(function(tabId) { return typeof tabId === 'string'; })
    : [];
  return {
    hasDirty: !!(result && result.hasDirty),
    dirtyTabIds,
  };
}

function sanitizeCloseGuardFlushResult(result) {
  return {
    ok: !!(result && result.ok),
    hasDirty: result && typeof result.hasDirty === 'boolean' ? result.hasDirty : true,
    failedTabId: result && typeof result.failedTabId === 'string' ? result.failedTabId : null,
    error: result && typeof result.error === 'string' ? result.error : null,
  };
}

function resolveCloseGuardRequest(requestId, payload) {
  const pending = pendingCloseGuardRequests.get(requestId);
  if (!pending) return;
  if (pending.timer) clearTimeout(pending.timer);
  pendingCloseGuardRequests.delete(requestId);
  pending.resolve(payload);
}

function requestRendererCloseGuard(type) {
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

// ============================================================
// IPC HANDLERS
// ============================================================

/**
 * 注册渲染进程与主进程之间的所有 IPC 通道。
 */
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
    return { ok: false, hasDirty: true, failedTabId: null, error: e && e.message ? e.message : String(e) };
  }
}

async function confirmAndFlushBeforeExit(reason) {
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

function registerIPC() {
  ipcMain.on('app:close-guard:response', function(event, payload) {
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

  // ----- File system handlers -----
  ipcMain.handle('db:listKBs', function(e, rootDir) { return dbService.listKBs(requireActiveWorkDir(rootDir)); });
  ipcMain.handle('db:listTrashKBs', function(e, rootDir) { return dbService.listTrashKBs(requireActiveWorkDir(rootDir)); });
  ipcMain.handle('db:restoreTrashKB', function(e, rootDir, trashName) { return dbService.restoreTrashKB(requireActiveWorkDir(rootDir), trashName); });
  ipcMain.handle('db:clearTrashKBs', function(e, rootDir) { return dbService.clearTrashKBs(requireActiveWorkDir(rootDir)); });
  ipcMain.handle('db:readCardChildren', function(e, rootDir, p) { return dbService.readCardChildren(requireActiveWorkDir(rootDir), p); });
  ipcMain.handle('db:createKbsDir', function(e, rootDir, p) { return dbService.createKbsDir(requireActiveWorkDir(rootDir), p); });
  ipcMain.handle('db:deleteKbsDir', function(e, rootDir, p, options) { dbService.deleteKbsDir(requireActiveWorkDir(rootDir), p, options); });
  ipcMain.handle('db:renameKB', function(e, rootDir, p, n) { return dbService.renameKB(requireActiveWorkDir(rootDir), p, n); });
  ipcMain.handle('db:readGraphMeta', function(e, rootDir, p) { return dbService.readGraphMeta(requireActiveWorkDir(rootDir), p); });
  ipcMain.handle('db:readRoomNodeSummaries', function(e, rootDir, roomPaths) {
    return dbService.readRoomNodeSummaries(requireActiveWorkDir(rootDir), roomPaths);
  });
  ipcMain.handle('db:writeGraphMeta', function(e, rootDir, p, m) { dbService.writeGraphMeta(requireActiveWorkDir(rootDir), p, m); });
  ipcMain.handle('db:backupRoomGraph', function(e, rootDir, p) { return dbService.backupRoomGraph(requireActiveWorkDir(rootDir), p); });
  ipcMain.handle('db:listTopoDocuments', function(e, rootDir, cardPath) {
    return dbService.listTopoDocuments(requireActiveWorkDir(rootDir), cardPath);
  });
  ipcMain.handle('db:createTopoDocument', function(e, rootDir, cardPath, input) {
    return dbService.createTopoDocument(requireActiveWorkDir(rootDir), cardPath, input);
  });
  // 本地文档导入：主进程自己弹文件选择框并复制字节，渲染层只拿新清单项，
  // 正文与源文件绝对路径都不经过 IPC。取消选择返回空数组。
  ipcMain.handle('db:importLocalDocuments', function(e, rootDir, cardPath, input) {
    return dbService.importLocalDocuments(requireActiveWorkDir(rootDir), cardPath, input);
  });
  // Markdown → 智能文档导入：主进程只弹框选文件并返回 UTF-8 正文，不落盘；
  // 渲染层做格式校验 / 转换后自行创建 smart 文档并写 blocks（与 HTML 只读导入不同）。
  ipcMain.handle('db:readLocalMarkdownFiles', function(e, rootDir, cardPath, input) {
    return dbService.readLocalMarkdownFiles(requireActiveWorkDir(rootDir), cardPath, input);
  });
  // 只读阅读器取 local-file:// URL 与少量元数据（不含正文）。
  ipcMain.handle('db:readImportedDocument', function(e, rootDir, cardPath, documentId) {
    return dbService.readImportedDocument(requireActiveWorkDir(rootDir), cardPath, documentId);
  });
  ipcMain.handle('db:moveTopoDocument', function(e, rootDir, cardPath, documentId, newParentId, newSortOrder) {
    return dbService.moveTopoDocument(requireActiveWorkDir(rootDir), cardPath, documentId, newParentId, newSortOrder);
  });
  ipcMain.handle('db:moveTopoDocumentToCard', function(e, rootDir, sourceCardPath, documentId, targetCardPath) {
    return dbService.moveTopoDocumentToCard(requireActiveWorkDir(rootDir), sourceCardPath, documentId, targetCardPath);
  });
  ipcMain.handle('db:moveTopoNodesToRoom', function(e, rootDir, sourceRoomPath, nodeIds, targetRoomPath, options) {
    return dbService.moveTopoNodesToRoom(requireActiveWorkDir(rootDir), sourceRoomPath, nodeIds, targetRoomPath, options);
  });
  ipcMain.handle('db:listRoomNodeTargets', function(e, rootDir) {
    return dbService.listRoomNodeTargets(requireActiveWorkDir(rootDir));
  });
  ipcMain.handle('db:readTopoDocument', function(e, rootDir, cardPath, documentId) {
    return dbService.readTopoDocument(requireActiveWorkDir(rootDir), cardPath, documentId);
  });
  ipcMain.handle('db:writeTopoDocument', function(e, rootDir, cardPath, documentId, content) {
    return dbService.writeTopoDocument(requireActiveWorkDir(rootDir), cardPath, documentId, content);
  });
  ipcMain.handle('db:renameTopoDocument', function(e, rootDir, cardPath, documentId, title) {
    return dbService.renameTopoDocument(requireActiveWorkDir(rootDir), cardPath, documentId, title);
  });
  ipcMain.handle('db:updateTopoDocumentMeta', function(e, rootDir, cardPath, documentId, patch) {
    return dbService.updateTopoDocumentMeta(requireActiveWorkDir(rootDir), cardPath, documentId, patch);
  });
  ipcMain.handle('db:deleteTopoDocument', function(e, rootDir, cardPath, documentId) {
    return dbService.deleteTopoDocument(requireActiveWorkDir(rootDir), cardPath, documentId);
  });
  ipcMain.handle('db:listTrashTopoDocuments', function(e, rootDir, cardPath) {
    return dbService.listTrashTopoDocuments(requireActiveWorkDir(rootDir), cardPath);
  });
  ipcMain.handle('db:restoreTrashTopoDocument', function(e, rootDir, cardPath, trashName) {
    return dbService.restoreTrashTopoDocument(requireActiveWorkDir(rootDir), cardPath, trashName);
  });
  // CardSpec 容器媒体资源：路径在主进程校验（拒绝 .. / 绝对路径 / 符号链接逃逸），
  // 渲染层只拿 file:// URL，永不直接接触绝对路径。
  ipcMain.handle('db:resolveCardAssetUrl', async function(e, rootDir, cardPath, relPath) {
    // 容器媒体的 COS key 由 SQLite 侧的 assetScope + path-v1 规则生成。
    return dbService.resolveCardAssetUrl(requireActiveWorkDir(rootDir), cardPath, relPath);
  });
  ipcMain.handle('db:importCardAsset', async function(e, rootDir, cardPath) {
    var workDir = requireActiveWorkDir(rootDir);
    var result = await dialog.showOpenDialog({
      title: '选择媒体文件',
      properties: ['openFile'],
      filters: [
        { name: '图片', extensions: [...CARD_ASSET_RULES.image.exts] },
        { name: '音频', extensions: [...CARD_ASSET_RULES.audio.exts] },
        { name: '视频', extensions: [...CARD_ASSET_RULES.video.exts] },
      ],
    });
    if (result.canceled || !result.filePaths || result.filePaths.length === 0) return null;
    return dbService.importCardAsset(workDir, cardPath, result.filePaths[0]);
  });
  // 图片容器：只弹图片过滤器，主进程 importImageAsset 再校验一次扩展名，
  // 避免把音频/视频复制进节点 _docs/assets/。取消返回 null，容器保留空态。
  ipcMain.handle('db:importImageAsset', async function(e, rootDir, cardPath) {
    var workDir = requireActiveWorkDir(rootDir);
    var result = await dialog.showOpenDialog({
      title: '选择图片',
      properties: ['openFile'],
      filters: [
        { name: '图片', extensions: [...CARD_ASSET_RULES.image.exts] },
      ],
    });
    if (result.canceled || !result.filePaths || result.filePaths.length === 0) return null;
    return dbService.importImageAsset(workDir, cardPath, result.filePaths[0]);
  });
  ipcMain.handle('db:clearTrashTopoDocuments', function(e, rootDir, cardPath) {
    return dbService.clearTrashTopoDocuments(requireActiveWorkDir(rootDir), cardPath);
  });
  ipcMain.handle('db:repairTopoDocuments', function(e, rootDir, cardPath) {
    return dbService.repairTopoDocuments(requireActiveWorkDir(rootDir), cardPath);
  });
  ipcMain.handle('db:exportTopoDocument', function(e, rootDir, cardPath, documentId) {
    return dbService.exportTopoDocument(requireActiveWorkDir(rootDir), cardPath, documentId);
  });
  ipcMain.handle('db:openTopoDocumentFolder', function(e, rootDir, cardPath, documentId) {
    return dbService.openTopoDocumentFolder(requireActiveWorkDir(rootDir), cardPath, documentId);
  });
  ipcMain.handle('db:listDocumentCandidates', function(e, rootDir) {
    return dbService.listDocumentCandidates(requireActiveWorkDir(rootDir));
  });
  ipcMain.handle('db:listUnifiedTreeLevel', function(e, rootDir, parentKey) {
    return dbService.listUnifiedTreeLevel(requireActiveWorkDir(rootDir), parentKey);
  });
  ipcMain.handle('db:searchUnifiedDocuments', function(e, rootDir, query, options) {
    return dbService.searchUnifiedDocuments(requireActiveWorkDir(rootDir), query, options);
  });
  ipcMain.handle('db:resolveUnifiedDocumentPath', function(e, rootDir, docId) {
    return dbService.resolveUnifiedDocumentPath(requireActiveWorkDir(rootDir), docId);
  });
  ipcMain.handle('db:resolveDocumentById', function(e, rootDir, docId, cardRef) {
    return dbService.resolveDocumentById(requireActiveWorkDir(rootDir), docId, cardRef);
  });
  ipcMain.handle('db:listDocumentBacklinks', function(e, rootDir, docId) {
    return dbService.listDocumentBacklinks(requireActiveWorkDir(rootDir), docId);
  });
  ipcMain.handle('db:listDocumentRelations', function(e, rootDir, docId, force) {
    return dbService.listDocumentRelations(requireActiveWorkDir(rootDir), docId, force);
  });
  ipcMain.handle('db:updateNodeLinkedDocuments', function(e, rootDir, nodePath, links) {
    return dbService.updateNodeLinkedDocuments(requireActiveWorkDir(rootDir), nodePath, links);
  });
  ipcMain.handle('db:listAttachments', function(e, rootDir, cardPath) {
    return dbService.listAttachments(requireActiveWorkDir(rootDir), cardPath);
  });
  ipcMain.handle('db:importAttachment', function(e, rootDir, cardPath, sourceFilePath, targetFileName) {
    return dbService.importAttachment(requireActiveWorkDir(rootDir), cardPath, sourceFilePath, targetFileName);
  });
  ipcMain.handle('db:deleteAttachment', function(e, rootDir, cardPath, attachmentName) {
    return dbService.deleteAttachment(requireActiveWorkDir(rootDir), cardPath, attachmentName);
  });
  ipcMain.handle('db:listTrashAttachments', function(e, rootDir, cardPath) {
    return dbService.listTrashAttachments(requireActiveWorkDir(rootDir), cardPath);
  });
  ipcMain.handle('db:restoreTrashAttachment', function(e, rootDir, cardPath, trashName) {
    return dbService.restoreTrashAttachment(requireActiveWorkDir(rootDir), cardPath, trashName);
  });
  ipcMain.handle('db:clearTrashAttachments', function(e, rootDir, cardPath) {
    return dbService.clearTrashAttachments(requireActiveWorkDir(rootDir), cardPath);
  });
  ipcMain.handle('db:getAttachmentAbsoluteUrl', async function(e, rootDir, cardPath, attachmentRef, canonical) {
    try {
      const workDir = requireActiveWorkDir(rootDir);
      // canonical=true 只取不含签名的对象规范地址，供 UI 纯展示；不暴露 q-ak 等密钥标识。
      if (canonical) {
        const storage = await getStorageFacade(workDir);
        const key = storageKeyFromAttachmentRef(cardPath, attachmentRef);
        try {
          return await storage.callExtension('objectUrl', 'getCanonicalUrl', key);
        } catch {
          return null;
        }
      }
      return await dbService.getAttachmentAbsoluteUrl(workDir, cardPath, attachmentRef, canonical);
    } catch {
      return null;
    }
  });
  ipcMain.handle('db:showAttachmentInFolder', async function(e, rootDir, cardPath, attachmentRef) {
    return dbService.showAttachmentInFolder(requireActiveWorkDir(rootDir), cardPath, attachmentRef);
  });
  ipcMain.handle('db:openAttachment', async function(e, rootDir, cardPath, attachmentRef) {
    return dbService.openAttachment(requireActiveWorkDir(rootDir), cardPath, attachmentRef);
  });
  ipcMain.handle('db:writeAttachmentBase64', function(e, rootDir, cardPath, fileName, mimeType, base64) {
    return dbService.writeAttachmentBase64(requireActiveWorkDir(rootDir), cardPath, fileName, mimeType, base64);
  });
  ipcMain.handle('db:downloadAttachment', function(e, rootDir, cardPath, url, targetFileName) {
    return dbService.downloadAttachment(requireActiveWorkDir(rootDir), cardPath, url, targetFileName);
  });
  ipcMain.handle('db:readAttachmentDataUrl', function(e, rootDir, cardPath, attachmentRef) {
    return dbService.readAttachmentDataUrl(requireActiveWorkDir(rootDir), cardPath, attachmentRef);
  });
  ipcMain.handle('db:readAppConfig', function(e, rootDir) {
    return dbService.readAppConfig(requireActiveWorkDir(rootDir));
  });
  ipcMain.handle('db:writeAppConfig', function(e, rootDir, content) {
    return dbService.writeAppConfig(requireActiveWorkDir(rootDir), content);
  });
  // 渲染层写自己负责的字段时走合并写入，避免整文件覆盖抹掉主进程独占的 storage 段。
  ipcMain.handle('db:patchAppConfig', function(e, rootDir, patch) {
    return dbService.patchAppConfig(requireActiveWorkDir(rootDir), patch);
  });
  ipcMain.handle('db:readLearningStatsData', function(e, rootDir, dateStr) {
    return dbService.readLearningStatsData(requireActiveWorkDir(rootDir), dateStr);
  });
  ipcMain.handle('db:readAllLearningStatsData', function(e, rootDir) {
    return dbService.readAllLearningStatsData(requireActiveWorkDir(rootDir));
  });
  ipcMain.handle('db:readLearningStatsSummary', function(e, rootDir, days) {
    return dbService.readLearningStatsSummary(requireActiveWorkDir(rootDir), days);
  });
  ipcMain.handle('db:writeLearningStatsData', function(e, rootDir, dateStr, content) {
    return dbService.writeLearningStatsData(requireActiveWorkDir(rootDir), dateStr, content);
  });
  ipcMain.handle('db:isValidWorkDir', function(e, dirPath) {
    var result = dbService.isValidWorkDir(dirPath);
    if (result.valid) {
      mainLog.info('workspace', '工作目录校验成功', { dirPath, valid: true }, 'workspace.select');
    } else {
      mainLog.error('workspace', '工作目录校验失败', { dirPath, valid: false }, result.error, 'workspace.open_failed');
    }
    return result;
  });
  ipcMain.handle('db:selectDirectory', function() {
    var result = dialogService.selectDirectory();
    mainLog.info('workspace', '文件对话框已关闭', {
      valid: result.valid, path: result.nodePath || null, error: result.error || null,
    }, 'workspace.select');
    return result;
  });
  ipcMain.handle('db:createWorkDir', function(e, dirPath) {
    var result = dbService.createWorkDir(dirPath);
    if (result.valid) {
      mainLog.info('workspace', '工作目录创建成功', { dirPath, valid: true });
    } else {
      mainLog.error('workspace', '工作目录创建失败', { dirPath, valid: false }, result.error, 'workspace.create_failed');
    }
    return result;
  });
  ipcMain.handle('db:listAllTrashItems', function(e, rootDir) { return dbService.listAllTrashItems(requireActiveWorkDir(rootDir)); });
  ipcMain.handle('db:restoreGlobalTrashItem', function(e, rootDir, category, trashName) { return dbService.restoreGlobalTrashItem(requireActiveWorkDir(rootDir), category, trashName); });
  ipcMain.handle('db:clearAllTrashItems', function(e, rootDir) { return dbService.clearAllTrashItems(requireActiveWorkDir(rootDir)); });

  // ----- App handlers -----
  ipcMain.handle('app:navigateHome', function() {
    if (win && !win.isDestroyed()) {
      applyWorkspaceWindowConstraints();

      // 如果有工作目录，尝试读取其保存的状态
      let state = null;
      try {
        const currentWorkDir = LogService.getCurrentWorkDir();
        if (currentWorkDir) {
          state = dbService.readWindowState(currentWorkDir);
        }
      } catch (err) {
        console.error('[window-state] Failed to read window state in navigateHome:', err);
      }

      if (state && typeof state.width === 'number' && typeof state.height === 'number') {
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
          win.setContentSize(state.width, state.height);
          win.center();
        }

        if (state.isMaximized) {
          win.maximize();
        }
      } else {
        win.setContentSize(HOME_WINDOW_WIDTH, HOME_WINDOW_HEIGHT);
        win.center();
      }

      buildMenu(false);
    }
  });
  ipcMain.handle('app:enterWorkDir', function(e, workDir) {
    var normalizedWorkDir;
    try {
      normalizedWorkDir = requireValidWorkDir(workDir);
    } catch (err) {
      mainLog.error('workspace', '进入工作目录失败', { workDir, ok: false }, err, 'workspace.open_failed');
      return { ok: false, error: err && err.message ? err.message : '工作目录无效' };
    }
    // 工作区切换即 SQLite 连接切换：先关旧库（checkpoint），再打开新库。
    closeAllDatabases();
    openDatabase(normalizedWorkDir);
    var ok = LogService.enterWorkDir(normalizedWorkDir);
    // D5：minidump 尽量跟随当前工作目录。Electron 在 crashReporter.start 之后
    // 切换 crashDumps 不保证对所有后续 dump 生效，故诊断包会汇总两个目录。
    try {
      var workCrashDumps = nodePath.join(normalizedWorkDir, 'logs', 'crashes');
      nodeFs.mkdirSync(workCrashDumps, { recursive: true });
      app.setPath('crashDumps', workCrashDumps);
    } catch { /* 目标不可写时保留启动兜底目录 */ }
    if (win && !win.isDestroyed()) {
      applyWorkspaceWindowConstraints();

      // 尝试读取已保存的窗口状态
      let state = null;
      try {
        state = dbService.readWindowState(normalizedWorkDir);
      } catch (err) {
        console.error('[window-state] Failed to read window state:', err);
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
    // enterWorkDir 内部已写 workspace.enter，这里不再重复记录。
    return { ok };
  });
  ipcMain.handle('app:switchWorkDir', async function() {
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
  ipcMain.handle('app:window:minimize', function() {
    if (win && !win.isDestroyed()) win.minimize();
    return getWindowControlsState();
  });
  ipcMain.handle('app:window:toggleMaximize', function() {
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
    if (win && !win.isDestroyed()) {
      win.webContents.toggleDevTools();
    }
  });
  ipcMain.handle('app:window:close', async function() {
    await requestSafeQuit('quit-app');
    return getWindowControlsState();
  });

  // ----- Log handlers -----（参数与日期校验统一在 log-service.js 内）
  ipcMain.handle('log:write', function(e, entry) { return LogService.write(entry); });
  ipcMain.handle('log:getBuffer', function() { return LogService.getBuffer(); });
  ipcMain.handle('log:query', function(e, opts) { return LogService.query(opts || {}); });
  ipcMain.handle('log:setLevel', function(e, level) { return LogService.setLevel(level); });
  ipcMain.handle('log:getLevel', function() { return LogService.getLevel(); });
  ipcMain.handle('log:clearBuffer', function() { return LogService.clearBuffer(); });
  ipcMain.handle('log:getAvailableDates', function() { return LogService.getAvailableDates(); });
  ipcMain.handle('log:getLogDir', function() { return LogService.getLogDir(); });
  ipcMain.handle('log:export', function(e, date) { return LogService.exportJsonl(date); });
  // P3：一键诊断包（主进程已完成二次脱敏与双目录汇总，返回 JSON 字符串）。
  ipcMain.handle('log:exportBundle', function() { return LogService.exportDiagnosticBundle(); });

  // ----- 可插拔存储 handlers -----
  // 明文密钥只在主进程出现：safeStorage 本机加密 / 口令加密的随工作区凭证包，
  // `_config.json` 只保存可同步的非敏感配置，明文凭证绝不写入、绝不回渲染层。
  const storageCipher = {
    encryptString(text) {
      if (!safeStorage.isEncryptionAvailable()) {
        throw new Error('当前系统不支持安全存储，无法保存存储密钥');
      }
      return safeStorage.encryptString(String(text)).toString('base64');
    },
    decryptString(value) {
      if (typeof value !== 'string' || !value) return null;
      try { return safeStorage.decryptString(Buffer.from(value, 'base64')); } catch { return null; }
    },
  };
  const storageCredentialStore = createStorageCredentialStore({
    getWorkDir: currentAiWorkDir,
    getUserDataDir: () => app.getPath('userData'),
    cipher: storageCipher,
  });
  configureStorageCredentials(() => ({
    credentials: storageCredentialStore.resolveCredentials(),
    fingerprint: storageCredentialStore.status().fingerprint,
  }));

  /** 首页也能打开设置页：没有工作目录时只读地展示默认状态，写入一律拒绝。 */
  function storageWorkDir() {
    try { return currentAiWorkDir(); } catch { return null; }
  }

  // storage / windowState 是主进程独占段，真源是 _config.json，绝不经过 app_config 表。
  function readStorageSection() {
    const workDir = storageWorkDir();
    if (!workDir) return {};
    const section = readAppConfigFile(workDir).storage;
    return section && typeof section === 'object' && !Array.isArray(section) ? section : {};
  }

  function writeStorageSection(section) {
    const workDir = storageWorkDir();
    if (!workDir) throw new Error('请先进入工作目录');
    // 按字段合并写入：只覆盖 storage 段，windowState 与未知扩展原样保留。
    patchAppConfigFile(workDir, { storage: section });
  }

  function envReference(value) {
    return /^(?:\$\{ENV:[A-Za-z_][A-Za-z0-9_]*\}|env:[A-Za-z_][A-Za-z0-9_]*)$/
      .test(String(value || '').trim());
  }

  function publicStorageConfig() {
    const section = readStorageSection();
    const common = section.common && typeof section.common === 'object' ? section.common : {};
    const privateConfig = section.private && typeof section.private === 'object' ? section.private : {};
    const cos = privateConfig.cos && typeof privateConfig.cos === 'object' ? privateConfig.cos : {};
    const credentials = storageCredentialStore.status();
    // 生产策略强制云驱动，老配置里的 driver=local 只在界面上按未就绪处理。
    const driver = REQUIRED_STORAGE_DRIVER;
    const envCredentials = envReference(cos.secretId) && envReference(cos.secretKey);
    return {
      driver,
      bucket: String(cos.bucket || '').trim(),
      region: String(cos.region || '').trim(),
      keyPrefix: String(common.keyPrefix || '').trim(),
      cacheEnabled: common.cache?.enabled !== false,
      stsUrl: String(cos.stsUrl || '').trim(),
      credentials,
      // 环境变量引用是兼容老配置的兜底，不回显值。
      ready: credentials.hasCredentials || envCredentials || Boolean(cos.stsUrl),
      activeDriver: driver,
    };
  }

  /**
   * 存储配置 / 凭证变更后通知渲染层作废图片缓存（方案 B）。
   * 只在成功落盘 / 变更凭证后发：失败分支会提前 throw，不会广播，界面不抖动。
   * 主进程侧 facade 本来就按配置指纹热切换，这里补的是渲染层缓存的失效信号。
   */
  function broadcastStorageConfigChanged() {
    const workDir = storageWorkDir();
    if (!win || win.isDestroyed() || !workDir) return;
    win.webContents.send('storage:config-changed', { workDir, epoch: Date.now() });
  }

  function text(value, max = 300) {
    return String(value ?? '').trim().slice(0, max);
  }

  ipcMain.handle('storage:config:get', function() { return publicStorageConfig(); });

  ipcMain.handle('storage:config:save', function(e, patch) {
    if (!storageWorkDir()) throw new Error('请先进入工作目录');
    const input = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
    const section = { ...readStorageSection() };
    const common = { ...(section.common && typeof section.common === 'object' ? section.common : {}) };
    const privateConfig = { ...(section.private && typeof section.private === 'object' ? section.private : {}) };
    const cos = { ...(privateConfig.cos && typeof privateConfig.cos === 'object' ? privateConfig.cos : {}) };
    // 无论历史配置里残留了什么，都从这里清掉明文凭证。
    delete cos.secretId;
    delete cos.secretKey;
    delete cos.token;
    for (const field of ['bucket', 'region', 'stsUrl', 'domain', 'protocol']) {
      if (field in input) {
        const value = text(input[field]);
        if (value) cos[field] = value;
        else delete cos[field];
      }
    }
    if ('keyPrefix' in input) common.keyPrefix = text(input.keyPrefix, 120);
    if ('cacheEnabled' in input) {
      const cache = { ...(common.cache && typeof common.cache === 'object' ? common.cache : {}) };
      cache.enabled = input.cacheEnabled !== false;
      common.cache = cache;
    }
    const driver = REQUIRED_STORAGE_DRIVER;

    // 有提交新密钥就写凭证库；只改保存位置时把已有凭证重新加密迁移过去。
    let status = storageCredentialStore.status();
    const requestedMode = input.credentialMode === 'portable' ? 'portable' : 'device';
    const submitted = Boolean(text(input.secretId) || text(input.secretKey));
    const existing = status.hasCredentials ? storageCredentialStore.resolveCredentials() : null;
    if (submitted || (existing && requestedMode !== status.mode)) {
      status = storageCredentialStore.saveCredentials({
        mode: requestedMode,
        ...(submitted ? { secretId: text(input.secretId), secretKey: text(input.secretKey) } : existing),
        passphrase: text(input.passphrase, 200),
      });
    }
    // 硬门槛：没有可用密钥就不允许把驱动切到 COS，配置也不落盘。
    const envCredentials = envReference(cos.secretId) && envReference(cos.secretKey);
    if (driver === 'cos' && !(status.hasCredentials || envCredentials || cos.stsUrl)) {
      throw new Error('必须配置 COS 密钥才能启用 COS 存储');
    }
    section.driver = driver;
    section.common = common;
    // 历史配置里可能残留 legacy 旁路段，保存时一并清掉。
    delete section.legacy;
    privateConfig.cos = cos;
    section.private = privateConfig;
    // 落盘前用同一套归一化 + 凭证注入做一次完整校验，避免写出装不上的配置。
    const injected = status.hasCredentials
      ? { ...section, private: { ...privateConfig, cos: { ...cos, ...storageCredentialStore.resolveCredentials() } } }
      : section;
    resolveStorageConfig(injected, { env: process.env, requiredDriver: REQUIRED_STORAGE_DRIVER });
    writeStorageSection(section);
    mainLog.info('app', '附件存储配置已保存', { driver, credentialMode: status.mode }, 'storage.config_save');
    broadcastStorageConfigChanged();
    return publicStorageConfig();
  });

  ipcMain.handle('storage:credentials:unlock', function(e, passphrase) {
    const status = storageCredentialStore.unlock(passphrase);
    mainLog.info('app', '存储凭证包已解锁', { mode: status.mode }, 'storage.credential_unlock');
    broadcastStorageConfigChanged();
    return publicStorageConfig();
  });

  ipcMain.handle('storage:credentials:clear', function() {
    storageCredentialStore.clearCredentials();
    // 强制云策略下不回退本地：清掉密钥只是让存储处于未就绪状态，上传一律被拒绝。
    const section = { ...readStorageSection() };
    section.driver = REQUIRED_STORAGE_DRIVER;
    if (storageWorkDir()) writeStorageSection(section);
    mainLog.info('app', '存储凭证已清除', {}, 'storage.credential_clear');
    broadcastStorageConfigChanged();
    return publicStorageConfig();
  });

  ipcMain.handle('storage:test', async function(e, draft) {
    const input = draft && typeof draft === 'object' && !Array.isArray(draft) ? draft : {};
    const current = publicStorageConfig();
    const stored = storageCredentialStore.resolveCredentials() || {};
    const result = await testCosConnection({
      bucket: text(input.bucket) || current.bucket,
      region: text(input.region) || current.region,
      keyPrefix: 'keyPrefix' in input ? text(input.keyPrefix, 120) : current.keyPrefix,
      secretId: text(input.secretId) || stored.secretId,
      secretKey: text(input.secretKey) || stored.secretKey,
      stsUrl: text(input.stsUrl) || current.stsUrl,
      workDir: storageWorkDir(),
    });
    mainLog.info('app', 'COS 连通性测试通过', { bucket: result.bucket, checks: result.checks.length }, 'storage.test');
    return result;
  });

  // ----- AI handlers（阶段 2B：唯一引擎 = pi-coding-agent）-----
  // 生产 CSP connect-src 'self' + renderer sandbox:true，模型请求只能在主进程发起；
  // 流式事件 / 工具反向请求由 pi-agent-host 经 webContents.send 推回，不走高频 invoke。
  // 密钥只在本进程解密，会话正文只落 <workDir>/.topomind/ai/pi-sessions 下的 JSONL。
  const aiKeyStore = createAiKeyStore({ getWorkDir: currentAiWorkDir });
  const aiAgentStore = createAiAgentStore({ getWorkDir: currentAiWorkDir });
  const aiMemoryStore = createAiMemoryStore({ getWorkDir: currentAiWorkDir });
  const aiFeedbackStore = createAiFeedbackStore({ getWorkDir: currentAiWorkDir });
  // P3 / D：简版 RAG 索引。只在 kb.ask 首次问答时惰性建索引，不在启动时扫描业务文件；
  // 只写 .topomind/ai-index/，绝不改写业务文件；正文不入日志。
  // 索引的「可索引源 / 图元信息 / 正文」经 SQLite 派生视图读取；只有派生缓存
  // .topomind/ai-index/documents.json 仍由服务自己写，业务真源始终是 topomind.db。
  const aiIndexService = createAiIndexService({
    getWorkDir: currentAiWorkDir,
    fs: createAiIndexVirtualFs(currentAiWorkDir),
  });
  // initPiHost 本身不 import pi（延迟到 startPiRun / runPiDelegate / 会话读写内部）。
  const piSend = function(channel, payload) {
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  };
  // log 只用于写不含正文的轮次诊断元数据（ai.chat / ai.chat_failed）。
  initPiHost({ keyStore: aiKeyStore, getWorkDir: currentAiWorkDir, send: piSend, log: mainLog });
  const piSessionStore = getPiSessionStore();

  ipcMain.handle('ai:config:get', function() { return aiKeyStore.getPublicConfig(); });
  ipcMain.handle('ai:config:save', function(e, patch) {
    const publicConfig = aiKeyStore.saveConfig(patch);
    mainLog.info('app', 'AI 助手配置已保存', { model: publicConfig.model }, 'ai.config_save');
    return publicConfig;
  });
  // S1：Agent 定义独立存 .topomind/ai/agents.json，不混进 config.json。
  // 日志只记数量，绝不记系统提示词正文（§15.4）。
  ipcMain.handle('ai:agents:get', function() { return aiAgentStore.getConfig(); });
  ipcMain.handle('ai:agents:set', function(e, payload) {
    const next = aiAgentStore.saveConfig(payload);
    mainLog.info('app', 'AI 智能体配置已保存', { count: next.agents.length }, undefined, 'ai.agent_save');
    return next;
  });
  // P1-5：跨会话记忆独立存 .topomind/ai/memory.json。
  // 刻意不写日志：记忆正文是用户资产，且新增产生点会让事件覆盖率表过期（与 ai:index:query 同口径）。
  ipcMain.handle('ai:memory:get', function() { return aiMemoryStore.getMemory(); });
  ipcMain.handle('ai:memory:set', function(e, payload) { return aiMemoryStore.saveMemory(payload); });
  // P2-1：回答反馈独立存 .topomind/ai/feedback.json；同样不写日志（正文是用户资产）。
  ipcMain.handle('ai:feedback:get', function() { return aiFeedbackStore.getFeedback(); });
  ipcMain.handle('ai:feedback:set', function(e, payload) { return aiFeedbackStore.saveFeedback(payload); });
  // P3 / D：本地倒排检索（invoke 通道，不新增流式通道）。返回片段带 docId / cardPath /
  // charRange，由渲染层 buildContextEnvelope() 统一组装后才允许外发给模型。
  ipcMain.handle('ai:index:query', function(e, payload) { return aiIndexService.query(payload); });
  // 阶段 0 PoC：主进程宿主探针。返回结构化元数据，不记正文。
  // 刻意不写日志：探针失败信息已随 IPC 返回，新增产生点会让事件覆盖率表过期。
  ipcMain.handle('pi:agent:probe', function() { return probePiAgent(); });
  ipcMain.handle('pi:agent:status', function() { return getPiAgentStatus(); });
  // P5：测试连接可指定模型 id；空串由主进程回退到全局默认模型。
  ipcMain.handle('pi:agent:test', function(e, modelId) {
    return testPiConnection(typeof modelId === 'string' ? modelId.slice(0, 80) : '');
  });
  ipcMain.handle('pi:agent:start', function(e, payload) { return startPiRun(payload); });
  ipcMain.handle('pi:agent:abort', function(e, taskId) { return abortPiRun(taskId); });
  // 上下文占用检视（只读，不 prompt、不写盘）与手动压缩（走 pi 官方 compact()）。
  ipcMain.handle('pi:context:inspect', function(e, payload) { return inspectPiContext(payload); });
  ipcMain.handle('pi:context:compact', function(e, payload) { return compactPiContext(payload); });
  ipcMain.handle('pi:model:probe-window', function(e, modelId) { return probePiContextWindow(modelId); });
  ipcMain.handle('pi:agent:steer', function(e, payload) { return steerPiRun(payload); });
  ipcMain.handle('pi:agent:queue:clear', function(e, taskId) { return clearPiQueue(taskId); });
  ipcMain.handle('pi:session:fork:points', function(e, payload) { return listPiForkPoints(payload); });
  ipcMain.handle('pi:session:fork', function(e, payload) { return forkPiSession(payload); });
  // S3 子委托：一次性 inMemory 会话，await 完整 loop 后直接把结论作为 tool result 回灌。
  ipcMain.handle('pi:delegate:run', function(e, payload) { return runPiDelegate(payload); });
  ipcMain.handle('pi:tool:response', function(e, payload) { return resolveToolResponse(payload); });
  ipcMain.handle('pi:patch:decision', function(e, payload) { return resolvePatchDecision(payload); });
  // 历史会话唯一真源：pi JSONL（旧 sessions.json 只作一次性迁移源，不再写入）。
  ipcMain.handle('pi:sessions:list', function() { return piSessionStore.list(); });
  ipcMain.handle('pi:sessions:get', function(e, id) { return piSessionStore.get(id); });
  ipcMain.handle('pi:sessions:upsert', function(e, payload) { return piSessionStore.upsert(payload); });
  ipcMain.handle('pi:sessions:delete', function(e, id) { return piSessionStore.remove(id); });
  // 会话树可视化（一期只读）：树快照回结构化摘要，单条原文按需取；刻意不写日志，
  // 新增产生点会让事件覆盖率表判过期，会话正文也不允许进日志（C10 / C15）。
  ipcMain.handle('pi:session:tree:get', function(e, sessionId) { return piSessionStore.treeSnapshot(sessionId); });
  ipcMain.handle('pi:session:entry:get', function(e, payload) {
    return piSessionStore.entryDetail(payload?.sessionId, payload?.entryId);
  });

  ipcMain.handle('monitor:open', function() {
    if (win && !win.isDestroyed()) {
      win.webContents.send('app:menu-action', 'monitor.open');
    }
  });
}

// ============================================================
// APP LIFECYCLE
// ============================================================
var win = null;
var windowStateSaveTimeout = null;
let _isQuittingAfterFlush = false;
let _isSafeQuitInProgress = false;

async function requestSafeQuit(reason) {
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

function getWindowControlsState() {
  if (!win || win.isDestroyed()) {
    return { isMaximized: false, isFocused: false };
  }
  return {
    isMaximized: win.isMaximized(),
    isFocused: win.isFocused(),
  };
}

function sendWindowControlsState() {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('app:window-state-change', getWindowControlsState());
}

function saveWindowStateDebounced() {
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
      console.error('[window-state] Failed to save window state:', e);
    }
  }, 1000);
}

app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');

if (process.env.TOPOMIND_PROFILE && process.env.TOPOMIND_PROFILE !== 'prod') {
  app.setName('TopoMind-' + process.env.TOPOMIND_PROFILE);
}

function createWindow() {
  const preloadPath = nodePath.join(DIST_ELECTRON_DIR, 'preload.js');
  const isMac = process.platform === 'darwin';

  win = new BrowserWindow({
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

  // titleBarStyle:'hidden' 下 macOS 仍会显示原生红绿灯，它会盖住自定义标题栏左上角的
  // logo/菜单。窗口控制已由 CustomTitleBar 的三个按钮 + 双击标题栏接管，故隐藏原生按钮。
  if (isMac && typeof win.setWindowButtonVisibility === 'function') {
    win.setWindowButtonVisibility(false);
  }

  if (IS_DEV) {
    win.loadURL(process.env.VITE_DEV_SERVER_URL);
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
  win.webContents.on('will-frame-navigate', function(event, details) {
    if (details.isMainFrame) return;
    var target = sanitizeExternalUrl(details.url);
    if (!target) return;
    var frameUrl = details.frame && details.frame.url ? String(details.frame.url) : '';
    if (!/^local-file:\/\//i.test(frameUrl) || frameUrl.indexOf('/_docs/_files/') < 0) return;
    event.preventDefault();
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
        console.error('[window-state] Failed to save window state on close:', e);
      }
    }
  });

  win.on('closed', function() {
    for (const requestId of pendingCloseGuardRequests.keys()) {
      resolveCloseGuardRequest(requestId, { ok: false, hasDirty: true, failedTabId: null, error: 'window-closed' });
    }
    win = null;
  });
}

function toggleMonitorWindow() {
  if (win && !win.isDestroyed()) {
    win.webContents.send('app:menu-action', 'monitor.open');
  }
}

function openLearningStatisticsWindow() {
  if (win && !win.isDestroyed()) {
    win.webContents.send('app:menu-action', 'learning.open');
  }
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
function applyWorkspaceWindowConstraints() {
  if (!win || win.isDestroyed()) return;
  win.setResizable(true);
  win.setMinimumSize(WORKSPACE_MIN_WIDTH, WORKSPACE_MIN_HEIGHT);
  if (IS_DEV) {
    console.log('[window:constraints] workspace', {
      platform: process.platform,
      resizable: win.isResizable(),
      minSize: win.getMinimumSize(),
      maxSize: typeof win.getMaximumSize === 'function' ? win.getMaximumSize() : null,
      maximizable: typeof win.isMaximizable === 'function' ? win.isMaximizable() : null,
    });
  }
}

function resetMainWindowToSetup() {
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

function buildMenu(isSetupView) {
  if (isSetupView) {
    Menu.setApplicationMenu(null);
    return;
  }

  var tpl = [
    { label: '文件', submenu: [{ role: 'quit', label: '退出' }] },
    { label: '编辑', submenu: [
      { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
      { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
    ]},
    { label: '视图', submenu: [
      { role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' },
      { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' },
      { type: 'separator' }, { role: 'togglefullscreen' },
      { type: 'separator' },
      { label: '系统日志', click: function() { toggleMonitorWindow(); } },
      { label: '学习统计', click: function() { openLearningStatisticsWindow(); } },
    ]},
  ];
  if (process.platform === 'darwin') {
    tpl.unshift({ label: app.getName(), submenu: [
      { role: 'about' }, { type: 'separator' }, { role: 'hide' },
      { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' },
    ]});
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate(tpl));
}

// App ready
protocol.registerSchemesAsPrivileged([
  { scheme: 'local-file', privileges: { standard: true, supportFetchAPI: true, secure: true, stream: true } },
  // 渲染进程主协议：用自定义特权协议提供 dist/，规避 file:// 下 ES module (crossorigin)
  // 被 CORS 拦截导致白屏（dev 用 http://localhost 无此问题）。standard+secure 让模块按同源加载。
  { scheme: 'topomind', privileges: { standard: true, supportFetchAPI: true, secure: true, stream: true, bypassCSP: false } },
]);

const RENDERER_SCHEME = 'topomind';

function mimeFromPath(p) {
  const ext = nodePath.extname(p).toLowerCase();
  const map = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.cjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.eot': 'application/vnd.ms-fontobject',
    '.map': 'application/json; charset=utf-8',
    '.wasm': 'application/wasm',
  };
  return map[ext] || 'application/octet-stream';
}

function handleRendererSchemeRequest(request) {
  try {
    const url = new URL(request.url);
    let rel = url.pathname || '';
    // 去掉开头的一个或多个斜杠；保留 './' 形式（loadURL 用 topomind://./index.html）
    rel = rel.replace(/^\/+/, '');
    if (rel.startsWith('./')) rel = rel.slice(2);
    if (!rel) rel = 'index.html';
    const target = nodePath.join(DIST_RENDERER_DIR, rel);
    const resolvedTarget = nodePath.normalize(target);
    const resolvedRoot = nodePath.resolve(DIST_RENDERER_DIR);
    // 防御路径穿越
    if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + nodePath.sep)) {
      return new Response('Forbidden', { status: 403 });
    }
    if (!nodeFs.existsSync(resolvedTarget) || !nodeFs.statSync(resolvedTarget).isFile()) {
      return new Response('Not found', { status: 404 });
    }
    // Vite 产物 assets/ 下带内容 hash 的文件永不变更，交给 Chromium 长期缓存 +
    // V8 code cache：实测「重新编译后首次冷启动」first-frame 7~15s、紧接着再启
    // 只有 ~600ms，差额基本是重复解析求值。index.html 与无 hash 资源仍必须
    // no-cache，否则新构建的入口会被旧缓存挡住导致白屏。
    const immutableAsset = rel.startsWith('assets/') && /-[A-Za-z0-9_-]{6,}\.[A-Za-z0-9]+$/.test(rel);
    // nodeFs 支持 asar，打包后也能读到 app.asar/dist 下的资源。
    const data = nodeFs.readFileSync(resolvedTarget);
    // 关键修复：Node 对 <8KB 小文件（恰是 index.html 与若干小 chunk）的
    // readFileSync 会复用内部 Buffer 内存池（byteOffset≠0，buffer 远大于内容）。
    // 直接把 Buffer 当 Response body 交给 protocol.handle 跨进程序列化时，
    // Chromium 按整个 pool buffer 取字节而非视图范围，导致 body 错乱/为空 → 白屏。
    // 用 new Uint8Array(data) 拷贝成独立 ArrayBuffer（offset 0、长度精确）即可稳定。
    return new Response(new Uint8Array(data), {
      status: 200,
      headers: {
        'Content-Type': mimeFromPath(resolvedTarget),
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': immutableAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
      },
    });
  } catch (err) {
    console.error('[topomind protocol] error', err);
    return new Response('Not found', { status: 404 });
  }
}

/**
 * 解析 macOS Dock 图标路径。
 * - dev: APP_PATH 指向仓库根，build/icon.png 可直接读取。
 * - packaged: build/ 不进 asar，electron-builder 会把图标落到 Contents/Resources。
 * 找不到就返回 null（打包后 .app bundle 自带图标，无需运行时再设）。
 */
function resolveDockIconPath() {
  const resourceDir = process.resourcesPath || '';
  const candidates = [
    nodePath.join(APP_PATH, 'build', 'icon.png'),
    nodePath.join(resourceDir, 'icon.png'),
    nodePath.join(resourceDir, 'icon.icns'),
    nodePath.join(resourceDir, 'electron.icns'),
  ];
  return candidates.find((p) => p && nodeFs.existsSync(p)) || null;
}

app.whenReady().then(function() {
  // BrowserWindow.icon 在 macOS 上被 Electron 忽略；dev 模式跑的是 Electron 自带 bundle，
  // Dock 默认显示 Electron 图标。必须显式设置运行时 Dock 图标才会显示自定义图标。
  if (process.platform === 'darwin' && app.dock && typeof app.dock.setIcon === 'function') {
    const dockIconPath = resolveDockIconPath();
    if (dockIconPath) {
      try {
        app.dock.setIcon(dockIconPath);
      } catch (err) {
        console.error('[app:dock-icon] failed to set dock icon:', err);
      }
    }
  }

  protocol.handle('local-file', async (request) => {
    try {
      // SQLite 字节协议：local-file://tm-db/<docId>/<name> 直接由库里的
      // documents.content_bytes 流出，不对应任何物理目录（导入型文档只读阅读器）。
      const parsedUrl = new URL(request.url);
      // HTML 卡片文档：local-file://tm-card/<docId>?v=<version>。
      //
      // 【为什么必须是协议而不是 srcdoc / blob: / data:】这三类都是本地 scheme，浏览器会让
      // 文档**继承宿主 CSP**；宿主 script-src 没有 'unsafe-inline'，卡片里的内联脚本
      // （宿主注入的 runtime + 模型自己写的）会被整片拦掉 —— 表现为「静态 HTML 能显示、
      // 但 window.tm 不存在、卡片完全不交互」。只有真实响应才不继承，卡片自己的 CSP 才生效。
      //
      // 只服务 type='htmlcard'：绝不能把这条路变成「任意文档都能当 HTML 打开」的通道。
      if (parsedUrl.hostname === 'tm-card') {
        const parts = parsedUrl.pathname.split('/').filter(Boolean).map(decodeURIComponent);
        const docId = parts[0] || '';
        const currentWorkDir = LogService.getCurrentWorkDir();
        if (!currentWorkDir) return new Response('Access denied', { status: 403 });
        if (!/^doc_[0-9a-f]{32}$/i.test(docId)) return new Response('Not found', { status: 404 });
        const conn = getActiveDatabase(currentWorkDir) || openDatabase(currentWorkDir);
        const row = conn.db.prepare('SELECT type, content_json FROM documents WHERE id = ? AND deleted_at IS NULL').get(docId);
        if (!row || row.type !== 'htmlcard') return new Response('Not found', { status: 404 });
        let modelHtml = '';
        try {
          const parsed = JSON.parse(row.content_json || '{}');
          if (typeof parsed?.html === 'string') modelHtml = parsed.html;
        } catch { modelHtml = ''; }
        const body = buildHtmlCardSrcDoc(modelHtml);
        return new Response(body, {
          status: 200,
          headers: {
            'content-type': 'text/html; charset=utf-8',
            // 卡片自己的 CSP（与文档内 meta 同一份真源）+ 响应级 sandbox 兜底：
            // 就算 iframe 属性被谁改掉，这个文档也仍然是 opaque origin、不能弹窗/导航/提交表单。
            'content-security-policy': `${HTMLCARD_CSP}; sandbox ${HTMLCARD_SANDBOX}`,
            // 内容随写盘变化，URL 又只带版本号；no-store 防止任何中间层把旧源码喂给新 iframe。
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          },
        });
      }
      if (parsedUrl.hostname === 'tm-db') {
        const currentWorkDir = LogService.getCurrentWorkDir();
        if (!currentWorkDir) return new Response('Access denied', { status: 403 });
        const parts = parsedUrl.pathname.split('/').filter(Boolean).map(decodeURIComponent);
        const docId = parts[0] || '';
        const conn = getActiveDatabase(currentWorkDir) || openDatabase(currentWorkDir);
        const row = conn.db.prepare('SELECT content_bytes, mime, source_name FROM documents WHERE id = ? AND deleted_at IS NULL').get(docId);
        if (!row || !row.content_bytes) return new Response('Not found', { status: 404 });
        return new Response(Buffer.from(row.content_bytes), {
          status: 200,
          headers: { 'content-type': row.mime || 'text/html; charset=utf-8' },
        });
      }
      const filePath = parseLocalFileUrl(request.url);
      // Validate that it's within current workspace
      const currentWorkDir = LogService.getCurrentWorkDir();
      if (currentWorkDir && isAllowedLocalFilePath(currentWorkDir, filePath)) {
        try {
          // 导入型文档载荷走显式 Content-Type：net.fetch(file:) 的 mime 不稳定，
          // HTML 若带 charset=utf-8 会覆盖 GBK 文档的 <meta charset>，且未来 PDF
          // 需要 application/pdf 才能被 iframe/PDF viewer 正确识别。
          const relativeParts = nodePath.relative(nodePath.resolve(currentWorkDir), nodePath.resolve(filePath))
            .split(nodePath.sep).filter(Boolean);
          if (isImportedPayloadParts(relativeParts)) {
            return new Response(nodeFs.readFileSync(filePath), {
              status: 200,
              headers: { 'content-type': importedPayloadMimeType(filePath) },
            });
          }
          const res = await net.fetch(pathToFileURL(filePath).href);
          return res;
        } catch (fetchErr) {
          console.error('net.fetch error on local-file:', fetchErr);
          return new Response('Not found', { status: 404 });
        }
      }
      return new Response('Access denied', { status: 403 });
    } catch (err) {
      console.error('local-file protocol error', err);
      return new Response('Not found', { status: 404 });
    }
  });

  // 渲染进程主协议：以 topomind:// 提供 dist/ 资源（同源、按标准 web origin 加载 ES module）。
  protocol.handle(RENDERER_SCHEME, (request) => handleRendererSchemeRequest(request));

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
  if (_isQuittingAfterFlush) {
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
