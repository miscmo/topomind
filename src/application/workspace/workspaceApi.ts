/**
 * headless Workspace API（P1 / B）。
 *
 * 目的：把图写入能力从 React hook 装配里抽成「可注入 storeApi + storage + history」的模块级服务，
 * 使 AgentPatch 的 dryRun / commit 能在无 React、无 DOM、无 Provider 的环境下真跑与验证。
 *
 * 刻意不 import React / window / electronAPI / 任何全局单例：调用方（useWorkspaceApi.ts）负责
 * 把真实 storeApi、storage、guardCanvasEdit、history 快照函数注入进来。
 * 图写入只用 setNodes / setEdges 两个既有原语，且**在原始节点对象上 spread**，
 * 保证 container / linkedDocuments / treeOrder / nodeStyle / templateId 等白名单字段不丢。
 */

import type {
  AgentDocumentState,
  AgentDocumentWrite,
  AgentDocumentWriteKind,
  AgentDocumentWriteOutcome,
  SnapshotDocument,
  SnapshotEdge,
  SnapshotNode,
  WorkspaceSnapshot,
} from '../ai/patch/agentPatchTypes'
import type { GraphDeltaState } from '../ai/patch/dryRunAgentPatch'
import type { TopoDocumentContent } from '../../shared/ipc/db-types'
import { computeSnapshotDigest } from '../ai/patch/dryRunAgentPatch'
import { readDocumentBlockIds, stableContentDigest } from '../ai/patch/documentWrite'
import {
  appendHtmlCardHistory,
  normalizeHtmlCardDocumentContent,
  type HtmlCardDocumentContent,
} from '../../features/documents/HtmlCardDocument/htmlCardDocumentTypes'
import {
  DEFAULT_CANVAS_GRID_SIZE,
  DEFAULT_CONTAINER_NODE_CELLS,
  gridCellsToDimensions,
  type CanvasGridSize,
} from '../../domain/graph/canvasGrid'

/**
 * 「新建载荷文档」的 kind → 落盘文档类型映射。
 *
 * 只有出现在这张表里的 kind 会走 createTopoDocument + 补容器节点指针的路径；
 * 其余 kind（smart / cardspec / sketch）都是对**已存在**文档的整篇覆盖，
 * 预校验阶段要重读磁盘比对摘要。表里没有的 kind 一律按「已存在文档」处理。
 */
const CREATE_DOCUMENT_TYPE_BY_KIND: Partial<Record<AgentDocumentWriteKind, string>> = {
  'cardspec-create': 'cardspec',
  'sketch-create': 'sketch',
  'htmlcard-create': 'htmlcard',
}

/**
 * HTML 卡片写盘前压一份版本快照（最多 5 份，供回滚）。
 *
 * **刻意放在写盘侧而不是 `buildDocumentWrite`**：后者是纯函数，AI 写通道靠
 * `stableContentDigest` 比对「预览内容」与「落盘内容」，而压历史需要「现在」这个
 * 时间戳 —— 放进纯变换会让同一份 patch 两次预览产出不同载荷，提交时被误判为
 * revision 不匹配。写盘侧改写**新内容**不影响并发校验，因为 `baseDigest` 比的是
 * **磁盘旧内容**。
 *
 * 任何一步失败都退回「不压历史直接写」：快照是锦上添花，绝不能因为它让写入失败
 * （未知 version 的旧档本来就不该被当成可回滚的基线）。
 */
function withHtmlCardHistory(
  kind: AgentDocumentWriteKind,
  rawPrevious: unknown,
  next: TopoDocumentContent,
  at: number,
): TopoDocumentContent {
  if (kind !== 'htmlcard') return next
  try {
    const previous = normalizeHtmlCardDocumentContent(rawPrevious, '')
    return appendHtmlCardHistory(previous, next as HtmlCardDocumentContent, at)
  } catch {
    return next
  }
}

export interface GraphNodeLike {
  id: string
  type?: string
  position?: { x: number; y: number }
  data?: Record<string, unknown>
  width?: number
  height?: number
}

export interface GraphEdgeLike {
  id: string
  source: string
  target: string
  type?: string
  data?: Record<string, unknown>
}

