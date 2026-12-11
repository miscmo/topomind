import type { GraphMeta } from '../../domain/graph/model'
import type { CardInfo } from '../../domain/graph/model'
import type { EdgeRelationDefinition } from '../../domain/graph/edgeRelations'
import type { GraphProfileId } from '../../domain/graph/graphProfiles'
import type { ZoomMode } from '../../domain/graph/zoomModes'
import type { CanvasPanMode } from '../../domain/graph/canvasPan'
import type { KBListItem } from '../../types'
import type { DefaultEdgeStyle, DefaultEditorStyle } from '../../domain/style/styleTypes'
import type { NodeStyleTemplateLibrary } from '../../domain/style/nodeStyleTemplate'
import type { FSBTrashItem, FSBTrashTopoDocumentItem, FSBDocumentCandidate, UnifiedTreeLevel, FSBRoomNodeTarget, FSBNodeMoveOptions } from '../fs-backend'
import type { LinkedDocumentRef, DocumentResolution, DocumentBacklink, DocumentRelations } from '../../domain/graph/linkedDocuments'
import type { TopoDocumentType, TopoImportableDocumentType } from '../topoDocumentTypes'

export interface VaultConfig {
  edgeDefaultsVersion?: number
  /** 与运行时共享同一份定义：新增连线样式字段时无需再同步这里，避免字段白名单漂移 */
  defaultEdgeStyle?: Partial<DefaultEdgeStyle>
  defaultNodeStyle?: {
    headerFontSize?: number
    bodyFontSize?: number
    headerColor?: string
    headerBackgroundColor?: string
    headerFontWeight?: 'normal' | 'bold'
    headerFontStyle?: 'normal' | 'italic'
    /** 标题文字水平对齐；仅横向标题栏生效，竖向恒居中 */
    headerTextAlign?: 'left' | 'center' | 'right'
    borderColor?: string
    borderWidth?: number
    borderRadius?: number
  }
  defaultNodeSize?: { width?: number; height?: number }
  /** 全局节点样式模板库（跨房间 / 知识库共用）；节点只存 templateId 引用 */
  nodeStyleTemplates?: NodeStyleTemplateLibrary
  /** 与运行时共享同一份定义：新增编辑器样式字段（如内容宽度比例）时无需再同步这里 */
  defaultEditorStyle?: Partial<DefaultEditorStyle>
  /** 连线关系定义（内置 4 种 + 用户自定义），全局工作区共用 */
  edgeRelations?: EdgeRelationDefinition[]
  /** 是否在连线上显示关系名小标签 */
  showEdgeRelationLabels?: boolean
  /** 是否开启节点连线手柄；关闭后节点不显示连线手柄且画布禁止拉线，缺省 true */
  nodeConnectHandlesEnabled?: boolean
  /** 房间级图型分类（roomPath → 图型 id），缺省/旧档一律为 auto */
  roomProfiles?: Record<string, GraphProfileId>
  /** 房间级画布缩放模式（roomPath → far/normal），缺省/旧档一律为远景 */
  roomZoomModes?: Record<string, ZoomMode>
  /** 房间级画布平移模式（roomPath → free/fixed），缺省/旧档一律为自由画布 */
  roomCanvasPanModes?: Record<string, CanvasPanMode>
  /** 房间级行列标头开关（roomPath → boolean），缺省/旧档一律开启；仅固定模式生效 */
  roomCanvasRulers?: Record<string, boolean>
  /** 房间级「新建节点默认占格」（roomKey → {columns, rows}），缺省回落全局 defaultNodeSize */
  roomNewNodeSizes?: Record<string, { columns: number; rows: number }>
  /** 粘贴文本导入时新建节点的全局默认占格；缺省回落 4 列 × 2 行 */
  pasteImportNodeSize?: { columns: number; rows: number }
  kbCovers?: Record<string, string>
  kbCoverOffsets?: Record<string, number>
  kbOrder?: string[]
  [key: string]: unknown
}

