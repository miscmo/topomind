/**
 * 可插拔存储层：配置驱动。
 *
 * 配置放在工作目录 `_config.json` 的 `storage` 段：
 * {
 *   "storage": {
 *     "driver": "cos",                       // 公共：当前存储类型
 *     "common": {                            // 公共：所有驱动共享的参数
 *       "keyPrefix": "", "keyNamespace": "path-v1", "workspaceId": "",
 *       "maxFileBytes": 20971520, "accessUrlTtlSeconds": 3600,
 *       "cache": { "enabled": true, "dir": ".topomind/storage-cache", "maxBytes": 536870912 }
 *     },                                     // cache 是远程驱动的本地回源缓存
 *     "private": {                          // 私有：各驱动独有参数
 *       "local": { "rootDir": "" },
 *       "cos":   { "bucket": "...", "region": "...", ... }
 *     },
 *     "legacy": { "enabled": true, "driver": "local", "probe": true }
 *   }
 * }
 *
 * 私有参数支持 `${ENV:XXX}` 或 `env:XXX` 引用主进程环境变量，避免把
 * SecretKey 明文写进可能被同步/分享的 `_config.json`。
 */
import { StorageErrorCode, storageError } from './storage-error.js';
import { ASSET_SCOPE_NAMESPACES, DEFAULT_ASSET_SCOPE_NAMESPACE } from './storage-key.js';

/**
 * 生产装配策略：强制使用云存储，本地适配器代码完整保留但不作为可选驱动。
 * 想恢复「本地/云可选」时把这里改成 null 即可，业务代码与适配器都不用动。
 * 单元测试与示例通过 options.requiredDriver 显式传入 null 保留可插拔语义。
 */
export const REQUIRED_STORAGE_DRIVER = 'cos';

// 存储层的防御上限（容器音视频规则放宽到 200MB）；业务侧另有更严的附件限制。
export const DEFAULT_MAX_FILE_BYTES = 200 * 1024 * 1024;
export const DEFAULT_MAX_CACHE_BYTES = 512 * 1024 * 1024;
export const DEFAULT_CACHE_DIR = '.topomind/storage-cache';

export const DEFAULT_STORAGE_CONFIG = Object.freeze({
  driver: 'local',
  common: Object.freeze({
    keyPrefix: '',
    keyNamespace: DEFAULT_ASSET_SCOPE_NAMESPACE,
    workspaceId: '',
    maxFileBytes: DEFAULT_MAX_FILE_BYTES,
    accessUrlTtlSeconds: 3600,
    cache: Object.freeze({ enabled: true, dir: DEFAULT_CACHE_DIR, maxBytes: DEFAULT_MAX_CACHE_BYTES }),
  }),
  private: Object.freeze({}),
  legacy: Object.freeze({ enabled: true, driver: 'local', probe: true }),
});

const ENV_LITERAL = /^(?:\$\{ENV:([A-Za-z_][A-Za-z0-9_]*)\}|env:([A-Za-z_][A-Za-z0-9_]*))$/;

/** 递归展开私有参数里的环境变量引用；缺失时抛统一错误，不静默留占位符。 */
export function resolveEnvReferences(value, env = process.env) {
  if (typeof value === 'string') {
    const match = ENV_LITERAL.exec(value.trim());
    if (!match) return value;
    const name = match[1] || match[2];
    const resolved = env[name];
    if (typeof resolved !== 'string' || !resolved) {
      throw storageError(StorageErrorCode.INVALID_CONFIG, `存储配置引用的环境变量缺失: ${name}`);
    }
    return resolved;
  }
  if (Array.isArray(value)) return value.map((item) => resolveEnvReferences(item, env));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = resolveEnvReferences(item, env);
    return out;
  }
  return value;
}

function plainObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw storageError(StorageErrorCode.INVALID_CONFIG, `${label} 必须是对象`);
  }
  return value;
}

/** 生产策略收口：驱动固定、legacy 路由关闭，返回新对象不改调用方配置。 */
export function enforceRequiredStorageDriver(raw, requiredDriver = REQUIRED_STORAGE_DRIVER) {
  if (!requiredDriver) return raw;
  const base = raw === undefined || raw === null ? {} : plainObject(raw, 'storage 配置');
  const legacy = base.legacy === undefined ? {} : plainObject(base.legacy, 'storage.legacy');
  return { ...base, driver: requiredDriver, legacy: { ...legacy, enabled: false } };
}

/**
 * 归一化并校验配置。返回冻结后的新对象，不修改调用方持有的配置。
 * 未知驱动不在这里拒绝，交给 registry 报 DRIVER_NOT_FOUND，便于扩展新驱动。
 * options.requiredDriver 非空时强制该驱动并关闭 legacy（生产装配点传入）。
 */
