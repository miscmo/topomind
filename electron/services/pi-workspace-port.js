/**
 * 主进程 WorkspacePort（Phase 1：运行下沉）。
 *
 * 把原先散落在渲染层（useAgentToolRuntime + useWorkspaceApi + piToolEndpoint）的
 * 只读端口、dryRun 与 commitAgentPatch 下沉到主进程：
 *  - 只读端口直接复用 SQLite 能力门面（dbService）与本地索引服务（aiIndexService）；
 *  - snapshot 从 SQLite 图真源现读，digest / dryRun / commit 与渲染层共用同一套纯函数；
 *  - commit 直接写 SQLite 图真源与文档仓储，不再经过 renderer IPC；
 *  - 本文件不依赖 React / window / electronAPI，可在无头测试中真跑。
 *
 * 真源说明：图 / 文档读写全部走 dbService；禁止在此另建缓存或文件系统目录语义。
 * 生成物 `agent-runtime.generated.js` 由 scripts/gen-agent-runtime.mts 从
 * src/features/ai-agent/tools/* 与 src/application/ai/patch/* 打包，改源后须重跑
 * `npm run gen:agent-runtime`。
 */
import {
  AGENT_PATCH_SCHEMA,
  AGENT_PATCH_VERSION,
  commitAgentPatch,
  createWorkspaceApi,
  dryRunAgentPatch,
  executeToolCall,
  functionNameToToolId,
  normalizeAgentPatch,
  readDocumentBlockIds,
  stableContentDigest,
  summarizeDocument,
  toWorkspaceSnapshot,
} from '../agent-runtime.generated.js'

/** 列表型只读结果（search / listRooms / backlinks）的统一截断上限。 */
const MAX_LIST_ITEMS = 100
const DEFAULT_TEMPLATE_IDS = ['preset-clean', 'preset-blue', 'preset-contrast', 'preset-warm', 'preset-minimal']

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value */
function toRecordList(value) {
  if (!Array.isArray(value)) return []
  return value.filter((item) => isPlainObject(item)).slice(0, MAX_LIST_ITEMS)
}

/** DB child 里会随节点走白名单的字段（与 graphBuilder 落盘字段对齐）。 */
const NODE_EXPLICIT_FIELDS = [
  'kind', 'container', 'widthMode', 'heightMode', 'templateId',
  'emojis', 'linkedDocuments', 'treeOrder', 'primaryDocumentId', 'groupId', 'parent',
]

/**
 * DB 图元 → 工具层使用的 React-Flow-like 形状（只读输入给 toWorkspaceSnapshot）。
 * 未知扩展字段全部保留在 data 里，写回时原样带回，避免 AI 写入洗掉旧档字段。
 * @param {unknown} meta
 */
function dbMetaToFlow(meta) {
  const source = isPlainObject(meta) ? meta : {}
  const children = isPlainObject(source.children) ? source.children : {}
  const nodes = Object.keys(children).map((id) => {
    const child = isPlainObject(children[id]) ? children[id] : {}
    const data = {
      ...child,
      label: typeof child.name === 'string' && child.name ? child.name : id,
      nodeStyle: isPlainObject(child.style) ? child.style : undefined,
    }
    const x = Number(child.x)
    const y = Number(child.y)
    const width = Number(child.width)
    const height = Number(child.height)
    return {
      id,
      type: child.kind === 'container' ? 'containerCard' : 'knowledgeCard',
      position: { x: Number.isFinite(x) ? x : 0, y: Number.isFinite(y) ? y : 0 },
      ...(Number.isFinite(width) ? { width } : {}),
      ...(Number.isFinite(height) ? { height } : {}),
      data,
    }
  })
  const edges = (Array.isArray(source.edges) ? source.edges : [])
    .filter((edge) => isPlainObject(edge) && typeof edge.id === 'string')
    .map((edge) => {
      const { id, source: edgeSource, target, ...rest } = edge
      return {
        id,
        source: String(edgeSource ?? ''),
        target: String(target ?? ''),
        data: { ...rest, relation: edge.relation, weight: edge.weight },
      }
    })
  return { nodes, edges }
}

