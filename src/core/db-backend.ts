/**
 * SQLite 存储能力后端（Electron 端）ES Module 版本
 * 通过 window.electronAPI (IPC) 调用主进程 SQLite 能力
 *
 * 70 个 `db:*` 通道的 args / result 单一真源是 `src/shared/ipc/contract.ts` 的
 * `IpcInvokeSignatures`：`_call` 泛型按通道名自动推导参数元组与返回类型，
 * 本文件不再手写 `as Promise<T>` 断言；DTO 定义统一在 `src/shared/ipc/db-types.ts`。
 */
import { logger } from './logger'
import type { ElectronAPI } from '../types/electron-api'
import type { IpcInvokeArgs, IpcInvokeChannel, IpcInvokeResult } from '../shared/ipc/contract'
import type {
  AppConfigPatch,
  AppConfigRecord,
  AttachmentItem,
  DBCardChildren,
  DBDocumentBacklink,
  DBDocumentCandidate,
  DBDocumentRelations,
  DBGraphMeta,
  DBKBInfo,
  DBNodeMoveOptions,
  DBResult,
  DBRoomNodeSummary,
  DBRoomNodeTarget,
  DBTrashItem,
  DBTrashTopoDocumentItem,
  DocumentResolution,
  ImportedDocumentView,
  LearningStatsFlushRequest,
  LearningStatsFlushResult,
  LearningStatsPayload,
  LinkedDocumentRef,
  LocalMarkdownFileSelection,
  MoveTopoDocumentToCardResult,
  MoveTopoNodesToRoomResult,
  ReadLocalMarkdownFilesInput,
  RestoreGlobalTrashItemResult,
  TopoDocumentContent,
  TopoDocumentCreateInput,
  TopoDocumentExportPayload,
  TopoDocumentImportInput,
  TopoDocumentManifestItem,
  TopoDocumentMetaPatch,
  TopoDocumentRepairResult,
  UnifiedTreeLevel,
} from '../shared/ipc/db-types'

// 既有 import 路径保持不变：DTO 单一真源在 shared/ipc/db-types.ts，这里原样重导出。
export type {
  AppConfigPatch,
  AppConfigRecord,
  AttachmentItem,
  ContainerRef,
  DBCardChildren,
  DBDocumentBacklink,
  DBDocumentCandidate,
  DBDocumentRelations,
  DBGraphMeta,
  DBKBInfo,
  DBNodeMoveOptions,
  DBResult,
  DBRoomNodeSummary,
  DBRoomNodeTarget,
  DBTrashItem,
  DBTrashTopoDocumentItem,
  DocumentBacklink,
  DocumentRelations,
  DocumentResolution,
  EdgeRelation,
  EdgeWeight,
  GraphNodeKind,
  LearningStatsFlushRequest,
  LearningStatsFlushResult,
  LearningStatsPayload,
  LinkedDocumentRef,
  MoveTopoDocumentToCardResult,
  MoveTopoNodesToRoomResult,
  RestoreGlobalTrashItemResult,
  TopoDocumentContent,
  TopoDocumentCreateInput,
  TopoDocumentExportPayload,
  TopoDocumentImportInput,
  TopoDocumentManifestItem,
  TopoDocumentMetaPatch,
  TopoDocumentRepairResult,
  TopoDocumentType,
  UnifiedTreeLevel,
  UnifiedTreeNode,
} from '../shared/ipc/db-types'

const getApi = (): ElectronAPI | null => {
  const w = window as Window
  return (w.electronAPI ?? null) as ElectronAPI | null
}

const _call = <C extends IpcInvokeChannel>(
  channel: C,
  ...args: IpcInvokeArgs<C>
): Promise<IpcInvokeResult<C>> => {
  const api = getApi()
  if (!api) {
    logger.catch('DB', `IPC API 未就绪，无法调用 ${channel}`, undefined)
    return Promise.reject(new Error(`IPC API 未就绪: ${channel}`))
  }
  if (typeof api.invoke !== 'function') {
    logger.catch('DB', `IPC API.invoke 不可用，无法调用 ${channel}`, undefined)
    return Promise.reject(new Error(`IPC API.invoke 不可用: ${channel}`))
  }
  const invoke = api.invoke as (channel: IpcInvokeChannel, ...invokeArgs: unknown[]) => Promise<unknown>
  return invoke(channel, ...(args as unknown[])) as Promise<IpcInvokeResult<C>>
}

// ===== 接口定义 =====

