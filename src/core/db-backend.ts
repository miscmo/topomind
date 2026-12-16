/**
 * SQLite 存储能力后端（Electron 端）ES Module 版本
 * 通过 window.electronAPI (IPC) 调用主进程 SQLite 能力
 */
import { logger } from './logger'
import type { ElectronAPI } from '../types/electron-api'
import type { EdgeRelation, EdgeWeight, GraphNodeKind, ContainerRef } from '../types'
import type { TopoDocumentCreateInput, TopoDocumentExportPayload, TopoDocumentImportInput, TopoDocumentManifestItem, TopoDocumentMetaPatch, TopoDocumentRepairResult, ImportedDocumentView, LocalMarkdownFileSelection, ReadLocalMarkdownFilesInput, MoveTopoDocumentToCardResult, MoveTopoNodesToRoomResult } from './storage/service'
import type { TopoDocumentType } from './topoDocumentTypes'
import type { LinkedDocumentRef, DocumentResolution, DocumentBacklink, DocumentRelations } from '../domain/graph/linkedDocuments'

const getApi = (): ElectronAPI | null => {
  const w = window as Window
  return (w.electronAPI ?? null) as ElectronAPI | null
}

const _call = (channel: string, ...args: unknown[]) => {
  const api = getApi()
  if (!api) {
    logger.catch('DB', `IPC API 未就绪，无法调用 ${channel}`, undefined)
    return Promise.reject(new Error(`IPC API 未就绪: ${channel}`))
  }
  if (typeof api.invoke !== 'function') {
    logger.catch('DB', `IPC API.invoke 不可用，无法调用 ${channel}`, undefined)
    return Promise.reject(new Error(`IPC API.invoke 不可用: ${channel}`))
  }
  return api.invoke(channel, ...args)
}

// ===== 接口定义 =====

/** listKBs 返回的知识库信息 */
export interface DBKBInfo {
  name: string
}

/** readCardChildren 返回 _graph.json.children 的原始映射表 */
export type DBCardChildren = Record<string, unknown>

export interface DBRoomNodeSummary {
  position?: { x: number; y: number }
  childCount: number
  hasDetail: boolean
}

export interface DBGraphMeta {
  children?: Record<string, DBKBInfo & {
    /** P1 schema 预留：知识节点 / 画布形状节点 / 容器节点 */
    kind?: GraphNodeKind
    /** 容器载荷指针；读写两侧共用 normalizeContainerRef 归一化 */
    container?: ContainerRef
    x?: number
    y?: number
    width?: number
    height?: number
    widthMode?: 'auto' | 'manual'
    heightMode?: 'auto' | 'manual'
    style?: unknown
    /** 关联到别处已有文档，写盘时由 convertGraphToDB 的 map 本体带入 */
    linkedDocuments?: LinkedDocumentRef[]
    /** 落盘同级顺序字段，写盘时由 convertGraphToDB 的 map 本体带入 */
    treeOrder?: number
  }> | undefined
  edges?: Array<{
    id: string
    source: string
    target: string
    relation: EdgeRelation
    /** 本条连线的自定义关系名（双击连线编辑） */
    relationLabel?: string
    weight: EdgeWeight
    highlighted?: boolean
    faded?: boolean
  }>
  zoom?: number | null
  pan?: { x: number; y: number } | null
  /** 房间级格子尺寸（画布像素），写在 _graph.json 顶层 */
  grid?: { width: number; height: number } | null
  canvasBounds?: object | null
}

export interface DBResult {
  valid: boolean
  nodePath: string | null
  path?: string
  error?: string
}

export interface DBTrashItem {
  trashName: string
  originalName: string
  originalPath: string
  deletedAt: number
  size: number
  isDirectory: boolean
  category?: string
  meta?: Record<string, unknown>
  businessName?: string
  isImage?: boolean
  previewUrl?: string | null
}

export interface DBTrashTopoDocumentItem extends DBTrashItem {
  documentId: string
  title: string
  type: TopoDocumentType
}

/** 全库文档候选项（选择关联文档 / 插入文档引用时用）。 */
/** 全库可作为「移动目标房间」的节点（一次扫描，渲染层本地搜索过滤）。 */
export interface DBRoomNodeTarget {
  /** 目标房间路径（相对 kbs），可直接作为 moveTopoNodesToRoom 的 targetRoomPath */
  path: string
  /** 显示名 */
  name: string
  /** 父链显示名，' / ' 分隔 */
  breadcrumb: string
  /** 是否为知识库根房间 */
  isRoot: boolean
}