/** @param {Record<string, any>} node */
function nodeToChild(node) {
  const data = isPlainObject(node.data) ? node.data : {}
  /** @type {Record<string, unknown>} */
  const child = {
    name: typeof data.label === 'string' && data.label ? data.label : String(node.id ?? ''),
  }
  for (const key of NODE_EXPLICIT_FIELDS) {
    if (data[key] !== undefined) child[key] = data[key]
  }
  const style = isPlainObject(data.nodeStyle) ? data.nodeStyle : (isPlainObject(data.style) ? data.style : undefined)
  if (style && Object.keys(style).length > 0) child.style = style
  const known = new Set(['name', 'label', 'nodeStyle', 'style', 'x', 'y', 'width', 'height', 'extra', ...NODE_EXPLICIT_FIELDS])
  for (const [key, value] of Object.entries(data)) {
    if (known.has(key) || value === undefined) continue
    child[key] = value
  }
  if (node.position && Number.isFinite(Number(node.position.x))) child.x = Number(node.position.x)
  else if (Number.isFinite(Number(data.x))) child.x = Number(data.x)
  if (node.position && Number.isFinite(Number(node.position.y))) child.y = Number(node.position.y)
  else if (Number.isFinite(Number(data.y))) child.y = Number(data.y)
  const width = Number.isFinite(Number(node.width)) ? Number(node.width) : Number(data.width)
  const height = Number.isFinite(Number(node.height)) ? Number(node.height) : Number(data.height)
  if (Number.isFinite(width)) child.width = width
  if (Number.isFinite(height)) child.height = height
  return child
}

/**
 * React-Flow-like 节点 / 边 → DB GraphMeta（保留房间级 zoom / pan / grid / groups 等）。
 * @param {readonly any[]} nodes
 * @param {readonly any[]} edges
 * @param {unknown} baseMeta
 */
function flowToDbMeta(nodes, edges, baseMeta) {
  const base = isPlainObject(baseMeta) ? baseMeta : {}
  /** @type {Record<string, unknown>} */
  const children = {}
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (!isPlainObject(node) || typeof node.id !== 'string' || !node.id) continue
    children[node.id] = nodeToChild(node)
  }
  const nextEdges = (Array.isArray(edges) ? edges : [])
    .filter((edge) => isPlainObject(edge) && typeof edge.id === 'string')
    .map((edge) => {
      const data = isPlainObject(edge.data) ? edge.data : {}
      const merged = { ...data }
      merged.relation = data.relation
      merged.weight = data.weight
      return { id: edge.id, source: String(edge.source ?? ''), target: String(edge.target ?? ''), ...merged }
    })
  return {
    ...base,
    children,
    edges: nextEdges,
  }
}

/**
 * @param {{ getWorkDir?: () => string, getDbService?: () => any, getIndexService?: () => any, log?: (actionId: string, detail: Record<string, unknown>) => void }} deps
 */