export interface DB {
  listKBs: (rootDir: string) => Promise<DBKBInfo[]>
  listTrashKBs: (rootDir: string) => Promise<DBTrashItem[]>
  restoreTrashKB: (rootDir: string, trashName: string) => Promise<string>
  clearTrashKBs: (rootDir: string) => Promise<void>
  readCardChildren: (rootDir: string, cardPath: string) => Promise<DBCardChildren>
  createKbsDir: (rootDir: string, kbName: string) => Promise<void>
  deleteKbsDir: (rootDir: string, dirPath: string, options?: { label?: string }) => Promise<unknown>
  renameKB: (rootDir: string, kbPath: string, newName: string) => Promise<string>
  readGraphMeta: (rootDir: string, roomPath: string) => Promise<DBGraphMeta>
  readRoomNodeSummaries: (rootDir: string, roomPaths: string[]) => Promise<Record<string, DBRoomNodeSummary>>
  writeGraphMeta: (rootDir: string, roomPath: string, meta: DBGraphMeta) => Promise<unknown>
  /**
   * 只写房间视口（zoom/pan）：复用 db:writeGraphMeta 的轻量载荷 { zoom, pan }，
   * 主进程识别为仅视口更新，只改 rooms 视口列，不触碰节点/边。
   */
  writeRoomViewport: (rootDir: string, roomPath: string, viewport: { zoom: number; pan: { x: number; y: number } }) => Promise<void>
  /** 画布原点迁移前的文件级备份，返回备份目录绝对路径。 */
  backupRoomGraph: (rootDir: string, roomPath: string) => Promise<string>
  listTopoDocuments: (rootDir: string, cardPath: string) => Promise<TopoDocumentManifestItem[]>
  createTopoDocument: (rootDir: string, cardPath: string, input: TopoDocumentCreateInput) => Promise<TopoDocumentManifestItem>
  importLocalDocuments: (rootDir: string, cardPath: string, input: TopoDocumentImportInput) => Promise<TopoDocumentManifestItem[]>
  readImportedDocument: (rootDir: string, cardPath: string, documentId: string) => Promise<ImportedDocumentView>
  readLocalMarkdownFiles: (rootDir: string, cardPath: string, input: ReadLocalMarkdownFilesInput) => Promise<LocalMarkdownFileSelection>
  readTopoDocument: (rootDir: string, cardPath: string, documentId: string) => Promise<TopoDocumentContent>
  writeTopoDocument: (rootDir: string, cardPath: string, documentId: string, content: TopoDocumentContent) => Promise<void>
  renameTopoDocument: (rootDir: string, cardPath: string, documentId: string, title: string) => Promise<TopoDocumentManifestItem>
  updateTopoDocumentMeta: (rootDir: string, cardPath: string, documentId: string, patch: TopoDocumentMetaPatch) => Promise<TopoDocumentManifestItem>
  deleteTopoDocument: (rootDir: string, cardPath: string, documentId: string) => Promise<void>
  listTrashTopoDocuments: (rootDir: string, cardPath: string) => Promise<DBTrashTopoDocumentItem[]>
  restoreTrashTopoDocument: (rootDir: string, cardPath: string, trashName: string) => Promise<TopoDocumentManifestItem | null>
  /** CardSpec 媒体资源：主进程校验后返回 file:// URL（不存在/越界返回 null） */
  resolveCardAssetUrl: (rootDir: string, cardPath: string, relPath: string) => Promise<string | null>
  /** CardSpec 媒体资源：弹窗选文件并导入 _docs/assets/，取消返回 null */
  importCardAsset: (rootDir: string, cardPath: string) => Promise<{ src: string } | null>
  /** 图片容器：只弹图片过滤器并校验扩展名，取消返回 null */
  importImageAsset: (rootDir: string, cardPath: string) => Promise<{ src: string } | null>
  clearTrashTopoDocuments: (rootDir: string, cardPath: string) => Promise<void>
  moveTopoDocument: (rootDir: string, cardPath: string, documentId: string, newParentId: string | null, newSortOrder: number) => Promise<TopoDocumentManifestItem>
  moveTopoDocumentToCard: (rootDir: string, sourceCardPath: string, documentId: string, targetCardPath: string) => Promise<MoveTopoDocumentToCardResult>
  moveTopoNodesToRoom: (rootDir: string, sourceRoomPath: string, nodeIds: string[], targetRoomPath: string, options?: DBNodeMoveOptions) => Promise<MoveTopoNodesToRoomResult>
  listRoomNodeTargets: (rootDir: string) => Promise<DBRoomNodeTarget[]>
  repairTopoDocuments: (rootDir: string, cardPath: string) => Promise<TopoDocumentRepairResult>
  exportTopoDocument: (rootDir: string, cardPath: string, documentId: string) => Promise<TopoDocumentExportPayload>
  openTopoDocumentFolder: (rootDir: string, cardPath: string, documentId: string) => Promise<boolean>
  listDocumentCandidates: (rootDir: string) => Promise<DBDocumentCandidate[]>
  listUnifiedTreeLevel: (rootDir: string, parentKey: string) => Promise<UnifiedTreeLevel>
  searchUnifiedDocuments: (rootDir: string, query: string, options?: { limit?: number; force?: boolean }) => Promise<DBDocumentCandidate[]>
  resolveUnifiedDocumentPath: (rootDir: string, docId: string) => Promise<string[]>
  resolveDocumentById: (rootDir: string, docId: string, cardRef?: string) => Promise<DocumentResolution>
  resolveDocumentsByIds: (rootDir: string, docIds: string[]) => Promise<DocumentResolution[]>
  updateNodeLinkedDocuments: (rootDir: string, nodePath: string, links: LinkedDocumentRef[]) => Promise<LinkedDocumentRef[]>
  listDocumentBacklinks: (rootDir: string, docId: string) => Promise<DBDocumentBacklink[]>
  listDocumentRelations: (rootDir: string, docId: string, force?: boolean) => Promise<DBDocumentRelations>
  listAttachments: (rootDir: string, cardPath: string) => Promise<AttachmentItem[]>
  importAttachment: (rootDir: string, cardPath: string, sourceFilePath: string, targetFileName?: string) => Promise<string>
  deleteAttachment: (rootDir: string, cardPath: string, attachmentName: string) => Promise<void>
  listTrashAttachments: (rootDir: string, cardPath: string) => Promise<DBTrashItem[]>
  restoreTrashAttachment: (rootDir: string, cardPath: string, trashName: string) => Promise<string>
  clearTrashAttachments: (rootDir: string, cardPath: string) => Promise<void>
  openAttachment: (rootDir: string, cardPath: string, attachmentRef: string) => Promise<boolean>
  showAttachmentInFolder: (rootDir: string, cardPath: string, attachmentRef: string) => Promise<boolean>
  getAttachmentAbsoluteUrl: (rootDir: string, cardPath: string, attachmentRef: string, canonical?: boolean) => Promise<string | null>
  writeAttachmentBase64: (rootDir: string, cardPath: string, fileName: string, mimeType: string, base64: string) => Promise<string>
  downloadAttachment: (rootDir: string, cardPath: string, url: string, targetFileName?: string) => Promise<string>
  readAttachmentDataUrl: (rootDir: string, cardPath: string, attachmentRef: string) => Promise<string>
  readAppConfig: (rootDir: string) => Promise<AppConfigRecord>
  writeAppConfig: (rootDir: string, content: AppConfigRecord) => Promise<AppConfigRecord>
  /** 按字段合并写入，保留主进程独占的 storage / windowState 段。 */
  patchAppConfig: (rootDir: string, patch: AppConfigPatch) => Promise<AppConfigRecord>
  readLearningStatsData: (rootDir: string, dateStr?: string) => Promise<LearningStatsPayload>
  readAllLearningStatsData: (rootDir: string) => Promise<Record<string, LearningStatsPayload>>
  readLearningStatsSummary: (rootDir: string, days: number) => Promise<Record<string, number>>
  writeLearningStatsData: (rootDir: string, dateStr: string | undefined | null, content: LearningStatsPayload) => Promise<void>
  /** P0-7：60s 学习统计落盘单一事务；内容未变时主进程直接 no-op（changed=false）。 */
  flushLearningStats: (rootDir: string, request: LearningStatsFlushRequest) => Promise<LearningStatsFlushResult>
  isValidWorkDir: (dirPath: string) => Promise<DBResult>
  selectDirectory: () => Promise<DBResult>
  createWorkDir: (dirPath: string) => Promise<DBResult>
  listAllTrashItems: (rootDir: string) => Promise<DBTrashItem[]>
  restoreGlobalTrashItem: (rootDir: string, category: string, trashName: string) => Promise<RestoreGlobalTrashItemResult>
  clearAllTrashItems: (rootDir: string) => Promise<void>
}