/** 跨房间移动的可选参数：撤销时按目标 basename 精确恢复原坐标。 */
export interface DBNodeMoveOptions {
  positionsByNode?: Record<string, { x: number; y: number } | null>
  /**
   * 要随节点一起迁到目标房间的组 id（整组移动）。
   * 组定义存在 rooms.groups_json、节点归属存在 nodes.group_id，两份真源必须同步迁移。
   */
  groupIds?: string[]
  /**
   * 组定义快照（id → 定义）：撤销时用移动前冻结的定义在原房间重建，
   * 保留移动前的 parentGroupId / 边框样式 / header 显隐。缺省以源房间当前定义为准。
   */
  groupSnapshots?: Record<string, unknown>
}

export interface DBDocumentCandidate {
  docId: string
  title: string
  type: string
  cardPath: string
  nodeName: string
  /** 所属知识库 / 房间 / 节点路径（主进程 formatDocumentSource 唯一格式规则）。 */
  breadcrumb: string
  /** 节点内文档树路径（祖先文档标题链，根 → 直接父级；顶层文档为空串）。 */
  documentPathLabel: string
}

/**
 * 统一资源树节点（节点树 + 节点内文档树合成一棵树）。
 * key 由主进程唯一编解码，对渲染层不透明；UI 只按 kind / hasChildren 递归，
 * 以后新增分组或其它资源类型都不需要改组件。
 */
export interface UnifiedTreeNode {
  key: string
  kind: 'card' | 'document' | 'group'
  label: string
  /** card：节点路径；document：所属节点面包屑；group：分组说明。 */
  subtitle: string
  /** 是否有可展开的直接子层（card 为乐观值，展开空层后由 hook 回填）。 */
  hasChildren: boolean
  /** 本层已知的直接子节点数，不递归统计。 */
  childCount: number
  /** 只有 document 能被勾选 / 插入。 */
  selectable: boolean
  /** 物理存在但未被父房间 graph meta 登记的离散节点。 */
  orphan?: boolean
  /**
   * 这一行是通过哪种层级关系挂到父行的：
   * room=房间包含 / subordinate=从属连线 / path=自身无文档，仅作通往后代的路径。
   */
  origin?: 'room' | 'subordinate' | 'path'
  /** 该节点自身是否挂有文档（false 且仍出现，说明只是必经路径容器）。 */
  hasDocuments?: boolean
  cardPath?: string
  group?: string
  candidate?: DBDocumentCandidate
}

/** 一次按层查询的结果：只含 parentKey 的直接子节点。 */
export interface UnifiedTreeLevel {
  parentKey: string
  nodes: UnifiedTreeNode[]
}

