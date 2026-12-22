/**
 * 本地文件适配器。
 *
 * 只在适配器内部处理：key → 绝对路径、越界与符号链接校验、大小限制、
 * 目录创建、local-file:// 访问地址生成、fs 原生错误到 StorageError 的映射。
 * 业务层看不到任何路径拼接或协议细节。
 */
import nodeFs from 'fs';
import nodePath from 'path';
import { pathToFileURL } from 'url';
import { normalizeStorageKey } from '../storage-key.js';
import { StorageErrorCode, wrapStorageError } from '../storage-error.js';
import { DEFAULT_MAX_FILE_BYTES } from '../storage-config.js';

function classifyFsError(error) {
  switch (error && error.code) {
    case 'ENOENT': return StorageErrorCode.NOT_FOUND;
    case 'EACCES':
    case 'EPERM': return StorageErrorCode.ACCESS_DENIED;
    case 'EEXIST': return StorageErrorCode.CONFLICT;
    case 'ENOSPC': return StorageErrorCode.SIZE_EXCEEDED;
    default: return StorageErrorCode.UNKNOWN;
  }
}

function asBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array || ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  return null;
}

export function createLocalFileAdapter(options = {}) {
  const rootDir = nodePath.resolve(String(options.rootDir || '').trim() || process.cwd());
  const maxFileBytes = Number(options.maxFileBytes || DEFAULT_MAX_FILE_BYTES);

  function absolutePathOf(key) {
    const normalized = normalizeStorageKey(key);
    const target = nodePath.resolve(rootDir, ...normalized.split('/'));
    const relative = nodePath.relative(rootDir, target);
    if (relative === '' || relative === '..' ||
        relative.startsWith('..' + nodePath.sep) || nodePath.isAbsolute(relative)) {
      throw wrapStorageError(new Error('存储 key 越界'), {
        code: StorageErrorCode.INVALID_KEY,
        driver: 'local',
        key: normalized,
      });
    }
    return { normalized, target };
  }

  function guard(error, key) {
    return wrapStorageError(error, { classify: classifyFsError, driver: 'local', key });
  }

  return {
    driver: 'local',
    // 门面据此判断「该驱动本身就是本地文件」，无需再挂回源缓存。
    local: true,
    // 本地专属能力（回收站）走扩展接口，主流程不感知，也不直接碰 fs。
    extensions: Object.freeze(
      options.trash && typeof options.trash.moveToTrash === 'function'
        ? { trash: Object.freeze({
            moveToTrash(key) {
              const { target } = absolutePathOf(key);
              return options.trash.moveToTrash(target);
            },
          }) }
        : {}
    ),

    async upload(key, data, uploadOptions = {}) {
      const { normalized, target } = absolutePathOf(key);
      const buffer = asBuffer(data);
      if (!buffer) {
        throw wrapStorageError(new Error('upload 只接受 Buffer / Uint8Array / string'), {
          code: StorageErrorCode.INVALID_KEY, driver: 'local', key: normalized,
        });
      }
      if (buffer.length > maxFileBytes) {
        throw wrapStorageError(new Error('文件超过大小上限'), {
          code: StorageErrorCode.SIZE_EXCEEDED, driver: 'local', key: normalized,
        });
      }
      let tempTarget = null;
      try {
        nodeFs.mkdirSync(nodePath.dirname(target), { recursive: true });
        if (uploadOptions.atomic) {
          // 先写同目录临时文件再 rename：缓存/回源过程被中断时不会留下半截文件。
          tempTarget = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
          nodeFs.writeFileSync(tempTarget, buffer, { flag: 'wx' });
          nodeFs.renameSync(tempTarget, target);
          tempTarget = null;
        } else {
          const flag = uploadOptions.overwrite === false ? 'wx' : 'w';
          nodeFs.writeFileSync(target, buffer, { flag });
        }
        return { key: normalized, size: buffer.length };
      } catch (error) {
        if (tempTarget) {
          try { nodeFs.rmSync(tempTarget, { force: true }); } catch { /* 清理失败不掩盖主错误 */ }
        }
        throw guard(error, normalized);
      }
    },

    async download(key) {
      const { normalized, target } = absolutePathOf(key);
      try {
        const stat = nodeFs.lstatSync(target);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          throw wrapStorageError(new Error('目标不是普通文件'), {
            code: StorageErrorCode.ACCESS_DENIED, driver: 'local', key: normalized,
          });
        }
        if (stat.size > maxFileBytes) {
          throw wrapStorageError(new Error('文件超过大小上限'), {
            code: StorageErrorCode.SIZE_EXCEEDED, driver: 'local', key: normalized,
          });
        }
        return nodeFs.readFileSync(target);
      } catch (error) {
        throw guard(error, normalized);
      }
    },

    async remove(key) {
      const { normalized, target } = absolutePathOf(key);
      try {
        nodeFs.rmSync(target, { force: true });
      } catch (error) {
        throw guard(error, normalized);
      }
    },

    async getAccessUrl(key) {
      const { target } = absolutePathOf(key);
      // 与 main.js 的 buildLocalFileUrl 一致：CSP img-src 只放行 local-file:。
      return pathToFileURL(target).href.replace(/^file:\/\//i, 'local-file://');
    },

    async exists(key) {
      const { target } = absolutePathOf(key);
      try {
        const stat = nodeFs.lstatSync(target);
        return stat.isFile() && !stat.isSymbolicLink();
      } catch (error) {
        if (error && error.code === 'ENOENT') return false;
        throw guard(error, key);
      }
    },

    /**
     * 校验 key 指向根目录内的普通文件（非符号链接、realpath 不逃逸）并返回绝对路径；
     * 不存在或不是可读普通文件时返回 null。供协议层安全地按需流式读取，不做内容读取。
     */
    resolveExistingFile(key) {
      const { normalized, target } = absolutePathOf(key);
      try {
        const stat = nodeFs.lstatSync(target);
        if (stat.isSymbolicLink() || !stat.isFile()) return null;
        const realRoot = nodeFs.realpathSync(rootDir);
        const realTarget = nodeFs.realpathSync(target);
        const relative = nodePath.relative(realRoot, realTarget);
        if (!relative || relative === '..' || relative.startsWith('..' + nodePath.sep) || nodePath.isAbsolute(relative)) {
          return null;
        }
        return realTarget;
      } catch (error) {
        if (error && error.code === 'ENOENT') return null;
        throw guard(error, normalized);
      }
    },

    /** 通用可选能力：列出 prefix 下的文件元数据，供附件面板使用。 */
    async list(prefix) {
      const relativePrefix = prefix ? normalizeStorageKey(prefix) : '';
      const start = relativePrefix ? nodePath.resolve(rootDir, ...relativePrefix.split('/')) : rootDir;
      const out = [];
      const walk = (dir) => {
        let entries;
        try {
          entries = nodeFs.readdirSync(dir, { withFileTypes: true });
        } catch (error) {
          if (error && error.code === 'ENOENT') return;
          throw guard(error, relativePrefix);
        }
        for (const entry of entries) {
          const target = nodePath.join(dir, entry.name);
          if (entry.isSymbolicLink()) continue;
          if (entry.isDirectory()) { walk(target); continue; }
          if (!entry.isFile()) continue;
          const stat = nodeFs.statSync(target);
          out.push({
            key: nodePath.relative(rootDir, target).split(nodePath.sep).join('/'),
            size: stat.size,
            lastModified: stat.mtimeMs,
          });
        }
      };
      walk(start);
      return out;
    },
  };
}
