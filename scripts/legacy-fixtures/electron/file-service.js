/**
 * File Service - 文件系统操作服务
 * 封装工作目录、知识库、卡片和文件的基础读写能力。
 */
import nodePath from 'path';
import nodeFs from 'fs';
import nodeDns from 'dns/promises';
import nodeNet from 'net';
import { pathToFileURL } from 'url';
import { dialog, shell } from 'electron';
import { createHash, randomUUID } from 'crypto';
import {
  CARD_ASSET_DIR,
  CARD_ASSET_RULES,
  cardAssetCategory,
  normalizeCardAssetRelPath,
} from './services/card-asset-path.js';
import {
  appConfigPath as pathGuardAppConfigPath,
  kbsDir as pathGuardKbsDir,
  requireValidWorkDir as pathGuardRequireValidWorkDir,
  validateAbsolutePath as pathGuardValidateAbsolutePath,
} from './services/path-guard.js';
import {
  createWorkDir as workspaceCreateWorkDir,
  isValidWorkDir as workspaceIsValidWorkDir,
} from './services/workspace-service.js';
import { createKbService } from './services/kb-service.js';
import { createCardService } from './services/card-service.js';
import { createGraphMetaService, GRAPH_SHARD_COUNT } from './services/graph-meta-service.js';
import { createRoomSummaryService } from './services/room-summary-service.js';
import { createAttachmentService } from './services/attachment-service.js';
import {
  readAppConfigFile,
  writeAppConfigFile,
  patchAppConfigFile,
} from './services/workspace-config-io.js';
import { configureStorageRuntime, getStorageFacade } from './services/storage/storage-runtime.js';
import { cardAssetStorageKey } from './services/storage/storage-key.js';
import { createDocumentService } from './services/document-service.js';
import { createTrashService } from './services/trash-service.js';
import {
  DOCUMENT_EXTENSIONS,
  MAX_LINKED_DOCUMENTS,
  newDocumentId,
  planDocumentIdRemap,
  withSelfDescribingDocumentId,
  createDocumentIndexService,
  createLinkedDocumentWriter,
} from './services/document-id-service.js';
import { createUnifiedDocumentTreeService } from './services/unified-document-tree-service.js';
import { childRect, planRoomPlacement } from './services/room-placement-service.js';

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_TEXT_FILE_BYTES = 5 * 1024 * 1024;
const ATTACHMENT_DOWNLOAD_TIMEOUT_MS = 15000;
const BLOCKED_OPEN_ATTACHMENT_EXTENSIONS = new Set([
  '.app',
  '.bat',
  '.cmd',
  '.com',
  '.cpl',
  '.exe',
  '.hta',
  '.js',
  '.jse',
  '.lnk',
  '.msi',
  '.msp',
  '.ps1',
  '.scr',
  '.sh',
  '.url',
  '.vbe',
  '.vbs',
  '.wsf',
]);

/**
 * @description 返回工作目录下的知识库根目录路径
 * @param { string } dir: 工作目录路径
 * @returns { string } kbs 目录路径
 */
function _fs_kbsDir(dir) {
  return pathGuardKbsDir(dir);
}

/**
 * @description 返回工作目录下的应用配置文件路径
 * @param { string } dir: 工作目录路径
 * @returns { string } _config.json 文件路径
 */
function _fs_appConfigPath(dir) {
  return pathGuardAppConfigPath(dir);
}

/**
 * @description 确保目录存在，不存在则递归创建
 * @param { string } d: 目录路径
 * @returns { void }
 */
function _fs_ensureDir(d) {
  if (!nodeFs.existsSync(d))
    nodeFs.mkdirSync(d, { recursive: true });
}

/**
 * @description 将任意名称清洗为安全的单个目录名片段
 * @param { string } name: 原始目录名
 * @returns { string } 清洗后的目录名
 */
function _fs_safeSegment(name) {
  // eslint-disable-next-line no-control-regex -- 安全校验：有意过滤控制字符，防止路径注入
  var s = String(name || '').trim().replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').replace(/[. ]+$/g, '');
  if (!s || s === '.' || s === '..') s = 'untitled';
  return s.slice(0, 80);
}

/**
 * @description 校验目录名必须是单个且安全的名称；不允许路径片段、特殊字符或被自动修正
 * @param { string } name: 原始目录名
 * @param { string } label: 字段名
 * @returns { string } 通过校验后的目录名
 * @throws { Error } 名称非法时抛出错误
 */
function _fs_requireSafeDirName(name, label) {
  var raw = String(name || '').trim();
  var fieldLabel = label || '目录名称';
  if (!raw) {
    throw new Error(fieldLabel + '不能为空');
  }
  var safe = _fs_safeSegment(raw);
  if (raw !== safe) {
    throw new Error(fieldLabel + '包含非法字符');
  }
  return safe;
}

/**
 * @description 在父目录下生成不重名的文件夹名称
 * @param { string } parentDir: 父目录路径
 * @param { string } desiredName: 期望的目录名
 * @returns { string } 可用且唯一的目录名
 */
function _fs_uniqueFolderName(parentDir, desiredName) {
  var base = _fs_safeSegment(desiredName);
  var candidate = base;
  var i = 1;
  while (nodeFs.existsSync(nodePath.join(parentDir, candidate))) {
    candidate = base + '-' + i;
    i += 1;
  }
  return candidate;
}

function _fs_moveToTrash(rootDir, sourcePath, category, extraMetadata) {
  if (!nodeFs.existsSync(sourcePath)) return null;
  var trashDir = nodePath.join(rootDir, '.trash', _fs_safeSegment(category || 'items'));
  _fs_ensureDir(trashDir);
  var parsed = nodePath.parse(sourcePath);
  var baseName = _fs_safeSegment(parsed.name || parsed.base || 'item');
  var ext = parsed.ext || '';
  var stamp = new Date().toISOString().replace(/[:.]/g, '-');
  var candidate = stamp + '-' + baseName + ext;
  var target = nodePath.join(trashDir, candidate);
  var i = 1;
  while (nodeFs.existsSync(target)) {
    target = nodePath.join(trashDir, stamp + '-' + baseName + '-' + i + ext);
    i += 1;
  }
  nodeFs.renameSync(sourcePath, target);
  try {
    _fs_writeJsonFile(target + '.trash.json', {
      category: category || 'items',
      originalPath: nodePath.relative(rootDir, sourcePath).split(nodePath.sep).join('/'),
      originalName: nodePath.basename(sourcePath),
      deletedAt: Date.now(),
      trashName: nodePath.basename(target),
      ...(_fs_isPlainObject(extraMetadata) ? extraMetadata : {}),
    });
  } catch { /* 忽略：此处失败按兜底路径继续 */ }
  return target;
}

function _fs_listTrashItems(rootDir, category) {
  rootDir = _fs_requireValidWorkDir(rootDir);
  var trashDir = nodePath.join(rootDir, '.trash', _fs_safeSegment(category));
  if (!nodeFs.existsSync(trashDir)) return [];
  return nodeFs.readdirSync(trashDir, { withFileTypes: true })
    .filter(function(entry) { return !entry.name.endsWith('.trash.json'); })
    .map(function(entry) {
      var itemPath = nodePath.join(trashDir, entry.name);
      var stat = nodeFs.statSync(itemPath);
      var meta = {};
      try {
        meta = _fs_readJsonFile(itemPath + '.trash.json');
      } catch { /* 忽略：元数据缺失时走兜底值 */ }
      return {
        trashName: entry.name,
        originalName: String(meta.originalName || entry.name),
        originalPath: String(meta.originalPath || ''),
        deletedAt: Number.isFinite(meta.deletedAt) ? meta.deletedAt : stat.mtimeMs,
        size: stat.size,
        isDirectory: entry.isDirectory(),
        meta: meta,
      };
    })
    .sort(function(a, b) { return b.deletedAt - a.deletedAt; });
}

function _fs_restoreTrashItem(rootDir, category, trashName, destinationParentDir) {
  rootDir = _fs_requireValidWorkDir(rootDir);
  var safeTrashName = nodePath.basename(String(trashName || '').trim());
  if (!safeTrashName || safeTrashName.endsWith('.trash.json')) throw new Error('回收站项目名称无效');
  var trashDir = nodePath.join(rootDir, '.trash', _fs_safeSegment(category));
  var source = nodePath.resolve(trashDir, safeTrashName);
  if (!isPathWithinDirCompat(trashDir, source) || !nodeFs.existsSync(source)) {
    throw new Error('回收站项目不存在');
  }
  var meta = {};
  try {
    meta = _fs_readJsonFile(source + '.trash.json');
  } catch { /* 忽略：元数据缺失时走兜底值 */ }
  var originalName = _fs_safeSegment(meta.originalName || safeTrashName.replace(/^\d{4}-\d{2}-\d{2}t?\d{2}-\d{2}-\d{2}-\d{3}z?-/i, ''));
  var targetParent = destinationParentDir || rootDir;
  _fs_ensureDir(targetParent);
  var target = nodePath.join(targetParent, _fs_uniqueFolderName(targetParent, originalName));
  nodeFs.renameSync(source, target);
  try {
    if (nodeFs.existsSync(source + '.trash.json')) nodeFs.rmSync(source + '.trash.json', { force: true });
  } catch { /* 忽略：清理失败不影响主流程 */ }
  return target;
}

function _fs_clearTrashItems(rootDir, category) {
  rootDir = _fs_requireValidWorkDir(rootDir);
  var trashDir = nodePath.join(rootDir, '.trash', _fs_safeSegment(category));
  if (!nodeFs.existsSync(trashDir)) return;
  nodeFs.readdirSync(trashDir).forEach(function(entryName) {
    nodeFs.rmSync(nodePath.join(trashDir, entryName), { recursive: true, force: true });
  });
}

function _fs_deleteTrashItem(rootDir, category, trashName) {
  rootDir = _fs_requireValidWorkDir(rootDir);
  var trashDir = nodePath.join(rootDir, '.trash', _fs_safeSegment(category));
  var safeTrashName = nodePath.basename(String(trashName || '').trim());
  if (!safeTrashName || safeTrashName.endsWith('.trash.json')) return;
  var target = nodePath.resolve(trashDir, safeTrashName);
  if (!isPathWithinDirCompat(trashDir, target)) return;
  nodeFs.rmSync(target, { recursive: true, force: true });
  nodeFs.rmSync(target + '.trash.json', { force: true });
}

function isPathWithinDirCompat(parentDir, targetPath) {
  var relativePath = nodePath.relative(nodePath.resolve(parentDir), nodePath.resolve(targetPath));
  return relativePath === '' || (!relativePath.startsWith('..' + nodePath.sep) && relativePath !== '..' && !nodePath.isAbsolute(relativePath));
}

/** Note：该函数逻辑已定，不要擅自修改  --TO AI
 * @description 把 kbs 内的相对路径转换成绝对路径；禁止通过 ../ 或绝对路径访问 kbs 之外的文件
 * @param { string } rootDir: 工作目录绝对路径
 * @param { string } relPath: 相对于工作目录 kbs/ 的路径；为空时返回 kbs 根目录
 * @returns { string } kbs 内目标文件或目录的绝对路径
 * @throws { Error } relPath 指向 kbs 目录之外时抛出错误
 */
function _fs_resolveKbsPath(rootDir, relPath) {
  var resolvedRoot = nodePath.resolve(_fs_kbsDir(rootDir));
  if (!relPath) return resolvedRoot;
  var result = nodePath.resolve(resolvedRoot, relPath);
  var rel = nodePath.relative(resolvedRoot, result);
  if (rel === '..' || rel.startsWith('..' + nodePath.sep) || nodePath.isAbsolute(rel)) {
    throw new Error('路径越界: ' + relPath);
  }
  return result;
}

function _fs_requireSafeKbsTextFile(rootDir, relPath) {
  if (typeof relPath !== 'string') throw new Error('文件路径必须是字符串');
  var safeRelPath = relPath.trim().replace(/\\/g, '/');
  // eslint-disable-next-line no-control-regex -- 安全校验：有意拒绝含控制字符的相对路径
  if (!safeRelPath || safeRelPath.length > 512 || /[\x00-\x1F\x7F]/.test(safeRelPath)) {
    throw new Error('文件路径无效');
  }
  if (nodePath.isAbsolute(safeRelPath)) throw new Error('文件路径必须是相对路径');
  var resolvedPath = _fs_resolveKbsPath(rootDir, safeRelPath);
  var ext = nodePath.extname(resolvedPath).toLowerCase();
  if (!['.md', '.txt', '.json', '.csv'].includes(ext)) {
    throw new Error('不支持读取或写入该类型文件');
  }
  return resolvedPath;
}

/**
 * @description 将 kbs 根目录下的绝对路径转换为知识库相对路径
 * @param { string } rootDir: 工作目录路径
 * @param { string } absPath: 绝对路径
 * @returns { string } 相对于 kbs 的路径
 */
function _fs_relativeToKbs(rootDir, absPath) {
  return nodePath.relative(_fs_kbsDir(rootDir), absPath).split(nodePath.sep).join('/');
}

/**
 * @description 读取 JSON 文件并解析，不存在时返回空对象，读取或解析失败时抛出异常
 * @param { string } filePath: JSON 文件路径
 * @returns { Object } 解析后的对象
 */
function _fs_readJsonFile(filePath) {
  if (!nodeFs.existsSync(filePath)) return {};
  var content = nodeFs.readFileSync(filePath, 'utf-8');
  return JSON.parse(content);
}

/**
 * @description 将对象写入 JSON 文件，使用 2 空格缩进
 * @param { string } filePath: JSON 文件路径
 * @param { Object } data: 要写入的数据
 * @returns { void }
 */
function _fs_writeJsonFile(filePath, data) {
  _fs_ensureDir(nodePath.dirname(filePath));
  var tempPath = filePath + '.tmp-' + process.pid + '-' + Date.now();
  var fd = null;
  try {
    fd = nodeFs.openSync(tempPath, 'w');
    nodeFs.writeFileSync(fd, JSON.stringify(data || {}, null, 2), 'utf-8');
    nodeFs.fsyncSync(fd);
    nodeFs.closeSync(fd);
    fd = null;
    nodeFs.renameSync(tempPath, filePath);
  } catch (e) {
    if (fd !== null) {
      try {
        nodeFs.closeSync(fd);
      } catch { /* 忽略：清理失败不影响主流程 */ }
    }
    try {
      if (nodeFs.existsSync(tempPath)) nodeFs.rmSync(tempPath, { force: true });
    } catch { /* 忽略：清理失败不影响主流程 */ }
    throw e;
  }
}

function _fs_requirePlainObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error((label || '内容') + '必须是普通对象');
  }
  return value;
}

/**
 * @description 返回目录下 _graph.json 文件路径
 * @param { string } dir: 目录路径
 * @returns { string } _graph.json 文件路径
 */
function _fs_graphFilePath(dir) {
  return nodePath.join(dir, '_graph.json');
}

/**
 * @description 验证路径必须是绝对路径，否则抛出错误，并返回标准化后的绝对路径
 * @param { string } dir: 传入的路径
 * @returns { string } 标准化后的绝对路径
 * @throws { Error } 路径为相对路径时抛出错误
 */
function _fs_validateAbsolutePath(dir) {
  return pathGuardValidateAbsolutePath(dir);
}

/**
 * @description 校验并返回可安全读写的工作目录绝对路径
 * @param { string } rootDir: 工作目录路径
 * @returns { string } 标准化后的工作目录绝对路径
 * @throws { Error } 当工作目录无效时抛出错误
 */
export function _fs_requireValidWorkDir(rootDir) {
  return pathGuardRequireValidWorkDir(rootDir);
}

function _fs_kbsTrashItemKind(item) {
  var kind = item && item.meta ? String(item.meta.kind || '') : '';
  if (kind === 'kb' || kind === 'card') return kind;
  var originalPath = String(item && item.originalPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (originalPath.toLowerCase().startsWith('kbs/')) {
    originalPath = originalPath.slice(4);
  }
  return originalPath && !originalPath.includes('/') ? 'kb' : 'card';
}

function _fs_safeFileName(name) {
  var raw = String(name || 'image').trim();
  var dot = raw.lastIndexOf('.');
  var base = dot > 0 ? raw.slice(0, dot) : raw;
  var ext = dot > 0 ? raw.slice(dot + 1) : '';
  base = _fs_safeSegment(base).slice(0, 60) || 'image';
  ext = String(ext || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12);
  return ext ? base + '.' + ext : base;
}

function _fs_extFromMime(mime) {
  var type = String(mime || '').toLowerCase().split(';')[0].trim();
  if (type === 'image/jpeg' || type === 'image/jpg') return 'jpg';
  if (type === 'image/png') return 'png';
  if (type === 'image/gif') return 'gif';
  if (type === 'image/webp') return 'webp';
  if (type === 'image/svg+xml') return 'svg';
  if (type === 'image/bmp') return 'bmp';
  return 'bin';
}

function _fs_requireAttachmentSize(byteLength) {
  if (byteLength > MAX_ATTACHMENT_BYTES) {
    throw new Error('附件大小不能超过 20MB');
  }
}

function _fs_requireSafeOpenAttachment(filePath) {
  var ext = nodePath.extname(filePath).toLowerCase();
  if (BLOCKED_OPEN_ATTACHMENT_EXTENSIONS.has(ext)) {
    throw new Error('出于安全考虑，不允许直接打开该类型附件: ' + ext);
  }
}

function _fs_isPrivateIp(address) {
  if (nodeNet.isIP(address) === 4) {
    var parts = address.split('.').map(function(part) { return Number(part); });
    if (parts[0] === 10) return true;
    if (parts[0] === 127) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 0) return true;
    return false;
  }
  var normalized = String(address || '').toLowerCase();
  if (normalized === '::1') return true;
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
  if (normalized.startsWith('fe80:')) return true;
  if (normalized.startsWith('::ffff:')) {
    return _fs_isPrivateIp(normalized.replace('::ffff:', ''));
  }
  return false;
}

