/**
 * IPC 契约共用的纯类型 DTO —— 单一真源。
 *
 * 为什么集中在这里：
 *   - `src/shared/ipc/contract.ts` 要给 69 个 `db:*` 通道声明精确的 args / result 签名；
 *   - `src/shared/**` 受 `verify:plugins:boundaries` 约束，不得相对引用 shared 之外的文件，
 *     因此 DTO 必须落在 shared 内且不依赖任何外部模块；
 *   - 本文件只有可擦除的 TS 类型（无 import、无运行时代码），可被 Node 类型擦除直接加载，
 *     打包后零运行时占用。
 *
 * 既有 import 路径保持不变（原文件均用 `export type ... from` 重导出）：
 *   - 图模型基础类型 → `src/types/graph.ts`
 *   - 文档类型联合 → `src/core/topoDocumentTypes.ts`
 *   - 关联文档 / 双链 → `src/domain/graph/linkedDocuments.ts`
 *   - `db:*` 能力 DTO → `src/core/db-backend.ts`
 *   - 拓扑文档 / 附件 DTO → `src/core/storage/types.ts`
 */

// ===== 图模型基础类型（原 src/types/graph.ts） =====

/**
 * 节点种类（P1 schema 预留）。
 * 'knowledge' = 知识卡片（可下钻成房间、可挂文档）；
 * 'shape' = 纯画布图形节点（永不物化目录、永不下钻）；
 * 'container' = 可选容器节点（仍是关系树普通节点，内部挂载一个组件载荷）。
 * 缺省一律按 'knowledge' 处理，旧档零迁移。具体容器能力由 container.type 查注册表，
 * 新增容器类型无需再改这里或任何格式白名单。
 */
export type GraphNodeKind = 'knowledge' | 'shape' | 'container'

/**
 * 容器载荷指针。documentId 指向本节点 `_docs/tree.json` 中的文档条目，
 * 不含任何路径，因此跨房间移动 / 导入导出 / 撤销都能靠目录搬运自动跟随。
 */
export interface ContainerRef {
  /** 容器类型 id（v1 = 'excalidraw'），按容器注册表查渲染器 */
  type: string
  /** doc_<32hex>，指向本节点文档清单中的条目 */
  documentId: string
}

/**
 * 连线关系的稳定 id（唯一规则源 domain/graph/edgeRelations.ts）。
 * 【用户决策 2026-11-08】语义收敛为两类并做物理磁盘迁移，落盘恒为这两值：
 *   related     关联（弱，不参与树）
 *   subordinate 从属（强，source=父 → target=子）
 * 旧的中文值 / 四种内置 id / 自定义 rel_* 只在读取侧经
 * LEGACY_EDGE_RELATION_MAP 映射，绝不再落到磁盘上。
 */
export type EdgeRelation = 'related' | 'subordinate'

/** 边权重（决定主线/次线） */
export type EdgeWeight = 'main' | 'minor'

// ===== 文档类型联合（原 src/core/topoDocumentTypes.ts） =====

/**
 * 落盘 / 校验类型全集。
 * 运行时数组仍在 `src/core/topoDocumentTypes.ts`，那里用
 * `satisfies readonly TopoDocumentType[]` 与本联合保持编译期一致。
 */
export type TopoDocumentType = 'smart' | 'mindmap' | 'excalidraw' | 'cardspec' | 'image' | 'html' | 'sketch' | 'htmlcard'

/** 从本地导入的只读文档类型（运行时数组在 topoDocumentTypes.ts）。 */
export type TopoImportableDocumentType = 'html'

// ===== 关联文档 / 双链（原 src/domain/graph/linkedDocuments.ts） =====

export interface LinkedDocumentRef {
  docId: string
  cardRef: string
  title: string
}

/** 后端 resolveDocumentById 的原始返回（不含 cardRef，由调用方合并）。 */
export interface DocumentResolution {
  status: 'ok' | 'trashed' | 'missing'
  docId: string
  cardPath: string
  title: string
  type: string
  trashName?: string
  nodeName?: string
  sourceLabel?: string
}

/**
 * 文档双链的一条关系：入链时是「引用了本页的文档」，出链时是「本页引用的文档」。
 * breadcrumb 由主进程 formatDocumentSource 统一生成，右栏不得自行拼接。
 */
export interface DocumentBacklink {
  docId: string
  title: string
  type: string
  cardPath: string
  nodeName: string
  breadcrumb: string
  /** 该文档中指向目标的引用次数 */
  references: number
  /** 出链目标已删除 / 不在索引里时为 missing，UI 应禁用跳转并用标题快照兜底 */
  status?: 'ok' | 'missing'
}

/**
 * 一次查询同时给出上下两栏的数据，避免两栏各扫一遍全库。
 * parsed = 本轮真正读正文解析的篇数（0 表示完全命中关系索引）；
 * indexed = 索引覆盖的文档数。两者用于回归断言与「已缓存」提示。
 */
export interface DocumentRelations {
  incoming: DocumentBacklink[]
  outgoing: DocumentBacklink[]
  parsed: number
  indexed: number
}

