import nodeFs from 'fs';
import nodePath from 'path';
import { normalizeStorageKey, storageKeyFromAttachmentRef } from './storage/storage-key.js';
import { isStorageError, StorageErrorCode, storageError } from './storage/storage-error.js';

const REMOTE_IMAGE_ACCEPT = 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8';

export function getRemoteImageRequestHeaders(parsedUrl) {
  var headers = {
    Accept: REMOTE_IMAGE_ACCEPT,
  };
  var hostname = String(parsedUrl && parsedUrl.hostname || '').toLowerCase();
  if (/^docimg\d*\.docs\.qq\.com$/.test(hostname)) {
    headers.Referer = 'https://docs.qq.com/';
  }
  return headers;
}

export function createAttachmentService(deps) {
  const {
    attachmentDir,
    attachmentRefToPath,
    deleteTrashItem,
    extFromMime,
    listTrashItems,
    readJsonFile,
    requireAttachmentSize,
    requirePublicHttpUrl,
    requireSafeOpenAttachment,
    requireValidWorkDir,
    safeFileName,
    shell,
    validateAbsolutePath,
    trashPathWithinDir,
    // 统一存储门面提供者：(rootDir) => Promise<StorageFacade>。
    // 业务层只通过它调统一能力，不接触任何云 SDK 或底层路径拼接。
    getStorage,
  } = deps;

  function requireStorage(rootDir) {
    if (typeof getStorage !== 'function') {
      throw new Error('未装配可插拔存储门面');
    }
    return getStorage(rootDir);
  }

  /** 业务引用 `_attach/<name>` + 节点作用域 → 平台无关 key；唯一拼装入口。 */
  function keyFor(cardPath, attachmentRef) {
    return storageKeyFromAttachmentRef(cardPath, attachmentRef);
  }

  function attachmentPrefix(cardPath) {
    return keyFor(cardPath, '_attach');
  }

  /** 冲突时按 `_fs_uniqueFilePath` 相同的 base-1.ext 规则生成唯一引用。 */
  async function uploadUnique(storage, cardPath, fileName, buffer) {
    var safeName = safeFileName(fileName);
    var dot = safeName.lastIndexOf('.');
    var base = dot > 0 ? safeName.slice(0, dot) : safeName;
    var ext = dot > 0 ? safeName.slice(dot) : '';
    var candidate = safeName;
    var index = 1;
    while (await storage.exists(keyFor(cardPath, '_attach/' + candidate))) {
      candidate = base + '-' + index + ext;
      index += 1;
    }
    await storage.upload(keyFor(cardPath, '_attach/' + candidate), buffer);
    return '_attach/' + candidate;
  }

  return {
    /** 跨节点移动文档时复制附件：只经统一抽象，返回目标节点的相对引用；源不存在返回空串。 */
    async copyAttachmentToCard(rootDir, sourceCardPath, attachmentRef, targetCardPath) {
      rootDir = requireValidWorkDir(rootDir);
      var storage = await requireStorage(rootDir);
      var buffer;
      try {
        buffer = await storage.download(keyFor(sourceCardPath, attachmentRef));
      } catch (error) {
        if (isStorageError(error) && error.code === StorageErrorCode.NOT_FOUND) return '';
        throw error;
      }
      return uploadUnique(storage, targetCardPath,
        nodePath.basename(normalizeStorageKey(attachmentRef)), buffer);
    },

    async listAttachments(rootDir, cardPath) {
      rootDir = requireValidWorkDir(rootDir);
      var storage = await requireStorage(rootDir);
      var prefix = attachmentPrefix(cardPath);
      var items = await storage.list(prefix);
      return items
        .filter(function(item) { return item.key.startsWith(prefix + '/'); })
        .map(function(item) {
          var name = item.key.slice(prefix.length + 1);
          if (!name || name.indexOf('/') >= 0) return null;
          var ext = nodePath.extname(name).slice(1).toLowerCase();
          return {
            name: name,
            path: '_attach/' + name,
            isImage: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp'].includes(ext),
            size: item.size,
            mtime: item.lastModified
          };
        })
        .filter(Boolean)
        .sort(function(a, b) { return b.mtime - a.mtime; });
    },

    async importAttachment(rootDir, cardPath, sourceFilePath, targetFileName) {
      rootDir = requireValidWorkDir(rootDir);
      var sourcePath = validateAbsolutePath(sourceFilePath);
      if (!nodeFs.existsSync(sourcePath)) {
        throw new Error('源文件不存在: ' + sourcePath);
      }
      if (nodeFs.lstatSync(sourcePath).isSymbolicLink()) {
        throw new Error('不能导入符号链接文件');
      }
      var stat = nodeFs.statSync(sourcePath);
      if (!stat.isFile()) {
        throw new Error('只能导入文件');
      }
      requireAttachmentSize(stat.size);
      var fileName = targetFileName || nodePath.basename(sourcePath);
      var storage = await requireStorage(rootDir);
      return uploadUnique(storage, cardPath, fileName, nodeFs.readFileSync(sourcePath));
    },

    async deleteAttachment(rootDir, cardPath, attachmentName) {
      rootDir = requireValidWorkDir(rootDir);
      var storage = await requireStorage(rootDir);
      var key = keyFor(cardPath, attachmentName);
      try {
        await storage.callExtension('trash', 'moveToTrash', key, { cardPath: cardPath || '' });
      } catch (error) {
        if (!isStorageError(error) || error.code !== StorageErrorCode.UNSUPPORTED) throw error;
        // 云端驱动没有本地回收站，退化为统一删除能力。
        await storage.remove(key);
      }
      storage.invalidate(key);
    },

    listTrashAttachments(rootDir, cardPath) {
      rootDir = requireValidWorkDir(rootDir);
      var attachDir = attachmentDir(rootDir, cardPath);
      var expectedOriginalDir = nodePath.relative(rootDir, attachDir).split(nodePath.sep).join('/');
      return listTrashItems(rootDir, 'attachments').filter(function(item) {
        return nodePath.dirname(item.originalPath).split(nodePath.sep).join('/') === expectedOriginalDir;
      });
    },

    async restoreTrashAttachment(rootDir, cardPath, trashName) {
      rootDir = requireValidWorkDir(rootDir);
      var safeTrashName = nodePath.basename(String(trashName || '').trim());
      var trashDir = nodePath.join(rootDir, '.trash', 'attachments');
      var source = nodePath.resolve(trashDir, safeTrashName);
      if (!trashPathWithinDir(trashDir, source) || !nodeFs.existsSync(source)) {
        throw new Error('回收站附件不存在');
      }

      var meta = {};
      try {
        meta = readJsonFile(source + '.trash.json');
      } catch { /* 忽略：元数据缺失时走兜底值 */ }

      // If cardPath is empty, try to guess from originalPath
      if (!cardPath && meta.originalPath) {
        var parentDir = nodePath.dirname(meta.originalPath).split(nodePath.sep).join('/');
        if (parentDir.endsWith('/_attach')) {
          cardPath = parentDir.slice(0, -('/_attach'.length));
        } else if (parentDir === '_attach') {
          cardPath = '';
        }
      }

      var attachDir = attachmentDir(rootDir, cardPath);
      var expectedOriginalDir = nodePath.relative(rootDir, attachDir).split(nodePath.sep).join('/');
      var originalDir = nodePath.dirname(meta.originalPath || '').split(nodePath.sep).join('/');
      if (originalDir !== expectedOriginalDir) {
        throw new Error('附件不属于当前文档回收站');
      }

      var fileName = safeFileName(meta.originalName || safeTrashName);
      var storage = await requireStorage(rootDir);
      var restored = await uploadUnique(storage, cardPath, fileName, nodeFs.readFileSync(source));
      try {
        if (nodeFs.existsSync(source)) nodeFs.rmSync(source, { force: true });
        if (nodeFs.existsSync(source + '.trash.json')) nodeFs.rmSync(source + '.trash.json', { force: true });
      } catch { /* 忽略：清理失败不影响主流程 */ }
      return restored;
    },

    clearTrashAttachments(rootDir, cardPath) {
      rootDir = requireValidWorkDir(rootDir);
      var attachDir = attachmentDir(rootDir, cardPath);
      var expectedOriginalDir = nodePath.relative(rootDir, attachDir).split(nodePath.sep).join('/');
      listTrashItems(rootDir, 'attachments')
        .filter(function(item) {
          return nodePath.dirname(item.originalPath).split(nodePath.sep).join('/') === expectedOriginalDir;
        })
        .forEach(function(item) {
          deleteTrashItem(rootDir, 'attachments', item.trashName);
        });
    },

    async openAttachment(rootDir, cardPath, attachmentRef) {
      var storage = await requireStorage(rootDir);
      var info = await storage.describeKey(keyFor(cardPath, attachmentRef));
      if (info.driver !== 'local') {
        throw storageError(StorageErrorCode.UNSUPPORTED, '云端附件不支持用系统程序直接打开');
      }
      var filePath = attachmentRefToPath(rootDir, cardPath, attachmentRef);
      if (!nodeFs.existsSync(filePath)) return false;
      requireSafeOpenAttachment(filePath);
      var err = await shell.openPath(filePath);
      return err === '';
    },

    async showAttachmentInFolder(rootDir, cardPath, attachmentRef) {
      var storage = await requireStorage(rootDir);
      var info = await storage.describeKey(keyFor(cardPath, attachmentRef));
      if (info.driver !== 'local') {
        throw storageError(StorageErrorCode.UNSUPPORTED, '云端附件没有本地文件夹');
      }
      var filePath = attachmentRefToPath(rootDir, cardPath, attachmentRef);
      if (!nodeFs.existsSync(filePath)) return false;
      shell.showItemInFolder(filePath);
      return true;
    },

    async writeAttachmentBase64(rootDir, cardPath, fileName, mimeType, base64) {
      var ext = extFromMime(mimeType);
      var safeName = safeFileName(fileName || ('image.' + ext));
      if (safeName.indexOf('.') < 0) safeName += '.' + ext;
      var buffer = Buffer.from(String(base64 || ''), 'base64');
      requireAttachmentSize(buffer.length);
      var storage = await requireStorage(rootDir);
      return uploadUnique(storage, cardPath, safeName, buffer);
    },

    async downloadAttachment(rootDir, cardPath, url, targetFileName) {
      var parsedUrl = await requirePublicHttpUrl(String(url || '').trim());
      var abortController = new AbortController();
      var timeout = setTimeout(function() { abortController.abort(); }, deps.attachmentDownloadTimeoutMs);
      try {
        var response = await fetch(parsedUrl.href, {
          redirect: 'error',
          signal: abortController.signal,
          headers: getRemoteImageRequestHeaders(parsedUrl),
        });
        if (!response.ok) {
          throw new Error('下载失败（HTTP ' + response.status + '）');
        }
        var mimeType = response.headers.get('content-type') || '';
        if (!/^image\//i.test(mimeType)) {
          throw new Error('链接不是图片: ' + mimeType);
        }
        var contentLength = Number(response.headers.get('content-length') || 0);
        if (contentLength > 0) requireAttachmentSize(contentLength);
        var urlPath = parsedUrl.pathname;
        var fileName = targetFileName || nodePath.basename(urlPath) || ('image.' + extFromMime(mimeType));
        if (fileName.indexOf('.') < 0) fileName += '.' + extFromMime(mimeType);
        
        var buffer;
        if (response.body && response.body.getReader) {
          var reader = response.body.getReader();
          var chunks = [];
          var receivedLength = 0;
          while (true) {
            var { done, value } = await reader.read();
            if (done) break;
            if (value) {
              receivedLength += value.length;
              requireAttachmentSize(receivedLength);
              chunks.push(value);
            }
          }
          buffer = Buffer.concat(chunks);
        } else {
          var arrayBuffer = await response.arrayBuffer();
          buffer = Buffer.from(arrayBuffer);
          requireAttachmentSize(buffer.length);
        }
        
        var storage = await requireStorage(rootDir);
        return await uploadUnique(storage, cardPath, fileName, buffer);
      } finally {
        clearTimeout(timeout);
      }
    },

    async readAttachmentDataUrl(rootDir, cardPath, attachmentRef) {
      var storage = await requireStorage(rootDir);
      var buffer;
      try {
        buffer = await storage.download(keyFor(cardPath, attachmentRef));
      } catch (error) {
        if (isStorageError(error) && error.code === StorageErrorCode.NOT_FOUND) return '';
        throw error;
      }
      requireAttachmentSize(buffer.length);
      var ext = nodePath.extname(normalizeStorageKey(attachmentRef)).slice(1).toLowerCase();
      var mimeMap = {
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        png: 'image/png',
        gif: 'image/gif',
        webp: 'image/webp',
        svg: 'image/svg+xml',
        bmp: 'image/bmp',
      };
      var mimeType = mimeMap[ext] || 'application/octet-stream';
      return 'data:' + mimeType + ';base64,' + buffer.toString('base64');
    },
  };
}
