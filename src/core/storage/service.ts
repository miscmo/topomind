/**
 * 统一存储服务。
 * 业务层通过 useStorage() 调用，底层存储由 StorageBackend 隔离。
 */
import { logger } from '../logger'
import { PERFORMANCE_METRICS, startPerformanceSpan } from '../performance-log'
import { CANVAS_OPERATIONS } from '@/shared/observability/performanceContract'
import type { KBListItem } from '../../types'
import type { GraphMeta } from '../../domain/graph/model'
import { SaveCoordinator } from './saveCoordinator'
import { normalizeGraphMeta, readGraphMetaCounts } from '../../domain/graph/normalizeGraphMeta'
import { normalizeLinkedDocuments } from '../../domain/graph/linkedDocuments'
import { isImportableDocumentType, isTopoDocumentType, type TopoDocumentType } from '../topoDocumentTypes'
import { normalizeConfig } from './normalizeConfig'
import type { DBNodeMoveOptions } from '../db-backend'
import type { StorageBackend, TopoDocumentContent, TopoDocumentCreateInput, TopoDocumentImportInput, TopoDocumentManifestItem, TopoDocumentMetaPatch, ImportedDocumentView, LocalMarkdownFileSelection, ReadLocalMarkdownFilesInput, VaultConfig } from './types'
export type {
  AttachmentItem,
  AttachmentStorageBackend,
  CardStorageBackend,
  ConfigStorageBackend,
  GraphLayoutStorageBackend,
  KnowledgeBaseStorageBackend,
  RoomNodeSummary,
  StorageBackend,
  TopoDocumentCreateInput,
  TopoDocumentExportPayload,
  TopoDocumentImportInput,
  ImportedDocumentView,
  LocalMarkdownFile,
  LocalMarkdownFileSelection,
  ReadLocalMarkdownFilesInput,
  TopoDocumentManifest,
  TopoDocumentManifestItem,
  TopoDocumentMetaPatch,
  TopoDocumentRepairResult,
  MoveTopoDocumentToCardResult,
  MoveTopoNodesToRoomResult,
  NodeMoveStorageBackend,
  TopoDocumentStorageBackend,
  VaultConfig,
  VaultStorageBackend,
} from './types'

function normalizeName(name: unknown): string { return String(name || '').trim() }
function ensureValidName(name: unknown, label = '名称'): string {
  const n = normalizeName(name)
  if (!n) throw new Error(`${label}不能为空`)
  if (n === '.' || n === '..') throw new Error(`${label}不合法`)
  return n
}
function ensureValidTopoDocumentType(type: unknown): TopoDocumentType {
  if (isTopoDocumentType(type)) return type
  throw new Error(`不支持的文档类型: ${String(type || '')}`)
}


export interface RoomViewportPatch {
  zoom: number
  pan: { x: number; y: number }
}