async function _fs_requirePublicHttpUrl(rawUrl) {
  var parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('只支持 http/https 图片链接');
  }
  var hostname = parsed.hostname.toLowerCase();
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost')) {
    throw new Error('不允许访问本机或内网地址');
  }
  if (nodeNet.isIP(hostname)) {
    if (_fs_isPrivateIp(hostname)) throw new Error('不允许访问本机或内网地址');
    return parsed;
  }
  var records = await nodeDns.lookup(hostname, { all: true });
  if (!records.length || records.some(function(record) { return _fs_isPrivateIp(record.address); })) {
    throw new Error('不允许访问本机或内网地址');
  }
  return parsed;
}

function _fs_uniqueFilePath(dir, desiredName) {
  var safeName = _fs_safeFileName(desiredName);
  var dot = safeName.lastIndexOf('.');
  var base = dot > 0 ? safeName.slice(0, dot) : safeName;
  var ext = dot > 0 ? safeName.slice(dot) : '';
  var candidate = safeName;
  var i = 1;
  while (nodeFs.existsSync(nodePath.join(dir, candidate))) {
    candidate = base + '-' + i + ext;
    i += 1;
  }
  return nodePath.join(dir, candidate);
}

export function _fs_attachmentRefToPath(rootDir, cardPath, attachmentRef) {
  rootDir = _fs_requireValidWorkDir(rootDir);
  var rawRef = String(attachmentRef || '').trim();
  if (!rawRef) throw new Error('附件路径为空');
  if (/^[a-z]+:/i.test(rawRef) || rawRef.startsWith('/') || rawRef.startsWith('\\')) {
    throw new Error('不支持的附件路径: ' + rawRef);
  }
  var normalizedRef = rawRef.replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (!normalizedRef.startsWith('_attach/')) {
    normalizedRef = '_attach/' + nodePath.basename(normalizedRef);
  }
  var baseDir = cardPath === '__ROOT__' ? rootDir : _fs_resolveKbsPath(rootDir, String(cardPath || ''));
  var attachDir = nodePath.resolve(baseDir, '_attach');
  var target = nodePath.resolve(baseDir, normalizedRef);
  var relativePath = nodePath.relative(attachDir, target);
  if (relativePath === '' || relativePath === '..' || relativePath.startsWith('..' + nodePath.sep) || nodePath.isAbsolute(relativePath)) {
    throw new Error('附件路径越界: ' + rawRef);
  }
  return target;
}

function _fs_attachmentDir(rootDir, cardPath) {
  rootDir = _fs_requireValidWorkDir(rootDir);
  var cardDir = cardPath === '__ROOT__' ? rootDir : _fs_resolveKbsPath(rootDir, cardPath);
  return nodePath.join(cardDir, '_attach');
}

// ===== CardSpec 容器媒体资源（<cardId>/_docs/assets/ → 统一存储 key） =====
// 路径规则放在无 electron 依赖的纯模块，主进程与门禁脚本共用同一份校验。

/** 校验资源相对引用并转成平台无关的存储 key；任何越界尝试一律 null。 */
function _fs_cardAssetStorageKey(rootDir, cardPath, relPath) {
  try {
    _fs_requireValidWorkDir(rootDir);
    return cardAssetStorageKey(cardPath, normalizeCardAssetRelPath(relPath));
  } catch {
    return null;
  }
}

/** 把外部文件导入统一存储：类型/大小校验 + 重名自动加后缀，返回相对引用。 */
async function _fs_importCardAsset(rootDir, cardPath, sourceAbsPath) {
  rootDir = _fs_requireValidWorkDir(rootDir);
  var source = String(sourceAbsPath || '');
  if (!source || !nodeFs.existsSync(source)) throw new Error('源文件不存在');
  var stat = nodeFs.statSync(source);
  if (!stat.isFile()) throw new Error('源路径不是文件');
  var base = nodePath.basename(source);
  var category = cardAssetCategory(base);
  if (!category) throw new Error('不支持的资源类型（仅允许图片/音频/视频）');
  var rule = CARD_ASSET_RULES[category];
  if (stat.size > rule.maxBytes) throw new Error('文件超出大小限制（' + rule.label + '）');
  var storage = await getStorageFacade(rootDir);
  var dot = base.lastIndexOf('.');
  var stem = dot > 0 ? base.slice(0, dot) : base;
  var ext = dot > 0 ? base.slice(dot) : '';
  var candidate = base;
  var counter = 2;
  while (await storage.exists(cardAssetStorageKey(cardPath, CARD_ASSET_DIR + '/' + candidate))) {
    candidate = stem + '-' + counter + ext;
    counter += 1;
  }
  await storage.upload(cardAssetStorageKey(cardPath, CARD_ASSET_DIR + '/' + candidate),
    nodeFs.readFileSync(source));
  return CARD_ASSET_DIR + '/' + candidate;
}

/**
 * 图片容器专用导入：只允许图片类别，避免把音频/视频复制进节点 assets 目录。
 * 复用 _fs_importCardAsset 的类型/大小校验、重名加后缀与目录逃逸防护。
 */
function _fs_importImageAsset(rootDir, cardPath, sourceAbsPath) {
  if (cardAssetCategory(nodePath.basename(String(sourceAbsPath || ''))) !== 'image') {
    throw new Error('仅支持图片文件（png / jpg / jpeg / gif / webp / svg）');
  }
  return _fs_importCardAsset(rootDir, cardPath, sourceAbsPath);
}


const TOPO_DOCUMENT_DIR = '_docs';
const TOPO_DOCUMENT_MANIFEST = 'tree.json';
const TOPO_DOCUMENT_EXTENSIONS = {
  smart: '.tdoc.json',
  mindmap: '.tmind.json',
  excalidraw: '.exdraw.json',
  cardspec: '.cardspec.json',
  image: '.timg.json',
  // 导入型文档：落盘的只是「引用卡片」JSON，正文按原始字节放在 _docs/_files/ 下。
  html: '.thtml.json',
  // compat：X6 流程图退场后仍须保留扫描/归一化能力，避免旧 tree.json 条目被删。
  flowchart: '.tflow.json',
};
const TOPO_DOCUMENT_SCHEMAS = {
  smart: 'topomind.smart-document',
  mindmap: 'topomind.mindmap-document',
  excalidraw: 'topomind.excalidraw-document',
  cardspec: 'topomind.card-spec',
  image: 'topomind.image-document',
  html: 'topomind.imported-document',
  flowchart: 'topomind.flowchart-document',
};
// 只放行可新建的类型。flowchart 仅作「只索引不渲染」的 compat 类型存在；
// 导入型文档绝不走新建接口，只能由 _fs_importLocalDocuments 产生。
const TOPO_CREATABLE_DOCUMENT_TYPES = {
  smart: true,
  mindmap: true,
  excalidraw: true,
  cardspec: true,
  image: true,
};

// ===== 导入型文档（文档 = 元数据 + 引用 JSON + 载荷文件） =====
// 载荷目录是 _docs/ 的子目录：_fs_scanTopoDocumentFiles 只扫顶层文件，
// 因此载荷天然不会出现在文档树里，其它遍历的 SKIP_DIRS 也本来就跳过 _docs。
const TOPO_IMPORT_PAYLOAD_DIR = '_files';
const TOPO_IMPORT_PAYLOAD_TRASH_CATEGORY = 'topo-document-payloads';
// 强制真源：渲染层 documentImportRegistry.ts 的常量必须与这里一致，
// scripts/verify-html-import.mts 会断言两者没有漂移。
const TOPO_IMPORT_SPECS = {
  html: {
    extensions: ['.html', '.htm'],
    mimeType: 'text/html',
    exportExtension: '.html',
    maxFileBytes: 20 * 1024 * 1024,
  },
};
const TOPO_IMPORT_MAX_FILES = 20;
const TOPO_IMPORT_MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const TOPO_IMPORTABLE_DOCUMENT_TYPES = Object.freeze(Object.keys(TOPO_IMPORT_SPECS));

/**
 * Markdown → 智能文档导入的「取文件」规格。
 *
 * 与上面的 TOPO_IMPORT_SPECS 刻意分开：HTML 导入是「原样字节复制 + 只读引用卡片」，
 * 这里的 md 正文必须进渲染层，经校验 / 转换后写成 smart 文档的 BlockNote blocks。
 * 因此 md 不是新的「导入型文档类型」，也不会出现在 TOPO_IMPORTABLE_DOCUMENT_TYPES 里。
 * 渲染层 documentImportRegistry.ts 的 MARKDOWN_IMPORT_LIMITS 与这里由
 * scripts/verify-markdown-import.mts 断言一致。
 */
const TOPO_MARKDOWN_IMPORT = {
  extensions: ['.md', '.markdown', '.mdown', '.mkd'],
  maxFileBytes: 8 * 1024 * 1024,
  maxFiles: 20,
  maxTotalBytes: 40 * 1024 * 1024,
};

function _fs_isPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function _fs_normalizeTopoDocumentType(type) {
  var normalized = String(type || '').trim();
  if (!Object.prototype.hasOwnProperty.call(TOPO_DOCUMENT_EXTENSIONS, normalized)) {
    throw new Error('不支持的文档类型: ' + normalized);
  }
  return normalized;
}

function _fs_topoDocumentsDir(rootDir, cardPath) {
  rootDir = _fs_requireValidWorkDir(rootDir);
  var cardDir = _fs_resolveKbsPath(rootDir, cardPath);
  return nodePath.join(cardDir, TOPO_DOCUMENT_DIR);
}

function _fs_topoDocumentManifestPath(rootDir, cardPath) {
  return nodePath.join(_fs_topoDocumentsDir(rootDir, cardPath), TOPO_DOCUMENT_MANIFEST);
}

function _fs_normalizeTopoDocumentPath(type, documentPath) {
  var normalizedType = _fs_normalizeTopoDocumentType(type);
  var raw = String(documentPath || '').trim().replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^\/+|\/+$/g, '');
  var fileName = nodePath.basename(raw);
  var extension = TOPO_DOCUMENT_EXTENSIONS[normalizedType];
  if (!fileName.endsWith(extension)) {
    throw new Error('文档扩展名不合法: ' + fileName);
  }
  return fileName;
}

function _fs_topoDocumentAbsolutePath(rootDir, cardPath, item) {
  var docsDir = _fs_topoDocumentsDir(rootDir, cardPath);
  var normalizedPath = _fs_normalizeTopoDocumentPath(item.type, item.path);
  var resolvedPath = nodePath.resolve(docsDir, normalizedPath);
  var rel = nodePath.relative(docsDir, resolvedPath);
  if (rel === '..' || rel.startsWith('..' + nodePath.sep) || nodePath.isAbsolute(rel)) {
    throw new Error('文档路径越界: ' + item.path);
  }
  return resolvedPath;
}

function _fs_topoDocumentPathKey(item) {
  return item.type + ':' + item.path;
}

function _fs_isImportedDocumentType(type) {
  return TOPO_IMPORTABLE_DOCUMENT_TYPES.indexOf(String(type || '')) >= 0;
}

function _fs_topoDocumentPayloadDir(rootDir, cardPath) {
  return nodePath.join(_fs_topoDocumentsDir(rootDir, cardPath), TOPO_IMPORT_PAYLOAD_DIR);
}

/**
 * 解析引用 JSON 里的 payload.path。只允许 `_files/<basename>` 这一种形状：
 * 目录名固定、无子目录、无 .. / 绝对路径 / 路径分隔符 / 非法字符。
 * 返回 _docs 内的绝对路径；不合法一律 null，绝不把任意路径暴露给 local-file://。
 */
function _fs_resolveImportedPayloadPath(docsDir, descriptor) {
  if (!_fs_isPlainObject(descriptor) || !_fs_isPlainObject(descriptor.payload)) return null;
  var rel = String(descriptor.payload.path || '').trim().replace(/\\/g, '/');
  if (rel.indexOf(TOPO_IMPORT_PAYLOAD_DIR + '/') !== 0) return null;
  var baseName = rel.slice(TOPO_IMPORT_PAYLOAD_DIR.length + 1);
  if (!baseName || baseName === '.' || baseName === '..' || baseName.indexOf('/') >= 0) return null;
  if (!/^[A-Za-z0-9_.-]+$/.test(baseName)) return null;
  var resolved = nodePath.resolve(docsDir, rel);
  var relative = nodePath.relative(nodePath.resolve(docsDir), resolved);
  if (relative === '..' || relative.startsWith('..' + nodePath.sep) || nodePath.isAbsolute(relative)) return null;
  return resolved;
}

/** 引用 JSON 损坏 / 缺失时返回 null，由阅读器显示「载荷损坏」占位，不删清单条目。 */
function _fs_readImportedDocumentDescriptor(referencePath) {
  try {
    var raw = _fs_readJsonFile(referencePath);
    if (!_fs_isPlainObject(raw) || raw.schema !== TOPO_DOCUMENT_SCHEMAS.html) return null;
    return raw;
  } catch {
    return null;
  }
}

/** 导入型文档条目的引用 JSON + 载荷绝对路径（引用损坏时 payloadPath 为 null）。 */
function _fs_topoDocumentImportedPayload(rootDir, cardPath, item) {
  var referencePath = _fs_topoDocumentAbsolutePath(rootDir, cardPath, item);
  var descriptor = nodeFs.existsSync(referencePath)
    ? _fs_readImportedDocumentDescriptor(referencePath)
    : null;
  return {
    referencePath: referencePath,
    descriptor: descriptor,
    payloadPath: descriptor
      ? _fs_resolveImportedPayloadPath(_fs_topoDocumentsDir(rootDir, cardPath), descriptor)
      : null,
  };
}

/** 导出文件名按列表 title 生成，只在文件系统层面清洗；title 自带合法扩展名时不重复追加。 */
function _fs_importedDocumentExportFileName(title, spec) {
  var base = String(title || '').trim()
    // eslint-disable-next-line no-control-regex -- 文件名清洗：有意过滤控制字符
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').replace(/[. ]+$/g, '').slice(0, 180) || '未命名文档';
  var alreadyHasExt = spec.extensions.some(function(ext) {
    return base.toLowerCase().endsWith(ext);
  });
  return alreadyHasExt ? base : base + spec.exportExtension;
}

function _fs_topoDocumentTitleFromFile(type, filePath, fileName) {
  var extension = TOPO_DOCUMENT_EXTENSIONS[type];
  var fallback = fileName.endsWith(extension) ? fileName.slice(0, -extension.length) : fileName;
  try {
    var content = _fs_readJsonFile(filePath);
    if (_fs_isPlainObject(content) && typeof content.title === 'string' && content.title.trim()) {
      return content.title.trim();
    }
  } catch { /* 忽略：此处失败按兜底路径继续 */ }
  return fallback || '未命名文档';
}

function _fs_normalizeTopoDocumentManifest(raw) {
  var documents = {};
  if (_fs_isPlainObject(raw)) {
    if (raw.version === 2 && _fs_isPlainObject(raw.documents)) {
      Object.keys(raw.documents).forEach(function(id) {
        var item = raw.documents[id];
        if (!_fs_isPlainObject(item)) return;
        try {
          var type = _fs_normalizeTopoDocumentType(item.type);
          var path = _fs_normalizeTopoDocumentPath(type, item.path);
          documents[id] = {
            id: id,
            type: type,
            title: String(item.title || '').trim() || '未命名文档',
            path: path,
            parentId: item.parentId ? String(item.parentId) : null,
            sortOrder: Number.isFinite(item.sortOrder) ? item.sortOrder : 0,
            createdAt: Number.isFinite(item.createdAt) ? item.createdAt : Date.now(),
            updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : Date.now(),
            version: Number.isFinite(item.version) ? item.version : 1
          };
          if (typeof item.icon === 'string' && item.icon.trim()) documents[id].icon = item.icon.slice(0, 32);
          if (typeof item.color === 'string' && /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(item.color)) documents[id].color = item.color;
          if (item.originalParentId) documents[id].originalParentId = String(item.originalParentId);
          if (item.originalDocumentId) documents[id].originalDocumentId = String(item.originalDocumentId);
        } catch { /* 忽略：此处失败按兜底路径继续 */ }
      });
    } else if (Array.isArray(raw.documents)) {
      // v1 array migration
      raw.documents.forEach(function(item, index) {
        if (!_fs_isPlainObject(item)) return;
        try {
          var type = _fs_normalizeTopoDocumentType(item.type);
          var id = String(item.id || '').trim();
          var path = _fs_normalizeTopoDocumentPath(type, item.path);
          if (!id || documents[id]) return;
          documents[id] = {
            id: id,
            type: type,
            title: String(item.title || '').trim() || '未命名文档',
            path: path,
            parentId: null,
            sortOrder: index,
            createdAt: Number.isFinite(item.createdAt) ? item.createdAt : Date.now(),
            updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : Date.now(),
            version: Number.isFinite(item.version) ? item.version : 1
          };
          if (typeof item.icon === 'string' && item.icon.trim()) documents[id].icon = item.icon.slice(0, 32);
          if (typeof item.color === 'string' && /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(item.color)) documents[id].color = item.color;
          if (item.originalParentId) documents[id].originalParentId = String(item.originalParentId);
          if (item.originalDocumentId) documents[id].originalDocumentId = String(item.originalDocumentId);
        } catch { /* 忽略：此处失败按兜底路径继续 */ }
      });
    }
  }
  return { version: 2, documents: documents };
}