export function createPiWorkspacePort(deps) {
  const workDir = () => {
    try {
      const dir = deps.getWorkDir?.()
      return typeof dir === 'string' ? dir.trim() : ''
    } catch {
      return ''
    }
  }
  const database = () => {
    try {
      return deps.getDbService?.() || null
    } catch {
      return null
    }
  }

  /** 主进程文档写端口：直接落 SQLite 文档仓储，不经过 renderer。 */
  function documentStorage() {
    return {
      resolveDocumentById: async (/** @type {string} */ docId) => {
        const db = database()
        return db ? db.resolveDocumentById(workDir(), docId) : { status: 'missing', docId, cardPath: '' }
      },
      readTopoDocument: async (/** @type {string} */ cardPath, /** @type {string} */ documentId) => {
        const db = database()
        return db ? db.readTopoDocument(workDir(), cardPath, documentId) : null
      },
      writeTopoDocument: async (/** @type {string} */ cardPath, /** @type {string} */ documentId, /** @type {unknown} */ content) => {
        const db = database()
        return db ? db.writeTopoDocument(workDir(), cardPath, documentId, content) : null
      },
      createTopoDocument: async (/** @type {string} */ cardPath, /** @type {Record<string, unknown>} */ input) => {
        const db = database()
        return db ? db.createTopoDocument(workDir(), cardPath, input) : null
      },
      renameTopoDocument: async (/** @type {string} */ cardPath, /** @type {string} */ documentId, /** @type {string} */ title) => {
        const db = database()
        return db ? db.renameTopoDocument(workDir(), cardPath, documentId, title) : null
      },
      deleteTopoDocument: async (/** @type {string} */ cardPath, /** @type {string} */ documentId) => {
        const db = database()
        return db ? db.deleteTopoDocument(workDir(), cardPath, documentId) : null
      },
    }
  }

  /**
   * 文档状态摘要（与渲染层 WorkspaceApi.describeDocuments 同口径）。
   * @param {readonly string[]} docIds
   * @returns {Promise<Record<string, any>>}
   */
  async function describeDocuments(docIds) {
    const storage = documentStorage()
    /** @type {Record<string, any>} */
    const result = {}
    for (const documentId of Array.from(new Set(Array.isArray(docIds) ? docIds : []))) {
      if (!documentId) continue
      try {
        const resolution = await storage.resolveDocumentById(documentId)
        const cardPath = typeof resolution?.cardPath === 'string' ? resolution.cardPath : ''
        if (!cardPath || resolution?.status === 'missing') continue
        const content = await storage.readTopoDocument(cardPath, documentId)
        const raw = (content && typeof content === 'object' ? content : {}) /** @type {Record<string, unknown>} */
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
          dirty: false,
          content,
        }
      } catch {
        // 解析 / 读盘失败一律视为「目标不可用」，dryRun 会降级为 blocked。
      }
    }
    return result
  }

  /** 当前模板库真实存在的模板 id（node.template 只能引用它们）。 */
  function templateIds() {
    try {
      const db = database()
      const dir = workDir()
      if (db && dir) {
        const config = db.readAppConfig(dir)
        const library = isPlainObject(config?.nodeStyleTemplates) ? config.nodeStyleTemplates : null
        const list = library && Array.isArray(library.templates) ? library.templates : []
        const ids = list.map((item) => (isPlainObject(item) && typeof item.id === 'string' ? item.id : '')).filter(Boolean)
        if (ids.length > 0) return ids
      }
    } catch {
      // 模板库读取失败退默认内置预设，不影响 dryRun。
    }
    return [...DEFAULT_TEMPLATE_IDS]
  }

  /**
   * 为一个 run 创建主进程 ToolRuntime（快照从 SQLite 现读）。
   * @param {{ roomPath?: string, workspaceContext?: any, readSkill?: (name: string, resourcePath?: string) => Promise<any> }} input
   */
  function createRuntime(input) {
    const wc = isPlainObject(input?.workspaceContext) ? input.workspaceContext : {}
    const roomPath = typeof input?.roomPath === 'string' && input.roomPath
      ? input.roomPath
      : (typeof wc.roomPath === 'string' ? wc.roomPath : '')

    /** @returns {any | null} */
    const readMeta = () => {
      const db = database()
      const dir = workDir()
      if (!db || !dir || !roomPath) return null
      try {
        return db.readGraphMeta(dir, roomPath)
      } catch {
        return null
      }
    }

    const snapshot = () => {
      const meta = readMeta() || { children: {}, edges: [] }
      const flow = dbMetaToFlow(meta)
      return toWorkspaceSnapshot(flow.nodes, flow.edges, { roomPath, roomRev: 0, documents: [] })
    }

    const getContext = () => {
      const selectedNodeIds = Array.isArray(wc.selectedNodeIds)
        ? wc.selectedNodeIds.map(String)
        : Array.isArray(wc.selection?.nodeIds) ? wc.selection.nodeIds.map(String) : []
      return {
        activeTabId: typeof wc.activeTabId === 'string' ? wc.activeTabId : '',
        roomPath,
        workDir: workDir(),
        selectedNodeIds,
        activeDocumentId: typeof wc.activeDocumentId === 'string' ? wc.activeDocumentId : null,
        ...(isPlainObject(wc.selection) ? { selection: wc.selection } : {}),
        ...(isPlainObject(wc.viewport) ? { viewport: wc.viewport } : {}),
      }
    }

    const read = {
      /** @param {string} query */
      searchDocuments: async (query) => {
        const db = database()
        const dir = workDir()
        if (!db || !dir) return []
        return toRecordList(db.searchUnifiedDocuments(dir, query, { limit: 60 }))
      },
      listRooms: async () => {
        const db = database()
        const dir = workDir()
        if (!db || !dir) return []
        return toRecordList(db.listRoomNodeTargets(dir))
      },
      /** @param {string} docId */
      readDocument: async (docId) => {
        const db = database()
        const dir = workDir()
        if (!db || !dir) return { docId, empty: true, reason: '文档未解析到所在卡片', ...summarizeDocument(null) }
        try {
          const resolution = await db.resolveDocumentById(dir, docId)
          const cardPath = typeof resolution?.cardPath === 'string' ? resolution.cardPath : ''
          if (!cardPath) return { docId, empty: true, reason: '文档未解析到所在卡片', ...summarizeDocument(null) }
          return { docId, ...summarizeDocument(await db.readTopoDocument(dir, cardPath, docId)) }
        } catch {
          return { docId, empty: true, reason: '文档读取失败', ...summarizeDocument(null) }
        }
      },
      /** @param {string} docId */
      listDocumentRelations: async (docId) => {
        const db = database()
        const dir = workDir()
        if (!db || !dir) return {}
        try {
          const value = await db.listDocumentRelations(dir, docId)
          return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
        } catch {
          return {}
        }
      },
      /** @param {string} docId */
      listDocumentBacklinks: async (docId) => {
        const db = database()
        const dir = workDir()
        if (!db || !dir) return []
        try {
          return toRecordList(await db.listDocumentBacklinks(dir, docId))
        } catch {
          return []
        }
      },
    }

    const readSkill = typeof input?.readSkill === 'function' ? input.readSkill : null

    const runtime = {
      snapshot,
      getContext,
      read,
      describeDocuments,
      // §5.6：技能正文 / 附属资源读取端口由宿主注入（受控技能目录）；未注入时工具层判不可用。
      ...(readSkill
        ? {
            skills: {
              /** @param {string} name @param {string} [resourcePath] */
              read: (name, resourcePath) => readSkill(name, resourcePath),
            },
          }
        : {}),
      index: {
        /** @param {any} request */
        query: async (request) => {
          try {
            const service = deps.getIndexService?.()
            if (!service) {
              return { ok: false, code: 'index_unavailable', message: '本地索引暂不可用，请稍后重试', hits: [], meta: {} }
            }
            return await service.query(request)
          } catch {
            return { ok: false, code: 'index_unavailable', message: '本地索引暂不可用，请稍后重试', hits: [], meta: {} }
          }
        },
      },
    }

    return { roomPath, runtime }
  }

  /**
   * 校验并规划一个 Patch（不写库）。与渲染层 piToolEndpoint.handlePatchRequest 同口径：
   * 用主进程现读的 snapshot 做 digest，审批后提交时再校验一次 snapshot 是否仍一致。
   * @param {{ roomPath: string, runtime: any }} runCtx
   * @param {{ taskId: string, ops: readonly any[] }} input
   */
  async function proposePatch(runCtx, input) {
    const ops = Array.isArray(input?.ops) ? input.ops : []
    const snapshot = runCtx.runtime.snapshot()
    const documentIds = ops
      .map((op) => (isPlainObject(op) && typeof op.documentId === 'string' ? op.documentId : ''))
      .filter(Boolean)
    let documentStates
    try {
      documentStates = await describeDocuments(documentIds)
    } catch {
      documentStates = undefined
    }
    const patch = normalizeAgentPatch({
      schema: AGENT_PATCH_SCHEMA,
      version: AGENT_PATCH_VERSION,
      taskId: input.taskId,
      baseRevision: { roomRev: snapshot.roomRev },
      ops,
    })
    const plan = dryRunAgentPatch(patch, snapshot, { documentStates, templateIds: templateIds() })
    return { patch, plan }
  }

  /**
   * 在一次提交里真正落库（图 + 文档）。审批/策略放行前绝不调用。
   * @param {{ roomPath: string, runtime: any }} runCtx
   * @param {{ patch: any, plan: any, selectedOpIds?: readonly string[] }} input
   */
  async function commitPatch(runCtx, input) {
    const db = database()
    const dir = workDir()
    const roomPath = runCtx?.roomPath || ''
    if (!db || !dir || !roomPath) {
      return { ok: false, appliedOpIds: [], skippedOpIds: [], issues: [{ code: 'workspace_unavailable', message: '工作目录或数据库不可用' }], undoSteps: 0, warnings: [] }
    }
    if (!isPlainObject(input?.patch) || !isPlainObject(input?.plan)) {
      return { ok: false, appliedOpIds: [], skippedOpIds: [], issues: [{ code: 'proposal_missing', message: '缺少待提交的变更建议' }], undoSteps: 0, warnings: [] }
    }
    const baseMeta = readMetaSafe(db, dir, roomPath)
    let flow = dbMetaToFlow(baseMeta)
    let nodes = flow.nodes
    let edges = flow.edges
    const storeApi = {
      getState: () => ({ nodes, edges }),
      /** @param {any[]} next */
      setNodes: (next) => { nodes = next },
      /** @param {any[]} next */
      setEdges: (next) => { edges = next },
    }
    const storage = documentStorage()
    const api = createWorkspaceApi({
      storeApi,
      roomPath,
      roomRev: 0,
      documents: [],
      // 主进程不维护渲染层撤销栈：整批写盘失败由文档预校验 + 文档撤销检查点（§9 D5-B）
      // 回滚到提交前 revision；成功提交后渲染层在收到提交成功事件后自行刷新房间。
      history: { begin() {}, end() {}, abort() {} },
      storage: {
        saveGraphDebounced: undefined,
        flushGraphSave: async (/** @type {string} */ _target, /** @type {() => any} */ build) => {
          const nextMeta = build()
          db.writeGraphMeta(dir, roomPath, nextMeta)
        },
      },
      documentStorage: storage,
      // 主进程提交没有 debounce 自动保存重试：图落盘失败必须整批回滚并返回失败。
      flushFailureIsFatal: true,
      dirPath: roomPath,
      buildMeta: (/** @type {any[]} */ currentNodes, /** @type {any[]} */ currentEdges) => flowToDbMeta(currentNodes, currentEdges, baseMeta),
      guard: () => true,
      logger: (/** @type {string} */ actionId, /** @type {Record<string, unknown>} */ detail) => {
        try { deps.log?.(actionId, detail) } catch { /* 日志不可用不阻断提交 */ }
      },
    })
    try {
      const result = await commitAgentPatch(
        input.patch,
        input.plan,
        Array.isArray(input.selectedOpIds) ? input.selectedOpIds.map(String) : [],
        api,
      )
      return result
    } catch (error) {
      return {
        ok: false,
        appliedOpIds: [],
        skippedOpIds: [],
        issues: [{ code: readErrorCode(error), message: error instanceof Error ? error.message : String(error) }],
        undoSteps: 0,
        warnings: [],
      }
    }
  }

  /**
   * 主进程工具执行（替代 renderer piToolEndpoint.handleToolRequest 的执行段）。
   * @param {{ runtime: any, allowedIds: ReadonlySet<string>, callId: string, name: string, params?: unknown }} input
   */
  async function executeTool(input) {
    const started = Date.now()
    const callId = String(input?.callId ?? '')
    const name = String(input?.name ?? '')
    const args = JSON.stringify(isPlainObject(input?.params) ? input.params : {})
    try {
      const result = await executeToolCall({
        call: { id: callId, name, arguments: args },
        runtime: input.runtime,
        allowedIds: input.allowedIds,
      })
      const outcome = isPlainObject(result?.outcome) ? result.outcome : { kind: 'error' }
      const ops = outcome.kind === 'patch' && Array.isArray(outcome.ops) ? outcome.ops : []
      const outcomeKind = outcome.kind === 'patch' ? 'patch'
        : outcome.kind === 'error' ? 'error'
          : outcome.kind === 'delegate' ? 'delegate' : 'result'
      return {
        callId,
        toolId: typeof result?.toolId === 'string' && result.toolId ? result.toolId : name,
        outcomeKind,
        content: typeof result?.content === 'string' ? result.content : '',
        isError: outcome.kind === 'error',
        ops,
        references: Array.isArray(result?.references) ? result.references : [],
        plan: Array.isArray(result?.plan) ? result.plan : undefined,
        delegation: result?.delegation,
        durationMs: Date.now() - started,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '工具执行失败'
      return {
        callId,
        toolId: name,
        outcomeKind: 'error',
        content: JSON.stringify({ error: { code: 'tool_execution_failed', message } }),
        isError: true,
        ops: [],
        references: [],
        durationMs: Date.now() - started,
      }
    }
  }

  return {
    createRuntime,
    proposePatch,
    commitPatch,
    executeTool,
    describeDocuments,
  }
}