export function createStore(backend: StorageBackend) {
  const layoutSaveCoordinator = new SaveCoordinator<GraphMeta>({
    delayMs: 300,
    save: async (kbPath, meta) => {
      // 这里才是真正的 IPC 写盘：debounce 的 300ms 等待发生在 SaveCoordinator 之前，
      // 计进去会让所有样本恒为 ~300ms，失去诊断价值。
      const { nodeCount, edgeCount } = readGraphMetaCounts(meta)
      const span = startPerformanceSpan(PERFORMANCE_METRICS.graphMetaFlush, {
        module: 'storage',
        contextKey: kbPath,
        params: {
          operation: CANVAS_OPERATIONS.metaFlush,
          dirPath: kbPath,
          roomPath: kbPath,
          nodeCount,
          edgeCount,
        },
      })
      try {
        await backend.writeLayout(kbPath, normalizeGraphMeta(meta))
        span.end()
      } catch (error) {
        span.fail(error)
        throw error
      }
    },
    onError: (error, kbPath) => {
      logger.catch('Store.saveCoordinator', `保存布局失败: ${kbPath}`, error)
    },
  })
  // 仅视口队列（缩放结束）：与全量队列分开排队，避免轻量载荷覆盖尚未落盘的节点/边改动；
  // 全量写盘总带最新视口，两者最终一致。
  const viewportSaveCoordinator = new SaveCoordinator<RoomViewportPatch>({
    delayMs: 300,
    save: async (kbPath, viewport) => {
      if (typeof backend.writeRoomViewport !== 'function') return
      const span = startPerformanceSpan(PERFORMANCE_METRICS.graphMetaFlush, {
        module: 'storage',
        contextKey: kbPath,
        params: {
          operation: CANVAS_OPERATIONS.metaFlush,
          dirPath: kbPath,
          roomPath: kbPath,
          nodeCount: 0,
          edgeCount: 0,
          viewportOnly: true,
        },
      })
      try {
        await backend.writeRoomViewport(kbPath, viewport)
        span.end()
      } catch (error) {
        span.fail(error)
        throw error
      }
    },
    onError: (error, kbPath) => {
      logger.catch('Store.viewportSaveCoordinator', `保存视口失败: ${kbPath}`, error)
    },
  })
  let cachedConfig: VaultConfig = normalizeConfig({})
  let cachedConfigTimestamp = 0
  const CONFIG_CACHE_TTL = 30000

  const store = {
    async init() {
      try {
        await backend.readConfig()
        return { valid: true }
      } catch (e) { logger.catch('Store.init', '初始化 Vault 失败', e); throw e }
    },
    async isValidVault(dirPath: string) {
      try {
        const result = await backend.isValidVault(dirPath)
        const valid = result.valid
        const error = result.error
        return { valid, nodePath: valid ? dirPath : null, error: valid ? undefined : error || '不是有效的工作目录' }
      } catch (e) { logger.catch('Store.isValidVault', '校验 Vault 失败', e); throw e }
    },
    createWorkDir: async (dirPath: string) => {
      try {
        await backend.createVault(dirPath)
        return { valid: true }
      } catch (e) {
        return { valid: false, error: (e as Error)?.message || '创建工作目录失败' }
      }
    },
    async listKBs(): Promise<KBListItem[]> {
      try {
        return await backend.listKBs()
      } catch (e) { logger.catch('Store.listKBs', '列出知识库失败', e); throw e }
    },
    async listTrashKBs() {
      try {
        return await backend.listTrashKBs()
      } catch (e) { logger.catch('Store.listTrashKBs', '列出回收站知识库失败', e); throw e }
    },
    async restoreTrashKB(trashName: string) {
      try {
        return await backend.restoreTrashKB(trashName)
      } catch (e) { logger.catch('Store.restoreTrashKB', `恢复知识库失败: ${trashName}`, e); throw e }
    },
    async clearTrashKBs() {
      try {
        await backend.clearTrashKBs()
      } catch (e) { logger.catch('Store.clearTrashKBs', '清空知识库回收站失败', e); throw e }
    },
    async createKB(name: string): Promise<void> {
      try {
        await backend.createKB(name)
      } catch (e) { logger.catch('Store.createKB', `创建知识库失败: ${name}`, e); throw e }
    },
    async deleteKB(kbPath: string) {
      try {
        await backend.deleteKB(kbPath)
      } catch (e) { logger.catch('Store.deleteKB', `删除知识库失败: ${kbPath}`, e); throw e }
    },
    async renameKB(kbPath: string, newName: unknown) {
      const safeName = ensureValidName(newName, '知识库名称')
      try {
        await backend.renameKB(kbPath, safeName)
      } catch (e) { logger.catch('Store.renameKB', `重命名知识库失败: ${kbPath} -> ${newName}`, e); throw e }
    },
    async listCards(kbPath: string) {
      try {
        return await backend.listCards(kbPath)
      } catch (e) { logger.catch('Store.listCards', `列出卡片失败: ${kbPath}`, e); throw e }
    },
    async deleteCard(cardPath: string, label?: string) {
      try {
        await backend.deleteCard(cardPath, label)
      } catch (e) { logger.catch('Store.deleteCard', `删除卡片失败: ${cardPath}`, e); throw e }
    },
    async renameCard(cardPath: string, newName: unknown) {
      const safeName = ensureValidName(newName, '卡片名称')
      try {
        await backend.renameCard(cardPath, safeName)
        return cardPath
      } catch (e) { logger.catch('Store.renameCard', `重命名卡片失败: ${cardPath} -> ${newName}`, e); throw e }
    },
    async listDocumentCandidates() {
      try { return await backend.listDocumentCandidates() } catch (e) { logger.catch('Store.listDocumentCandidates', '列出全库文档失败', e); throw e }
    },
    async listUnifiedTreeLevel(parentKey: string) {
      try { return await backend.listUnifiedTreeLevel(parentKey) } catch (e) { logger.catch('Store.listUnifiedTreeLevel', `读取统一树层失败: ${parentKey}`, e); throw e }
    },
    async searchUnifiedDocuments(query: string, options?: { limit?: number; force?: boolean }) {
      try { return await backend.searchUnifiedDocuments(query, options) } catch (e) { logger.catch('Store.searchUnifiedDocuments', `检索全库文档失败: ${query}`, e); throw e }
    },
    async resolveUnifiedDocumentPath(docId: string) {
      try { return await backend.resolveUnifiedDocumentPath(docId) } catch (e) { logger.catch('Store.resolveUnifiedDocumentPath', `解析文档树路径失败: ${docId}`, e); throw e }
    },
    async resolveDocumentById(docId: string, cardRef?: string) {
      try { return await backend.resolveDocumentById(docId, cardRef) } catch (e) { logger.catch('Store.resolveDocumentById', `解析文档失败: ${docId}`, e); throw e }
    },
    async resolveDocumentsByIds(docIds: string[]) {
      try { return await backend.resolveDocumentsByIds(docIds) } catch (e) { logger.catch('Store.resolveDocumentsByIds', `批量解析文档失败: ${docIds.length} 个`, e); throw e }
    },
    async updateNodeLinkedDocuments(nodePath: string, links: unknown) {
      const safeLinks = normalizeLinkedDocuments(links) ?? []
      try { return await backend.updateNodeLinkedDocuments(nodePath, safeLinks) } catch (e) { logger.catch('Store.updateNodeLinkedDocuments', `更新节点关联失败: ${nodePath}`, e); throw e }
    },
    async listDocumentBacklinks(docId: string) {
      try { return await backend.listDocumentBacklinks(docId) } catch (e) { logger.catch('Store.listDocumentBacklinks', `扫描反向链接失败: ${docId}`, e); throw e }
    },
    async listDocumentRelations(docId: string, force = false) {
      try { return await backend.listDocumentRelations(docId, force) } catch (e) { logger.catch('Store.listDocumentRelations', `查询文档引用关系失败: ${docId}`, e); throw e }
    },
    async listTopoDocuments(cardPath: string) {
      try { return await backend.listTopoDocuments(cardPath) } catch (e) { logger.catch('Store.listTopoDocuments', `列出多类型文档失败: ${cardPath}`, e); throw e }
    },
    async createTopoDocument(cardPath: string, input: TopoDocumentCreateInput) {
      const safeTitle = ensureValidName(input?.title, '文档名称')
      const type = ensureValidTopoDocumentType(input?.type)
      // 双重写保护之一（渲染层）：导入型文档只能由 importLocalDocuments 产生，
      // 走「新建」接口会写出一份没有载荷的空引用卡片。
      if (isImportableDocumentType(type)) throw new Error('导入型文档请通过「导入」入口添加')
      try { return await backend.createTopoDocument(cardPath, { type, title: safeTitle, parentId: input?.parentId || null }) } catch (e) { logger.catch('Store.createTopoDocument', `创建多类型文档失败: ${cardPath}/${safeTitle}`, e); throw e }
    },
    async importLocalDocuments(cardPath: string, input: TopoDocumentImportInput): Promise<TopoDocumentManifestItem[]> {
      if (!isImportableDocumentType(input?.type)) throw new Error(`不支持的导入文档类型: ${String(input?.type || '')}`)
      try { return await backend.importLocalDocuments(cardPath, { type: input.type, parentId: input.parentId || null }) } catch (e) { logger.catch('Store.importLocalDocuments', `导入本地文档失败: ${cardPath}`, e); throw e }
    },
    async readImportedDocument(cardPath: string, documentId: string): Promise<ImportedDocumentView> {
      try { return await backend.readImportedDocument(cardPath, documentId) } catch (e) { logger.catch('Store.readImportedDocument', `读取导入文档视图失败: ${cardPath}/${documentId}`, e); throw e }
    },
    async readLocalMarkdownFiles(cardPath: string, input: ReadLocalMarkdownFilesInput): Promise<LocalMarkdownFileSelection> {
      try { return await backend.readLocalMarkdownFiles(cardPath, input ?? {}) } catch (e) { logger.catch('Store.readLocalMarkdownFiles', `读取 Markdown 源文件失败: ${cardPath}`, e); throw e }
    },
    async readTopoDocument(cardPath: string, documentId: string) {
      try { return await backend.readTopoDocument(cardPath, documentId) } catch (e) { logger.catch('Store.readTopoDocument', `读取多类型文档失败: ${cardPath}/${documentId}`, e); throw e }
    },
    async writeTopoDocument(cardPath: string, documentId: string, content: TopoDocumentContent) {
      try { await backend.writeTopoDocument(cardPath, documentId, content) } catch (e) { logger.catch('Store.writeTopoDocument', `写入多类型文档失败: ${cardPath}/${documentId}`, e); throw e }
    },
    async renameTopoDocument(cardPath: string, documentId: string, title: unknown) {
      const safeTitle = ensureValidName(title, '文档名称')
      try { return await backend.renameTopoDocument(cardPath, documentId, safeTitle) } catch (e) { logger.catch('Store.renameTopoDocument', `重命名多类型文档失败: ${cardPath}/${documentId} -> ${safeTitle}`, e); throw e }
    },
    async updateTopoDocumentMeta(cardPath: string, documentId: string, patch: TopoDocumentMetaPatch) {
      try { return await backend.updateTopoDocumentMeta(cardPath, documentId, patch) } catch (e) { logger.catch('Store.updateTopoDocumentMeta', `更新多类型文档元数据失败: ${cardPath}/${documentId}`, e); throw e }
    },
    async deleteTopoDocument(cardPath: string, documentId: string) {
      try { await backend.deleteTopoDocument(cardPath, documentId) } catch (e) { logger.catch('Store.deleteTopoDocument', `删除多类型文档失败: ${cardPath}/${documentId}`, e); throw e }
    },
    async listTrashTopoDocuments(cardPath: string) {
      try { return await backend.listTrashTopoDocuments(cardPath) } catch (e) { logger.catch('Store.listTrashTopoDocuments', `列出多类型文档回收站失败: ${cardPath}`, e); throw e }
    },
    async restoreTrashTopoDocument(cardPath: string, trashName: string) {
      try { return await backend.restoreTrashTopoDocument(cardPath, trashName) } catch (e) { logger.catch('Store.restoreTrashTopoDocument', `恢复多类型文档失败: ${cardPath}/${trashName}`, e); throw e }
    },
    async resolveCardAssetUrl(cardPath: string, relPath: string) {
      try { return await backend.resolveCardAssetUrl(cardPath, relPath) } catch (e) { logger.catch('Store.resolveCardAssetUrl', `解析卡片媒体资源失败: ${cardPath}/${relPath}`, e); throw e }
    },
    async importCardAsset(cardPath: string) {
      try { return await backend.importCardAsset(cardPath) } catch (e) { logger.catch('Store.importCardAsset', `导入卡片媒体资源失败: ${cardPath}`, e); throw e }
    },
    async importImageAsset(cardPath: string) {
      try { return await backend.importImageAsset(cardPath) } catch (e) { logger.catch('Store.importImageAsset', `导入图片容器资源失败: ${cardPath}`, e); throw e }
    },
    async clearTrashTopoDocuments(cardPath: string) {
      try { await backend.clearTrashTopoDocuments(cardPath) } catch (e) { logger.catch('Store.clearTrashTopoDocuments', `清空多类型文档回收站失败: ${cardPath}`, e); throw e }
    },
    async moveTopoDocument(cardPath: string, documentId: string, newParentId: string | null, newSortOrder: number) {
      try { return await backend.moveTopoDocument(cardPath, documentId, newParentId, newSortOrder) } catch (e) { logger.catch('Store.moveTopoDocument', `移动多类型文档失败: ${cardPath}/${documentId}`, e); throw e }
    },
    async moveTopoDocumentToCard(cardPath: string, documentId: string, targetCardPath: string) {
      try { return await backend.moveTopoDocumentToCard(cardPath, documentId, targetCardPath) } catch (e) { logger.catch('Store.moveTopoDocumentToCard', `跨节点移动文档失败: ${cardPath}/${documentId} -> ${targetCardPath}`, e); throw e }
    },
    async moveTopoNodesToRoom(sourceRoomPath: string, nodeIds: string[], targetRoomPath: string, options?: DBNodeMoveOptions) {
      try { return await backend.moveTopoNodesToRoom(sourceRoomPath, nodeIds, targetRoomPath, options) } catch (e) { logger.catch('Store.moveTopoNodesToRoom', `跨房间移动节点失败: ${sourceRoomPath} -> ${targetRoomPath}`, e); throw e }
    },
    async listRoomNodeTargets() {
      try { return await backend.listRoomNodeTargets() } catch (e) { logger.catch('Store.listRoomNodeTargets', '列出全库移动目标节点失败', e); throw e }
    },
    async repairTopoDocuments(cardPath: string) {
      try { return await backend.repairTopoDocuments(cardPath) } catch (e) { logger.catch('Store.repairTopoDocuments', `修复多类型文档失败: ${cardPath}`, e); throw e }
    },
    async exportTopoDocument(cardPath: string, documentId: string) {
      try { return await backend.exportTopoDocument(cardPath, documentId) } catch (e) { logger.catch('Store.exportTopoDocument', `导出多类型文档失败: ${cardPath}/${documentId}`, e); throw e }
    },
    async openTopoDocumentFolder(cardPath: string, documentId: string) {
      try { return await backend.openTopoDocumentFolder(cardPath, documentId) } catch (e) { logger.catch('Store.openTopoDocumentFolder', `打开多类型文档目录失败: ${cardPath}/${documentId}`, e); throw e }
    },
    async listAttachments(cardPath: string) {
      try { return await backend.listAttachments(cardPath) } catch (e) { logger.catch('Store.listAttachments', `获取附件列表失败: ${cardPath}`, e); throw e }
    },
    async importAttachment(cardPath: string, sourceFilePath: string, targetFileName?: string) {
      try { return await backend.importAttachment(cardPath, sourceFilePath, targetFileName) } catch (e) { logger.catch('Store.importAttachment', `导入附件失败: ${cardPath}`, e); throw e }
    },
    async deleteAttachment(cardPath: string, attachmentName: string) {
      try { await backend.deleteAttachment(cardPath, attachmentName) } catch (e) { logger.catch('Store.deleteAttachment', `删除附件失败: ${cardPath}/${attachmentName}`, e); throw e }
    },
    async listTrashAttachments(cardPath: string) {
      try { return await backend.listTrashAttachments(cardPath) } catch (e) { logger.catch('Store.listTrashAttachments', `列出附件回收站失败: ${cardPath}`, e); throw e }
    },
    async restoreTrashAttachment(cardPath: string, trashName: string) {
      try { return await backend.restoreTrashAttachment(cardPath, trashName) } catch (e) { logger.catch('Store.restoreTrashAttachment', `恢复附件失败: ${cardPath}/${trashName}`, e); throw e }
    },
    async clearTrashAttachments(cardPath: string) {
      try { await backend.clearTrashAttachments(cardPath) } catch (e) { logger.catch('Store.clearTrashAttachments', `清空附件回收站失败: ${cardPath}`, e); throw e }
    },
    async showAttachmentInFolder(cardPath: string, attachmentRef: string) {
      try { return await backend.showAttachmentInFolder(cardPath, attachmentRef) } catch (e) { logger.catch('Store.showAttachmentInFolder', `在文件夹中显示附件失败: ${cardPath}/${attachmentRef}`, e); throw e }
    },
    async openAttachment(cardPath: string, attachmentRef: string) {
      try { return await backend.openAttachment(cardPath, attachmentRef) } catch (e) { logger.catch('Store.openAttachment', `打开附件失败: ${cardPath}/${attachmentRef}`, e); throw e }
    },
    async getAttachmentAbsoluteUrl(cardPath: string, attachmentRef: string, canonical?: boolean) {
      try { return await backend.getAttachmentAbsoluteUrl(cardPath, attachmentRef, canonical) } catch (e) { logger.catch('Store.getAttachmentAbsoluteUrl', `获取附件URL失败: ${cardPath}/${attachmentRef}`, e); return null }
    },
    async writeAttachmentBase64(cardPath: string, fileName: string, mimeType: string, base64: string) {
      try { return await backend.writeAttachmentBase64(cardPath, fileName, mimeType, base64) } catch (e) { logger.catch('Store.writeAttachmentBase64', `写入附件失败: ${cardPath}/${fileName}`, e); throw e }
    },
    async downloadAttachment(cardPath: string, url: string, targetFileName?: string) {
      try { return await backend.downloadAttachment(cardPath, url, targetFileName) } catch (e) { logger.catch('Store.downloadAttachment', `下载附件失败: ${cardPath}`, e); throw e }
    },
    async readAttachmentDataUrl(cardPath: string, attachmentRef: string) {
      try { return await backend.readAttachmentDataUrl(cardPath, attachmentRef) } catch (e) { logger.catch('Store.readAttachmentDataUrl', `读取附件失败: ${cardPath}/${attachmentRef}`, e); throw e }
    },
    writeLayout: async (kbPath: string, meta: GraphMeta) => {
      try { await backend.writeLayout(kbPath, normalizeGraphMeta(meta)) } catch (e) { logger.catch('Store.writeLayout', `写入布局失败: ${kbPath}`, e); throw e }
    },
    readLayout: async (kbPath: string): Promise<GraphMeta> => {
      try { return normalizeGraphMeta(await backend.readLayout(kbPath)) } catch (e) { logger.catch('Store.readLayout', `读取布局失败: ${kbPath}`, e); throw e }
    },
    readRoomNodeSummaries: async (roomPaths: string[]) => {
      try { return await backend.readRoomNodeSummaries(roomPaths) } catch (e) { logger.catch('Store.readRoomNodeSummaries', '批量读取房间节点摘要失败', e); throw e }
    },
    async backupRoomGraph(roomPath: string): Promise<string> {
      try { return await backend.backupRoomGraph(roomPath) } catch (e) { logger.catch('Store.backupRoomGraph', `画布原点迁移备份失败: ${roomPath}`, e); throw e }
    },
    async saveLayout(kbPath: string, meta: GraphMeta) {
      try { await backend.writeLayout(kbPath, normalizeGraphMeta(meta)) } catch (e) { logger.catch('Store.saveLayout', `保存布局失败: ${kbPath}`, e); throw e }
    },
    saveGraphDebounced(kbPath: string, buildMetaFn: () => GraphMeta, onSaved?: () => void): Promise<void> {
      if (!kbPath) return Promise.resolve()
      return layoutSaveCoordinator.schedule(kbPath, buildMetaFn, onSaved)
    },
    /**
     * 仅视口 debounced 落盘：缩放结束等只改 zoom/pan 的保存走轻量载荷；
     * 后端不支持轻量写（测试桩 / 旧后端）时退回全量保存，保证视口不丢。
     */
    saveGraphViewportDebounced(
      kbPath: string,
      buildViewport: () => RoomViewportPatch,
      buildMetaFallback: () => GraphMeta,
      onSaved?: () => void,
    ): Promise<void> {
      if (!kbPath) return Promise.resolve()
      if (typeof backend.writeRoomViewport !== 'function') {
        return layoutSaveCoordinator.schedule(kbPath, buildMetaFallback, onSaved)
      }
      return viewportSaveCoordinator.schedule(kbPath, buildViewport, onSaved)
    },
    async flushGraphSave(kbPath: string, buildMetaFn: () => GraphMeta, onSaved?: () => void): Promise<void> {
      if (!kbPath) return
      await layoutSaveCoordinator.flush(kbPath, buildMetaFn, onSaved)
      // 全量写盘已携带最新视口；把可能仍在排队的轻量视口写一并冲刷掉，
      // 关闭窗口 / 切房间后不残留定时器，也保证视口不落后于全量快照。
      if (viewportSaveCoordinator.hasPending(kbPath)) {
        await viewportSaveCoordinator.flushExisting(kbPath)
      }
    },
    hasPendingGraphSave(kbPath: string): boolean {
      if (!kbPath) return false
      return layoutSaveCoordinator.hasPending(kbPath) || viewportSaveCoordinator.hasPending(kbPath)
    },
    async countChildren(cardPath: string) {
      try {
        return (await backend.listCards(cardPath)).length
      } catch (e) { logger.catch('Store.countChildren', `统计子节点失败: ${cardPath}`, e); throw e }
    },
    async listAllTrashItems() {
      try {
        return await backend.listAllTrashItems()
      } catch (e) { logger.catch('Store.listAllTrashItems', '获取全局回收站失败', e); throw e }
    },
    async restoreGlobalTrashItem(category: string, trashName: string) {
      try {
        return await backend.restoreGlobalTrashItem(category, trashName)
      } catch (e) { logger.catch('Store.restoreGlobalTrashItem', `恢复全局回收站项目失败: ${trashName}`, e); throw e }
    },
    async clearAllTrashItems() {
      try {
        await backend.clearAllTrashItems()
      } catch (e) { logger.catch('Store.clearAllTrashItems', '清空全局回收站失败', e); throw e }
    },
    async readConfig(): Promise<VaultConfig> {
      const now = Date.now()
      if (cachedConfigTimestamp && now - cachedConfigTimestamp < CONFIG_CACHE_TTL) return cachedConfig
      try {
        cachedConfig = normalizeConfig(await backend.readConfig())
        cachedConfigTimestamp = now
        return cachedConfig
      } catch {
        cachedConfig = normalizeConfig({})
        cachedConfigTimestamp = now
        return cachedConfig
      }
    },
    async writeConfig(config: VaultConfig) {
      try {
        const nextConfig = { ...cachedConfig, ...config }
        if (config.defaultEdgeStyle) {
          nextConfig.defaultEdgeStyle = { ...cachedConfig.defaultEdgeStyle, ...config.defaultEdgeStyle }
        }
        if (config.defaultNodeStyle) {
          nextConfig.defaultNodeStyle = { ...cachedConfig.defaultNodeStyle, ...config.defaultNodeStyle }
        }
        if (config.defaultNodeSize) {
          nextConfig.defaultNodeSize = { ...cachedConfig.defaultNodeSize, ...config.defaultNodeSize }
        }
        if (config.defaultEditorStyle) {
          nextConfig.defaultEditorStyle = { ...cachedConfig.defaultEditorStyle, ...config.defaultEditorStyle }
        }
        // 模板库是数组对象，必须显式透传：上层 read-modify-write 传的是完整库，
        // 不能被任何对象浅合并规则吞掉，再交给 normalizeConfig 去重 / 归一化。
        if (config.nodeStyleTemplates !== undefined) {
          nextConfig.nodeStyleTemplates = config.nodeStyleTemplates
        }
        // 编组样式预设是单例对象，必须显式透传（normalizeConfig 白名单铁律）。
        if (config.groupStyleTemplate !== undefined) {
          nextConfig.groupStyleTemplate = config.groupStyleTemplate
        }
        if (config.kbCovers !== undefined) {
          nextConfig.kbCovers = config.kbCovers
        }
        if (config.kbCoverOffsets !== undefined) {
          nextConfig.kbCoverOffsets = config.kbCoverOffsets
        }
        // 关系定义是数组，不能被上面的对象浅合并规则吞掉；显式透传后再交给
        // normalizeConfig 做去除非法项 / 补齐内置项的归一化。
        if (config.edgeRelations !== undefined) {
          nextConfig.edgeRelations = config.edgeRelations
        }
        if (config.showEdgeRelationLabels !== undefined) {
          nextConfig.showEdgeRelationLabels = config.showEdgeRelationLabels
        }
        // 房间图型是对象映射，必须显式透传：normalizeConfig 会丢弃所有未列出的字段，
        // 漏列就会让 UI 切换生效但 _config.json 永远读不回来（写完即丢）。
        if (config.roomProfiles !== undefined) {
          nextConfig.roomProfiles = config.roomProfiles
        }
        // 房间缩放模式也是对象映射：与 roomProfiles 同一条白名单铁律，必须显式透传。
        if (config.roomZoomModes !== undefined) {
          nextConfig.roomZoomModes = config.roomZoomModes
        }
        // 房间行列标头开关（显示 / 隐藏）也是对象映射，同一条白名单铁律。
        if (config.roomCanvasRulers !== undefined) {
          nextConfig.roomCanvasRulers = config.roomCanvasRulers
        }
        // 房间级新建节点占格同样是对象映射，必须显式透传（否则设置写盘即丢）。
        if (config.roomNewNodeSizes !== undefined) {
          nextConfig.roomNewNodeSizes = config.roomNewNodeSizes
        }
        // 粘贴导入全局默认占格：normalizeConfig 会丢弃未列出的字段，必须显式透传，
        // 否则预览面板里保存的设置写进 _config.json 后读回来凭空消失。
        if (config.pasteImportNodeSize !== undefined) {
          nextConfig.pasteImportNodeSize = config.pasteImportNodeSize
        }
        const next = normalizeConfig(nextConfig)
        cachedConfig = next
        await backend.writeConfig(next)
      } catch (e) { logger.catch('Store.writeConfig', '保存工作目录配置失败', e); throw e }
    },
  }
  return store
}

export type Store = ReturnType<typeof createStore>