export interface WorkspaceGraphStoreLike {
  getState(): {
    nodes: readonly GraphNodeLike[]
    edges: readonly GraphEdgeLike[]
    historyRevision?: number
  }
  setNodes: (nodes: GraphNodeLike[]) => void
  setEdges: (edges: GraphEdgeLike[]) => void
  temporal?: {
    getState(): { pause(): void; resume(): void; pastStates: unknown[]; futureStates: unknown[] }
    setState(updater: (state: { pastStates: unknown[]; futureStates: unknown[] }) => {
      pastStates: unknown[]; futureStates: unknown[]
    }): void
  }
}

export interface WorkspaceHistory {
  /** capture 基线 + temporal.pause() */
  begin(): void
  /** temporal.resume() + 推入恰好一份 pastState（一次任务 = 一步 undo） */
  end(): void
  /** 异常时只 resume，不写历史 */
  abort(): void
}

export interface WorkspaceStorageLike {
  saveGraphDebounced?: (dirPath: string, buildMeta: () => unknown, onSaved?: () => void) => Promise<void>
  flushGraphSave?: (dirPath: string, buildMeta: () => unknown, onFlush?: () => void) => Promise<void>
}

/**
 * 文档写入端口：全部是既有 storage 方法，不新开 IPC。
 * createTopoDocument 只用于 cardspec.create（新建载荷 + 新建容器节点）。
 */
export interface WorkspaceDocumentStorageLike {
  resolveDocumentById(docId: string): Promise<{
    status?: string
    cardPath?: string
    title?: string
    type?: string
  } | null>
  readTopoDocument(cardPath: string, documentId: string): Promise<TopoDocumentContent>
  writeTopoDocument(cardPath: string, documentId: string, content: TopoDocumentContent): Promise<void>
  createTopoDocument(cardPath: string, input: { type: string; title: string }): Promise<{ id: string }>
  renameTopoDocument?(cardPath: string, documentId: string, title: string): Promise<unknown>
  /** 回滚新建文档用（软删进回收站）；缺省视为端口不支持，回滚会记录错误。 */
  deleteTopoDocument?(cardPath: string, documentId: string): Promise<unknown>
}

/** 与右栏文档会话 / 画布预览之间的桥：dirty 门槛 + 写盘成功后广播。 */
export interface WorkspaceDocumentBridge {
  isDirty(documentId: string): boolean
  onWritten(documentId: string, cardPath: string, content: unknown): void
}

export interface WorkspaceApiDeps {
  storeApi: WorkspaceGraphStoreLike
  roomPath: string
  roomRev?: number
  /** 目标房间的格子尺寸；缺省 30×24。新建容器节点的尺寸必须按格子换算成整格。 */
  grid?: CanvasGridSize
  documents?: SnapshotDocument[]
  /** 注入真实的 captureGraphHistorySnapshot / commitGraphHistorySnapshot；缺省用内建同口径实现。 */
  history?: WorkspaceHistory
  storage?: WorkspaceStorageLike
  documentStorage?: WorkspaceDocumentStorageLike
  documentBridge?: WorkspaceDocumentBridge
  dirPath?: string
  buildMeta?: (nodes: GraphNodeLike[], edges: GraphEdgeLike[]) => unknown
  /** guardCanvasEdit 语义：false 表示只读，不允许任何 commit。 */
  guard?: () => boolean
  /**
   * flush 落盘失败是否视为提交失败（主进程端口为 true）：
   * 渲染层有 debounce 自动保存重试，可保留内存变更并只记 warning；
   * 主进程端口是最终写点，没有重试，失败必须回滚已写文档并返回 ok:false。
   */
  flushFailureIsFatal?: boolean
  logger?: (actionId: string, detail: Record<string, unknown>) => void
}