/**
 * 保留 AgentPatchError 的精确错误码（如 snapshot_stale / op_blocked），其余异常统一 commit_failed。
 * @param {unknown} error
 */
function readErrorCode(error) {
  return isPlainObject(error) && typeof error.code === 'string' && error.code ? error.code : 'commit_failed'
}

/**
 * @param {any} db
 * @param {string} dir
 * @param {string} roomPath
 */
function readMetaSafe(db, dir, roomPath) {
  try {
    return db.readGraphMeta(dir, roomPath) || { children: {}, edges: [] }
  } catch {
    return { children: {}, edges: [] }
  }
}

/**
 * 把渲染层下发的函数名白名单（document_read）转成工具 id 集合（document.read）。
 * @param {unknown} payload
 * @returns {Set<string>}
 */
export function buildAllowedToolIdSet(payload) {
  const source = isPlainObject(payload) ? payload : {}
  /** @type {Set<string>} */
  const ids = new Set()
  const allowed = Array.isArray(source.allowedToolIds) ? source.allowedToolIds : []
  for (const id of allowed) {
    if (typeof id === 'string' && id.trim()) ids.add(id.trim())
  }
  if (ids.size === 0) {
    const definitions = Array.isArray(source.toolDefinitions) ? source.toolDefinitions : []
    for (const entry of definitions) {
      const name = isPlainObject(entry) && isPlainObject(entry.function) && typeof entry.function.name === 'string'
        ? entry.function.name
        : ''
      const toolId = name ? functionNameToToolId(name) : ''
      if (toolId) ids.add(toolId)
    }
  }
  return ids
}
