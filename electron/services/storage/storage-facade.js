/**
 * 可插拔存储层：业务门面。
 *
 * 业务层只拿到这个门面，它实现与适配器相同的 5 项能力，外加：
 *   - 公共 keyPrefix 统一处理；
 *   - 本地回源缓存：远程驱动读到的文件落一份本地副本，返回稳定地址、断网可读；
 *   - getExtension：厂商高级能力的单独出口；
 *   - 配置热切换：reload(config) 重新装配适配器。
 */
import { resolveStorageConfig, getDriverPrivateOptions } from './storage-config.js';
import { createStorageCache, buildBlobCacheUrl } from './storage-cache.js';
import { installBuiltinStorageDrivers, createStorageAdapter } from './storage-registry.js';
import { hasExtension } from './storage-adapter.js';
import { joinStorageKey, normalizeStorageKey } from './storage-key.js';
import { StorageErrorCode, storageError } from './storage-error.js';

/** 稳定短哈希：把驱动私有参数变成缓存目录标识，不把凭证写进路径。 */
function shortHash(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function commonAdapterOptions(config, driver, extra) {
  // keyPrefix 由门面统一加进 key，不传给适配器，避免各适配器重复拼接。
  return {
    ...getDriverPrivateOptions(config, driver),
    maxFileBytes: config.common.maxFileBytes,
    accessUrlTtlSeconds: config.common.accessUrlTtlSeconds,
    ...extra,
  };
}

/**
 * 启动时按配置自动装配。config 既可是 _config.json 里的 storage 段，
 * 也可是 resolveStorageConfig 的结果。
 */
export async function createStorageFacade(options = {}) {
  installBuiltinStorageDrivers();
  const adapterExtras = options.adapterExtras || {};
  const rawConfig = options.config ?? options.appConfig?.storage;
  let config = resolveStorageConfig(rawConfig, { env: options.env });
  const workDir = options.workDir || null;

  const cache = new Map();
  // 远程驱动的本地回源缓存；本地驱动本身就是最终存储，不需要再套一层。
  function buildFileCache(cfg) {
    return cfg.common.cache.enabled ? createStorageCache({
      workDir,
      dir: cfg.common.cache.dir,
      maxBytes: cfg.common.cache.maxBytes,
      maxFileBytes: cfg.common.maxFileBytes,
    }) : null;
  }
  let fileCache = buildFileCache(config);
  const cacheable = (adapter) => Boolean(fileCache && !adapter.local);
  const asBuffer = (data) => Buffer.isBuffer(data) ? data : Buffer.from(data);
  const identities = new WeakMap();
  /** 适配器实例 → 存储标识。换驱动、换桶、换前缀都会得到新缓存目录。 */
  function identityOf(adapter) {
    let id = identities.get(adapter);
    if (!id) {
      const raw = `${adapter.driver}:${config.common.keyPrefix}:${JSON.stringify(getDriverPrivateOptions(config, adapter.driver))}`;
      id = `${String(adapter.driver).replace(/[^a-z0-9_-]/gi, '_')}-${shortHash(raw)}`;
      identities.set(adapter, id);
    }
    return id;
  }
  const activeStoreIds = () => current.local ? [] : [identityOf(current)];

  let current = await createStorageAdapter(
    config.driver, commonAdapterOptions(config, config.driver, { workDir, ...adapterExtras })
  );
  function withPrefix(key) {
    const normalized = normalizeStorageKey(key);
    return config.common.keyPrefix
      ? joinStorageKey(config.common.keyPrefix, normalized)
      : normalized;
  }

  function adapterByDriver(driver) {
    if (driver === config.driver) return current;
    throw storageError(StorageErrorCode.DRIVER_NOT_FOUND, `未装配的存储驱动: ${driver}`);
  }

  /** 单驱动路由：只有显式指定别的 driver 才会报错，其余一律落到当前驱动。 */
  async function resolveAdapter(key, routeOptions = {}) {
    const prefixed = withPrefix(key);
    if (routeOptions.driver) return adapterByDriver(routeOptions.driver);
    const cached = cache.get(prefixed);
    if (cached) return adapterByDriver(cached);
    cache.set(prefixed, current.driver);
    return current;
  }

  return {
    driver: config.driver,
    config,

    async upload(key, data, uploadOptions = {}) {
      const prefixed = withPrefix(key);
      const result = await current.upload(prefixed, data, uploadOptions);
      cache.set(prefixed, current.driver);
      // write-through：新写入的附件立刻本地可见，首次取地址不需要再回源。
      if (fileCache && cacheable(current)) {
        try { await fileCache.put(identityOf(current), prefixed, asBuffer(data)); } catch { /* 缓存失败不影响上传 */ }
      }
      return { ...result, key: normalizeStorageKey(key), driver: current.driver };
    },

    async download(key, routeOptions = {}) {
      const adapter = await resolveAdapter(key, routeOptions);
      const prefixed = withPrefix(key);
      if (!fileCache || !cacheable(adapter)) return adapter.download(prefixed, routeOptions);
      try {
        return await fileCache.download(identityOf(adapter), prefixed,
          () => adapter.download(prefixed, routeOptions));
      } catch {
        // 缓存目录不可写这类本地故障时仍可由远端给出数据。
        return adapter.download(prefixed, routeOptions);
      }
    },

    async remove(key, routeOptions = {}) {
      const prefixed = withPrefix(key);
      await (await resolveAdapter(key, routeOptions)).remove(prefixed, routeOptions);
      cache.delete(prefixed);
      if (fileCache) {
        try {
          await fileCache.dropKey(prefixed, activeStoreIds());
        } catch { /* 缓存清理失败不影响删除结果 */ }
      }
    },

    async getAccessUrl(key, urlOptions = {}) {
      const adapter = await resolveAdapter(key, urlOptions);
      const prefixed = withPrefix(key);
      if (!fileCache || !cacheable(adapter)) return adapter.getAccessUrl(prefixed, urlOptions);
      try {
        const storeId = identityOf(adapter);
        await fileCache.ensure(storeId, prefixed, () => adapter.download(prefixed, urlOptions));
        // 稳定本地地址：走 tm-blob host，不把缓存真实路径交给渲染层；由协议层校验授权。
        return buildBlobCacheUrl(storeId, prefixed);
      } catch {
        // 回源失败或缓存不可用时退回签名 URL，由渲染层的 TTL 负责刷新。
        return adapter.getAccessUrl(prefixed, urlOptions);
      }
    },

    /**
     * 供 local-file://tm-blob 协议解析缓存文件：只允许当前工作区缓存根内的普通文件。
     * 未启用回源缓存 / 非法 key / 路径越界都返回 null。
     */
    resolveCachedBlobPath(storeId, key) {
      if (!fileCache) return null;
      return fileCache.resolveBlobPath(storeId, key);
    },

    async exists(key, routeOptions = {}) {
      return (await resolveAdapter(key, routeOptions)).exists(withPrefix(key), routeOptions);
    },

    /** 通用可选能力：列出当前驱动的清单，对业务只暴露业务 key。 */
    async list(prefix, listOptions = {}) {
      const prefixed = prefix ? withPrefix(prefix) : (config.common.keyPrefix || '');
      const items = typeof current.list === 'function' ? await current.list(prefixed, listOptions) : [];
      const strip = (key) => config.common.keyPrefix && key.startsWith(config.common.keyPrefix + '/')
        ? key.slice(config.common.keyPrefix.length + 1)
        : key;
      const wanted = prefix ? normalizeStorageKey(prefix) : '';
      const seen = new Map();
      for (const item of items) {
        const key = strip(item.key);
        if (wanted && !(key.startsWith(wanted + '/') || key === wanted)) continue;
        if (!seen.has(key)) seen.set(key, { ...item, key });
      }
      return Array.from(seen.values());
    },

    /** 探测但不抛错，供诊断/日志使用。 */
    async describeKey(key, routeOptions = {}) {
      const adapter = await resolveAdapter(key, routeOptions);
      return { key: withPrefix(key), driver: adapter.driver };
    },

    /** 厂商专属能力的唯一出口，主流程不引用。 */
    getExtension(name) {
      if (!hasExtension(current, name)) {
        throw storageError(StorageErrorCode.UNSUPPORTED, `当前驱动 ${current.driver} 不支持扩展 ${name}`);
      }
      return current.extensions[name];
    },

    /** 在当前驱动上调用扩展能力；key 会自动补公共前缀。 */
    async callExtension(name, method, key, ...args) {
      const adapter = await resolveAdapter(key);
      const extension = adapter.extensions && adapter.extensions[name];
      if (!extension || typeof extension[method] !== 'function') {
        throw storageError(
          StorageErrorCode.UNSUPPORTED,
          `驱动 ${adapter.driver} 不支持扩展 ${name}.${method}`
        );
      }
      return extension[method](withPrefix(key), ...args);
    },

    /** 清除路由缓存（迁移、外部写盘后调用），同步清掉该 key 的本地缓存副本。 */
    invalidate(key) {
      if (key === undefined) {
        cache.clear();
        return;
      }
      const prefixed = withPrefix(key);
      cache.delete(prefixed);
      if (fileCache) {
        void fileCache.dropKey(prefixed, activeStoreIds())
          .catch(() => { /* 缓存清理失败不影响路由失效 */ });
      }
    },

    /** 切换驱动：重新装配适配器，业务调用点完全不变。 */
    async reload(nextConfig, adapterExtras = {}) {
      const next = resolveStorageConfig(nextConfig, { env: options.env });
      const replacement = await createStorageAdapter(
        next.driver, commonAdapterOptions(next, next.driver, { workDir, ...adapterExtras })
      );
      current = replacement;
      config = next;
      fileCache = buildFileCache(next);
      cache.clear();
      // config/driver 是快照字段，reload 后同步更新，避免日志读到旧值。
      this.driver = next.driver;
      this.config = next;
      return next;
    },

    async dispose() {
      if (typeof current.dispose === 'function') await current.dispose();
      cache.clear();
    },
  };
}