export interface WorkspaceApi {
  snapshot(): WorkspaceSnapshot
  digest(): string
  isEditable(): boolean
  beginTransaction(): void
  endTransaction(): void
  abortTransaction(): void
  /** 唯一图写入口：把 dryRun 产出的纯数据 delta 映射回真实节点 / 边。 */
  applyGraphDelta(delta: GraphDeltaState): void
  flush(): Promise<void>
  /** 预览阶段异步抓取目标文档的磁盘态 + 脏草稿态。 */
  describeDocuments(docIds: readonly string[]): Promise<Record<string, AgentDocumentState>>
  /** 提交阶段：先全量预校验，再逐条写盘；阶段 2 中途失败时整批回滚到写前快照。 */
  applyDocumentWrites(writes: readonly AgentDocumentWrite[]): Promise<AgentDocumentWriteOutcome[]>
  /**
   * 撤销检查点（§9 D5-B）：`applyDocumentWrites` 整批成功后保留写前快照，
   * 图阶段失败时调用本方法把已写文档整体回滚到提交前 revision（含删除本次新建文档）。
   */
  rollbackDocumentWrites(): Promise<DocumentWriteRollbackResult>
  /** 提交成功：释放最近一批文档写入的撤销检查点（不产生任何写入）。 */
  discardDocumentWrites(): void
  /** 同 WorkspaceApiDeps.flushFailureIsFatal：true 时 flush 失败必须抛给提交编排回滚。 */
  readonly flushFailureIsFatal: boolean
  log(actionId: string, detail: Record<string, unknown>): void
}

/** 整批文档回滚的结果：成功回滚条数与失败原因（只含 documentId / 错误文本，不含正文）。 */
export interface DocumentWriteRollbackResult {
  rolledBack: number
  errors: string[]
}

type DocumentWriteRollbackEntry =
  | { kind: 'created'; cardPath: string; documentId: string }
  | {
    kind: 'updated'
    cardPath: string
    documentId: string
    previousContent: unknown
    previousTitle?: string
  }

function readNodeData(node: GraphNodeLike): Record<string, unknown> {
  return (node.data ?? {}) as Record<string, unknown>
}

function readEdgeData(edge: GraphEdgeLike): Record<string, unknown> {
  return (edge.data ?? {}) as Record<string, unknown>
}

/** 真实 React Flow 节点 → dryRun 用的冻结快照（纯函数，不读 lod.visibleNodes）。 */
export function toWorkspaceSnapshot(
  nodes: readonly GraphNodeLike[],
  edges: readonly GraphEdgeLike[],
  options: { roomPath: string; roomRev?: number; documents?: SnapshotDocument[] },
): WorkspaceSnapshot {
  const snapshotNodes: SnapshotNode[] = nodes.map((node) => {
    const data = readNodeData(node)
    const container = data.container as { type?: string } | undefined
    const linked = data.linkedDocuments as Array<{ docId?: string }> | undefined
    const result: SnapshotNode = {
      id: node.id,
      label: typeof data.label === 'string' ? data.label : '',
      roomPath: options.roomPath,
      position: { x: node.position?.x ?? 0, y: node.position?.y ?? 0 },
      style: (data.nodeStyle as Record<string, unknown> | undefined) ?? {},
    }
    if (typeof data.templateId === 'string' && data.templateId) result.templateId = data.templateId
    if (typeof data.parent === 'string') result.parentId = data.parent
    if (typeof data.treeOrder === 'number') result.treeOrder = data.treeOrder
    if (container?.type) result.containerType = container.type
    if (Array.isArray(linked)) result.linkedDocumentIds = linked.map((item) => item.docId ?? '')
    return result
  })
  const snapshotEdges: SnapshotEdge[] = edges.map((edge) => {
    const data = readEdgeData(edge)
    return {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      roomPath: options.roomPath,
      relation: data.relation === 'subordinate' ? 'subordinate' : 'related',
      weight: data.weight === 'minor' ? 'minor' : 'main',
    }
  })
  return {
    roomPath: options.roomPath,
    roomRev: options.roomRev ?? 0,
    nodes: snapshotNodes,
    edges: snapshotEdges,
    documents: options.documents ?? [],
  }
}

/** 合并单个 delta 节点到原始节点：只改变化字段，其余（含 7 处白名单）原样保留。 */
function mergeNode(original: GraphNodeLike, target: SnapshotNode): GraphNodeLike {
  const data = { ...readNodeData(original) }
  if (data.label !== target.label) data.label = target.label
  if (target.style && JSON.stringify(data.nodeStyle ?? {}) !== JSON.stringify(target.style)) {
    data.nodeStyle = { ...target.style }
  }
  if (target.templateId && data.templateId !== target.templateId) data.templateId = target.templateId
  if (target.treeOrder !== undefined && data.treeOrder !== target.treeOrder) data.treeOrder = target.treeOrder
  if (target.parentId !== undefined && data.parent !== target.parentId) data.parent = target.parentId
  const position = original.position && original.position.x === target.position.x && original.position.y === target.position.y
    ? original.position
    : { ...target.position }
  return { ...original, position, data }
}