// ===== db:* 能力 DTO（原 src/core/db-backend.ts） =====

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
  /**
   * 增量保存标记：为 true 时 children 只含变化/新增节点（未出现的保持原样），
   * edges 缺省表示边未变化（给出则整间房替换）；边小幅增删改走 changedEdges/removedEdgeIds。
   * 主进程按 base*Count 校验基线，不一致时抛错，由渲染层清快照回退一次全量写。
   */
  patch?: boolean
  /** 从 children 中移除（软删）的节点 id 列表 */
  removedChildren?: string[]
  /** 增量保存：本房间新增或修改的边（已有 id 原地更新，新 id 追加到边表末尾） */
  changedEdges?: unknown[]
  /** 增量保存：本房间需要删除的边 id 列表 */
  removedEdgeIds?: string[]
  /** 渲染层快照里的节点总数（基线校验用） */
  baseChildCount?: number
  /** 渲染层快照里的边总数（基线校验用） */
  baseEdgeCount?: number
  /** 本次写盘后的节点总数（写入 rooms.tm_child_count） */
  childCount?: number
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

/**
 * `db:restoreGlobalTrashItem` 按分类返回：
 * 知识库 / 附件 → 恢复后的引用名；文档 → 清单项（已被彻底删除时为 null）；其它分类 → { restored: true }。
 */
export type RestoreGlobalTrashItemResult = string | TopoDocumentManifestItem | null | { restored: true }

// ===== 拓扑文档 / 附件 DTO（原 src/core/storage/types.ts） =====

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
  /** 随文档迁移的附件引用数量（引用行复用同一 blob_key，附件二进制不搬迁） */
  attachmentCount: number
  /** 源节点中被清理的孤儿附件引用行数量（被移动文档引用、且其他活动文档不再引用） */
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
  /** 随节点一起迁到目标房间的组 id（整组移动；未传 groupIds 时为空数组） */
  movedGroups: string[]
  /** 随节点整棵子房间子树迁走的节点数（含多层后代子房间内的节点） */
  movedSubroomNodes: number
  /** 随节点整棵子房间子树迁走 / 合并的子房间数（含嵌套子房间） */
  movedSubroomRooms: number
}

export interface AttachmentItem {
  name: string
  path: string
  isImage: boolean
  size: number
  mtime: number
}

// ===== 应用配置 / 学习统计 / 结构化文档正文 DTO =====
// 补齐 IpcInvokeSignatures 中最后一批 unknown 载荷：此前这 8 个 db:* 通道的
// args / result 没有类型约束，渲染层拿到的是 unknown，写侧也不约束载荷形态。

/**
 * `app_config` 表 / `_config.json` 的键值快照（`db:readAppConfig` 等返回值）。
 * 字段白名单真源是 `src/core/storage/types.ts` 的 VaultConfig 与 `normalizeConfig`；
 * 主进程独占段 storage / windowState 不经此通道读写（写入时被主进程忽略）。
 */
export type AppConfigRecord = Record<string, unknown>

/** 配置写入 / 补丁对象（`db:writeAppConfig` / `db:patchAppConfig`）；patch 中值为 undefined 表示删除该键。 */
export type AppConfigPatch = Record<string, unknown>

/**
 * 结构化文档正文（`documents.content_json` 解析结果，读写两侧共用）。
 * 各文档类型的完整 schema 在 `features/documents/*Types.ts`，读侧由各自 normalize 收窄；
 * IPC 边界只承诺「对象」：排除 null / 原始值，读写两侧都必须显式收窄。
 * 不写成 Record<string, unknown>：内容类型均为 interface（无隐式索引签名），
 * 接口值无法赋给 Record，会在每个写入调用点制造无意义断言。
 */
export type TopoDocumentContent = object

/**
 * 学习统计落库载荷：省略 dateStr 时是 meta 行，传入 `YYYY-MM-DD` 时是当天明细，缺失时为 `{}`。
 * 具体形状由消费方收窄（LearningStatsMeta / DailyRecord / LearningStatsMetaSnapshot）。
 */
export type LearningStatsPayload = object

/** 一次学习统计刷新中的会话片段（splitSessionAcrossDates 产物，带归属日期）。 */
export interface LearningStatsFlushSegment {
  id: string
  startTime: number
  endTime: number
  duration: number
  date: string
  context?: object
}

/**
 * P0-7：60s 学习统计落盘的单一事务请求。
 * 渲染侧只传当前日期与会话片段；读当日、合并、写当日、派生摘要、写 meta、每日压缩
 * 都在主进程同一个 SQLite 事务内完成，内容未变直接 no-op。
 */
export interface LearningStatsFlushRequest {
  currentDate: string
  segments: LearningStatsFlushSegment[]
  meta: LearningStatsPayload
}

/** 单一事务刷新结果：changed=false 表示本次内容与库内一致、未发生写入。 */
export interface LearningStatsFlushResult {
  changed: boolean
  /** 落库后的 meta（summary 由主进程按库内时长索引派生，含 compactedAt 等主进程独占字段）。 */
  meta: LearningStatsPayload
  /** 本次涉及日期的当日总时长（日期 → 秒）。 */
  totals: Record<string, number>
  /** 本次事务内实际压缩过期明细的日期行数（每日最多一次）。 */
  compactedCount: number
}