function _fs_scanTopoDocumentFiles(rootDir, cardPath, previousManifest) {
  var docsDir = _fs_topoDocumentsDir(rootDir, cardPath);
  if (!nodeFs.existsSync(docsDir)) return {};
  var previousByPath = new Map();
  Object.keys(previousManifest.documents).forEach(function(id) {
    var item = previousManifest.documents[id];
    previousByPath.set(_fs_topoDocumentPathKey(item), item);
  });
  var documents = {};
  var maxSortOrder = 0;
  Object.keys(previousManifest.documents).forEach(function(id) {
    if (previousManifest.documents[id].sortOrder > maxSortOrder) {
      maxSortOrder = previousManifest.documents[id].sortOrder;
    }
  });

  nodeFs.readdirSync(docsDir, { withFileTypes: true })
    .filter(function(entry) { return entry.isFile(); })
    .sort(function(a, b) { return a.name.localeCompare(b.name, 'zh-CN'); })
    .forEach(function(entry) {
      var fileName = entry.name;
      if (fileName === TOPO_DOCUMENT_MANIFEST || fileName === 'manifest.json' || fileName.startsWith('tree.json')) return;

      var type = null;
      Object.keys(TOPO_DOCUMENT_EXTENSIONS).forEach(function(extType) {
        if (fileName.endsWith(TOPO_DOCUMENT_EXTENSIONS[extType])) {
          type = extType;
        }
      });
      if (!type) return;

      var filePath = nodePath.join(docsDir, fileName);
      var stat = nodeFs.statSync(filePath);
      var previous = previousByPath.get(type + ':' + fileName);
      var extension = TOPO_DOCUMENT_EXTENSIONS[type];
      var id = previous ? previous.id : (fileName.endsWith(extension) ? fileName.slice(0, -extension.length) : 'doc_' + randomUUID().replace(/-/g, ''));
      documents[id] = {
        id: id,
        type: type,
        title: previous ? previous.title : _fs_topoDocumentTitleFromFile(type, filePath, fileName),
        path: fileName,
        parentId: previous ? previous.parentId : null,
        sortOrder: previous ? previous.sortOrder : (++maxSortOrder),
        createdAt: previous ? previous.createdAt : stat.birthtimeMs,
        updatedAt: previous ? Math.max(previous.updatedAt, stat.mtimeMs) : stat.mtimeMs,
        version: previous ? previous.version : 1
      };
      if (previous && typeof previous.icon === 'string' && previous.icon) documents[id].icon = previous.icon;
      if (previous && typeof previous.color === 'string' && previous.color) documents[id].color = previous.color;
    });
  return documents;
}

function _fs_reconcileTopoDocumentManifest(rootDir, cardPath, manifest) {
  var normalized = _fs_normalizeTopoDocumentManifest(manifest);
  var scanned = _fs_scanTopoDocumentFiles(rootDir, cardPath, normalized);
  var scannedByPath = new Map();
  Object.keys(scanned).forEach(function(id) {
    var item = scanned[id];
    scannedByPath.set(_fs_topoDocumentPathKey(item), item);
  });
  var usedPaths = new Set();
  var documents = {};
  var removed = 0;
  Object.keys(normalized.documents).forEach(function(id) {
    var item = normalized.documents[id];
    var key = _fs_topoDocumentPathKey(item);
    var scannedItem = scannedByPath.get(key);
    if (!scannedItem) {
      removed += 1;
      return;
    }
    usedPaths.add(key);
    documents[id] = Object.assign({}, scannedItem, item, {
      updatedAt: Math.max(item.updatedAt, scannedItem.updatedAt),
    });
  });
  var added = 0;
  Object.keys(scanned).forEach(function(id) {
    var item = scanned[id];
    var key = _fs_topoDocumentPathKey(item);
    if (usedPaths.has(key)) return;
    added += 1;
    documents[id] = item;
  });
  var repaired = { version: 2, documents: documents };
  return {
    manifest: repaired,
    added: added,
    removed: removed,
    changed: added > 0 || removed > 0 || JSON.stringify(repaired) !== JSON.stringify(normalized),
  };
}

function _fs_loadTopoDocumentManifest(rootDir, cardPath) {
  var treePath = _fs_topoDocumentManifestPath(rootDir, cardPath);
  var docsDir = _fs_topoDocumentsDir(rootDir, cardPath);
  var oldManifestPath = nodePath.join(docsDir, 'manifest.json');
  
  if (!nodeFs.existsSync(treePath) && nodeFs.existsSync(oldManifestPath)) {
    try {
      nodeFs.renameSync(oldManifestPath, treePath);
    } catch { /* 忽略：此处失败按兜底路径继续 */ }
  }
  
  if (!nodeFs.existsSync(treePath)) return { manifest: { version: 2, documents: {} }, corrupted: false, normalized: false };
  try {
    var raw = _fs_readJsonFile(treePath);
    var manifest = _fs_normalizeTopoDocumentManifest(raw);
    return { manifest: manifest, corrupted: false, normalized: JSON.stringify(raw) !== JSON.stringify(manifest) };
  } catch {
    var backupPath = treePath + '.broken-' + Date.now();
    try {
      nodeFs.copyFileSync(treePath, backupPath);
    } catch { /* 忽略：此处失败按兜底路径继续 */ }
    return { manifest: { version: 2, documents: {} }, corrupted: true, normalized: true };
  }
}

function _fs_readTopoDocumentManifest(rootDir, cardPath) {
  var treePath = _fs_topoDocumentManifestPath(rootDir, cardPath);
  var loaded = _fs_loadTopoDocumentManifest(rootDir, cardPath);
  var reconciled = _fs_reconcileTopoDocumentManifest(rootDir, cardPath, loaded.manifest);
  if (loaded.corrupted || loaded.normalized || reconciled.changed) {
    if (nodeFs.existsSync(_fs_topoDocumentsDir(rootDir, cardPath)) || nodeFs.existsSync(treePath)) {
      _fs_writeTopoDocumentManifest(rootDir, cardPath, reconciled.manifest);
    }
  }
  return reconciled.manifest;
}

function _fs_writeTopoDocumentManifest(rootDir, cardPath, manifest) {
  var manifestPath = _fs_topoDocumentManifestPath(rootDir, cardPath);
  _fs_ensureDir(nodePath.dirname(manifestPath));
  _fs_writeJsonFile(manifestPath, _fs_normalizeTopoDocumentManifest(manifest));
}

function _fs_findTopoDocument(rootDir, cardPath, documentId) {
  var manifest = _fs_readTopoDocumentManifest(rootDir, cardPath);
  var id = String(documentId || '').trim();
  var item = manifest.documents[id];
  if (!item) {
    throw new Error('文档不存在: ' + id);
  }
  return { manifest: manifest, item: item };
}

function _fs_createTopoDocumentInitialContent(type, title, timestamp) {
  if (type === 'smart') {
    return {
      schema: TOPO_DOCUMENT_SCHEMAS.smart,
      version: 1,
      title: title,
      blocks: [],
      metadata: { createdAt: timestamp, updatedAt: timestamp },
    };
  }
  if (type === 'mindmap') {
    return {
      schema: TOPO_DOCUMENT_SCHEMAS.mindmap,
      version: 2,
      title: title,
      root: {
        data: { text: title || '中心主题', expandState: 'expand' },
        children: []
      },
      theme: 'default',
      layout: 'logicalStructure',
      metadata: { createdAt: timestamp, updatedAt: timestamp, editor: 'simple-mind-map' }
    };
  }
  if (type === 'excalidraw') {
    return {
      schema: TOPO_DOCUMENT_SCHEMAS.excalidraw,
      version: 1,
      title: title,
      scene: {
        elements: [],
        appState: { viewBackgroundColor: '#ffffff' },
      },
      metadata: { createdAt: timestamp, updatedAt: timestamp, editor: 'excalidraw' },
    };
  }
  if (type === 'cardspec') {
    return {
      schema: TOPO_DOCUMENT_SCHEMAS.cardspec,
      version: 1,
      title: title,
      layout: 'stack',
      components: [],
      metadata: { createdAt: timestamp, updatedAt: timestamp, generatedBy: 'user' },
    };
  }
  if (type === 'image') {
    return {
      schema: TOPO_DOCUMENT_SCHEMAS.image,
      version: 1,
      title: title,
      // 空 src = 尚未选图：创建链路随后弹本地文件选择框并写回 assets/ 相对引用。
      src: '',
      alt: '',
      fit: 'contain',
      metadata: { createdAt: timestamp, updatedAt: timestamp, editor: 'image' },
    };
  }
  // 导入型文档绝不走新建接口；这里只是「引用 JSON 丢失」时给读盘链路的安全兜底，
  // payload=null + missing=true 让阅读器显示损坏占位，而不是伪造一份正文。
  if (type === 'html') {
    return {
      schema: TOPO_DOCUMENT_SCHEMAS.html,
      version: 1,
      kind: 'html',
      title: title,
      payload: null,
      importedAt: timestamp,
      missing: true,
    };
  }
  // compat：旧 flowchart 文档在文件缺失 / 回收站恢复时仍可生成兜底内容，
  // 但 _fs_createTopoDocument 已被 creatable 守卫拦住，不会再新建。
  if (type === 'flowchart') {
    return {
      schema: TOPO_DOCUMENT_SCHEMAS.flowchart,
      version: 2,
      title: title,
      cells: [
        {
          id: 'start-node',
          shape: 'rect',
          x: 240,
          y: 100,
          width: 120,
          height: 50,
          attrs: { 
            body: {
              fill: '#dcfce7',
              stroke: '#16a34a',
              strokeWidth: 2,
              rx: 25,
              ry: 25,
            },
            label: { 
              text: '开始',
              fill: '#1e293b',
              fontSize: 14,
              fontWeight: 'bold',
            } 
          },
          data: { kind: 'start' }
        }
      ],
      viewport: { zoom: 1, pan: { x: 0, y: 0 } },
      metadata: { createdAt: timestamp, updatedAt: timestamp, editor: 'x6' },
    };
  }
  throw new Error('不支持的文档类型: ' + type);
}

function _fs_writeTopoDocumentContent(filePath, type, content) {
  _fs_ensureDir(nodePath.dirname(filePath));
  if (!_fs_isPlainObject(content)) {
    throw new Error('结构化文档内容必须是对象');
  }
  var expectedSchema = TOPO_DOCUMENT_SCHEMAS[type];
  if (expectedSchema && content.schema && content.schema !== expectedSchema) {
    throw new Error('文档 schema 与类型不匹配');
  }
  var normalizedContent = Object.assign({}, content);
  if (expectedSchema && !normalizedContent.schema) {
    normalizedContent.schema = expectedSchema;
  }
  if (!Number.isFinite(normalizedContent.version)) {
    normalizedContent.version = 1;
  }
  // A 阶段：正文顶层补自描述 id。文件名即 docId，旧档在下次保存时自动获得身份，
  // 无需迁移；移动 / 恢复时若发生改名也会在这里自愈。
  _fs_writeJsonFile(filePath, withSelfDescribingDocumentId(normalizedContent, filePath, Object.values(DOCUMENT_EXTENSIONS)));
}

function _fs_listTopoDocuments(rootDir, cardPath) {
  var manifest = _fs_readTopoDocumentManifest(rootDir, cardPath);
  return Object.keys(manifest.documents).map(function(id) {
    return manifest.documents[id];
  });
}

function _fs_repairTopoDocuments(rootDir, cardPath) {
  var loaded = _fs_loadTopoDocumentManifest(rootDir, cardPath);
  var reconciled = _fs_reconcileTopoDocumentManifest(rootDir, cardPath, loaded.manifest);
  _fs_writeTopoDocumentManifest(rootDir, cardPath, reconciled.manifest);
  return {
    repaired: loaded.corrupted || loaded.normalized || reconciled.changed,
    corrupted: loaded.corrupted,
    added: reconciled.added,
    removed: reconciled.removed,
    documents: Object.keys(reconciled.manifest.documents).map(function(id) { return reconciled.manifest.documents[id]; }),
  };
}

function _fs_exportTopoDocument(rootDir, cardPath, documentId) {
  var found = _fs_findTopoDocument(rootDir, cardPath, documentId);
  // 导入型文档导出的是载荷文件的原始字节，而不是引用 JSON / 结构化正文。
  // contentBase64 保证非 UTF-8（如 GBK HTML）与未来二进制格式（PDF）字节级保真。
  if (_fs_isImportedDocumentType(found.item.type)) {
    var spec = TOPO_IMPORT_SPECS[found.item.type];
    var imported = _fs_topoDocumentImportedPayload(rootDir, cardPath, found.item);
    var payloadPath = imported.payloadPath;
    var payloadStat = payloadPath && nodeFs.existsSync(payloadPath) ? nodeFs.lstatSync(payloadPath) : null;
    if (!payloadStat || !payloadStat.isFile() || payloadStat.isSymbolicLink()) {
      throw new Error('导入文档的源文件缺失，无法导出');
    }
    var buffer = nodeFs.readFileSync(payloadPath);
    return {
      fileName: _fs_importedDocumentExportFileName(found.item.title, spec),
      type: found.item.type,
      mimeType: spec.mimeType,
      content: buffer.toString('utf8'),
      contentBase64: buffer.toString('base64'),
    };
  }
  var filePath = _fs_topoDocumentAbsolutePath(rootDir, cardPath, found.item);
  var fileName = nodePath.basename(found.item.path);
  var body = nodeFs.existsSync(filePath)
    ? _fs_readJsonFile(filePath)
    : _fs_createTopoDocumentInitialContent(found.item.type, found.item.title, Date.now());
  body = withSelfDescribingDocumentId(body, filePath, Object.values(DOCUMENT_EXTENSIONS));
  return {
    fileName: fileName,
    type: found.item.type,
    mimeType: 'application/json;charset=utf-8',
    content: JSON.stringify(body, null, 2),
  };
}

async function _fs_openTopoDocumentFolder(rootDir, cardPath, documentId) {
  var found = _fs_findTopoDocument(rootDir, cardPath, documentId);
  var filePath = _fs_topoDocumentAbsolutePath(rootDir, cardPath, found.item);
  var folderPath = nodePath.dirname(filePath);
  if (!nodeFs.existsSync(folderPath)) return false;
  var err = await shell.openPath(folderPath);
  return err === '';
}

function _fs_createTopoDocument(rootDir, cardPath, input) {
  var type = _fs_normalizeTopoDocumentType(input && input.type);
  // flowchart 只作 compat 保留在扩展名表里，绝不允许再新建。
  if (!Object.prototype.hasOwnProperty.call(TOPO_CREATABLE_DOCUMENT_TYPES, type)) {
    throw new Error('该文档类型已下线，不能新建: ' + type);
  }
  var title = String(input && input.title || '').trim();
  if (!title) throw new Error('文档名称不能为空');
  var now = Date.now();
  var docsDir = _fs_topoDocumentsDir(rootDir, cardPath);
  _fs_ensureDir(docsDir);
  var manifest = _fs_readTopoDocumentManifest(rootDir, cardPath);
  var id = newDocumentId();
  var fileName = id + TOPO_DOCUMENT_EXTENSIONS[type];
  var filePath = nodePath.join(docsDir, fileName);
  
  var maxSortOrder = 0;
  var parentId = (input && input.parentId) ? String(input.parentId) : null;
  if (parentId && !manifest.documents[parentId]) {
    throw new Error('父文档不存在');
  }
  Object.keys(manifest.documents).forEach(function(did) {
    if (manifest.documents[did].parentId === parentId && manifest.documents[did].sortOrder > maxSortOrder) {
      maxSortOrder = manifest.documents[did].sortOrder;
    }
  });

  var item = {
    id: id,
    type: type,
    title: title,
    path: fileName,
    parentId: parentId,
    sortOrder: ++maxSortOrder,
    createdAt: now,
    updatedAt: now,
    version: 1
  };
  var initialContent = _fs_createTopoDocumentInitialContent(type, title, now);
  _fs_writeTopoDocumentContent(filePath, type, initialContent);
  manifest.documents[id] = item;
  _fs_writeTopoDocumentManifest(rootDir, cardPath, manifest);
  return item;
}