function createNode(target: SnapshotNode, grid: CanvasGridSize): GraphNodeLike {
  const data: Record<string, unknown> = { label: target.label }
  if (target.parentId) data.parent = target.parentId
  if (target.treeOrder !== undefined) data.treeOrder = target.treeOrder
  if (target.style && Object.keys(target.style).length > 0) data.nodeStyle = { ...target.style }
  if (target.templateId) data.templateId = target.templateId
  // cardspec.create 新建的容器节点：必须与产品 createContainerChild 的载荷形状一致，
  // 否则画布只看到一个没有 documentId 指针的空壳容器。
  if (target.containerType) {
    data.kind = 'container'
    data.container = {
      type: target.containerType,
      documentId: target.linkedDocumentIds?.[0] ?? '',
    }
  }
  // 容器缺省尺寸按房间格子换算（12 列 × 10 行），不写死像素。
  const containerSize = gridCellsToDimensions(DEFAULT_CONTAINER_NODE_CELLS, grid)
  return {
    id: target.id,
    type: target.containerType ? 'containerCard' : 'knowledgeCard',
    position: { ...target.position },
    ...(target.containerType ? { width: containerSize.width, height: containerSize.height } : {}),
    data,
  }
}

function createEdge(target: SnapshotEdge, template: GraphEdgeLike | undefined): GraphEdgeLike {
  return {
    id: target.id,
    source: target.source,
    target: target.target,
    type: template?.type,
    data: {
      ...(template ? readEdgeData(template) : {}),
      relation: target.relation,
      weight: target.weight,
    },
  }
}

/** 与 graphStore 的 capture/commit 同口径；渲染层可注入更精确的业务字段比较版本。 */
function createBuiltinHistory(storeApi: WorkspaceGraphStoreLike): WorkspaceHistory {
  let baseline: { nodes: readonly GraphNodeLike[]; edges: readonly GraphEdgeLike[] } | null = null
  return {
    begin() {
      const state = storeApi.getState()
      baseline = { nodes: state.nodes, edges: state.edges }
      storeApi.temporal?.getState().pause()
    },
    end() {
      const temporal = storeApi.temporal
      temporal?.getState().resume()
      const state = storeApi.getState()
      if (temporal && baseline && (state.nodes !== baseline.nodes || state.edges !== baseline.edges)) {
        const pastState = baseline
        temporal.setState((temporalState) => ({
          pastStates: [...temporalState.pastStates.slice(-19), pastState],
          futureStates: [],
        }))
      }
      baseline = null
    },
    abort() {
      storeApi.temporal?.getState().resume()
      baseline = null
    },
  }
}

