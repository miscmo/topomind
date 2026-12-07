/**
 * 可插拔存储层：本地回源缓存（read-through + write-through）。
 *
 * 远程驱动（COS 或未来任意对象存储）的文件先落一份到本地缓存，再由本地
 * 适配器生成稳定访问地址。因此：
 *   - 断网时已看过的图片照常显示；
 *   - 业务与渲染层拿到的是 local-file:// 而非会过期的签名 URL；
 *   - 缓存按 (storeId, key) 隔离，切换驱动/工作区不会串文件。
 *
 * 这里不直接碰 fs：缓存文件本身也是「本地文件存储」，统一交给
 * local-file-adapter 处理路径校验、原子写、地址生成与错误映射。
 */
import nodePath from 'path';
import { createLocalFileAdapter } from './adapters/local-file-adapter.js';
import { DEFAULT_CACHE_DIR, DEFAULT_MAX_CACHE_BYTES } from './storage-config.js';
import { joinStorageKey, normalizeStorageKey } from './storage-key.js';
const EVICT_INTERVAL_MS = 60_000;
const EVICT_WRITE_THRESHOLD = 20;

function sanitizeId(id) {
  return String(id || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_') || 'unknown';
}

/**
 * @param {object} options
 *  workDir   工作目录（缺省缓存目录以此为基准）
 *  dir       自定义缓存目录，相对路径基于 workDir
 *  maxBytes  容量上限，超出按最后修改时间淘汰最旧文件
 *  maxFileBytes 单文件上限，复用公共配置
 */
export function createStorageCache(options = {}) {
  const workDir = nodePath.resolve(String(options.workDir || '').trim() || process.cwd());
  const configuredDir = String(options.dir || '').trim();
  const rootDir = configuredDir
    ? nodePath.resolve(workDir, configuredDir)
    : nodePath.join(workDir, DEFAULT_CACHE_DIR);
  const maxBytes = Number(options.maxBytes || DEFAULT_MAX_CACHE_BYTES);
  const local = createLocalFileAdapter({ rootDir, maxFileBytes: options.maxFileBytes });
  const inflight = new Map();
  let writesSinceEvict = 0;
  let lastEvictAt = 0;
  let estimatedBytes = 0;

  function keyOf(storeId, key) {
    return joinStorageKey(sanitizeId(storeId), normalizeStorageKey(key));
  }

  function shouldEvict() {
    const now = Date.now();
    return writesSinceEvict >= EVICT_WRITE_THRESHOLD || now - lastEvictAt >= EVICT_INTERVAL_MS;
  }

  /** 按 mtime 淘汰最旧文件；淘汰失败不影响主流程（缓存是加速手段，不是真源）。 */
  async function evictIfNeeded(force = false) {
    if (!force && !shouldEvict()) return;
    writesSinceEvict = 0;
    lastEvictAt = Date.now();
    const entries = await local.list('');
    let total = entries.reduce((sum, item) => sum + item.size, 0);
    if (total > maxBytes) {
      for (const item of entries.sort((a, b) => a.lastModified - b.lastModified)) {
        if (total <= maxBytes) break;
        await local.remove(item.key);
        total -= item.size;
      }
    }
    estimatedBytes = total;
  }

  async function put(storeId, key, data) {
    const cacheKey = keyOf(storeId, key);
    const { size } = await local.upload(cacheKey, data, { atomic: true });
    writesSinceEvict += 1;
    estimatedBytes += size;
    // 估算超限立即淘汰，否则定期巡检；避免每次写都遍历整个缓存目录。
    await evictIfNeeded(estimatedBytes > maxBytes);
    return cacheKey;
  }

  return {
    rootDir,

    /** 命中直接给缓存 key；未命中回源一次（并发同 key 只回源一次）。 */
    async ensure(storeId, key, loader) {
      const cacheKey = keyOf(storeId, key);
      if (await local.exists(cacheKey)) return cacheKey;
      const pending = inflight.get(cacheKey);
      if (pending) return pending;
      const task = (async () => {
        const buffer = await loader();
        if (await local.exists(cacheKey)) return cacheKey;
        return put(storeId, key, buffer);
      })().finally(() => inflight.delete(cacheKey));
      inflight.set(cacheKey, task);
      return task;
    },

    put,

    async download(storeId, key, loader) {
      const cacheKey = await this.ensure(storeId, key, loader);
      return local.download(cacheKey);
    },

    getAccessUrl(cacheKey) {
      return local.getAccessUrl(cacheKey);
    },

    async has(storeId, key) {
      return local.exists(keyOf(storeId, key));
    },

    async drop(storeId, key) {
      const cacheKey = keyOf(storeId, key);
      await local.remove(cacheKey);
      inflight.delete(cacheKey);
    },

    /** 路由缓存失效时同步清理：只清已知驱动下的对应 key。 */
    async dropKey(key, storeIds) {
      const normalized = normalizeStorageKey(key);
      for (const storeId of new Set(storeIds)) {
        await local.remove(keyOf(storeId, normalized));
        inflight.delete(keyOf(storeId, normalized));
      }
    },

    async stats() {
      const entries = await local.list('');
      return { count: entries.length, bytes: entries.reduce((sum, item) => sum + item.size, 0) };
    },

    async clear() {
      for (const entry of await local.list('')) await local.remove(entry.key);
      inflight.clear();
    },
  };
}