export interface TopoDocumentManifestItem {
  id: string
  type: TopoDocumentType
  title: string
  path: string
  parentId: string | null
  originalParentId?: string
  originalDocumentId?: string
  sortOrder: number
  createdAt: number
  updatedAt: number
  version: number
  /** 自定义文档图标（emoji 字符），未设置时按 type 显示默认图标 */
  icon?: string
  /** 自定义文档列表标题颜色（hex，如 #e74c3c），未设置时跟随主题 */
  color?: string
  /** 列表标题字号（px），未设置时跟随主题 12px；由统一「编辑样式」面板写入 */
  fontSize?: number
  /** 列表标题字重 */
  fontWeight?: 'normal' | 'bold'
  /** 列表标题字形 */
  fontStyle?: 'normal' | 'italic'
}

export interface TopoDocumentManifest {
  version: 2
  documents: Record<string, TopoDocumentManifestItem>
}

export interface TopoDocumentCreateInput {
  type: TopoDocumentType
  title: string
  parentId?: string | null
}

/** 文档元数据可更新字段（图标/标题颜色），支持置空（'' 清除自定义值） */
export interface TopoDocumentMetaPatch {
  icon?: string | null
  color?: string | null
  /** 传 null 表示清除自定义值、恢复默认 */
  fontSize?: number | null
  fontWeight?: 'normal' | 'bold' | null
  fontStyle?: 'normal' | 'italic' | null
}

export interface TopoDocumentRepairResult {
  repaired: boolean
  corrupted: boolean
  added: number
  removed: number
  documents: TopoDocumentManifestItem[]
}

export interface TopoDocumentExportPayload {
  fileName: string
  type: TopoDocumentType
  mimeType: string
  content: string
  /** 导入型文档：载荷原始字节（base64），用于 PDF / 非 UTF-8 内容的字节级保真导出。 */
  contentBase64?: string
}

/** 导入本地文档：类型 + 落位父文档（null 表示根部）；源文件由主进程对话框选择。 */
export interface TopoDocumentImportInput {
  type: TopoImportableDocumentType
  parentId?: string | null
}

/**
 * Markdown → 智能文档导入：主进程只读源文件文本，不落盘、不建清单项。
 * 渲染层负责校验、转 BlockNote blocks，再创建 smart 文档并写入。
 */
export interface LocalMarkdownFile {
  fileName: string
  title: string
  text: string
  sizeBytes: number
}

export interface ReadLocalMarkdownFilesInput {
  /** 自动化夹具显式指定源文件路径；不传则弹原生文件选择框。 */
  sourcePaths?: string[]
  parentId?: string | null
}

export interface LocalMarkdownFileSelection {
  /** 取消选择时为空数组。 */
  files: LocalMarkdownFile[]
}

/** 只读阅读器视图数据：主进程校验后返回的 local-file:// URL 与元数据，绝不含正文。 */
export interface ImportedDocumentView {
  documentId: string
  type: TopoImportableDocumentType
  kind: string
  title: string
  sourceName: string
  size: number
  mimeType: string
  importedAt: number
  /** 引用 JSON 损坏或载荷文件缺失时显示占位，不删清单条目 */
  missing: boolean
  url: string
}

/** 跨节点移动文档的返回结果（含子文档与附件统计）。 */
export interface MoveTopoDocumentToCardResult {
  moved: TopoDocumentManifestItem[]
  targetCardPath: string
  movedCount: number
  attachmentCount: number
  /** 源节点中被清理的孤儿附件数量（被移动文档引用、且其他活动文档不再引用） */
  attachmentCleaned: number
}

/** 跨房间移动节点的返回结果。 */
export interface MoveTopoNodesToRoomResult {
  /** 移动后在目标房间中的节点 basename 列表（含自动改名后的新名） */
  moved: string[]
  /** 随节点保留并迁入目标房间的内部连线数量（两端都在被移动集合中） */
  keptEdges: number
  /** 因跨越边界被丢弃的连线数量（一端在被移动集合、一端在源房间其余节点） */
  droppedEdges: number
  targetRoomPath: string
  sourceRoomPath: string
  /** 旧 basename → 新 basename 的改名映射（目标房间同名冲突时产生） */
  renamed: Record<string, string>
  /** 移动前的原始坐标（键为移动后的 basename），撤销时原样写回 */
  positions: Record<string, { x: number; y: number } | null>
}

export interface AttachmentItem {
  name: string
  path: string
  isImage: boolean
  size: number
  mtime: number
}

