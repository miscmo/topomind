// @ts-check
/**
 * db:* IPC 通道（70 个）—— SQLite 唯一真源的能力出口。
 *
 * 每个 handler 都必须经 requireActiveWorkDir 校验渲染层传入的 rootDir 与当前会话一致，
 * 再委托 dbService 执行。通道清单与 preload 白名单、src/core/db-backend.ts 三处一一对应
 * （门禁 verify:db:contracts 锁定 70 个）。
 */
import { ipcMain, dialog } from 'electron';
import { dbService } from '../db-service.js';
import { CARD_ASSET_RULES } from '../services/card-asset-path.js';
import { getStorageFacade } from '../services/storage/storage-runtime.js';
import { storageKeyFromAttachmentRef } from '../services/storage/storage-key.js';
import { dialogService } from '../dialog-service.js';
import { mainLog } from '../main-log.js';
import { requireActiveWorkDir } from '../app/workdir.js';

export function registerDbHandlers() {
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
  // node_select 分段归因：handler 自报 computeMs（同步 SQLite 读 + JSON.parse），
  // 渲染侧用 invoke RTT − computeMs 估算 IPC 排队开销。只发性能观测载荷，不改返回值形状。
  ipcMain.handle('db:readTopoDocument', function(e, rootDir, cardPath, documentId) {
    var workDir = requireActiveWorkDir(rootDir);
    var startedAt = performance.now();
    try {
      return dbService.readTopoDocument(workDir, cardPath, documentId);
    } finally {
      var computeMs = performance.now() - startedAt;
      try {
        e.sender.send('app:ipc-handler-timing', {
          channel: 'db:readTopoDocument',
          computeMs: Math.round(computeMs * 1000) / 1000,
          cardPath: String(cardPath ?? ''),
          documentId: String(documentId ?? ''),
        });
      } catch {
        // 自报耗时发送失败（窗口销毁等）不影响正文读取
      }
    }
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
  ipcMain.handle('db:resolveDocumentsByIds', function(e, rootDir, docIds) {
    return dbService.resolveDocumentsByIds(requireActiveWorkDir(rootDir), docIds);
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
  // P0-7：60s 学习统计落盘收敛为一个事务（读当日/合并/写当日/派生摘要/写 meta + 每日压缩）。
  ipcMain.handle('db:flushLearningStats', function(e, rootDir, request) {
    return dbService.flushLearningStats(requireActiveWorkDir(rootDir), request);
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
}
