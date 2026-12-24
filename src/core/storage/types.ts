import type { GraphMeta } from '../../domain/graph/model'
import type { CardInfo } from '../../domain/graph/model'
import type { EdgeRelationDefinition } from '../../domain/graph/edgeRelations'
import type { GraphProfileId } from '../../domain/graph/graphProfiles'
import type { ZoomMode } from '../../domain/graph/zoomModes'
import type { KBListItem } from '../../types'
import type { DefaultEdgeStyle, DefaultEditorStyle } from '../../domain/style/styleTypes'
import type { NodeStyleTemplateLibrary } from '../../domain/style/nodeStyleTemplate'
import type { GroupStyleTemplate } from '../../domain/style/groupStyleTemplate'
import type {
  AppConfigRecord,
  AttachmentItem,
  DBNodeMoveOptions,
  DBDocumentCandidate,
  DBRoomNodeTarget,
  DBTrashItem,
  DBTrashTopoDocumentItem,
  DocumentBacklink,
  DocumentRelations,
  DocumentResolution,
  ImportedDocumentView,
  LinkedDocumentRef,
  LocalMarkdownFileSelection,
  MoveTopoDocumentToCardResult,
  MoveTopoNodesToRoomResult,
  ReadLocalMarkdownFilesInput,
  TopoDocumentContent,
  TopoDocumentCreateInput,
  TopoDocumentExportPayload,
  TopoDocumentImportInput,
  TopoDocumentManifestItem,
  TopoDocumentMetaPatch,
  TopoDocumentRepairResult,
  UnifiedTreeLevel,
} from '../../shared/ipc/db-types'

// DTO 单一真源在 shared/ipc/db-types.ts；既有 import 路径保持不变，原样重导出。
export type {
  AppConfigRecord,
  AttachmentItem,
  DBNodeMoveOptions,
  DBDocumentCandidate,
  DBRoomNodeTarget,
  DBTrashItem,
  DBTrashTopoDocumentItem,
  DocumentBacklink,
  DocumentRelations,
  DocumentResolution,
  ImportedDocumentView,
  LinkedDocumentRef,
  LocalMarkdownFile,
  LocalMarkdownFileSelection,
  MoveTopoDocumentToCardResult,
  MoveTopoNodesToRoomResult,
  ReadLocalMarkdownFilesInput,
  TopoDocumentContent,
  TopoDocumentCreateInput,
  TopoDocumentExportPayload,
  TopoDocumentImportInput,
  TopoDocumentManifestItem,
  TopoDocumentMetaPatch,
  TopoDocumentRepairResult,
  TopoDocumentType,
  TopoImportableDocumentType,
  UnifiedTreeLevel,
} from '../../shared/ipc/db-types'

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
  /** 全局「编组样式」预设（单例，不可删除 / 不可改名，只能编辑）；所有编组默认跟随它 */
  groupStyleTemplate?: GroupStyleTemplate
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
  /** 房间级行列标头开关（roomPath → boolean），缺省/旧档一律开启 */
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

export interface TopoDocumentManifest {
  version: 2
  documents: Record<string, TopoDocumentManifestItem>
}

export interface VaultStorageBackend {
  createVault: (dirPath: string) => Promise<void>
  isValidVault: (dirPath: string) => Promise<{ valid: boolean; error?: string }>
}

export interface KnowledgeBaseStorageBackend {
  listKBs: () => Promise<KBListItem[]>
  listTrashKBs: () => Promise<DBTrashItem[]>
  restoreTrashKB: (trashName: string) => Promise<string>
  clearTrashKBs: () => Promise<void>
  createKB: (name: string) => Promise<void>
  deleteKB: (kbPath: string) => Promise<void>
  renameKB: (kbPath: string, newName: string) => Promise<void>
  listAllTrashItems: () => Promise<DBTrashItem[]>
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
  readTopoDocument: (cardPath: string, documentId: string) => Promise<TopoDocumentContent>
  writeTopoDocument: (cardPath: string, documentId: string, content: TopoDocumentContent) => Promise<void>
  renameTopoDocument: (cardPath: string, documentId: string, title: string) => Promise<TopoDocumentManifestItem>
  updateTopoDocumentMeta: (cardPath: string, documentId: string, patch: TopoDocumentMetaPatch) => Promise<TopoDocumentManifestItem>
  deleteTopoDocument: (cardPath: string, documentId: string) => Promise<void>
  listTrashTopoDocuments: (cardPath: string) => Promise<DBTrashTopoDocumentItem[]>
  restoreTrashTopoDocument: (cardPath: string, trashName: string) => Promise<TopoDocumentManifestItem | null>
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
  listDocumentCandidates: () => Promise<DBDocumentCandidate[]>
  /** 统一资源树：只取 parentKey 的直接子层，默认不扫描全库。 */
  listUnifiedTreeLevel: (parentKey: string) => Promise<UnifiedTreeLevel>
  /** 全库搜索：空 query 不扫描，有 query 才走派生索引。 */
  searchUnifiedDocuments: (query: string, options?: { limit?: number; force?: boolean }) => Promise<DBDocumentCandidate[]>
  /** docId → 从根到该文档的 key 链，用于树自动展开。 */
  resolveUnifiedDocumentPath: (docId: string) => Promise<string[]>
  resolveDocumentById: (docId: string, cardRef?: string) => Promise<DocumentResolution>
  /** 批量 docId 反查（关联视图一次 IPC 解析全部链接，结果顺序与入参一一对应）。 */
  resolveDocumentsByIds: (docIds: string[]) => Promise<DocumentResolution[]>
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
  listTrashAttachments: (cardPath: string) => Promise<DBTrashItem[]>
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
  /**
   * 仅落盘房间视口（缩放结束等只改 zoom/pan 的场景）：后端走轻量通道，
   * 不重传节点/边，也不触发主进程全图差量比对。缺席时调用方退回 writeLayout。
   */
  writeRoomViewport?: (roomPath: string, viewport: { zoom: number; pan: { x: number; y: number } }) => Promise<void>
  /** 画布原点迁移前的文件级备份；失败必须抛错，调用方据此中止迁移。 */
  backupRoomGraph: (roomPath: string) => Promise<string>
}

/** 跨房间移动节点（批量），由后端原子操作完成物理 relocate 与连线重分配。 */
export interface NodeMoveStorageBackend {
  moveTopoNodesToRoom: (
    sourceRoomPath: string,
    nodeIds: string[],
    targetRoomPath: string,
    options?: DBNodeMoveOptions
  ) => Promise<MoveTopoNodesToRoomResult>
  /** 全库可作为移动目标房间的节点清单，供移动对话框本地搜索（空 query 不扫描正文）。 */
  listRoomNodeTargets: () => Promise<DBRoomNodeTarget[]>
}

export interface ConfigStorageBackend {
  readConfig: () => Promise<AppConfigRecord>
  /** 只按字段合并写入：_config.json 里还有主进程独占的 storage / windowState 段，禁止整文件覆盖。 */
  writeConfig: (content: AppConfigRecord) => Promise<void>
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