export interface VaultStorageBackend {
  createVault: (dirPath: string) => Promise<void>
  isValidVault: (dirPath: string) => Promise<{ valid: boolean; error?: string }>
}

export interface KnowledgeBaseStorageBackend {
  listKBs: () => Promise<KBListItem[]>
  listTrashKBs: () => Promise<FSBTrashItem[]>
  restoreTrashKB: (trashName: string) => Promise<string>
  clearTrashKBs: () => Promise<void>
  createKB: (name: string) => Promise<void>
  deleteKB: (kbPath: string) => Promise<void>
  renameKB: (kbPath: string, newName: string) => Promise<void>
  importKB: (sourcePath: string) => Promise<string>
  listAllTrashItems: () => Promise<FSBTrashItem[]>
  restoreGlobalTrashItem: (category: string, trashName: string) => Promise<unknown>
  clearAllTrashItems: () => Promise<void>
}

export interface CardStorageBackend {
  listCards: (parentCardPath: string) => Promise<CardInfo[]>
  deleteCard: (cardPath: string, label?: string) => Promise<void>
  renameCard: (cardPath: string, newName: string) => Promise<void>
}

export interface TopoDocumentStorageBackend {
  listTopoDocuments: (cardPath: string) => Promise<TopoDocumentManifestItem[]>
  createTopoDocument: (cardPath: string, input: TopoDocumentCreateInput) => Promise<TopoDocumentManifestItem>
  /** 本地文件导入（主进程弹框 + 字节复制），返回新建的清单项；取消返回空数组。 */
  importLocalDocuments: (cardPath: string, input: TopoDocumentImportInput) => Promise<TopoDocumentManifestItem[]>
  /** 导入型文档的只读视图（URL + 元数据，不含正文）。 */
  readImportedDocument: (cardPath: string, documentId: string) => Promise<ImportedDocumentView>
  /** Markdown 导入取文件：返回源文本，落盘由渲染层转换后完成。 */
  readLocalMarkdownFiles: (cardPath: string, input: ReadLocalMarkdownFilesInput) => Promise<LocalMarkdownFileSelection>
  readTopoDocument: (cardPath: string, documentId: string) => Promise<unknown>
  writeTopoDocument: (cardPath: string, documentId: string, content: unknown) => Promise<void>
  renameTopoDocument: (cardPath: string, documentId: string, title: string) => Promise<TopoDocumentManifestItem>
  updateTopoDocumentMeta: (cardPath: string, documentId: string, patch: TopoDocumentMetaPatch) => Promise<TopoDocumentManifestItem>
  deleteTopoDocument: (cardPath: string, documentId: string) => Promise<void>
  listTrashTopoDocuments: (cardPath: string) => Promise<FSBTrashTopoDocumentItem[]>
  restoreTrashTopoDocument: (cardPath: string, trashName: string) => Promise<TopoDocumentManifestItem>
  /** CardSpec 媒体资源：返回 file:// URL（不存在/非法返回 null） */
  resolveCardAssetUrl: (cardPath: string, relPath: string) => Promise<string | null>
  /** CardSpec 媒体资源：弹窗选择并导入 _docs/assets/，取消返回 null */
  importCardAsset: (cardPath: string) => Promise<{ src: string } | null>
  /** 图片容器：图片专用选图弹窗，取消返回 null */
  importImageAsset: (cardPath: string) => Promise<{ src: string } | null>
  clearTrashTopoDocuments: (cardPath: string) => Promise<void>
  moveTopoDocument: (cardPath: string, documentId: string, newParentId: string | null, newSortOrder: number) => Promise<TopoDocumentManifestItem>
  moveTopoDocumentToCard: (cardPath: string, documentId: string, targetCardPath: string) => Promise<MoveTopoDocumentToCardResult>
  repairTopoDocuments: (cardPath: string) => Promise<TopoDocumentRepairResult>
  exportTopoDocument: (cardPath: string, documentId: string) => Promise<TopoDocumentExportPayload>
  openTopoDocumentFolder: (cardPath: string, documentId: string) => Promise<boolean>
}