/**
 * Markdown → 智能文档导入的取文件阶段：只弹框选文件 + 读 UTF-8 文本，
 * **不落盘、不建清单项**。渲染层负责格式校验、转成 BlockNote blocks、
 * 再调用 createTopoDocument('smart') + writeTopoDocument 落盘。
 *
 * 与 _fs_importLocalDocuments 的区别：那边把原始字节复制到 _files/ 供只读阅读器
 * 使用，正文绝不进 IPC；这边必须把文本交给渲染层，否则无法转成可编辑的智能文档。
 * sourcePaths 显式传入时跳过原生对话框（自动化夹具用），校验链路完全相同。
 */
async function _fs_readLocalMarkdownFiles(rootDir, cardPath, input) {
  rootDir = _fs_requireValidWorkDir(rootDir);
  // 只做 cardPath 的越界校验：本函数不读写 cardPath 下的任何文件，但拒绝
  // 让导入动作挂在一个非法路径上，避免后续 create/write 才炸。
  _fs_resolveKbsPath(rootDir, cardPath);
  var request = _fs_isPlainObject(input) ? input : {};
  var sourcePaths = Array.isArray(request.sourcePaths) ? request.sourcePaths : null;
  if (!sourcePaths) {
    var selection = await dialog.showOpenDialog({
      title: '导入 Markdown 文档（转换为智能文档）',
      properties: ['openFile', 'multiSelections'],
      filters: [{
        name: 'Markdown 文档',
        extensions: TOPO_MARKDOWN_IMPORT.extensions.map(function(ext) { return ext.slice(1); }),
      }],
    });
    if (selection.canceled || !selection.filePaths || selection.filePaths.length === 0) return { files: [] };
    sourcePaths = selection.filePaths;
  }
  if (sourcePaths.length === 0) return { files: [] };
  if (sourcePaths.length > TOPO_MARKDOWN_IMPORT.maxFiles) {
    throw new Error('单次最多导入 ' + TOPO_MARKDOWN_IMPORT.maxFiles + ' 个 Markdown 文件');
  }

  var totalBytes = 0;
  var files = [];
  sourcePaths.forEach(function(rawPath) {
    var abs = String(rawPath || '').trim();
    if (!abs || !nodePath.isAbsolute(abs)) throw new Error('导入文件路径不合法');
    var resolved = nodePath.resolve(abs);
    var extension = nodePath.extname(resolved).toLowerCase();
    if (TOPO_MARKDOWN_IMPORT.extensions.indexOf(extension) < 0) {
      throw new Error('不支持的文件类型: ' + (extension || '无扩展名'));
    }
    var stat;
    try {
      stat = nodeFs.lstatSync(resolved);
    } catch {
      throw new Error('源文件不存在: ' + nodePath.basename(resolved));
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error('源文件不是普通文件: ' + nodePath.basename(resolved));
    }
    if (stat.size > TOPO_MARKDOWN_IMPORT.maxFileBytes) {
      throw new Error('文件超过 ' + Math.floor(TOPO_MARKDOWN_IMPORT.maxFileBytes / 1024 / 1024)
        + ' MB 上限: ' + nodePath.basename(resolved));
    }
    totalBytes += stat.size;
    var text = nodeFs.readFileSync(resolved, 'utf8');
    files.push({
      fileName: nodePath.basename(resolved),
      title: nodePath.basename(resolved, extension) || '未命名文档',
      text: text,
      sizeBytes: stat.size,
    });
  });
  if (totalBytes > TOPO_MARKDOWN_IMPORT.maxTotalBytes) {
    throw new Error('本次导入文件合计超过 '
      + Math.floor(TOPO_MARKDOWN_IMPORT.maxTotalBytes / 1024 / 1024) + ' MB 上限');
  }
  return { files: files };
}

/**
 * 从本地导入文档：主进程按原始字节 copyFileSync 到 `_docs/_files/`，
 * 顶层只写一份不含任何正文的引用 JSON。全程不读正文进 IPC / 渲染层内存，
 * 不上传 COS；UTF-8 / GBK / 未来的 PDF 字节都由载荷文件自己承载。
 *
 * 先全量校验（类型 / 大小 / 数量 / 合计 / 父节点）再落盘，中途失败回滚已复制文件。
 * sourcePaths 由主进程文件对话框提供；显式传入时跳过对话框（供自动化夹具调用）。
 */
async function _fs_importLocalDocuments(rootDir, cardPath, input) {
  rootDir = _fs_requireValidWorkDir(rootDir);
  var request = _fs_isPlainObject(input) ? input : {};
  var type = String(request.type || '').trim();
  if (!_fs_isImportedDocumentType(type)) throw new Error('不支持的导入文档类型: ' + type);
  var spec = TOPO_IMPORT_SPECS[type];
  // 源文件路径由主进程对话框提供，不经过渲染层；显式传 sourcePaths 时跳过对话框
  // （自动化夹具 / 批量脚本用），仍然走完全相同的校验与落盘链路。
  var sourcePaths = Array.isArray(request.sourcePaths) ? request.sourcePaths : null;
  if (!sourcePaths) {
    var selection = await dialog.showOpenDialog({
      title: '导入' + type.toUpperCase() + ' 文档',
      properties: ['openFile', 'multiSelections'],
      filters: [{
        name: type.toUpperCase() + ' 文档',
        extensions: spec.extensions.map(function(ext) { return ext.replace(/^\./, ''); }),
      }],
    });
    if (selection.canceled || !selection.filePaths || selection.filePaths.length === 0) return [];
    sourcePaths = selection.filePaths;
  }
  if (sourcePaths.length === 0) return [];
  if (sourcePaths.length > TOPO_IMPORT_MAX_FILES) {
    throw new Error('单次最多导入 ' + TOPO_IMPORT_MAX_FILES + ' 个文件');
  }

  var docsDir = _fs_topoDocumentsDir(rootDir, cardPath);
  var payloadDir = _fs_topoDocumentPayloadDir(rootDir, cardPath);
  var manifest = _fs_readTopoDocumentManifest(rootDir, cardPath);
  var parentId = request.parentId ? String(request.parentId) : null;
  if (parentId && !manifest.documents[parentId]) throw new Error('父文档不存在');

  var prepared = [];
  var totalBytes = 0;
  sourcePaths.forEach(function(rawPath) {
    var abs = String(rawPath || '').trim();
    if (!abs || !nodePath.isAbsolute(abs)) throw new Error('导入文件路径不合法');
    var resolved = nodePath.resolve(abs);
    var extension = nodePath.extname(resolved).toLowerCase();
    if (spec.extensions.indexOf(extension) < 0) {
      throw new Error('不支持的文件类型: ' + (extension || '无扩展名'));
    }
    var stat;
    try {
      stat = nodeFs.lstatSync(resolved);
    } catch {
      throw new Error('源文件不存在: ' + nodePath.basename(resolved));
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error('源文件不是普通文件: ' + nodePath.basename(resolved));
    }
    if (stat.size > spec.maxFileBytes) {
      throw new Error('文件超过 ' + Math.floor(spec.maxFileBytes / 1024 / 1024) + ' MB 上限: ' + nodePath.basename(resolved));
    }
    totalBytes += stat.size;
    prepared.push({
      sourcePath: resolved,
      extension: extension,
      sourceName: nodePath.basename(resolved),
    });
  });
  if (totalBytes > TOPO_IMPORT_MAX_TOTAL_BYTES) {
    throw new Error('本次导入文件合计超过 ' + Math.floor(TOPO_IMPORT_MAX_TOTAL_BYTES / 1024 / 1024) + ' MB 上限');
  }

  // 同名不静默覆盖：同级已有同名标题时自动追加 (2)(3)…；改的是显示名，不动磁盘文件。
  var usedTitles = new Set();
  Object.keys(manifest.documents).forEach(function(id) {
    if (manifest.documents[id].parentId === parentId) usedTitles.add(manifest.documents[id].title);
  });
  prepared.forEach(function(entry) {
    var baseTitle = entry.sourceName.slice(0, -entry.extension.length) || '未命名文档';
    var title = baseTitle;
    var suffix = 2;
    while (usedTitles.has(title)) {
      title = baseTitle + ' (' + suffix + ')';
      suffix += 1;
    }
    usedTitles.add(title);
    entry.title = title;
  });

  var maxSortOrder = 0;
  Object.keys(manifest.documents).forEach(function(id) {
    if (manifest.documents[id].sortOrder > maxSortOrder) maxSortOrder = manifest.documents[id].sortOrder;
  });

  _fs_ensureDir(docsDir);
  _fs_ensureDir(payloadDir);
  var created = [];
  var writtenPaths = [];
  try {
    prepared.forEach(function(entry) {
      var now = Date.now();
      var id = newDocumentId();
      var payloadName = id + entry.extension;
      var payloadPath = nodePath.join(payloadDir, payloadName);
      nodeFs.copyFileSync(entry.sourcePath, payloadPath);
      writtenPaths.push(payloadPath);
      var buffer = nodeFs.readFileSync(payloadPath);
      var reference = {
        schema: TOPO_DOCUMENT_SCHEMAS[type],
        version: 1,
        kind: type,
        title: entry.title,
        payload: {
          path: TOPO_IMPORT_PAYLOAD_DIR + '/' + payloadName,
          sourceName: entry.sourceName,
          size: buffer.length,
          sha256: createHash('sha256').update(buffer).digest('hex'),
          mimeType: spec.mimeType,
        },
        importedAt: now,
      };
      var referencePath = nodePath.join(docsDir, id + TOPO_DOCUMENT_EXTENSIONS[type]);
      _fs_writeJsonFile(referencePath, reference);
      writtenPaths.push(referencePath);
      var item = {
        id: id,
        type: type,
        title: entry.title,
        path: nodePath.basename(referencePath),
        parentId: parentId,
        sortOrder: ++maxSortOrder,
        createdAt: now,
        updatedAt: now,
        version: 1,
      };
      manifest.documents[id] = item;
      created.push(item);
    });
    // 清单一次性提交：中途失败时磁盘上只有尚未被任何清单项引用的孤儿文件。
    _fs_writeTopoDocumentManifest(rootDir, cardPath, manifest);
  } catch (e) {
    writtenPaths.forEach(function(filePath) {
      try { nodeFs.rmSync(filePath, { force: true }); } catch { /* 忽略：回滚尽力而为 */ }
    });
    throw e;
  }
  return created;
}

/**
 * 阅读器取视图数据：主进程校验引用 JSON 的 payload.path 与载荷文件后，
 * 只返回一个 local-file:// URL 和少量元数据，正文不进 IPC、不进渲染层 JS。
 * 载荷缺失 / 引用损坏返回 missing=true，由阅读器显示占位，绝不删清单条目。
 */