/** 引用关系条目：形状与 domain 层一致，避免在渲染层再造一份 DTO。 */
export type DBDocumentBacklink = DocumentBacklink
export type DBDocumentRelations = DocumentRelations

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
  /** 画布原点迁移前的文件级备份，返回备份目录绝对路径。 */
  backupRoomGraph: (rootDir: string, roomPath: string) => Promise<string>
  listTopoDocuments: (rootDir: string, cardPath: string) => Promise<TopoDocumentManifestItem[]>
  createTopoDocument: (rootDir: string, cardPath: string, input: TopoDocumentCreateInput) => Promise<TopoDocumentManifestItem>
  importLocalDocuments: (rootDir: string, cardPath: string, input: TopoDocumentImportInput) => Promise<TopoDocumentManifestItem[]>
  readImportedDocument: (rootDir: string, cardPath: string, documentId: string) => Promise<ImportedDocumentView>
  readLocalMarkdownFiles: (rootDir: string, cardPath: string, input: ReadLocalMarkdownFilesInput) => Promise<LocalMarkdownFileSelection>
  readTopoDocument: (rootDir: string, cardPath: string, documentId: string) => Promise<unknown>
  writeTopoDocument: (rootDir: string, cardPath: string, documentId: string, content: unknown) => Promise<void>
  renameTopoDocument: (rootDir: string, cardPath: string, documentId: string, title: string) => Promise<TopoDocumentManifestItem>
  updateTopoDocumentMeta: (rootDir: string, cardPath: string, documentId: string, patch: TopoDocumentMetaPatch) => Promise<TopoDocumentManifestItem>
  deleteTopoDocument: (rootDir: string, cardPath: string, documentId: string) => Promise<void>
  listTrashTopoDocuments: (rootDir: string, cardPath: string) => Promise<DBTrashTopoDocumentItem[]>
  restoreTrashTopoDocument: (rootDir: string, cardPath: string, trashName: string) => Promise<TopoDocumentManifestItem>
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
  updateNodeLinkedDocuments: (rootDir: string, nodePath: string, links: LinkedDocumentRef[]) => Promise<LinkedDocumentRef[]>
  listDocumentBacklinks: (rootDir: string, docId: string) => Promise<DBDocumentBacklink[]>
  listDocumentRelations: (rootDir: string, docId: string, force?: boolean) => Promise<DBDocumentRelations>
  listAttachments: (rootDir: string, cardPath: string) => Promise<Array<{ name: string, path: string, isImage: boolean, size: number, mtime: number }>>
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
  readAppConfig: (rootDir: string) => Promise<unknown>
  writeAppConfig: (rootDir: string, content: unknown) => Promise<unknown>
  /** 按字段合并写入，保留主进程独占的 storage / windowState 段。 */
  patchAppConfig: (rootDir: string, patch: unknown) => Promise<unknown>
  readLearningStatsData: (rootDir: string, dateStr?: string) => Promise<unknown>
  readAllLearningStatsData: (rootDir: string) => Promise<Record<string, unknown>>
  readLearningStatsSummary: (rootDir: string, days: number) => Promise<Record<string, number>>
  writeLearningStatsData: (rootDir: string, dateStr: string | undefined | null, content: unknown) => Promise<void>
  isValidWorkDir: (dirPath: string) => Promise<DBResult>
  selectDirectory: () => Promise<DBResult>
  createWorkDir: (dirPath: string) => Promise<DBResult>
  listAllTrashItems: (rootDir: string) => Promise<DBTrashItem[]>
  restoreGlobalTrashItem: (rootDir: string, category: string, trashName: string) => Promise<unknown>
  clearAllTrashItems: (rootDir: string) => Promise<void>
}

// ===== DB 实现 =====