export function resolveStorageConfig(raw, options = {}) {
  const env = options.env || process.env;
  const requiredDriver = options.requiredDriver === undefined ? null : options.requiredDriver;
  const normalized = plainObject(enforceRequiredStorageDriver(raw, requiredDriver) ?? {}, 'storage 配置');

  const driver = String(normalized.driver ?? DEFAULT_STORAGE_CONFIG.driver).trim();
  if (!driver) throw storageError(StorageErrorCode.INVALID_CONFIG, 'storage.driver 不能为空');

  const rawCommon = normalized.common === undefined ? {} : plainObject(normalized.common, 'storage.common');
  const maxFileBytes = Number(rawCommon.maxFileBytes ?? DEFAULT_STORAGE_CONFIG.common.maxFileBytes);
  if (!Number.isFinite(maxFileBytes) || maxFileBytes <= 0) {
    throw storageError(StorageErrorCode.INVALID_CONFIG, 'storage.common.maxFileBytes 非法');
  }
  const accessUrlTtlSeconds = Number(
    rawCommon.accessUrlTtlSeconds ?? DEFAULT_STORAGE_CONFIG.common.accessUrlTtlSeconds
  );
  if (!Number.isFinite(accessUrlTtlSeconds) || accessUrlTtlSeconds <= 0) {
    throw storageError(StorageErrorCode.INVALID_CONFIG, 'storage.common.accessUrlTtlSeconds 非法');
  }
  // 键空间版本：目前只有 path-v1（目录树路径）。先把身份固化进配置，
  // 数据库化时新增 id-v2 解析器即可切换，业务调用点不用改。
  const keyNamespace = String(rawCommon.keyNamespace ?? '').trim() || DEFAULT_ASSET_SCOPE_NAMESPACE;
  if (!ASSET_SCOPE_NAMESPACES.includes(keyNamespace)) {
    throw storageError(StorageErrorCode.INVALID_CONFIG, `未知的 storage.common.keyNamespace: ${keyNamespace}`);
  }
  // 稳定工作区标识：暂不参与 key 计算，仅为多工作区共桶预留身份。
  const workspaceId = String(rawCommon.workspaceId ?? '').trim();
  const rawCache = rawCommon.cache === undefined ? {} : plainObject(rawCommon.cache, 'storage.common.cache');
  const cacheMaxBytes = Number(rawCache.maxBytes ?? DEFAULT_MAX_CACHE_BYTES);
  if (!Number.isFinite(cacheMaxBytes) || cacheMaxBytes <= 0) {
    throw storageError(StorageErrorCode.INVALID_CONFIG, 'storage.common.cache.maxBytes 非法');
  }
  const common = Object.freeze({
    keyPrefix: String(rawCommon.keyPrefix ?? '').trim(),
    keyNamespace,
    workspaceId,
    maxFileBytes,
    accessUrlTtlSeconds,
    // 远程驱动的本地回源缓存：断网可读、签名 URL 不再暴露给渲染层。
    cache: Object.freeze({
      enabled: rawCache.enabled !== false,
      dir: String(rawCache.dir ?? '').trim() || DEFAULT_CACHE_DIR,
      maxBytes: cacheMaxBytes,
    }),
  });

  const privateSection = normalized.private === undefined ? {} : plainObject(normalized.private, 'storage.private');
  const privateConfig = {};
  for (const [name, value] of Object.entries(privateSection)) {
    privateConfig[name] = Object.freeze(resolveEnvReferences(plainObject(value, `storage.private.${name}`), env));
  }

  const rawLegacy = normalized.legacy === undefined ? {} : plainObject(normalized.legacy, 'storage.legacy');
  const legacy = Object.freeze({
    enabled: rawLegacy.enabled !== false,
    driver: String(rawLegacy.driver ?? 'local').trim() || 'local',
    probe: rawLegacy.probe !== false,
  });

  // 硬门槛：COS 驱动必须先在设置页配置密钥（或 STS 服务地址）。
  // 凭证由主进程凭证库注入内存中的配置，不写进 _config.json；这里只认展开后的结果。
  for (const activeDriver of new Set([driver, legacy.enabled ? legacy.driver : null])) {
    if (activeDriver !== 'cos') continue;
    const cosOptions = privateConfig.cos || {};
    const hasStaticKeys = Boolean(cosOptions.secretId && cosOptions.secretKey);
    const hasSts = Boolean(cosOptions.stsUrl) || typeof cosOptions.getAuthorization === 'function';
    if (!hasStaticKeys && !hasSts) {
      throw storageError(
        StorageErrorCode.INVALID_CONFIG,
        '当前存储需要 COS 密钥：请在「设置 → 附件存储」中配置 SecretId / SecretKey 后才能启用'
      );
    }
  }

  return Object.freeze({
    driver,
    common,
    private: Object.freeze(privateConfig),
    legacy,
  });
}

/** 取某驱动的私有参数（已展开环境变量），缺失时返回空对象。 */
export function getDriverPrivateOptions(config, driver) {
  return (config && config.private && config.private[driver]) || {};
}

/**
 * 从完整应用配置 (_config.json 内容) 中取出 storage 段。
 * 没有 storage 段时返回默认配置，保证老工作区零迁移。
 */
export function storageConfigFromAppConfig(appConfig, options = {}) {
  const section = appConfig && typeof appConfig === 'object' ? appConfig.storage : undefined;
  return resolveStorageConfig(section, options);
}