/** 节点关联已有文档：全库候选 / 统一树按需查询 / docId 反查 / 原子写回节点字段。 */
export interface LinkedDocumentStorageBackend {
  listDocumentCandidates: () => Promise<FSBDocumentCandidate[]>
  /** 统一资源树：只取 parentKey 的直接子层，默认不扫描全库。 */
  listUnifiedTreeLevel: (parentKey: string) => Promise<UnifiedTreeLevel>
  /** 全库搜索：空 query 不扫描，有 query 才走派生索引。 */
  searchUnifiedDocuments: (query: string, options?: { limit?: number; force?: boolean }) => Promise<FSBDocumentCandidate[]>
  /** docId → 从根到该文档的 key 链，用于树自动展开。 */
  resolveUnifiedDocumentPath: (docId: string) => Promise<string[]>
  resolveDocumentById: (docId: string, cardRef?: string) => Promise<DocumentResolution>
  updateNodeLinkedDocuments: (nodePath: string, links: LinkedDocumentRef[]) => Promise<LinkedDocumentRef[]>
  /** 文档双链（兼容入口）：只取入链，走关系索引。 */
  listDocumentBacklinks: (docId: string) => Promise<DocumentBacklink[]>
  /** 文档双链：一次给出出入链，两栏共用一次索引校验；force 强制重建索引。 */
  listDocumentRelations: (docId: string, force?: boolean) => Promise<DocumentRelations>
}

export interface AttachmentStorageBackend {
  listAttachments: (cardPath: string) => Promise<AttachmentItem[]>
  importAttachment: (cardPath: string, sourceFilePath: string, targetFileName?: string) => Promise<string>
  deleteAttachment: (cardPath: string, attachmentName: string) => Promise<void>
  listTrashAttachments: (cardPath: string) => Promise<FSBTrashItem[]>
  restoreTrashAttachment: (cardPath: string, trashName: string) => Promise<string>
  clearTrashAttachments: (cardPath: string) => Promise<void>
  openAttachment: (cardPath: string, attachmentRef: string) => Promise<boolean>
  showAttachmentInFolder: (cardPath: string, attachmentRef: string) => Promise<boolean>
  getAttachmentAbsoluteUrl: (cardPath: string, attachmentRef: string, canonical?: boolean) => Promise<string | null>
  writeAttachmentBase64: (cardPath: string, fileName: string, mimeType: string, base64: string) => Promise<string>
  downloadAttachment: (cardPath: string, url: string, targetFileName?: string) => Promise<string>
  readAttachmentDataUrl: (cardPath: string, attachmentRef: string) => Promise<string>
}

export interface RoomNodeSummary {
  position?: { x: number; y: number }
  childCount: number
  hasDetail: boolean
}

export interface GraphLayoutStorageBackend {
  readLayout: (roomPath: string) => Promise<GraphMeta>
  readRoomNodeSummaries: (roomPaths: string[]) => Promise<Record<string, RoomNodeSummary>>
  writeLayout: (roomPath: string, meta: GraphMeta) => Promise<void>
  /** 画布原点迁移前的文件级备份；失败必须抛错，调用方据此中止迁移。 */
  backupRoomGraph: (roomPath: string) => Promise<string>
}

/** 跨房间移动节点（批量），由后端原子操作完成物理 relocate 与连线重分配。 */
export interface NodeMoveStorageBackend {
  moveTopoNodesToRoom: (
    sourceRoomPath: string,
    nodeIds: string[],
    targetRoomPath: string,
    options?: FSBNodeMoveOptions
  ) => Promise<MoveTopoNodesToRoomResult>
  /** 全库可作为移动目标房间的节点清单，供移动对话框本地搜索（空 query 不扫描正文）。 */
  listRoomNodeTargets: () => Promise<FSBRoomNodeTarget[]>
}

export interface ConfigStorageBackend {
  readConfig: () => Promise<unknown>
  /** 只按字段合并写入：_config.json 里还有主进程独占的 storage / windowState 段，禁止整文件覆盖。 */
  writeConfig: (content: unknown) => Promise<void>
}

export interface StorageBackend extends
  VaultStorageBackend,
  KnowledgeBaseStorageBackend,
  CardStorageBackend,
  TopoDocumentStorageBackend,
  LinkedDocumentStorageBackend,
  AttachmentStorageBackend,
  GraphLayoutStorageBackend,
  NodeMoveStorageBackend,
  ConfigStorageBackend {}