export function createWorkspaceApi(deps: WorkspaceApiDeps): WorkspaceApi {
  const history = deps.history ?? createBuiltinHistory(deps.storeApi)
  /** 最近一批文档写入的撤销检查点（§9 D5-B）：整批成功后留存，供图阶段失败时回滚。 */
  let documentCheckpoint: DocumentWriteRollbackEntry[] | null = null

  /** 逆序回滚已落盘条目：新建文档软删，已有文档写回旧正文并恢复旧标题。 */
  const rollbackEntries = async (
    entries: readonly DocumentWriteRollbackEntry[],
    notifyBridge: boolean,
  ): Promise<DocumentWriteRollbackResult> => {
    const storage = deps.documentStorage
    const errors: string[] = []
    let rolledBack = 0
    if (!storage) return { rolledBack, errors }
    for (const entry of [...entries].reverse()) {
      try {
        if (entry.kind === 'created') {
          if (!storage.deleteTopoDocument) throw new Error('文档端口不支持删除新建文档')
          await storage.deleteTopoDocument(entry.cardPath, entry.documentId)
        } else {
          await storage.writeTopoDocument(
            entry.cardPath,
            entry.documentId,
            entry.previousContent as TopoDocumentContent,
          )
          if (entry.previousTitle !== undefined && storage.renameTopoDocument) {
            // 标题恢复失败不阻断正文回滚，错误只影响标题一致性。
            try {
              await storage.renameTopoDocument(entry.cardPath, entry.documentId, entry.previousTitle)
            } catch { /* 顶多标题停留在新值 */ }
          }
          // 整批提交成功后已广播过新内容：回滚必须再广播旧内容，让右栏 / 预览同步退回。
          if (notifyBridge) deps.documentBridge?.onWritten(entry.documentId, entry.cardPath, entry.previousContent)
        }
        rolledBack += 1
      } catch (error) {
        errors.push(`${entry.documentId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return { rolledBack, errors }
  }

  const snapshot = (): WorkspaceSnapshot => {
    const state = deps.storeApi.getState()
    return toWorkspaceSnapshot(state.nodes, state.edges, {
      roomPath: deps.roomPath,
      roomRev: deps.roomRev,
      documents: deps.documents,
    })
  }

  return {
    snapshot,
    digest: () => computeSnapshotDigest(snapshot()),
    isEditable: () => deps.guard?.() ?? true,
    beginTransaction: () => history.begin(),
    endTransaction: () => history.end(),
    abortTransaction: () => history.abort(),
    applyGraphDelta: (delta) => {
      const state = deps.storeApi.getState()
      const originalNodes = new Map(state.nodes.map((node) => [node.id, node]))
      const originalEdges = new Map(state.edges.map((edge) => [edge.id, edge]))
      const nextNodes: GraphNodeLike[] = delta.nodes.map((target) => {
        const original = originalNodes.get(target.id)
        return original ? mergeNode(original, target) : createNode(target, deps.grid ?? DEFAULT_CANVAS_GRID_SIZE)
      })
      const nextEdges: GraphEdgeLike[] = delta.edges.map((target) => {
        const original = originalEdges.get(target.id)
        if (original) return original
        return createEdge(target, state.edges[0])
      })
      const nodesChanged = nextNodes.length !== state.nodes.length
        || nextNodes.some((node, index) => node !== state.nodes[index])
      const edgesChanged = nextEdges.length !== state.edges.length
        || nextEdges.some((edge, index) => edge !== state.edges[index])
      if (nodesChanged) deps.storeApi.setNodes(nextNodes)
      if (edgesChanged) deps.storeApi.setEdges(nextEdges)
    },
    flush: async () => {
      const storage = deps.storage
      if (!storage || !deps.dirPath || !deps.buildMeta) return
      const state = deps.storeApi.getState()
      // meta 在 applyGraphDelta 之后同步构建，写盘时直接用这份快照，
      // 不依赖 debounce 触发时 store 是否已被后续操作改动。
      const meta = deps.buildMeta([...state.nodes], [...state.edges])
      const buildMeta = () => meta
      // commit 是「用户已确认」的显式写入点：优先走立即 flush（无 300ms debounce），
      // 让「回写提示」出现时数据已确确实实落盘；老调用方只注入 debounced 时仍能工作。
      if (storage.flushGraphSave) {
        await storage.flushGraphSave(deps.dirPath, buildMeta, undefined)
        return
      }
      await storage.saveGraphDebounced?.(deps.dirPath, buildMeta, undefined)
    },
    describeDocuments: async (docIds) => {
      const storage = deps.documentStorage
      if (!storage) return {}
      const result: Record<string, AgentDocumentState> = {}
      for (const documentId of Array.from(new Set(docIds))) {
        if (!documentId) continue
        try {
          const resolution = await storage.resolveDocumentById(documentId)
          const cardPath = typeof resolution?.cardPath === 'string' ? resolution.cardPath : ''
          if (!cardPath || resolution?.status === 'missing') continue
          const content = await storage.readTopoDocument(cardPath, documentId)
          const raw = (content && typeof content === 'object' ? content : {}) as Record<string, unknown>
          const blockCount = Array.isArray(raw.blocks)
            ? raw.blocks.length
            : Array.isArray(raw.components) ? raw.components.length : 0
          result[documentId] = {
            documentId,
            cardPath,
            type: String(resolution?.type ?? ''),
            title: String(resolution?.title ?? documentId),
            digest: stableContentDigest(content),
            blockIds: readDocumentBlockIds(content),
            blockCount,
            dirty: deps.documentBridge?.isDirty(documentId) ?? false,
            content,
          }
        } catch {
          // 解析 / 读盘失败一律视为「目标不可用」，dryRun 会降级为 blocked 提示项。
        }
      }
      return result
    },
    applyDocumentWrites: async (writes) => {
      const storage = deps.documentStorage
      const unavailable = (write: AgentDocumentWrite, message: string): AgentDocumentWriteOutcome => ({
        opId: write.opId,
        documentId: write.documentId,
        cardPath: write.cardPath,
        ok: false,
        code: 'document_write_failed',
        message,
      })
      if (!storage) return writes.map((write) => unavailable(write, '文档写入端口未注入'))

      // 每次批次开始先清掉上一批的检查点，避免旧快照被误用于本次回滚。
      documentCheckpoint = null

      // 阶段 1：全量预校验。任何一条不通过就整体零写入，避免「前半写成功、后半被拒绝」。
      const preflight: AgentDocumentWriteOutcome[] = []
      // 预校验时已经读过磁盘：留给阶段 2 压版本快照 / 失败回滚，避免为同一份文档再读一次盘。
      const previousByDocumentId = new Map<string, unknown>()
      // 旧标题：提交带 rename 的写入前先记下，失败回滚时连同标题一起恢复。
      const previousTitleByDocumentId = new Map<string, string>()
      for (const write of writes) {
        if (!CREATE_DOCUMENT_TYPE_BY_KIND[write.kind]) {
          try {
            const current = await storage.readTopoDocument(write.cardPath, write.documentId)
            if (stableContentDigest(current) !== write.baseDigest) {
              preflight.push({
                opId: write.opId, documentId: write.documentId, cardPath: write.cardPath,
                ok: false, code: 'document_revision_mismatch',
                message: '预览后文档内容已变化，请重新生成预览',
              })
              continue
            }
            previousByDocumentId.set(write.documentId, current)
            if (write.title && storage.renameTopoDocument) {
              try {
                const resolved = await storage.resolveDocumentById(write.documentId)
                const previousTitle = typeof resolved?.title === 'string' ? resolved.title : ''
                if (previousTitle) previousTitleByDocumentId.set(write.documentId, previousTitle)
              } catch {
                // 标题快照失败不阻断预校验：回滚时只恢复正文。
              }
            }
          } catch (error) {
            preflight.push({
              opId: write.opId, documentId: write.documentId, cardPath: write.cardPath,
              ok: false, code: 'target_not_found',
              message: error instanceof Error ? error.message : String(error),
            })
            continue
          }
          if (deps.documentBridge?.isDirty(write.documentId)) {
            preflight.push({
              opId: write.opId, documentId: write.documentId, cardPath: write.cardPath,
              ok: false, code: 'document_dirty',
              message: '文档存在未保存草稿，请先保存后再让 AI 写入',
            })
            continue
          }
        }
        preflight.push({ opId: write.opId, documentId: write.documentId, cardPath: write.cardPath, ok: true })
      }
      if (preflight.some((item) => !item.ok)) return preflight

      // 阶段 2：真正写盘；广播延后到整批成功后再发，避免回滚后预览 / 右栏读到已撤销内容。
      const outcomes: AgentDocumentWriteOutcome[] = []
      const applied: DocumentWriteRollbackEntry[] = []
      const broadcasts: Array<{ documentId: string; cardPath: string; content: unknown }> = []
      for (let index = 0; index < writes.length; index += 1) {
        const write = writes[index]
        try {
          const createType = CREATE_DOCUMENT_TYPE_BY_KIND[write.kind]
          if (createType) {
            const created = await storage.createTopoDocument(write.cardPath, {
              type: createType,
              title: write.title || (
                createType === 'sketch' ? '画板容器' : createType === 'htmlcard' ? 'HTML 卡片容器' : '知识卡片容器'
              ),
            })
            const documentId = String(created?.id ?? '')
            if (!documentId) throw new Error('载荷文档未返回 id')
            // 写正文前先登记检查点：正文写盘失败时，刚新建的文档也必须随整批删除。
            applied.push({ kind: 'created', cardPath: write.cardPath, documentId })
            await storage.writeTopoDocument(write.cardPath, documentId, write.content)
            broadcasts.push({ documentId, cardPath: write.cardPath, content: write.content })
            outcomes.push({ opId: write.opId, documentId, cardPath: write.cardPath, ok: true })
            continue
          }
          // HTML 卡片：写盘前把磁盘上的旧内容压进 metadata.history，供只读面板回滚。
          // 广播给预览的必须是**实际落盘的那份**（含 history），否则预览与磁盘会漂移。
          const content = withHtmlCardHistory(
            write.kind,
            previousByDocumentId.get(write.documentId),
            write.content,
            Date.now(),
          )
          await storage.writeTopoDocument(write.cardPath, write.documentId, content)
          let renamed = false
          if (write.title && storage.renameTopoDocument) {
            // 标题同步是锦上添花：失败不影响正文已落盘的事实。
            try {
              await storage.renameTopoDocument(write.cardPath, write.documentId, write.title)
              renamed = true
            } catch { /* noop */ }
          }
          const previousTitle = previousTitleByDocumentId.get(write.documentId)
          applied.push({
            kind: 'updated',
            cardPath: write.cardPath,
            documentId: write.documentId,
            previousContent: previousByDocumentId.get(write.documentId),
            ...(renamed && previousTitle !== undefined ? { previousTitle } : {}),
          })
          broadcasts.push({ documentId: write.documentId, cardPath: write.cardPath, content })
          outcomes.push({
            opId: write.opId, documentId: write.documentId, cardPath: write.cardPath, ok: true,
          })
        } catch (error) {
          // 任一条失败即整批回滚（D5-B）：撤销先序已落盘的文档 / 新建文档，避免半写入。
          const rollback = await rollbackEntries(applied, false)
          const baseMessage = error instanceof Error ? error.message : String(error)
          const rollbackNote = rollback.rolledBack > 0
            ? `（同批已写入的 ${rollback.rolledBack} 篇文档已回滚）`
            : ''
          // 先序成功的 outcome 已随整批撤销：改为失败态，避免调用方误以为仍生效。
          for (const outcome of outcomes) {
            outcome.ok = false
            outcome.code = 'document_write_failed'
            outcome.message = '同批写入失败，该文档的写入已整体回滚'
          }
          outcomes.push({
            opId: write.opId, documentId: write.documentId, cardPath: write.cardPath,
            ok: false,
            code: write.kind === 'cardspec-create'
              ? 'cardspec_create_failed'
              : write.kind === 'sketch-create'
                ? 'sketch_create_failed'
                : write.kind === 'htmlcard-create'
                  ? 'htmlcard_create_failed'
                  : 'document_write_failed',
            message: rollback.errors.length > 0
              ? `${baseMessage}${rollbackNote}（回滚部分失败：${rollback.errors.join('；')}）`
              : `${baseMessage}${rollbackNote}`,
          })
          // 失败后的剩余项不再尝试写入，补齐「未执行」结果保持与 writes 一一对应。
          for (let rest = index + 1; rest < writes.length; rest += 1) {
            outcomes.push({
              opId: writes[rest].opId,
              documentId: writes[rest].documentId,
              cardPath: writes[rest].cardPath,
              ok: false,
              code: 'document_write_failed',
              message: '同批写入失败，未执行（整批已回滚）',
            })
          }
          break
        }
      }
      // 有失败（阶段 2 已整批回滚）时不得保存检查点，也不得广播任何新内容。
      if (outcomes.some((outcome) => !outcome.ok)) return outcomes
      // 整批全部成功：保留写前快照作为撤销检查点，供图阶段失败时回滚；再统一广播外部写入。
      documentCheckpoint = applied
      for (const broadcast of broadcasts) {
        deps.documentBridge?.onWritten(broadcast.documentId, broadcast.cardPath, broadcast.content)
      }
      return outcomes
    },
    rollbackDocumentWrites: async () => {
      const entries = documentCheckpoint
      documentCheckpoint = null
      if (!entries || entries.length === 0) return { rolledBack: 0, errors: [] }
      return rollbackEntries(entries, true)
    },
    discardDocumentWrites: () => {
      documentCheckpoint = null
    },
    flushFailureIsFatal: deps.flushFailureIsFatal === true,
    log: (actionId, detail) => deps.logger?.(actionId, detail),
  }
}