// ===== DB 实现 =====

const DBImpl: DB = {
  listKBs: (rootDir) => _call('db:listKBs', rootDir),
  listTrashKBs: (rootDir) => _call('db:listTrashKBs', rootDir),
  restoreTrashKB: (rootDir, trashName) => _call('db:restoreTrashKB', rootDir, trashName),
  clearTrashKBs: (rootDir) => _call('db:clearTrashKBs', rootDir),
  readCardChildren: (rootDir, cardPath) => _call('db:readCardChildren', rootDir, cardPath),
  createKbsDir: (rootDir, kbName) => _call('db:createKbsDir', rootDir, kbName),
  deleteKbsDir: (rootDir, dirPath, options) => _call('db:deleteKbsDir', rootDir, dirPath, options),
  renameKB: (rootDir, kbPath, newName) => _call('db:renameKB', rootDir, kbPath, newName),
  readGraphMeta: (rootDir, roomPath) => _call('db:readGraphMeta', rootDir, roomPath),
  readRoomNodeSummaries: (rootDir, roomPaths) =>
    _call('db:readRoomNodeSummaries', rootDir, roomPaths),
  writeGraphMeta: (rootDir, roomPath, meta) => _call('db:writeGraphMeta', rootDir, roomPath, meta),
  writeRoomViewport: (rootDir, roomPath, viewport) => _call('db:writeGraphMeta', rootDir, roomPath, { zoom: viewport.zoom, pan: viewport.pan }),
  backupRoomGraph: (rootDir, roomPath) => _call('db:backupRoomGraph', rootDir, roomPath),

  listTopoDocuments: (rootDir, cardPath) =>
    _call('db:listTopoDocuments', rootDir, cardPath),
  createTopoDocument: (rootDir, cardPath, input) =>
    _call('db:createTopoDocument', rootDir, cardPath, input),
  importLocalDocuments: (rootDir, cardPath, input) =>
    _call('db:importLocalDocuments', rootDir, cardPath, input),
  readImportedDocument: (rootDir, cardPath, documentId) =>
    _call('db:readImportedDocument', rootDir, cardPath, documentId),
  readLocalMarkdownFiles: (rootDir, cardPath, input) =>
    _call('db:readLocalMarkdownFiles', rootDir, cardPath, input),
  readTopoDocument: (rootDir, cardPath, documentId) =>
    _call('db:readTopoDocument', rootDir, cardPath, documentId),
  writeTopoDocument: (rootDir, cardPath, documentId, content) =>
    _call('db:writeTopoDocument', rootDir, cardPath, documentId, content),
  renameTopoDocument: (rootDir, cardPath, documentId, title) =>
    _call('db:renameTopoDocument', rootDir, cardPath, documentId, title),
  updateTopoDocumentMeta: (rootDir, cardPath, documentId, patch) =>
    _call('db:updateTopoDocumentMeta', rootDir, cardPath, documentId, patch),
  deleteTopoDocument: (rootDir, cardPath, documentId) =>
    _call('db:deleteTopoDocument', rootDir, cardPath, documentId),
  listTrashTopoDocuments: (rootDir, cardPath) =>
    _call('db:listTrashTopoDocuments', rootDir, cardPath),
  restoreTrashTopoDocument: (rootDir, cardPath, trashName) =>
    _call('db:restoreTrashTopoDocument', rootDir, cardPath, trashName),
  resolveCardAssetUrl: (rootDir, cardPath, relPath) =>
    _call('db:resolveCardAssetUrl', rootDir, cardPath, relPath),
  importCardAsset: (rootDir, cardPath) =>
    _call('db:importCardAsset', rootDir, cardPath),
  importImageAsset: (rootDir, cardPath) =>
    _call('db:importImageAsset', rootDir, cardPath),
  clearTrashTopoDocuments: (rootDir, cardPath) =>
    _call('db:clearTrashTopoDocuments', rootDir, cardPath),
  moveTopoDocument: (rootDir, cardPath, documentId, newParentId, newSortOrder) =>
    _call('db:moveTopoDocument', rootDir, cardPath, documentId, newParentId, newSortOrder),
  moveTopoDocumentToCard: (rootDir, sourceCardPath, documentId, targetCardPath) =>
    _call('db:moveTopoDocumentToCard', rootDir, sourceCardPath, documentId, targetCardPath),
  moveTopoNodesToRoom: (rootDir, sourceRoomPath, nodeIds, targetRoomPath, options) =>
    _call('db:moveTopoNodesToRoom', rootDir, sourceRoomPath, nodeIds, targetRoomPath, options ?? {}),
  listRoomNodeTargets: (rootDir) =>
    _call('db:listRoomNodeTargets', rootDir),
  listDocumentCandidates: (rootDir) =>
    _call('db:listDocumentCandidates', rootDir),
  listUnifiedTreeLevel: (rootDir, parentKey) =>
    _call('db:listUnifiedTreeLevel', rootDir, parentKey),
  searchUnifiedDocuments: (rootDir, query, options) =>
    _call('db:searchUnifiedDocuments', rootDir, query, options ?? {}),
  resolveUnifiedDocumentPath: (rootDir, docId) =>
    _call('db:resolveUnifiedDocumentPath', rootDir, docId),
  resolveDocumentById: (rootDir, docId, cardRef) =>
    _call('db:resolveDocumentById', rootDir, docId, cardRef ?? ''),
  resolveDocumentsByIds: (rootDir, docIds) =>
    _call('db:resolveDocumentsByIds', rootDir, docIds),
  updateNodeLinkedDocuments: (rootDir, nodePath, links) =>
    _call('db:updateNodeLinkedDocuments', rootDir, nodePath, links),
  listDocumentBacklinks: (rootDir, docId) =>
    _call('db:listDocumentBacklinks', rootDir, docId),
  listDocumentRelations: (rootDir, docId, force) =>
    _call('db:listDocumentRelations', rootDir, docId, Boolean(force)),
  repairTopoDocuments: (rootDir, cardPath) =>
    _call('db:repairTopoDocuments', rootDir, cardPath),
  exportTopoDocument: (rootDir, cardPath, documentId) =>
    _call('db:exportTopoDocument', rootDir, cardPath, documentId),
  openTopoDocumentFolder: (rootDir, cardPath, documentId) =>
    _call('db:openTopoDocumentFolder', rootDir, cardPath, documentId),
  listAttachments: (rootDir, cardPath) =>
    _call('db:listAttachments', rootDir, cardPath),
  importAttachment: (rootDir, cardPath, sourceFilePath, targetFileName) =>
    _call('db:importAttachment', rootDir, cardPath, sourceFilePath, targetFileName),
  deleteAttachment: (rootDir, cardPath, attachmentName) =>
    _call('db:deleteAttachment', rootDir, cardPath, attachmentName),
  listTrashAttachments: (rootDir, cardPath) =>
    _call('db:listTrashAttachments', rootDir, cardPath),
  restoreTrashAttachment: (rootDir, cardPath, trashName) =>
    _call('db:restoreTrashAttachment', rootDir, cardPath, trashName),
  clearTrashAttachments: (rootDir, cardPath) =>
    _call('db:clearTrashAttachments', rootDir, cardPath),
  openAttachment: (rootDir, cardPath, attachmentRef) =>
    _call('db:openAttachment', rootDir, cardPath, attachmentRef),
  showAttachmentInFolder: (rootDir, cardPath, attachmentRef) =>
    _call('db:showAttachmentInFolder', rootDir, cardPath, attachmentRef),
  getAttachmentAbsoluteUrl: (rootDir, cardPath, attachmentRef, canonical) =>
    _call('db:getAttachmentAbsoluteUrl', rootDir, cardPath, attachmentRef, Boolean(canonical)),
  writeAttachmentBase64: (rootDir, cardPath, fileName, mimeType, base64) =>
    _call('db:writeAttachmentBase64', rootDir, cardPath, fileName, mimeType, base64),
  downloadAttachment: (rootDir, cardPath, url, targetFileName) =>
    _call('db:downloadAttachment', rootDir, cardPath, url, targetFileName),
  readAttachmentDataUrl: (rootDir, cardPath, attachmentRef) =>
    _call('db:readAttachmentDataUrl', rootDir, cardPath, attachmentRef),
  readAppConfig: (rootDir) => _call('db:readAppConfig', rootDir),
  writeAppConfig: (rootDir, content) => _call('db:writeAppConfig', rootDir, content),
  patchAppConfig: (rootDir, patch) => _call('db:patchAppConfig', rootDir, patch),
  readLearningStatsData: (rootDir, dateStr) => _call('db:readLearningStatsData', rootDir, dateStr),
  readAllLearningStatsData: (rootDir) => _call('db:readAllLearningStatsData', rootDir),
  readLearningStatsSummary: (rootDir, days) => _call('db:readLearningStatsSummary', rootDir, days),
  writeLearningStatsData: (rootDir, dateStr, content) => _call('db:writeLearningStatsData', rootDir, dateStr, content),
  flushLearningStats: (rootDir, request) => _call('db:flushLearningStats', rootDir, request),

  isValidWorkDir: (dirPath) => _call('db:isValidWorkDir', dirPath),
  selectDirectory: () => _call('db:selectDirectory'),
  createWorkDir: (dirPath) => _call('db:createWorkDir', dirPath),
  listAllTrashItems: (rootDir) => _call('db:listAllTrashItems', rootDir),
  restoreGlobalTrashItem: (rootDir, category, trashName) => _call('db:restoreGlobalTrashItem', rootDir, category, trashName),
  clearAllTrashItems: (rootDir) => _call('db:clearAllTrashItems', rootDir),
}

export { DBImpl as DB }
