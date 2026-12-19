// @ts-check
/**
 * 主进程安全边界工具：URL / 路径白名单与文件对话框入参归一化。
 *
 * 全部为纯函数（除 openExternalSafely 调 shell），无模块级状态；
 * 被窗口导航拦截、local-file 协议、app:* IPC 共用，保证「什么算可信输入」只有一份口径。
 */
import { shell } from 'electron';
import nodePath from 'path';
import nodeFs from 'fs';
import { fileURLToPath } from 'url';
import { IS_DEV, DIST_RENDERER_DIR } from './paths.js';

/** @param {any} options */
export function sanitizeOpenFileDialogOptions(options) {
  var input = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  var allowedProperties = new Set(['openFile', 'multiSelections']);
  var properties = Array.isArray(input.properties)
    ? input.properties.filter(/** @param {any} item */ function(item) { return allowedProperties.has(item); })
    : ['openFile'];
  if (properties.length === 0) properties = ['openFile'];
  var filters = Array.isArray(input.filters) ? input.filters.slice(0, 12).map(/** @param {any} filter */ function(filter) {
    var safeFilter = filter && typeof filter === 'object' && !Array.isArray(filter) ? filter : {};
    var extensions = Array.isArray(safeFilter.extensions)
      ? safeFilter.extensions.map(/** @param {any} ext */ function(ext) { return String(ext || '').replace(/[^a-z0-9*]/gi, '').slice(0, 16); }).filter(Boolean).slice(0, 20)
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

/** @param {unknown} rawUrl @returns {string | null} */
export function sanitizeExternalUrl(rawUrl) {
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

/** @param {string} target @returns {Promise<boolean>} */
export async function openExternalSafely(target) {
  try {
    await shell.openExternal(target);
    return true;
  } catch (e) {
    // eslint-disable-next-line no-console -- openExternal 失败诊断输出，不引入主进程日志依赖
    console.error('[openExternal]', e instanceof Error ? e.message : String(e));
    return false;
  }
}

/** @param {string} urlString @returns {string} */
export function parseLocalFileUrl(urlString) {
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

/** @param {string} parentDir @param {string} targetPath @returns {boolean} */
export function isPathWithinDir(parentDir, targetPath) {
  const relativePath = nodePath.relative(nodePath.resolve(parentDir), nodePath.resolve(targetPath));
  return relativePath === '' || (!relativePath.startsWith('..' + nodePath.sep) && relativePath !== '..' && !nodePath.isAbsolute(relativePath));
}

/** @param {string} absPath @returns {string} */
export function normalizedPathForCompare(absPath) {
  var resolved = nodePath.resolve(absPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** @param {string} workDir @param {string} targetPath @returns {boolean} */
export function isAllowedLocalFilePath(workDir, targetPath) {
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
/** @param {string[]} parts @returns {boolean} */
export function isImportedPayloadParts(parts) {
  const docsIndex = parts.indexOf('_docs');
  return docsIndex >= 0
    && parts[docsIndex + 1] === '_files'
    && docsIndex + 2 === parts.length - 1;
}

/** 载荷文件的 Content-Type；HTML 故意不带 charset，让文档自己的 <meta charset> 生效。 */
/** @param {string} filePath @returns {string} */
export function importedPayloadMimeType(filePath) {
  const ext = nodePath.extname(filePath).toLowerCase();
  if (ext === '.html' || ext === '.htm') return 'text/html';
  /** @type {Record<string, string>} */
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

/** @param {string} rawUrl @returns {boolean} */
export function isTrustedAppUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const devOrigin = process.env.VITE_DEV_SERVER_URL ? new URL(process.env.VITE_DEV_SERVER_URL).origin : '';
    if (IS_DEV && devOrigin && parsed.origin === devOrigin) return true;
    return parsed.protocol === 'file:' && isPathWithinDir(DIST_RENDERER_DIR, fileURLToPath(rawUrl));
  } catch {
    return false;
  }
}
