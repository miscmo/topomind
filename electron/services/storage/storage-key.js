/**
 * 可插拔存储层：与存储平台无关的相对路径 key。
 *
 * 约定：key 是 POSIX 风格相对路径，正斜杠分隔，不含协议头、厂商域名、
 * bucket、region 或任何平台特有标识。例如：
 *   '计算机/深度学习/_attach/diagram.png'
 *   '__ROOT__/_attach/kb-cover.png'
 * 各适配器自行负责把 key 映射到自己的资源地址（本地绝对路径 / COS ObjectKey）。
 */
import { StorageErrorCode, storageError } from './storage-error.js';

const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
function hasUnsafeChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function invalidKey(message, value) {
  return storageError(StorageErrorCode.INVALID_KEY, `${message}: ${String(value)}`);
}

/** 规范化单段路径：去空白、拒绝对路径分隔符与越界段。 */
function normalizeSegment(segment) {
  const value = String(segment ?? '').trim();
  if (!value) throw invalidKey('key 含空路径段', segment);
  if (value === '.' || value === '..') throw invalidKey('key 含越界路径段', value);
  if (value.includes('/') || value.includes('\\')) throw invalidKey('key 路径段含分隔符', value);
  if (hasUnsafeChars(value)) throw invalidKey('key 含控制字符', value);
  return value;
}

/**
 * 校验并规范化 key。非法输入一律抛 INVALID_KEY，绝不静默改写，
 * 避免不同适配器对同一个引用解析出不同对象。
 */
export function normalizeStorageKey(value) {
  const raw = String(value ?? '').trim().replace(/\\/g, '/');
  if (!raw) throw invalidKey('key 为空', value);
  if (HAS_SCHEME.test(raw)) throw invalidKey('key 不得携带协议或平台标识', value);
  if (raw.startsWith('/')) throw invalidKey('key 不得是绝对路径', value);
  if (raw.includes('?') || raw.includes('#')) throw invalidKey('key 不得携带查询串或片段', value);
  const segments = raw.split('/');
  return segments.map(normalizeSegment).join('/');
}

export function isStorageKey(value) {
  try {
    normalizeStorageKey(value);
    return true;
  } catch {
    return false;
  }
}

export function joinStorageKey(...parts) {
  return normalizeStorageKey(parts.filter((part) => part !== null && part !== undefined && part !== '').join('/'));
}

/**
 * 附件作用域解析层。
 *
 * `scope` 是业务层给出的节点标识，当前实现是目录树路径（path-v1）。
 * 语义上它是「不可变的附件命名空间标识」，不是文件系统路径：数据库化之后
 * 由节点表的 assetScope 字段提供，不再随目录结构、节点移动或改名而变化。
 * 所有 key 的生成都必须经过这一层，禁止调用点自行拼路径。
 */
export const ASSET_SCOPE_PATH_V1 = 'path-v1';
export const DEFAULT_ASSET_SCOPE_NAMESPACE = ASSET_SCOPE_PATH_V1;
export const ASSET_SCOPE_NAMESPACES = Object.freeze([ASSET_SCOPE_PATH_V1]);
export const ROOT_ASSET_SCOPE = '__ROOT__';

let activeScopeNamespace = DEFAULT_ASSET_SCOPE_NAMESPACE;

export function getActiveAssetScopeNamespace() {
  return activeScopeNamespace;
}

/** 由运行时装配点调用；未知键空间直接报错，绝不静默回退。 */
export function setActiveAssetScopeNamespace(value) {
  const namespace = String(value ?? '').trim() || DEFAULT_ASSET_SCOPE_NAMESPACE;
  if (!ASSET_SCOPE_NAMESPACES.includes(namespace)) {
    throw storageError(StorageErrorCode.INVALID_CONFIG, `未知的附件键空间: ${namespace}`);
  }
  activeScopeNamespace = namespace;
  return namespace;
}

/** 节点标识 → key 的作用域段；path-v1 与旧实现逐字节一致。 */
export function resolveAssetScope(scope, namespace = getActiveAssetScopeNamespace()) {
  if (namespace === ASSET_SCOPE_PATH_V1) {
    return normalizeStorageKey(String(scope ?? '').trim() || ROOT_ASSET_SCOPE);
  }
  throw storageError(StorageErrorCode.INVALID_CONFIG, `未知的附件键空间: ${String(namespace)}`);
}

/** 作用域 + 节点内相对引用 → 平台无关 key，所有链路的唯一拼装入口。 */
export function assetStorageKey(scope, relativePath, namespace) {
  return joinStorageKey(resolveAssetScope(scope, namespace), relativePath);
}

/**
 * 业务层用的是相对当前节点的附件引用 `_attach/<name>`（见 attachmentPath.ts）。
 * 这里把它与节点作用域拼成全局唯一的存储 key。keyPrefix 只是便利参数，
 * 运行时的公共前缀一律由门面统一加。
 */
export function storageKeyFromAttachmentRef(cardPath, attachmentRef, keyPrefix = '', namespace) {
  const key = assetStorageKey(cardPath, attachmentRef, namespace);
  const prefix = String(keyPrefix ?? '').trim();
  return prefix ? joinStorageKey(prefix, key) : key;
}

/**
 * 容器媒体（CardSpec / 图片容器）的相对引用 `assets/<name>` → 平台无关 key。
 * 与 `_attach` 同构，都相对 kbs 根，避免两条链路出现两套地址规则。
 */
export function cardAssetStorageKey(cardPath, relPath, namespace) {
  return assetStorageKey(cardPath, joinStorageKey('_docs', relPath), namespace);
}

/** 从存储 key 还原文档里持久化的 `_attach/<name>` 相对引用。 */
export function attachmentRefFromStorageKey(key) {
  const normalized = normalizeStorageKey(key);
  const parts = normalized.split('/');
  const attachIndex = parts.lastIndexOf('_attach');
  if (attachIndex < 0 || attachIndex === parts.length - 1) {
    throw invalidKey('key 不含 _attach 引用', key);
  }
  return `_attach/${parts.slice(attachIndex + 1).join('/')}`;
}