const DBImpl: DB = {
  listKBs: (rootDir) => _call('db:listKBs', rootDir) as Promise<DBKBInfo[]>,
  listTrashKBs: (rootDir) => _call('db:listTrashKBs', rootDir) as Promise<DBTrashItem[]>,
  restoreTrashKB: (rootDir, trashName) => _call('db:restoreTrashKB', rootDir, trashName) as Promise<string>,
  clearTrashKBs: (rootDir) => _call('db:clearTrashKBs', rootDir) as Promise<void>,
  readCardChildren: (rootDir, cardPath) => _call('db:readCardChildren', rootDir, cardPath) as Promise<DBCardChildren>,
  createKbsDir: (rootDir, kbName) => _call('db:createKbsDir', rootDir, kbName) as Promise<void>,
  deleteKbsDir: (rootDir, dirPath, options) => _call('db:deleteKbsDir', rootDir, dirPath, options),
  renameKB: (rootDir, kbPath, newName) => _call('db:renameKB', rootDir, kbPath, newName) as Promise<string>,
  readGraphMeta: (rootDir, roomPath) => _call('db:readGraphMeta', rootDir, roomPath) as Promise<DBGraphMeta>,
  readRoomNodeSummaries: (rootDir, roomPaths) =>
    _call('db:readRoomNodeSummaries', rootDir, roomPaths) as Promise<Record<string, DBRoomNodeSummary>>,
  writeGraphMeta: (rootDir, roomPath, meta) => _call('db:writeGraphMeta', rootDir, roomPath, meta),
  backupRoomGraph: (rootDir, roomPath) => _call('db:backupRoomGraph', rootDir, roomPath) as Promise<string>,

  listTopoDocuments: (rootDir, cardPath) =>
    _call('db:listTopoDocuments', rootDir, cardPath) as Promise<TopoDocumentManifestItem[]>,
  createTopoDocument: (rootDir, cardPath, input) =>
    _call('db:createTopoDocument', rootDir, cardPath, input) as Promise<TopoDocumentManifestItem>,
  importLocalDocuments: (rootDir, cardPath, input) =>
    _call('db:importLocalDocuments', rootDir, cardPath, input) as Promise<TopoDocumentManifestItem[]>,
  readImportedDocument: (rootDir, cardPath, documentId) =>
    _call('db:readImportedDocument', rootDir, cardPath, documentId) as Promise<ImportedDocumentView>,
  readLocalMarkdownFiles: (rootDir, cardPath, input) =>
    _call('db:readLocalMarkdownFiles', rootDir, cardPath, input) as Promise<LocalMarkdownFileSelection>,
  readTopoDocument: (rootDir, cardPath, documentId) =>
    _call('db:readTopoDocument', rootDir, cardPath, documentId),
  writeTopoDocument: (rootDir, cardPath, documentId, content) =>
    _call('db:writeTopoDocument', rootDir, cardPath, documentId, content) as Promise<void>,
  renameTopoDocument: (rootDir, cardPath, documentId, title) =>
    _call('db:renameTopoDocument', rootDir, cardPath, documentId, title) as Promise<TopoDocumentManifestItem>,
  updateTopoDocumentMeta: (rootDir, cardPath, documentId, patch) =>
    _call('db:updateTopoDocumentMeta', rootDir, cardPath, documentId, patch) as Promise<TopoDocumentManifestItem>,
  deleteTopoDocument: (rootDir, cardPath, documentId) =>
    _call('db:deleteTopoDocument', rootDir, cardPath, documentId) as Promise<void>,
  listTrashTopoDocuments: (rootDir, cardPath) =>
    _call('db:listTrashTopoDocuments', rootDir, cardPath) as Promise<DBTrashTopoDocumentItem[]>,
  restoreTrashTopoDocument: (rootDir, cardPath, trashName) =>
    _call('db:restoreTrashTopoDocument', rootDir, cardPath, trashName) as Promise<TopoDocumentManifestItem>,
  resolveCardAssetUrl: (rootDir, cardPath, relPath) =>
    _call('db:resolveCardAssetUrl', rootDir, cardPath, relPath) as Promise<string | null>,
  importCardAsset: (rootDir, cardPath) =>
    _call('db:importCardAsset', rootDir, cardPath) as Promise<{ src: string } | null>,
  importImageAsset: (rootDir, cardPath) =>
    _call('db:importImageAsset', rootDir, cardPath) as Promise<{ src: string } | null>,
  clearTrashTopoDocuments: (rootDir, cardPath) =>
    _call('db:clearTrashTopoDocuments', rootDir, cardPath) as Promise<void>,
  moveTopoDocument: (rootDir, cardPath, documentId, newParentId, newSortOrder) =>
    _call('db:moveTopoDocument', rootDir, cardPath, documentId, newParentId, newSortOrder) as Promise<TopoDocumentManifestItem>,
  moveTopoDocumentToCard: (rootDir, sourceCardPath, documentId, targetCardPath) =>
    _call('db:moveTopoDocumentToCard', rootDir, sourceCardPath, documentId, targetCardPath) as Promise<MoveTopoDocumentToCardResult>,
  moveTopoNodesToRoom: (rootDir, sourceRoomPath, nodeIds, targetRoomPath, options) =>
    _call('db:moveTopoNodesToRoom', rootDir, sourceRoomPath, nodeIds, targetRoomPath, options ?? {}) as Promise<MoveTopoNodesToRoomResult>,
  listRoomNodeTargets: (rootDir) =>
    _call('db:listRoomNodeTargets', rootDir) as Promise<DBRoomNodeTarget[]>,
  listDocumentCandidates: (rootDir) =>
    _call('db:listDocumentCandidates', rootDir) as Promise<DBDocumentCandidate[]>,
  listUnifiedTreeLevel: (rootDir, parentKey) =>
    _call('db:listUnifiedTreeLevel', rootDir, parentKey) as Promise<UnifiedTreeLevel>,
  searchUnifiedDocuments: (rootDir, query, options) =>
    _call('db:searchUnifiedDocuments', rootDir, query, options ?? {}) as Promise<DBDocumentCandidate[]>,
  resolveUnifiedDocumentPath: (rootDir, docId) =>
    _call('db:resolveUnifiedDocumentPath', rootDir, docId) as Promise<string[]>,
  resolveDocumentById: (rootDir, docId, cardRef) =>
    _call('db:resolveDocumentById', rootDir, docId, cardRef ?? '') as Promise<DocumentResolution>,
  updateNodeLinkedDocuments: (rootDir, nodePath, links) =>
    _call('db:updateNodeLinkedDocuments', rootDir, nodePath, links) as Promise<LinkedDocumentRef[]>,
  listDocumentBacklinks: (rootDir, docId) =>
    _call('db:listDocumentBacklinks', rootDir, docId) as Promise<DBDocumentBacklink[]>,
  listDocumentRelations: (rootDir, docId, force) =>
    _call('db:listDocumentRelations', rootDir, docId, Boolean(force)) as Promise<DBDocumentRelations>,
  repairTopoDocuments: (rootDir, cardPath) =>
    _call('db:repairTopoDocuments', rootDir, cardPath) as Promise<TopoDocumentRepairResult>,
  exportTopoDocument: (rootDir, cardPath, documentId) =>
    _call('db:exportTopoDocument', rootDir, cardPath, documentId) as Promise<TopoDocumentExportPayload>,
  openTopoDocumentFolder: (rootDir, cardPath, documentId) =>
    _call('db:openTopoDocumentFolder', rootDir, cardPath, documentId) as Promise<boolean>,
  listAttachments: (rootDir, cardPath) =>
    _call('db:listAttachments', rootDir, cardPath) as Promise<Array<{ name: string, path: string, isImage: boolean, size: number, mtime: number }>>,
  importAttachment: (rootDir, cardPath, sourceFilePath, targetFileName) =>
    _call('db:importAttachment', rootDir, cardPath, sourceFilePath, targetFileName) as Promise<string>,
  deleteAttachment: (rootDir, cardPath, attachmentName) =>
    _call('db:deleteAttachment', rootDir, cardPath, attachmentName) as Promise<void>,
  listTrashAttachments: (rootDir, cardPath) =>
    _call('db:listTrashAttachments', rootDir, cardPath) as Promise<DBTrashItem[]>,
  restoreTrashAttachment: (rootDir, cardPath, trashName) =>
    _call('db:restoreTrashAttachment', rootDir, cardPath, trashName) as Promise<string>,
  clearTrashAttachments: (rootDir, cardPath) =>
    _call('db:clearTrashAttachments', rootDir, cardPath) as Promise<void>,
  openAttachment: (rootDir, cardPath, attachmentRef) =>
    _call('db:openAttachment', rootDir, cardPath, attachmentRef) as Promise<boolean>,
  showAttachmentInFolder: (rootDir, cardPath, attachmentRef) =>
    _call('db:showAttachmentInFolder', rootDir, cardPath, attachmentRef) as Promise<boolean>,
  getAttachmentAbsoluteUrl: (rootDir, cardPath, attachmentRef, canonical) =>
    _call('db:getAttachmentAbsoluteUrl', rootDir, cardPath, attachmentRef, Boolean(canonical)) as Promise<string | null>,
  writeAttachmentBase64: (rootDir, cardPath, fileName, mimeType, base64) =>
    _call('db:writeAttachmentBase64', rootDir, cardPath, fileName, mimeType, base64) as Promise<string>,
  downloadAttachment: (rootDir, cardPath, url, targetFileName) =>
    _call('db:downloadAttachment', rootDir, cardPath, url, targetFileName) as Promise<string>,
  readAttachmentDataUrl: (rootDir, cardPath, attachmentRef) =>
    _call('db:readAttachmentDataUrl', rootDir, cardPath, attachmentRef) as Promise<string>,
  readAppConfig: (rootDir) => _call('db:readAppConfig', rootDir),
  writeAppConfig: (rootDir, content) => _call('db:writeAppConfig', rootDir, content),
  patchAppConfig: (rootDir, patch) => _call('db:patchAppConfig', rootDir, patch),
  readLearningStatsData: (rootDir, dateStr) => _call('db:readLearningStatsData', rootDir, dateStr),
  readAllLearningStatsData: (rootDir) => _call('db:readAllLearningStatsData', rootDir) as Promise<Record<string, unknown>>,
  readLearningStatsSummary: (rootDir, days) => _call('db:readLearningStatsSummary', rootDir, days) as Promise<Record<string, number>>,
  writeLearningStatsData: (rootDir, dateStr, content) => _call('db:writeLearningStatsData', rootDir, dateStr, content) as Promise<void>,

  isValidWorkDir: (dirPath) => _call('db:isValidWorkDir', dirPath) as Promise<DBResult>,
  selectDirectory: () => _call('db:selectDirectory') as Promise<DBResult>,
  createWorkDir: (dirPath) => _call('db:createWorkDir', dirPath) as Promise<DBResult>,
  listAllTrashItems: (rootDir) => _call('db:listAllTrashItems', rootDir) as Promise<DBTrashItem[]>,
  restoreGlobalTrashItem: (rootDir, category, trashName) => _call('db:restoreGlobalTrashItem', rootDir, category, trashName),
  clearAllTrashItems: (rootDir) => _call('db:clearAllTrashItems', rootDir) as Promise<void>,
}

export { DBImpl as DB }