function _fs_readImportedDocument(rootDir, cardPath, documentId) {
  rootDir = _fs_requireValidWorkDir(rootDir);
  var found = _fs_findTopoDocument(rootDir, cardPath, documentId);
  if (!_fs_isImportedDocumentType(found.item.type)) throw new Error('该文档不是导入型文档');
  var spec = TOPO_IMPORT_SPECS[found.item.type];
  var info = _fs_topoDocumentImportedPayload(rootDir, cardPath, found.item);
  var payload = _fs_isPlainObject(info.descriptor && info.descriptor.payload) ? info.descriptor.payload : {};
  var stat = info.payloadPath && nodeFs.existsSync(info.payloadPath)
    ? nodeFs.lstatSync(info.payloadPath)
    : null;
  var available = Boolean(stat && stat.isFile() && !stat.isSymbolicLink());
  return {
    documentId: found.item.id,
    type: found.item.type,
    kind: String((info.descriptor && info.descriptor.kind) || found.item.type),
    title: found.item.title,
    sourceName: String(payload.sourceName || ''),
    size: Number.isFinite(payload.size) ? payload.size : (stat ? stat.size : 0),
    mimeType: String(payload.mimeType || spec.mimeType),
    importedAt: Number.isFinite(info.descriptor && info.descriptor.importedAt) ? info.descriptor.importedAt : 0,
    missing: !available,
    url: available ? pathToFileURL(info.payloadPath).href.replace(/^file:\/\//i, 'local-file://') : '',
  };
}

function _fs_readTopoDocument(rootDir, cardPath, documentId) {
  var found;
  try {
    found = _fs_findTopoDocument(rootDir, cardPath, documentId);
  } catch (e) {
    if (e.message.indexOf('文档不存在') !== -1) {
      return null;
    }
    throw e;
  }
  var filePath = _fs_topoDocumentAbsolutePath(rootDir, cardPath, found.item);
  if (!nodeFs.existsSync(filePath)) {
    return withSelfDescribingDocumentId(
      _fs_createTopoDocumentInitialContent(found.item.type, found.item.title, Date.now()),
      filePath,
      Object.values(DOCUMENT_EXTENSIONS)
    );
  }
  return withSelfDescribingDocumentId(_fs_readJsonFile(filePath), filePath, Object.values(DOCUMENT_EXTENSIONS));
}

function _fs_writeTopoDocument(rootDir, cardPath, documentId, content) {
  var found = _fs_findTopoDocument(rootDir, cardPath, documentId);
  // 双重写保护之一：导入型文档是只读的，任何编辑器 / AI / 外部链路都不能
  // 把结构化正文灌进引用 JSON，否则 payload 指针会被覆盖、载荷变成孤儿。
  if (_fs_isImportedDocumentType(found.item.type)) {
    throw new Error('导入型文档为只读，不能写入文档正文');
  }
  var filePath = _fs_topoDocumentAbsolutePath(rootDir, cardPath, found.item);
  _fs_writeTopoDocumentContent(filePath, found.item.type, content);
  var now = Date.now();
  found.item.updatedAt = now;
  found.manifest.documents[found.item.id] = found.item;
  _fs_writeTopoDocumentManifest(rootDir, cardPath, found.manifest);
}

function _fs_renameTopoDocument(rootDir, cardPath, documentId, title) {
  var nextTitle = String(title || '').trim();
  if (!nextTitle) throw new Error('文档名称不能为空');
  var found = _fs_findTopoDocument(rootDir, cardPath, documentId);
  var now = Date.now();
  found.item.title = nextTitle;
  found.item.updatedAt = now;
  found.manifest.documents[found.item.id] = found.item;
  _fs_writeTopoDocumentManifest(rootDir, cardPath, found.manifest);
  return found.item;
}

function _fs_updateTopoDocumentMeta(rootDir, cardPath, documentId, patch) {
  var found = _fs_findTopoDocument(rootDir, cardPath, documentId);
  if (!_fs_isPlainObject(patch)) throw new Error('元数据参数不合法');
  var now = Date.now();
  if (Object.prototype.hasOwnProperty.call(patch, 'icon')) {
    var nextIcon = patch.icon === null ? '' : String(patch.icon || '');
    if (nextIcon.trim()) {
      found.item.icon = nextIcon.trim().slice(0, 32);
    } else {
      delete found.item.icon;
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'color')) {
    var nextColor = patch.color === null ? '' : String(patch.color || '');
    if (/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(nextColor)) {
      found.item.color = nextColor;
    } else {
      delete found.item.color;
    }
  }
  // 列表项的字体样式由右栏「编辑样式」面板统一写入。三个字段都只接受白名单值，
  // 传 null / 非法值一律删除字段恢复默认，避免 manifest 被写入任意 CSS 值。
  if (Object.prototype.hasOwnProperty.call(patch, 'fontSize')) {
    var nextFontSize = patch.fontSize === null ? NaN : Number(patch.fontSize);
    if (isFinite(nextFontSize) && nextFontSize >= 10 && nextFontSize <= 24) {
      found.item.fontSize = Math.round(nextFontSize);
    } else {
      delete found.item.fontSize;
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'fontWeight')) {
    if (patch.fontWeight === 'normal' || patch.fontWeight === 'bold') {
      found.item.fontWeight = patch.fontWeight;
    } else {
      delete found.item.fontWeight;
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'fontStyle')) {
    if (patch.fontStyle === 'normal' || patch.fontStyle === 'italic') {
      found.item.fontStyle = patch.fontStyle;
    } else {
      delete found.item.fontStyle;
    }
  }
  found.item.updatedAt = now;
  found.manifest.documents[found.item.id] = found.item;
  _fs_writeTopoDocumentManifest(rootDir, cardPath, found.manifest);
  return found.item;
}

function _fs_deleteTopoDocument(rootDir, cardPath, documentId) {
  var found = _fs_findTopoDocument(rootDir, cardPath, documentId);
  
  var toDelete = [found.item.id];
  var collectChildren = function(parentId) {
    Object.keys(found.manifest.documents).forEach(function(id) {
      if (found.manifest.documents[id].parentId === parentId) {
        toDelete.push(id);
        collectChildren(id);
      }
    });
  };
  collectChildren(found.item.id);
  
  toDelete.forEach(function(id) {
    var item = found.manifest.documents[id];
    var filePath = _fs_topoDocumentAbsolutePath(rootDir, cardPath, item);
    // 导入型文档的载荷必须与引用 JSON 成对进回收站：载荷单独放一个 category，
    // 其 trashName 记在主 trash 项的 meta 里，恢复 / 清空时才不会留下孤儿文件。
    var payloadTrashName = null;
    if (_fs_isImportedDocumentType(item.type)) {
      var imported = _fs_topoDocumentImportedPayload(rootDir, cardPath, item);
      if (imported.payloadPath && nodeFs.existsSync(imported.payloadPath)) {
        var payloadTarget = _fs_moveToTrash(
          _fs_requireValidWorkDir(rootDir),
          imported.payloadPath,
          TOPO_IMPORT_PAYLOAD_TRASH_CATEGORY,
          { cardPath: String(cardPath || ''), documentId: item.id }
        );
        if (payloadTarget) payloadTrashName = nodePath.basename(payloadTarget);
      }
    }
    _fs_moveToTrash(_fs_requireValidWorkDir(rootDir), filePath, 'topo-documents', {
      cardPath: String(cardPath || ''),
      topoDocumentItem: item,
      ...(payloadTrashName ? { payloadTrashName: payloadTrashName } : {}),
    });
    delete found.manifest.documents[id];
  });
  
  _fs_writeTopoDocumentManifest(rootDir, cardPath, found.manifest);
}

function _fs_listTrashTopoDocuments(rootDir, cardPath) {
  rootDir = _fs_requireValidWorkDir(rootDir);
  return _fs_listTrashItems(rootDir, 'topo-documents').filter(function(item) {
    return item.meta && item.meta.cardPath === String(cardPath || '');
  }).map(function(item) {
    var topoItem = item.meta && item.meta.topoDocumentItem;
    var type = 'smart';
    try {
      type = _fs_normalizeTopoDocumentType(topoItem && topoItem.type);
    } catch { /* 忽略：元数据缺失时走兜底值 */ }
    return {
      trashName: item.trashName,
      originalName: item.originalName,
      originalPath: item.originalPath,
      deletedAt: item.deletedAt,
      size: item.size,
      isDirectory: item.isDirectory,
      documentId: topoItem && topoItem.id ? String(topoItem.id) : '',
      title: topoItem && topoItem.title ? String(topoItem.title) : item.originalName,
      type: type,
    };
  });
}

function _fs_relinkRestoredTopoDocumentChildren(manifest, originalParentId, restoredParentId) {
  if (!originalParentId || !restoredParentId) return;
  Object.keys(manifest.documents).forEach(function(id) {
    var item = manifest.documents[id];
    if (!item || item.id === restoredParentId) return;
    if (item.parentId !== null) return;
    if (item.originalParentId !== String(originalParentId)) return;
    item.parentId = String(restoredParentId);
    item.updatedAt = Date.now();
    delete item.originalParentId;
    manifest.documents[id] = item;
  });
}

function _fs_restoreTrashTopoDocument(rootDir, cardPath, trashName) {
  rootDir = _fs_requireValidWorkDir(rootDir);
  var trashItems = _fs_listTrashItems(rootDir, 'topo-documents');
  var item = trashItems.find(function(candidate) {
    return candidate.trashName === trashName && candidate.meta && candidate.meta.cardPath === String(cardPath || '');
  });
  if (!item) throw new Error('回收站文档不存在');
  var topoItem = item.meta.topoDocumentItem;
  if (!_fs_isPlainObject(topoItem)) throw new Error('回收站文档元数据损坏');
  var type = _fs_normalizeTopoDocumentType(topoItem.type);
  var docsDir = _fs_topoDocumentsDir(rootDir, cardPath);
  var manifest = _fs_readTopoDocumentManifest(rootDir, cardPath);
  var nextId = String(topoItem.id || '');
  if (!nextId || manifest.documents[nextId]) {
    nextId = newDocumentId();
  }
  var safePath = _fs_normalizeTopoDocumentPath(type, topoItem.path || (nextId + TOPO_DOCUMENT_EXTENSIONS[type]));
  if (manifest.documents[nextId] || Object.values(manifest.documents).some(function(existing) { return existing.path === safePath; })) {
    safePath = nextId + TOPO_DOCUMENT_EXTENSIONS[type];
  }
  _fs_ensureDir(docsDir);
  var trashDir = nodePath.join(rootDir, '.trash', 'topo-documents');
  var source = nodePath.resolve(trashDir, nodePath.basename(String(trashName || '')));
  if (!isPathWithinDirCompat(trashDir, source) || !nodeFs.existsSync(source)) throw new Error('回收站文档文件不存在');
  var target = nodePath.join(docsDir, safePath);
  if (nodeFs.existsSync(target)) target = _fs_uniqueFilePath(docsDir, safePath);
  nodeFs.copyFileSync(source, target);
  // 恢复时若 id 因冲突被重新分配，正文里的自描述 id 必须同步，否则身份与 manifest 不一致。
  try {
    var restoredBody = _fs_readJsonFile(target);
    var nextBody = withSelfDescribingDocumentId(restoredBody, target, Object.values(DOCUMENT_EXTENSIONS));
    if (nextBody !== restoredBody) _fs_writeJsonFile(target, nextBody);
  } catch { /* 忽略：元数据缺失时走兜底值 */ }
  // 导入型文档：把载荷从专用回收站恢复到目标节点的 _docs/_files/，并按恢复后的
  // 实际文件名重写引用 JSON 里的 payload.path（恢复时可能自动改名）。载荷缺失时
  // 不阻断文档恢复，阅读器会显示「源文件缺失」占位。
  var payloadTrashName = item.meta && item.meta.payloadTrashName ? String(item.meta.payloadTrashName) : '';
  if (payloadTrashName) {
    try {
      var restoredPayloadPath = _fs_restoreTrashItem(
        rootDir,
        TOPO_IMPORT_PAYLOAD_TRASH_CATEGORY,
        payloadTrashName,
        _fs_topoDocumentPayloadDir(rootDir, cardPath)
      );
      if (restoredPayloadPath && nodeFs.existsSync(restoredPayloadPath)) {
        var restoredDescriptor = _fs_readImportedDocumentDescriptor(target);
        if (_fs_isPlainObject(restoredDescriptor) && _fs_isPlainObject(restoredDescriptor.payload)) {
          restoredDescriptor.payload.path = TOPO_IMPORT_PAYLOAD_DIR + '/' + nodePath.basename(restoredPayloadPath);
          _fs_writeJsonFile(target, restoredDescriptor);
        }
      }
    } catch { /* 忽略：载荷恢复失败按缺失占位继续 */ }
  }
  var restoredPath = nodePath.basename(target);
  var originalDocumentId = topoItem.id ? String(topoItem.id) : null;
  var originalParentId = topoItem.parentId ? String(topoItem.parentId) : null;
  var restoredParentId = null;
  if (originalParentId) {
    if (manifest.documents[originalParentId]) {
      restoredParentId = originalParentId;
    } else {
      var restoredParentItem = Object.values(manifest.documents).find(function(existing) {
        return existing && existing.originalDocumentId === originalParentId;
      });
      restoredParentId = restoredParentItem ? restoredParentItem.id : null;
    }
  }
  var restoredItem = {
    id: nextId,
    type: type,
    title: String(topoItem.title || item.originalName || '未命名文档'),
    path: restoredPath,
    parentId: restoredParentId,
    sortOrder: Object.keys(manifest.documents).length + 1,
    createdAt: Number.isFinite(topoItem.createdAt) ? topoItem.createdAt : Date.now(),
    updatedAt: Date.now(),
    version: Number.isFinite(topoItem.version) ? topoItem.version : 1,
  };
  if (typeof topoItem.icon === 'string' && topoItem.icon.trim()) restoredItem.icon = topoItem.icon.slice(0, 32);
  if (typeof topoItem.color === 'string' && /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(topoItem.color)) restoredItem.color = topoItem.color;
  if (originalDocumentId && nextId !== originalDocumentId) {
    restoredItem.originalDocumentId = originalDocumentId;
  }
  if (originalParentId && !restoredParentId) {
    restoredItem.originalParentId = originalParentId;
  }
  try {
    manifest.documents[nextId] = restoredItem;
    _fs_relinkRestoredTopoDocumentChildren(manifest, topoItem.id, nextId);
    _fs_writeTopoDocumentManifest(rootDir, cardPath, manifest);
  } catch (e) {
    try {
      if (nodeFs.existsSync(target)) nodeFs.rmSync(target, { force: true });
    } catch { /* 忽略：清理失败不影响主流程 */ }
    throw e;
  }
  try {
    if (nodeFs.existsSync(source)) nodeFs.rmSync(source, { force: true });
    if (nodeFs.existsSync(source + '.trash.json')) nodeFs.rmSync(source + '.trash.json', { force: true });
  } catch { /* 忽略：清理失败不影响主流程 */ }
  return restoredItem;
}

function _fs_moveTopoDocument(rootDir, cardPath, documentId, newParentId, newSortOrder) {
  var found = _fs_findTopoDocument(rootDir, cardPath, documentId);
  var nextParentId = newParentId ? String(newParentId) : null;
  if (nextParentId && !found.manifest.documents[nextParentId]) {
    throw new Error('父文档不存在');
  }
  // Optional: check cycle
  var checkCycle = function(parentId) {
    var current = parentId;
    while (current) {
      if (current === found.item.id) throw new Error('不能将文档移动到其子文档中');
      current = found.manifest.documents[current] ? found.manifest.documents[current].parentId : null;
    }
  };
  checkCycle(nextParentId);
  
  found.item.parentId = nextParentId;
  found.item.sortOrder = newSortOrder || 0;
  found.item.updatedAt = Date.now();
  found.manifest.documents[found.item.id] = found.item;
  _fs_writeTopoDocumentManifest(rootDir, cardPath, found.manifest);
  return found.item;
}

// ===== 跨节点移动文档（含整棵子文档子树与附件） =====

// 从文档内容（任意结构化对象）中提取所有 `_attach/<name>` 引用，去重返回。
// 采用 JSON 序列化后扫描，确保覆盖所有块类型（image/file/video/audio 等）
// 以及富文本内联引用，避免漏改导致图裂。
function _fs_extractAttachmentRefs(content) {
  var refs = {};
  var text;
  try {
    text = JSON.stringify(content == null ? '' : content);
  } catch {
    return [];
  }
  var re = /_attach\/[^"'\\\s]+/g;
  var m;
  while ((m = re.exec(text)) !== null) {
    refs[m[0]] = true;
  }
  return Object.keys(refs);
}

// 用 { 旧ref: 新ref } 映射表重写内容中的 `_attach` 引用。
// 按 JSON 引号边界替换（"_attach/foo.png" -> "_attach/foo-1.png"），
// 避免把更长文件名的前缀误伤成另一个引用。
function _fs_rewriteAttachmentRefsInContent(content, refMap) {
  if (!refMap || !Object.keys(refMap).length) return content;
  var text;
  try {
    text = JSON.stringify(content == null ? '' : content);
  } catch {
    return content;
  }
  Object.keys(refMap).forEach(function(oldRef) {
    var newRef = refMap[oldRef];
    if (!newRef || newRef === oldRef) return;
    var quotedOld = JSON.stringify(oldRef);
    var quotedNew = JSON.stringify(newRef);
    text = text.split(quotedOld).join(quotedNew);
  });
  try {
    return JSON.parse(text);
  } catch {
    return content;
  }
}

// 将一篇文档的附件从源节点复制到目标节点，返回 { 旧ref: 新ref } 映射。
// 源附件缺失时跳过改写（避免图裂），复制/导入失败也跳过（不阻断移动主流程）。
async function _fs_copyDocumentAttachmentsToCard(rootDir, sourceCardPath, targetCardPath, content) {
  var refMap = {};
  var refs = _fs_extractAttachmentRefs(content);
  for (var i = 0; i < refs.length; i++) {
    var ref = refs[i];
    if (refMap[ref]) continue;
    var newRef;
    try {
      newRef = await attachmentService.copyAttachmentToCard(rootDir, sourceCardPath, ref, targetCardPath);
    } catch {
      continue;
    }
    if (newRef) refMap[ref] = newRef;
  }
  return refMap;
}

/**
 * 跨节点移动导入型文档：不能走「读结构化正文 → 重写正文」的通用链路。
 * 这里复制载荷字节 + 按新 id 重写那份小引用 JSON，正文始终不进 JS 内存。
 */
function _fs_copyImportedDocumentToCard(rootDir, sourceCardPath, item, targetCardPath, targetDocsDir, newId, newParentId, sortOrder) {
  var spec = TOPO_IMPORT_SPECS[item.type];
  var source = _fs_topoDocumentImportedPayload(rootDir, sourceCardPath, item);
  var payloadDir = _fs_topoDocumentPayloadDir(rootDir, targetCardPath);
  _fs_ensureDir(payloadDir);
  var payloadExt = source.payloadPath ? nodePath.extname(source.payloadPath) : (spec.extensions[0] || '.bin');
  var payloadName = newId + payloadExt;
  var targetPayload = nodePath.join(payloadDir, payloadName);
  if (source.payloadPath && nodeFs.existsSync(source.payloadPath)) {
    var stat = nodeFs.lstatSync(source.payloadPath);
    if (stat.isFile() && !stat.isSymbolicLink()) nodeFs.copyFileSync(source.payloadPath, targetPayload);
  }
  var descriptor = _fs_isPlainObject(source.descriptor)
    ? JSON.parse(JSON.stringify(source.descriptor))
    : {
        schema: TOPO_DOCUMENT_SCHEMAS[item.type],
        version: 1,
        kind: item.type,
        title: item.title,
        importedAt: Date.now(),
      };
  if (!_fs_isPlainObject(descriptor.payload)) descriptor.payload = {};
  descriptor.payload.path = TOPO_IMPORT_PAYLOAD_DIR + '/' + payloadName;
  var referencePath = nodePath.join(targetDocsDir, newId + TOPO_DOCUMENT_EXTENSIONS[item.type]);
  _fs_writeJsonFile(referencePath, descriptor);
  var now = Date.now();
  var newItem = {
    id: newId,
    type: item.type,
    title: item.title,
    path: nodePath.basename(referencePath),
    parentId: newParentId,
    sortOrder: sortOrder,
    createdAt: item.createdAt || now,
    updatedAt: now,
    version: item.version || 1,
  };
  if (typeof item.icon === 'string' && item.icon) newItem.icon = item.icon;
  if (typeof item.color === 'string' && item.color) newItem.color = item.color;
  return newItem;
}

// 跨节点移动一篇文档及其全部子文档，并迁移对应附件。
// 返回 { moved: [...], targetCardPath, movedCount, attachmentCount, attachmentCleaned }。
// 策略：先把整棵子树（含附件）写入目标节点，再删除源（进回收站）。
// 写入失败不影响源数据；删除失败也不影响已写入的目标。
// 删除源后，再清理源节点中「被移动文档引用、且其他活动文档不再引用」的孤儿附件（进附件回收站，可撤销）。
async function _fs_moveTopoDocumentToCard(rootDir, sourceCardPath, documentId, targetCardPath) {
  rootDir = _fs_requireValidWorkDir(rootDir);
  if (!targetCardPath || !String(targetCardPath).trim()) {
    throw new Error('目标节点不能为空');
  }
  var sourceManifest = _fs_readTopoDocumentManifest(rootDir, sourceCardPath);
  var sourceKey = String(documentId || '');
  var sourceItem = sourceManifest.documents[sourceKey];
  if (!sourceItem) throw new Error('源文档不存在: ' + documentId);

  // 同节点内移动：直接复用既有 reparent 逻辑（不产生副本、不动附件）。
  if (String(sourceCardPath) === String(targetCardPath)) {
    return _fs_moveTopoDocument(rootDir, sourceCardPath, documentId, null, 0);
  }

  // 提前校验目标节点目录合法（不存在则抛错，避免写到无效位置）。
  if (targetCardPath !== '__ROOT__') _fs_resolveKbsPath(rootDir, targetCardPath);

  // 收集整棵子树（深度优先，含自身）。
  var subtreeIds = [];
  (function collect(id) {
    subtreeIds.push(id);
    Object.keys(sourceManifest.documents).forEach(function(did) {
      if (sourceManifest.documents[did].parentId === id) collect(did);
    });
  })(sourceKey);

  // docId 是全库稳定主键：只在目标节点已存在同 id 时才重新分配，其余一律保留原 id。
  // 历史上无条件 idRemap 会让「节点关联文档 / 文档间引用」在移动一次后全部失效。
  var targetManifest = _fs_readTopoDocumentManifest(rootDir, targetCardPath);
  var idRemap = planDocumentIdRemap(subtreeIds, Object.keys(targetManifest.documents), newDocumentId);
  var targetDocsDir = _fs_topoDocumentsDir(rootDir, targetCardPath);
  _fs_ensureDir(targetDocsDir);
  var maxSortOrder = 0;
  Object.keys(targetManifest.documents).forEach(function(did) {
    if (targetManifest.documents[did].sortOrder > maxSortOrder) maxSortOrder = targetManifest.documents[did].sortOrder;
  });

  var movedItems = [];
  var attachmentCount = 0;
  var movedAttachmentRefs = {};

  for (const oldId of subtreeIds) {
    var item = sourceManifest.documents[oldId];
    // 根文档在目标节点置为顶层（parentId=null）；子文档的 parentId 指向
    // 同子树中已被移动文档的新 id。
    var newParentId = (oldId === sourceKey)
      ? null
      : (item.parentId ? (idRemap[item.parentId] || item.parentId) : null);
    var newId = idRemap[oldId] || oldId;
    if (_fs_isImportedDocumentType(item.type)) {
      const importedItem = _fs_copyImportedDocumentToCard(
        rootDir, sourceCardPath, item, targetCardPath, targetDocsDir,
        newId, newParentId, ++maxSortOrder
      );
      targetManifest.documents[newId] = importedItem;
      movedItems.push(importedItem);
      continue;
    }
    var content = _fs_readTopoDocument(rootDir, sourceCardPath, oldId);
    var refMap = await _fs_copyDocumentAttachmentsToCard(rootDir, sourceCardPath, targetCardPath, content);
    attachmentCount += Object.keys(refMap).length;
    Object.keys(refMap).forEach(function(r) { movedAttachmentRefs[r] = true; });
    if (Object.keys(refMap).length) {
      content = _fs_rewriteAttachmentRefsInContent(content, refMap);
    }
    var fileName = newId + TOPO_DOCUMENT_EXTENSIONS[item.type];
    var filePath = nodePath.join(targetDocsDir, fileName);
    _fs_writeTopoDocumentContent(filePath, item.type, content);
    var now = Date.now();
    var newItem = {
      id: newId,
      type: item.type,
      title: item.title,
      path: fileName,
      parentId: newParentId,
      sortOrder: ++maxSortOrder,
      createdAt: item.createdAt || now,
      updatedAt: now,
      version: item.version || 1,
    };
    if (typeof item.icon === 'string' && item.icon) newItem.icon = item.icon;
    if (typeof item.color === 'string' && item.color) newItem.color = item.color;
    targetManifest.documents[newId] = newItem;
    movedItems.push(newItem);
  }

  // 先提交目标清单，再删除源子树（进回收站，便于撤销/恢复）。
  _fs_writeTopoDocumentManifest(rootDir, targetCardPath, targetManifest);
  _fs_deleteTopoDocument(rootDir, sourceCardPath, documentId);

  // 清理源节点孤儿附件：被移动文档引用、且源节点其他活动文档不再引用的附件。
  // 统一抽象下本地驱动走回收站（可撤销），云端驱动是真删；只在源子树删除成功后执行。
  // 被共用的附件保留不动。
  var attachmentCleaned = 0;
  if (movedAttachmentRefs && Object.keys(movedAttachmentRefs).length) {
    var stillReferenced = {};
    try {
      var remainingManifest = _fs_readTopoDocumentManifest(rootDir, sourceCardPath);
      Object.keys(remainingManifest.documents).forEach(function(rid) {
        try {
          var c = _fs_readTopoDocument(rootDir, sourceCardPath, rid);
          _fs_extractAttachmentRefs(c).forEach(function(r) { stillReferenced[r] = true; });
        } catch { /* 忽略：单项读取失败时跳过 */ }
      });
    } catch { /* 忽略：单项读取失败时跳过 */ }
    for (var ref of Object.keys(movedAttachmentRefs)) {
      if (stillReferenced[ref]) continue; // 仍被源节点其他文档引用，保留
      try {
        await attachmentService.deleteAttachment(rootDir, sourceCardPath, ref);
        attachmentCleaned += 1;
      } catch { /* 忽略：此处失败按兜底路径继续 */ }
    }
  }

  // 只在真的发生冲突改名时改写引用：节点 linkedDocuments 与正文 docLink 都按 docId
  // 寻址，不跟着改会让「关联文档 / 文档双链」一次移动全部失效。返回一个 idRemap
  // 而不消费是历史遗漏，这里在主进程内就地闭环（仍然把 idRemap 返回给渲染层）。
  if (Object.keys(idRemap).length) {
    documentIndexService.rewriteDocumentIdReferences(rootDir, idRemap);
  }

  return {
    moved: movedItems,
    targetCardPath: targetCardPath,
    movedCount: movedItems.length,
    attachmentCount: attachmentCount,
    attachmentCleaned: attachmentCleaned,
    // 真正被改名的 id（通常为空对象）。引用方仍可据此更新自身内存记录。
    idRemap: idRemap,
  };
}

// 跨房间移动一批节点（含其整棵子目录树：子房间/文档/附件），并重分配房间级连线。
// P1：读写一律走 graphMetaService 的「逻辑 meta」接口，不能直接碰 _graph.json ——
// 房间可能是 v2 分片格式，索引里没有 children/edges，直接读会静默清空整张图。
// 逻辑 meta 形状：{ children: { [basename]: {...} }, edges: [{ id, source, target, ... }], zoom, pan }。
// 节点 key 与 edge 的 source/target 均为 room 相对 basename。
// 规则：
//  - 移动 = 从源房间 children 移除 + 整个节点目录树物理 relocate 到目标房间目录 + 写入目标 children。
//  - 连线边界集合运算：两端都在被移动集合内 → 保留并随迁入目标房间（内部连线，含改名后引用）；
//    一端在集合内、一端在源房间其余节点 → 丢弃（与源房间的连线不保留）；两端都不在集合内 → 留源房间。
//  - 目标房间同名节点自动重命名（foo → foo-1），并同步改写 intra-batch 连线引用。
//  - 防环：目标房间不能等于任一被移动节点路径，也不能是其后代子房间。
//  - 落点：整批节点保持相对布局（同一个 dx/dy 平移）挪进目标房间空白区域，
//    不与目标房间已有节点叠放；options.positionsByNode 用于撤销时精确恢复原坐标。
// 返回 { moved:[新basename], keptEdges, droppedEdges, targetRoomPath, sourceRoomPath,
//        renamed:{old:new}, positions:{newBasename:{x,y}|null} }。
function _fs_moveTopoNodesToRoom(rootDir, sourceRoomPath, nodeIds, targetRoomPath, options) {
  rootDir = _fs_requireValidWorkDir(rootDir);
  var norm = function (ref) {
    return String(ref || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
  };
  var joinp = function (a, b) {
    var na = norm(a); var nb = norm(b);
    if (!nb) return na;
    if (!na) return nb;
    if (nb === na || nb.indexOf(na + '/') === 0) return nb;
    return na + '/' + nb;
  };
  sourceRoomPath = norm(sourceRoomPath);
  targetRoomPath = norm(targetRoomPath);
  if (!sourceRoomPath) throw new Error('源房间不能为空');
  if (!targetRoomPath) throw new Error('目标房间不能为空');
  if (!Array.isArray(nodeIds) || nodeIds.length === 0) throw new Error('未选择要移动的节点');
  if (targetRoomPath === sourceRoomPath) throw new Error('目标房间不能与源房间相同');

  var sourceDir = _fs_resolveKbsPath(rootDir, sourceRoomPath);
  var targetDir = _fs_resolveKbsPath(rootDir, targetRoomPath);
  if (!nodeFs.existsSync(sourceDir)) throw new Error('源房间不存在: ' + sourceRoomPath);
  // P0：目标房间可能是一个尚未物化的轻量节点（下钻后还没写过任何内容）。
  // 不再把「目录已存在」当硬前提；后续 graphMetaService.writeGraphMeta 会补齐目录并写入目标图。
  if (!nodeFs.existsSync(targetDir)) _fs_ensureDir(targetDir);

  var sourceMeta = graphMetaService.readGraphMeta(rootDir, sourceRoomPath);
  var sourceChildren = (sourceMeta && sourceMeta.children && typeof sourceMeta.children === 'object' && !Array.isArray(sourceMeta.children)) ? sourceMeta.children : {};
  var sourceEdges = Array.isArray(sourceMeta && sourceMeta.edges) ? sourceMeta.edges : [];

  // 被移动集合（仅保留源房间中真实存在的节点）
  var movedSet = {};
  var movedList = [];
  nodeIds.map(norm).forEach(function (id) {
    if (!id || movedSet[id] || !sourceChildren[id]) return;
    movedSet[id] = true;
    movedList.push(id);
  });
  if (movedList.length === 0) throw new Error('所选节点均不在源房间中');

  // 防环：目标不能等于任一被移动节点路径，也不能是其后代
  for (var c = 0; c < movedList.length; c += 1) {
    var movedPath = joinp(sourceRoomPath, movedList[c]);
    if (targetRoomPath === movedPath) throw new Error('不能把节点移动到其自身内部');
    if (targetRoomPath.indexOf(movedPath + '/') === 0) throw new Error('不能把节点移动到其自身的子房间内');
  }

  var targetMetaRaw = graphMetaService.readGraphMeta(rootDir, targetRoomPath);
  var targetChildren = (targetMetaRaw && targetMetaRaw.children && typeof targetMetaRaw.children === 'object' && !Array.isArray(targetMetaRaw.children)) ? targetMetaRaw.children : {};
  var targetEdges = Array.isArray(targetMetaRaw && targetMetaRaw.edges) ? targetMetaRaw.edges : [];

  // 同名冲突 → 自动重命名，并建立 old→new 映射
  function uniqueChildKey(base) {
    var candidate = base; var n = 1;
    while (targetChildren[candidate] || newChildren[candidate]) { candidate = base + '-' + n; n += 1; }
    return candidate;
  }
  var renameMap = {};
  var newChildren = {};
  movedList.forEach(function (oldId) {
    var newId = uniqueChildKey(oldId);
    renameMap[oldId] = newId;
    newChildren[newId] = Object.assign({}, sourceChildren[oldId]);
  });

  // 【批量移动落点】源/目标房间坐标系互相独立，直接复制 x/y 会压在目标房间已有
  // 节点上。整批只做一次平移：内部相对布局与内部连线视觉形态完全不变。
  // 原始坐标随结果返回，撤销时通过 options.positionsByNode 精确写回。
  var originalPositions = {};
  var movingRects = movedList.map(function (oldId) {
    var c = sourceChildren[oldId];
    originalPositions[renameMap[oldId]] = (Number.isFinite(c.x) && Number.isFinite(c.y))
      ? { x: c.x, y: c.y } : null;
    return childRect(c);
  });
  var restorePositions = (options && options.positionsByNode && typeof options.positionsByNode === 'object')
    ? options.positionsByNode : null;
  if (restorePositions) {
    Object.keys(newChildren).forEach(function (newId) {
      var pos = restorePositions[newId];
      if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
        newChildren[newId].x = pos.x;
        newChildren[newId].y = pos.y;
      } else {
        delete newChildren[newId].x;
        delete newChildren[newId].y;
      }
    });
  } else {
    var occupiedRects = Object.keys(targetChildren).map(function (k) { return childRect(targetChildren[k]); });
    var placement = planRoomPlacement(movingRects, occupiedRects);
    if (placement.relocated) {
      movingRects.forEach(function (r, i) {
        var child = newChildren[renameMap[movedList[i]]];
        child.x = r.x + placement.dx;
        child.y = r.y + placement.dy;
      });
    }
  }

  // 物理 relocate：源目录 → 目标目录（使用新 basename）。
  // 若某被移动节点是另一被移动节点的后代，其目录已随祖先一起搬走（srcNodeDir 不存在），
  // 此时跳过 rename 但仍计入 movedBasenames（它已作为子树的一部分迁移）。
  // P0 轻量节点可能从未物化（根本没有目录）：同样跳过 rename，只靠两端逻辑 meta 的 children 迁移，
  // 仍计入 movedBasenames —— 节点数据本来就在父图里，不需要物理目录。
  var movedBasenames = [];
  movedList.forEach(function (oldId) {
    var newId = renameMap[oldId];
    var srcNodeDir = nodePath.join(sourceDir, oldId);
    var dstNodeDir = nodePath.join(targetDir, newId);
    if (nodeFs.existsSync(srcNodeDir)) {
      _fs_ensureDir(targetDir);
      nodeFs.renameSync(srcNodeDir, dstNodeDir);
    }
    movedBasenames.push(newId);
  });
  if (movedBasenames.length === 0) throw new Error('没有可移动的节点目录');

  function uniqueEdgeId(existing, preferred) {
    if (!existing.some(function (e) { return e && e.id === preferred; })) return preferred;
    var i = 1;
    while (existing.some(function (e) { return e && e.id === preferred + '-' + i; })) i += 1;
    return preferred + '-' + i;
  }

  function applyRename(ref) {
    var key = norm(ref);
    return renameMap[key] || key;
  }

  var keptEdges = [];
  var droppedEdges = 0;
  var newSourceEdges = [];
  sourceEdges.forEach(function (edge) {
    var s = norm(edge.source);
    var t = norm(edge.target);
    var sIn = !!movedSet[s];
    var tIn = !!movedSet[t];
    if (sIn && tIn) {
      var ne = Object.assign({}, edge);
      ne.source = applyRename(s);
      ne.target = applyRename(t);
      ne.id = uniqueEdgeId(targetEdges.concat(keptEdges), edge.id);
      keptEdges.push(ne);
    } else if (sIn || tIn) {
      droppedEdges += 1; // 跨边界 → 丢弃
    } else {
      newSourceEdges.push(edge); // 与移动无关 → 留源
    }
  });

  var newSourceChildren = {};
  Object.keys(sourceChildren).forEach(function (k) { if (!movedSet[k]) newSourceChildren[k] = sourceChildren[k]; });
  var newTargetChildren = Object.assign({}, targetChildren, newChildren);
  var newTargetEdges = targetEdges.concat(keptEdges);

  var newSourceMeta = Object.assign({}, sourceMeta, { children: newSourceChildren, edges: newSourceEdges });
  var newTargetMeta = Object.assign({}, targetMetaRaw, { children: newTargetChildren, edges: newTargetEdges });

  // 先写目标，再写源；任一步失败尽量回滚（恢复旧 meta + 搬回目录）
  try {
    graphMetaService.writeGraphMeta(rootDir, targetRoomPath, newTargetMeta);
    graphMetaService.writeGraphMeta(rootDir, sourceRoomPath, newSourceMeta);
  } catch (e) {
    try { graphMetaService.writeGraphMeta(rootDir, targetRoomPath, targetMetaRaw); } catch { /* 忽略：回滚失败时继续抛出原错误 */ }
    try { graphMetaService.writeGraphMeta(rootDir, sourceRoomPath, sourceMeta); } catch { /* 忽略：回滚失败时继续抛出原错误 */ }
    movedBasenames.forEach(function (newId) {
      var oldId = null;
      Object.keys(renameMap).forEach(function (k) { if (renameMap[k] === newId) oldId = k; });
      try { nodeFs.renameSync(nodePath.join(targetDir, newId), nodePath.join(sourceDir, oldId)); } catch { /* 忽略：此处失败按兜底路径继续 */ }
    });
    throw e;
  }

  return {
    moved: movedBasenames,
    keptEdges: keptEdges.length,
    droppedEdges: droppedEdges,
    targetRoomPath: targetRoomPath,
    sourceRoomPath: sourceRoomPath,
    renamed: renameMap,
    positions: originalPositions,
  };
}

const trashService = createTrashService({
  clearTrashItems: _fs_clearTrashItems,
  deleteTrashItem: _fs_deleteTrashItem,
  listTrashItems: _fs_listTrashItems,
  moveToTrash: _fs_moveToTrash,
  restoreTrashItem: _fs_restoreTrashItem,
});

// P1：graphMetaService 是「逻辑 meta ↔ 磁盘格式」的唯一边界（v1 单文件 / v2 分片）。
// 所有直接读 _graph.json.children 的地方都必须委托它，否则分片房间会被误读成空图。
const graphMetaService = createGraphMetaService({
  ensureDir: _fs_ensureDir,
  graphFilePath: _fs_graphFilePath,
  joinPath: nodePath.join,
  readJsonFile: _fs_readJsonFile,
  requireValidWorkDir: _fs_requireValidWorkDir,
  resolveKbsPath: _fs_resolveKbsPath,
  writeJsonFile: _fs_writeJsonFile,
});

const linkedDocumentWriter = createLinkedDocumentWriter({
  readGraphMeta: graphMetaService.readGraphMeta,
  writeGraphMeta: graphMetaService.writeGraphMeta,
});

// 【加载性能】节点摘要走轻量层：一次父目录 readdir 替代 N 次 existsSync，
// v2 只数 nodes-* 分片的 key、不读 edges-*、不合并完整 meta，hasDetail 只看
// _docs 是否有文档文件，绝不扫描对账或回写 tree.json。IO 全注入，便于门禁真跑。
// 老库（索引无 tmSummary.childCount）首次打开时：本次读取仍按分片统计，但
// 把算出的 childCount 排入后台惰性回填，主进程空闲分批写回索引，之后加载
// 就只需 1 次索引 IO；回填走原子写且重读最新索引，绝不覆盖并发保存、绝不
// 阻塞本次 IPC，并按「每批数量 + 6ms 时间预算」让出事件循环，避免慢盘上
// 连续 fsync 卡帧。不注入这两个 dep 的宿主仍是纯只读。
const roomSummaryService = createRoomSummaryService({
  readdirNames: (absDir) => nodeFs.readdirSync(absDir),
  readJson: _fs_readJsonFile,
  joinPath: nodePath.join,
  dirname: nodePath.dirname,
  basename: nodePath.basename,
  resolveKbsPath: _fs_resolveKbsPath,
  documentExtensions: Object.values(TOPO_DOCUMENT_EXTENSIONS),
  shardCount: GRAPH_SHARD_COUNT,
  writeJsonFile: _fs_writeJsonFile,
  schedule: (fn) => { setImmediate(fn); },
});

// A 阶段：docId 全库解析 / 关联记录规范化。关系索引是派生缓存，靠文件签名自愈，
// 因此这里只需注入 statSync，任何写库入口都不必挂钩维护索引。
const documentIndexService = createDocumentIndexService({
  fs: nodeFs,
  path: nodePath,
  requireValidWorkDir: _fs_requireValidWorkDir,
  resolveKbsPath: _fs_resolveKbsPath,
  // 只读装载，避免「扫描全库」顺带 reconcile 写盘。
  readTopoManifest: function(rootDir, cardPath) {
    return _fs_loadTopoDocumentManifest(rootDir, cardPath).manifest;
  },
  readGraphMeta: graphMetaService.readGraphMeta,
  writeGraphMeta: graphMetaService.writeGraphMeta,
  readJsonFile: _fs_readJsonFile,
  writeJsonFile: _fs_writeJsonFile,
  statSync: function(filePath) { return nodeFs.statSync(filePath); },
  listTrashItems: trashService.listTrashItems,
});

// 统一资源树：节点树 + 节点内文档树，按层查询；搜索/定位走派生索引。
// 与 documentIndexService 共用同一套只读 IO，不额外引入任何写库挂钩。
const unifiedTreeService = createUnifiedDocumentTreeService({
  fs: nodeFs,
  path: nodePath,
  requireValidWorkDir: _fs_requireValidWorkDir,
  resolveKbsPath: _fs_resolveKbsPath,
  readGraphMeta: graphMetaService.readGraphMeta,
  readJsonFile: _fs_readJsonFile,
  writeJsonFile: _fs_writeJsonFile,
  statSync: function(filePath) { return nodeFs.statSync(filePath); },
});

const kbService = createKbService({
  clearTrashItems: trashService.clearTrashItems,
  collectDocumentIds: documentIndexService.collectDocumentIds,
  ensureDir: _fs_ensureDir,
  kbsDir: _fs_kbsDir,
  kbsTrashItemKind: _fs_kbsTrashItemKind,
  listTrashItems: trashService.listTrashItems,
  moveToTrash: trashService.moveToTrash,
  relativeToKbs: _fs_relativeToKbs,
  remapImportedDocumentIds: documentIndexService.remapImportedDocumentIds,
  requireSafeDirName: _fs_requireSafeDirName,
  requireValidWorkDir: _fs_requireValidWorkDir,
  resolveKbsPath: _fs_resolveKbsPath,
  restoreTrashItem: trashService.restoreTrashItem,
  safeSegment: _fs_safeSegment,
  uniqueFolderName: _fs_uniqueFolderName,
  validateAbsolutePath: _fs_validateAbsolutePath,
});

const cardService = createCardService({
  readGraphMeta: graphMetaService.readGraphMeta,
  requireValidWorkDir: _fs_requireValidWorkDir,
});

// 可插拔存储装配：配置来自 <workDir>/_config.json 的 storage 段，
// 启动时按 driver 自动加载适配器；工作区/配置变化时自动热切换。
configureStorageRuntime({
  readAppConfig: function(workDir) {
    try {
      return _fs_readJsonFile(_fs_appConfigPath(workDir));
    } catch {
      return null;
    }
  },
  adapterExtras: function(workDir) {
    return {
      trash: {
        moveToTrash: function(target, metadata) {
          return trashService.moveToTrash(workDir, target, 'attachments', metadata || {});
        },
      },
    };
  },
});

const attachmentService = createAttachmentService({
  attachmentDir: _fs_attachmentDir,
  attachmentDownloadTimeoutMs: ATTACHMENT_DOWNLOAD_TIMEOUT_MS,
  attachmentRefToPath: _fs_attachmentRefToPath,
  deleteTrashItem: trashService.deleteTrashItem,
  ensureDir: _fs_ensureDir,
  extFromMime: _fs_extFromMime,
  getStorage: getStorageFacade,
  listTrashItems: trashService.listTrashItems,
  moveToTrash: trashService.moveToTrash,
  readJsonFile: _fs_readJsonFile,
  requireAttachmentSize: _fs_requireAttachmentSize,
  requirePublicHttpUrl: _fs_requirePublicHttpUrl,
  requireSafeOpenAttachment: _fs_requireSafeOpenAttachment,
  requireValidWorkDir: _fs_requireValidWorkDir,
  resolveKbsPath: _fs_resolveKbsPath,
  safeFileName: _fs_safeFileName,
  shell,
  trashPathWithinDir: isPathWithinDirCompat,
  uniqueFilePath: _fs_uniqueFilePath,
  validateAbsolutePath: _fs_validateAbsolutePath,
});

const documentService = createDocumentService({
  clearTrashTopoDocuments: function(rootDir, cardPath) {
    rootDir = _fs_requireValidWorkDir(rootDir);
    var cardKey = String(cardPath || '');
    var payloadNames = new Set();
    trashService.listTrashItems(rootDir, 'topo-documents')
      .filter(function(item) {
        return item.meta && item.meta.cardPath === cardKey;
      })
      .forEach(function(item) {
        if (item.meta.payloadTrashName) payloadNames.add(String(item.meta.payloadTrashName));
        trashService.deleteTrashItem(rootDir, 'topo-documents', item.trashName);
      });
    // 载荷与引用同批清空；顺带按 cardPath 兜底清掉主项已消失的孤儿载荷。
    trashService.listTrashItems(rootDir, TOPO_IMPORT_PAYLOAD_TRASH_CATEGORY)
      .filter(function(item) {
        return payloadNames.has(item.trashName) || (item.meta && item.meta.cardPath === cardKey);
      })
      .forEach(function(item) {
        trashService.deleteTrashItem(rootDir, TOPO_IMPORT_PAYLOAD_TRASH_CATEGORY, item.trashName);
      });
  },
  createTopoDocument: _fs_createTopoDocument,
  deleteTopoDocument: _fs_deleteTopoDocument,
  exportTopoDocument: _fs_exportTopoDocument,
  importLocalDocuments: _fs_importLocalDocuments,
  readImportedDocument: _fs_readImportedDocument,
  listTopoDocuments: _fs_listTopoDocuments,
  listTrashTopoDocuments: _fs_listTrashTopoDocuments,
  moveTopoDocument: _fs_moveTopoDocument,
  moveTopoDocumentToCard: _fs_moveTopoDocumentToCard,
  openTopoDocumentFolder: _fs_openTopoDocumentFolder,
  readTopoDocument: _fs_readTopoDocument,
  renameTopoDocument: _fs_renameTopoDocument,
  updateTopoDocumentMeta: _fs_updateTopoDocumentMeta,
  repairTopoDocuments: _fs_repairTopoDocuments,
  restoreTrashTopoDocument: _fs_restoreTrashTopoDocument,
  writeTopoDocument: _fs_writeTopoDocument,
});

const fileService = {
  readLearningStatsData: function(rootDir, dateStr) {
    rootDir = _fs_requireValidWorkDir(rootDir);
    var d = nodePath.join(rootDir, 'learning_stats');
    _fs_ensureDir(d);
    if (!dateStr) {
      return _fs_readJsonFile(nodePath.join(d, 'meta.json'));
    } else {
      var safeDate = String(dateStr).replace(/[^0-9-]/g, '').slice(0, 10);
      return _fs_readJsonFile(nodePath.join(d, safeDate + '.json'));
    }
  },

  readAllLearningStatsData: function(rootDir) {
    rootDir = _fs_requireValidWorkDir(rootDir);
    var d = nodePath.join(rootDir, 'learning_stats');
    if (!nodeFs.existsSync(d)) return {};

    var result = {};
    nodeFs.readdirSync(d, { withFileTypes: true }).forEach(function(entry) {
      if (!entry.isFile()) return;
      if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(entry.name)) return;

      var dateStr = entry.name.slice(0, 10);
      try {
        var data = _fs_readJsonFile(nodePath.join(d, entry.name));
        if (data && typeof data === 'object') {
          result[dateStr] = data;
        }
      } catch { /* 忽略：此处失败按兜底路径继续 */ }
    });

    return result;
  },

  readLearningStatsSummary: function(rootDir, days) {
    rootDir = _fs_requireValidWorkDir(rootDir);
    var d = nodePath.join(rootDir, 'learning_stats');
    if (!nodeFs.existsSync(d)) return {};
    
    var result = {};
    var today = new Date();
    for (var i = 0; i < days; i++) {
      var date = new Date(today);
      date.setDate(today.getDate() - i);
      var year = date.getFullYear();
      var month = String(date.getMonth() + 1).padStart(2, '0');
      var day = String(date.getDate()).padStart(2, '0');
      var dateStr = year + '-' + month + '-' + day;
      
      var filePath = nodePath.join(d, dateStr + '.json');
      try {
        if (nodeFs.existsSync(filePath)) {
          var data = _fs_readJsonFile(filePath);
          if (data && typeof data.totalDuration === 'number') {
            result[dateStr] = data.totalDuration;
          }
        }
      } catch { /* 忽略：此处失败按兜底路径继续 */ }
    }
    return result;
  },
  writeLearningStatsData: function(rootDir, dateStr, content) {
    rootDir = _fs_requireValidWorkDir(rootDir);
    var d = nodePath.join(rootDir, 'learning_stats');
    _fs_ensureDir(d);
    var safeContent = typeof content === 'string' ? JSON.parse(content) : content;
    if (!dateStr) {
      _fs_writeJsonFile(nodePath.join(d, 'meta.json'), safeContent);
    } else {
      var safeDate = String(dateStr).replace(/[^0-9-]/g, '').slice(0, 10);
      _fs_writeJsonFile(nodePath.join(d, safeDate + '.json'), safeContent);
    }
  },

  /**
     * @description 读取工作目录应用配置
     * @param { string } rootDir: 工作目录路径
     * @returns { Object } 应用配置对象
     */
    readAppConfig: function(rootDir) {
      rootDir = _fs_requireValidWorkDir(rootDir);
      return readAppConfigFile(rootDir);
    },

    /**
     * @description 写入工作目录应用配置（整文件覆盖，storage 段有归属保护）
     * @param { string } rootDir: 工作目录路径
     * @param { Object } content: 配置内容
     * @returns { Object } 最终写入的配置对象
     *
     * 归属保护：渲染层 VaultConfig 是字段白名单，整文件覆盖会抹掉主进程独占的
     * storage 段（COS 桶/地域），表现为「每次重开软件 COS 配置丢失」。
     * 读写真源见 services/workspace-config-io.js。
     */
    writeAppConfig: function(rootDir, content) {
      rootDir = _fs_requireValidWorkDir(rootDir);
      return writeAppConfigFile(rootDir, _fs_requirePlainObject(content, '配置内容'));
    },

    /**
     * @description 按字段合并写入应用配置（渲染层写自己负责的字段走这条）
     * @param { string } rootDir: 工作目录路径
     * @param { Object } patch: 需要覆盖的字段
     * @returns { Object } 最终写入的配置对象
     *
     * 主进程内按最新文件读-改-写，避免渲染层 30s 陈旧缓存把主进程刚保存的
     * storage / windowState 等其它所有者字段冲掉。
     */
    patchAppConfig: function(rootDir, patch) {
      rootDir = _fs_requireValidWorkDir(rootDir);
      return patchAppConfigFile(rootDir, _fs_requirePlainObject(patch, '配置补丁'));
    },

    /**
     * @description 创建一个新的工作目录并初始化必要结构
     * @param { string } dirPath: 工作目录绝对路径
     * @returns { { valid: boolean, nodePath: string | null, error?: string } } 创建结果
     */
    createWorkDir: function(dirPath) {
      return workspaceCreateWorkDir(dirPath);
    },

    /**
     * @description 校验工作目录：检查目录是否存在且为有效工作目录
     * @param { string } dirPath: 工作目录路径
     * @returns { { valid: boolean, nodePath: string | null, error?: string } } 校验结果
     */
    isValidWorkDir: function(dirPath) {
      return workspaceIsValidWorkDir(dirPath);
    },

    /**
     * @description 列出工作目录下的所有顶层知识库列表
     * @param { string } rootDir: 工作目录路径
     * @returns { Array<{ name: string }> } 知识库列表
     */
    listKBs: function(rootDir) {
      return kbService.listKBs(rootDir);
    },

    listTrashKBs: function(rootDir) {
      return kbService.listTrashKBs(rootDir);
    },

    restoreTrashKB: function(rootDir, trashName) {
      return kbService.restoreTrashKB(rootDir, trashName);
    },

    clearTrashKBs: function(rootDir) {
      return kbService.clearTrashKBs(rootDir);
    },

    /**
     * @description 读取指定父卡片的 _graph.json.children 原始内容
     * @param { string } rootDir: 工作目录路径
     * @param { string } cardPath: 卡片相对于 kbs/ 的路径
     * @returns { Object } _graph.json.children 原始映射表
     */
    readCardChildren: function(rootDir, cardPath) {
      return cardService.readCardChildren(rootDir, cardPath);
    },

    /** 不能再改这部分代码了  --to ai
     * @description 在 kbs/ 根目录下创建知识库目录，并初始化默认文件
     * @param { string } rootDir: 工作目录路径
     * @param { string } kbName: 知识库目录名，只允许单个安全目录名
     * @returns { void }
     */
    createKbsDir: function(rootDir, kbName) {
      return kbService.createKbsDir(rootDir, kbName);
    },

    /**
     * @description 删除 kbs/ 下的目录及其所有内容
     * @param { string } rootDir: 工作目录路径
     * @param { string } dirPath: 相对于 kbs/ 的目录路径
     * @returns { void }
     */
    deleteKbsDir: function(rootDir, dirPath, options) {
      kbService.deleteKbsDir(rootDir, dirPath, options);
    },

    /**
     * @description 重命名知识库目录，并返回新的相对路径
     * @param { string } rootDir: 工作目录路径
     * @param { string } kbPath: 知识库相对路径
     * @param { string } newName: 新名称
     * @returns { string | null } 重命名后的路径，知识库不存在时返回 null
     */
    renameKB: function(rootDir, kbPath, newName) {
      return kbService.renameKB(rootDir, kbPath, newName);
    },

    /**
     * @description 读取房间的图元数据，不存在时返回空对象
     * @param { string } rootDir: 工作目录路径
     * @param { string } roomPath: 房间相对路径
     * @returns { Object } 图元数据对象
     */
    readGraphMeta: function(rootDir, roomPath) {
      return graphMetaService.readGraphMeta(rootDir, roomPath);
    },

    readRoomNodeSummaries: function(rootDir, roomPaths) {
      rootDir = _fs_requireValidWorkDir(rootDir);
      if (!Array.isArray(roomPaths)) throw new Error('房间路径列表必须是数组');
      if (roomPaths.length > 20000) throw new Error('单次读取的房间数量过多');
      // 轻量只读层负责逐节点摘要；旧实现在这里对 N 个节点逐个 existsSync +
      // 完整 readGraphMeta + 文档清单对账，1469 节点房间会同步阻塞主进程数百毫秒。
      return roomSummaryService.readRoomNodeSummaries(rootDir, roomPaths);
    },

    /**
     * @description 写入房间的图元数据，不存在时先创建目录结构
     * @param { string } rootDir: 工作目录路径
     * @param { string } roomPath: 房间相对路径
     * @param { Object } meta: 图元数据
     * @returns { void }
     */
    writeGraphMeta: function(rootDir, roomPath, meta) {
      return graphMetaService.writeGraphMeta(rootDir, roomPath, meta);
    },

    /**
     * @description 画布原点迁移前的文件级备份（只复制 _graph.json 与 _graph/ 分片，
     *   不碰 _docs 等大文件）。备份目录已存在时追加序号，绝不覆盖既有备份。
     *   返回备份目录绝对路径；找不到索引文件直接抛错，让调用方中止迁移。
     */
    backupRoomGraph: function(rootDir, roomPath) {
      rootDir = _fs_requireValidWorkDir(rootDir);
      var srcDir = _fs_resolveKbsPath(rootDir, roomPath);
      var graphFile = _fs_graphFilePath(srcDir);
      if (!nodeFs.existsSync(graphFile)) {
        throw new Error('备份失败：找不到 _graph.json: ' + roomPath);
      }
      var stamp = new Date().toISOString().replace(/[:.]/g, '-');
      var safeName = String(roomPath || 'room').replace(/[\\/:*?"<>|]/g, '_');
      var parent = nodePath.join(rootDir, '.topomind', 'canvas-origin-backups');
      var backupRoot = nodePath.join(parent, stamp + '-' + safeName);
      var seq = 0;
      while (nodeFs.existsSync(backupRoot)) {
        seq += 1;
        backupRoot = nodePath.join(parent, stamp + '-' + safeName + '-' + seq);
      }
      _fs_ensureDir(backupRoot);
      nodeFs.copyFileSync(graphFile, nodePath.join(backupRoot, '_graph.json'));
      var shardSrc = nodePath.join(srcDir, '_graph');
      if (nodeFs.existsSync(shardSrc)) {
        var shardDest = nodePath.join(backupRoot, '_graph');
        _fs_ensureDir(shardDest);
        nodeFs.readdirSync(shardSrc, { withFileTypes: true }).forEach(function(entry) {
          if (!entry.isFile() || !entry.name.endsWith('.json')) return;
          nodeFs.copyFileSync(nodePath.join(shardSrc, entry.name), nodePath.join(shardDest, entry.name));
        });
      }
      _fs_writeJsonFile(nodePath.join(backupRoot, '_backup.json'), {
        reason: 'canvas-origin-migration',
        roomPath: roomPath,
        createdAt: new Date().toISOString(),
      });
      return backupRoot;
    },

    /**
     * @description 读取文本文件内容，不存在时返回空字符串
     * @param { string } rootDir: 工作目录路径
     * @param { string } filePath: 文件相对路径
     * @returns { string } 文件内容
     */
    readFile: function(rootDir, filePath) {
      rootDir = _fs_requireValidWorkDir(rootDir);
      var f = _fs_requireSafeKbsTextFile(rootDir, filePath);
      if (nodeFs.existsSync(f)) {
        var stat = nodeFs.statSync(f);
        if (!stat.isFile()) throw new Error('读取目标不是文件');
        if (stat.size > MAX_TEXT_FILE_BYTES) throw new Error('文件过大，拒绝读取');
        return nodeFs.readFileSync(f, 'utf-8');
      }
      return '';
    },

    /**
     * @description 写入文本文件，不存在时先创建父目录
     * @param { string } rootDir: 工作目录路径
     * @param { string } filePath: 文件相对路径
     * @param { string } content: 文件内容
     * @returns { void }
     */
    writeFile: function(rootDir, filePath, content) {
      rootDir = _fs_requireValidWorkDir(rootDir);
      if (typeof content !== 'string') throw new Error('文件内容必须是字符串');
      if (Buffer.byteLength(content, 'utf-8') > MAX_TEXT_FILE_BYTES) throw new Error('文件过大，拒绝写入');
      var f = _fs_requireSafeKbsTextFile(rootDir, filePath);
      _fs_ensureDir(nodePath.dirname(f));
      nodeFs.writeFileSync(f, content, 'utf-8');
    },

    listTopoDocuments: function(rootDir, cardPath) {
      return documentService.listTopoDocuments(rootDir, cardPath);
    },

    createTopoDocument: function(rootDir, cardPath, input) {
      return documentService.createTopoDocument(rootDir, cardPath, input);
    },

    importLocalDocuments: function(rootDir, cardPath, input) {
      return documentService.importLocalDocuments(rootDir, cardPath, input);
    },

    readImportedDocument: function(rootDir, cardPath, documentId) {
      return documentService.readImportedDocument(rootDir, cardPath, documentId);
    },

    /** Markdown 导入：只读源文件文本，落盘由渲染层转换成 smart 文档后自行完成。 */
    readLocalMarkdownFiles: function(rootDir, cardPath, input) {
      return _fs_readLocalMarkdownFiles(rootDir, cardPath, input);
    },

    readTopoDocument: function(rootDir, cardPath, documentId) {
      return documentService.readTopoDocument(rootDir, cardPath, documentId);
    },

    writeTopoDocument: function(rootDir, cardPath, documentId, content) {
      return documentService.writeTopoDocument(rootDir, cardPath, documentId, content);
    },

    renameTopoDocument: function(rootDir, cardPath, documentId, title) {
      return documentService.renameTopoDocument(rootDir, cardPath, documentId, title);
    },

    updateTopoDocumentMeta: function(rootDir, cardPath, documentId, patch) {
      return documentService.updateTopoDocumentMeta(rootDir, cardPath, documentId, patch);
    },

    deleteTopoDocument: function(rootDir, cardPath, documentId) {
      return documentService.deleteTopoDocument(rootDir, cardPath, documentId);
    },

    listTrashTopoDocuments: function(rootDir, cardPath) {
      return documentService.listTrashTopoDocuments(rootDir, cardPath);
    },

    restoreTrashTopoDocument: function(rootDir, cardPath, trashName) {
      return documentService.restoreTrashTopoDocument(rootDir, cardPath, trashName);
    },

    /** CardSpec 媒体资源：校验并返回统一存储 key（越界返回 null）。 */
    cardAssetStorageKey: function(rootDir, cardPath, relPath) {
      return _fs_cardAssetStorageKey(rootDir, cardPath, relPath);
    },

    /** CardSpec 媒体资源：导入外部文件进统一存储，返回相对引用（assets/<name>）。 */
    importCardAsset: function(rootDir, cardPath, sourceAbsPath) {
      return _fs_importCardAsset(rootDir, cardPath, sourceAbsPath);
    },

    /** 图片容器：只放行图片扩展名，其余与 importCardAsset 共用同一套校验。 */
    importImageAsset: function(rootDir, cardPath, sourceAbsPath) {
      return _fs_importImageAsset(rootDir, cardPath, sourceAbsPath);
    },

    clearTrashTopoDocuments: function(rootDir, cardPath) {
      return documentService.clearTrashTopoDocuments(rootDir, cardPath);
    },

    moveTopoDocument: function(rootDir, cardPath, documentId, newParentId, newSortOrder) {
      return documentService.moveTopoDocument(rootDir, cardPath, documentId, newParentId, newSortOrder);
    },

    moveTopoDocumentToCard: function(rootDir, sourceCardPath, documentId, targetCardPath) {
      return documentService.moveTopoDocumentToCard(rootDir, sourceCardPath, documentId, targetCardPath);
    },

    moveTopoNodesToRoom: function(rootDir, sourceRoomPath, nodeIds, targetRoomPath, options) {
      return _fs_moveTopoNodesToRoom(rootDir, sourceRoomPath, nodeIds, targetRoomPath, options);
    },

    repairTopoDocuments: function(rootDir, cardPath) {
      return documentService.repairTopoDocuments(rootDir, cardPath);
    },

    exportTopoDocument: function(rootDir, cardPath, documentId) {
      return documentService.exportTopoDocument(rootDir, cardPath, documentId);
    },

    openTopoDocumentFolder: async function(rootDir, cardPath, documentId) {
      return documentService.openTopoDocumentFolder(rootDir, cardPath, documentId);
    },

    listAttachments: function(rootDir, cardPath) {
      return attachmentService.listAttachments(rootDir, cardPath);
    },

    importAttachment: function(rootDir, cardPath, sourceFilePath, targetFileName) {
      return attachmentService.importAttachment(rootDir, cardPath, sourceFilePath, targetFileName);
    },

    deleteAttachment: function(rootDir, cardPath, attachmentName) {
      return attachmentService.deleteAttachment(rootDir, cardPath, attachmentName);
    },

    listTrashAttachments: function(rootDir, cardPath) {
      return attachmentService.listTrashAttachments(rootDir, cardPath);
    },

    restoreTrashAttachment: function(rootDir, cardPath, trashName) {
      return attachmentService.restoreTrashAttachment(rootDir, cardPath, trashName);
    },

    clearTrashAttachments: function(rootDir, cardPath) {
      return attachmentService.clearTrashAttachments(rootDir, cardPath);
    },

    showAttachmentInFolder: async function(rootDir, cardPath, attachmentRef) {
      return attachmentService.showAttachmentInFolder(rootDir, cardPath, attachmentRef);
    },

    openAttachment: async function(rootDir, cardPath, attachmentRef) {
      return attachmentService.openAttachment(rootDir, cardPath, attachmentRef);
    },

    writeAttachmentBase64: function(rootDir, cardPath, fileName, mimeType, base64) {
      return attachmentService.writeAttachmentBase64(rootDir, cardPath, fileName, mimeType, base64);
    },

    downloadAttachment: async function(rootDir, cardPath, url, targetFileName) {
      return attachmentService.downloadAttachment(rootDir, cardPath, url, targetFileName);
    },

    readAttachmentDataUrl: function(rootDir, cardPath, attachmentRef) {
      return attachmentService.readAttachmentDataUrl(rootDir, cardPath, attachmentRef);
    },

    listAllTrashItems: function(rootDir) {
      rootDir = _fs_requireValidWorkDir(rootDir);
      var kbs = trashService.listTrashItems(rootDir, 'kbs').map(item => {
        var isCard = item.meta && item.meta.kind === 'card';
        var businessName = item.originalName;
        if (isCard && item.meta.label) {
          businessName = item.meta.label;
        }
        return { ...item, category: 'kbs', businessName: businessName };
      });
      var docs = trashService.listTrashItems(rootDir, 'topo-documents').map(item => {
        var topoItem = item.meta && item.meta.topoDocumentItem;
        var businessName = topoItem && topoItem.title ? String(topoItem.title) : item.originalName;
        return { ...item, category: 'topo-documents', businessName: businessName };
      });
      var attachments = trashService.listTrashItems(rootDir, 'attachments').map(item => {
        var ext = nodePath.extname(item.originalName).slice(1).toLowerCase();
        var isImage = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp'].includes(ext);
        var previewUrl = null;
        if (isImage) {
          previewUrl = 'local-file://' + nodePath.join(rootDir, '.trash', 'attachments', item.trashName).replace(/\\/g, '/');
        }
        return { ...item, category: 'attachments', businessName: item.originalName, isImage: isImage, previewUrl: previewUrl };
      });
      return kbs.concat(docs, attachments).sort((a, b) => b.deletedAt - a.deletedAt);
    },

    restoreGlobalTrashItem: function(rootDir, category, trashName) {
      rootDir = _fs_requireValidWorkDir(rootDir);
      
      const handlers = {
        'kbs': () => kbService.restoreTrashKB(rootDir, trashName),
        'topo-documents': () => {
          var item = trashService.listTrashItems(rootDir, 'topo-documents').find(i => i.trashName === trashName);
          if (!item) throw new Error('回收站文档不存在');
          return documentService.restoreTrashTopoDocument(rootDir, item.meta?.cardPath || '', trashName);
        },
        'attachments': () => {
          var item = trashService.listTrashItems(rootDir, 'attachments').find(i => i.trashName === trashName);
          if (!item) throw new Error('回收站附件不存在');
          return attachmentService.restoreTrashAttachment(rootDir, item.meta?.cardPath || '', trashName);
        }
      };

      const handler = handlers[category];
      if (!handler) throw new Error('未知的回收站分类: ' + category);
      return handler();
    },

    clearAllTrashItems: function(rootDir) {
      rootDir = _fs_requireValidWorkDir(rootDir);
      trashService.clearTrashItems(rootDir, 'kbs');
      trashService.clearTrashItems(rootDir, 'topo-documents');
      trashService.clearTrashItems(rootDir, TOPO_IMPORT_PAYLOAD_TRASH_CATEGORY);
      trashService.clearTrashItems(rootDir, 'attachments');
    },

    /**
     * @description 读取 _config.json 中的 windowState
     * @param { string } rootDir: 工作目录路径
     * @returns { Object|null } windowState 对象或 null
     */
    readWindowState: function(rootDir) {
      rootDir = _fs_requireValidWorkDir(rootDir);
      var configPath = _fs_appConfigPath(rootDir);
      var config = _fs_readJsonFile(configPath);
      return config.windowState || null;
    },

    /**
     * @description 写入 windowState 到 _config.json
     * @param { string } rootDir: 工作目录路径
     * @param { Object } state: windowState 对象 (x, y, width, height, isMaximized)
     * @returns { void }
     */
    writeWindowState: function(rootDir, state) {
      rootDir = _fs_requireValidWorkDir(rootDir);
      var configPath = _fs_appConfigPath(rootDir);
      var config = _fs_readJsonFile(configPath);
      config.windowState = state;
      _fs_writeJsonFile(configPath, config);
    },

    /**
     * @description 导入外部知识库目录到当前工作目录
     * @param { string } rootDir: 工作目录路径
     * @param { string } sourcePath: 外部知识库绝对或相对路径
     * @returns { string } 导入后知识库的相对路径
     * @throws { Error } 源目录不存在或不是有效知识库时抛出错误
     */
    importKB: function(rootDir, sourcePath) {
      return kbService.importKB(rootDir, sourcePath);
    },
  };

// ===== 节点关联已有文档（A 阶段全局解析 + B 阶段原子写入） =====
// 单独 Object.assign，保持上方 fileService 字面量的既有区域不动。
Object.assign(fileService, {
  /** 全库文档候选：兼容入口（旧调用方 / 回归脚本），新选择器一律走统一树按需加载。 */
  listDocumentCandidates: function(rootDir) {
    return documentIndexService.listDocumentCandidates(_fs_requireValidWorkDir(rootDir));
  },

  /**
   * 全库可作为「移动目标房间」的节点清单（一次扫描，渲染层本地过滤搜索）。
   * 每个节点既是一张卡片、也可以下钻成房间，因此 path 就是可直接传给
   * moveTopoNodesToRoom 的 targetRoomPath；轻量节点（无物理目录）同样可入，
   * 但不再向下递归。只按逻辑 meta 的 children 枚举，与画布所见保持一致。
   */
  listRoomNodeTargets: function(rootDir) {
    var validRoot = _fs_requireValidWorkDir(rootDir);
    var kbs = _fs_resolveKbsPath(validRoot, '');
    var MAX_TARGETS = 20000;
    var MAX_DEPTH = 32;
    var SKIP_DIRS = { _graph: 1, _docs: 1, _attach: 1, _trash: 1, images: 1, node_modules: 1 };
    var out = [];
    var visited = {};
    var listDirs = function (abs) {
      try {
        return nodeFs.readdirSync(abs, { withFileTypes: true }).filter(function (e) {
          return e.isDirectory() && e.name.charAt(0) !== '.' && !SKIP_DIRS[e.name];
        });
      } catch { return []; }
    };
    var hasOwnRoom = function (abs) {
      return nodeFs.existsSync(nodePath.join(abs, '_graph.json'));
    };
    var walk = function (roomPath, crumbs, depth) {
      if (depth > MAX_DEPTH || out.length >= MAX_TARGETS || visited[roomPath]) return;
      visited[roomPath] = true;
      var meta;
      try { meta = graphMetaService.readGraphMeta(validRoot, roomPath); } catch { return; }
      var children = (meta && meta.children && typeof meta.children === 'object' && !Array.isArray(meta.children))
        ? meta.children : {};
      var dir;
      try { dir = _fs_resolveKbsPath(validRoot, roomPath); } catch { return; }
      Object.keys(children).forEach(function (key) {
        if (out.length >= MAX_TARGETS) return;
        // 异常 key 可能让下游路径越界，直接跳过。
        if (!key || key === '.' || key === '..' || key.indexOf('/') >= 0 || key.indexOf('\\') >= 0) return;
        var child = children[key] || {};
        var name = (typeof child.name === 'string' && child.name) ? child.name : key;
        var childPath = roomPath + '/' + key;
        out.push({ path: childPath, name: name, breadcrumb: crumbs.join(' / '), isRoot: false });
        var childDir = nodePath.join(dir, key);
        if (hasOwnRoom(childDir)) walk(childPath, crumbs.concat(name), depth + 1);
      });
    };
    listDirs(kbs).forEach(function (kb) {
      if (out.length >= MAX_TARGETS) return;
      out.push({ path: kb.name, name: kb.name, breadcrumb: '', isRoot: true });
      walk(kb.name, [kb.name], 1);
    });
    return out;
  },

  /** 统一资源树：只返回 parentKey 的直接子层，绝不递归子孙。 */
  listUnifiedTreeLevel: function(rootDir, parentKey) {
    return unifiedTreeService.listTreeLevel(_fs_requireValidWorkDir(rootDir), parentKey);
  },

  /** 全库搜索：空 query 不扫描；有 query 才走 .topomind 派生索引。 */
  searchUnifiedDocuments: function(rootDir, query, options) {
    return unifiedTreeService.searchDocuments(_fs_requireValidWorkDir(rootDir), query, options);
  },

  /** docId → 从根到该文档的 key 链，供树自动展开 / 定位。 */
  resolveUnifiedDocumentPath: function(rootDir, docId) {
    return unifiedTreeService.resolveDocumentPath(_fs_requireValidWorkDir(rootDir), docId);
  },

  /** docId → 当前所属 cardPath；cardRef 失效时全库自愈，删除时返回 trashed/missing。 */
  resolveDocumentById: function(rootDir, docId, cardRef) {
    return documentIndexService.resolveDocumentById(_fs_requireValidWorkDir(rootDir), docId, cardRef);
  },

  /** 文档双链（兼容入口）：只取入链，走关系索引，不再每次读全库正文。 */
  listDocumentBacklinks: function(rootDir, docId) {
    return documentIndexService.listDocumentBacklinks(_fs_requireValidWorkDir(rootDir), docId);
  },

  /**
   * 文档双链：一次返回「引用了本页」与「本页引用了」，两栏共用一次索引校验。
   * force=true 时忽略缓存强制重建（右栏刷新按钮 / 排查用）。
   */
  listDocumentRelations: function(rootDir, docId, force) {
    return documentIndexService.listDocumentRelations(
      _fs_requireValidWorkDir(rootDir), docId, { force: Boolean(force) });
  },

  /**
   * 主进程内 read-modify-write，避免渲染层「读全图 → 写回」与画布保存互相覆盖。
   * nodePath 是节点在文档系统里的完整 cardPath，其父房间才是 _graph.json 的持有者。
   */
  updateNodeLinkedDocuments: function(rootDir, nodePath, links) {
    return linkedDocumentWriter.updateNodeLinkedDocuments(
      _fs_requireValidWorkDir(rootDir), nodePath, links, MAX_LINKED_DOCUMENTS
    );
  },
});

export { fileService };
export default fileService;
