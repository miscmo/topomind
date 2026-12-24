/**
 * 节点选中（node_select）链路的分段归因记录通道（零依赖纯函数，门禁可 esbuild 真跑）。
 *
 * 一次选中要跨过五段才能把「首屏内容可用」交付给用户：
 *   1. clickToSelectCommit —— 点击事件 → 画布选中状态同步提交（selectNode 写 store）；
 *   2. detailEffectStart  —— 点击 → 右栏详情会话读 effect 真正开始（React 调度 /
 *      延迟值 useDeferredValue / 整棵详情树渲染的排队时间都在这一段）；
 *   3. readIpcQueue       —— 读盘 IPC 的排队 + 传输开销（RTT − 主进程 handler 自报耗时）；
 *   4. readIpcHandler     —— 主进程 db:readTopoDocument handler 内 computeMs（SQLite 读 + JSON.parse）；
 *   5. editorMount        —— 正文就绪 → 编辑器（BlockNote 等）真实挂载提交完成。
 *
 * 0 号样本（任何一段都可能是 7s）只有拆开才能归因：本模块负责跨组件传递
 * 「点击起点 / 选中提交耗时 / 编辑器挂载完成」三类事件，会话层在挂载完成后
 * 一次性上报带全部段值的 node_select 样本。
 */

/** 点击起点到选中提交的记录；由事件层写、详情会话层一次性领取。 */
export interface NodeSelectClickRecord {
  nodeId: string
  /** 点击处理入口时刻（performance.now 时基），与 markPerformanceMetricStart 同刻。 */
  clickAt: number
  /** 点击到 selectNode 同步提交完成的耗时（ms）。 */
  selectCommitMs?: number
}

export interface NodeSelectEditorMountResult {
  /** 编辑器真实挂载完成的时刻（performance.now 时基）；未挂载时为 null。 */
  mountedAt: number | null
  /** true 表示在超时窗口内始终没有等到挂载信号。 */
  timedOut: boolean
  /** true 表示该文档明确不会挂载编辑器（已下线类型 / 无文档），链路提前收口。 */
  skipped: boolean
}

/** 点击起点与 markPerformanceMetricStart 只差一次函数调用，容差远小于用户操作间隔。 */
const CLICK_MATCH_TOLERANCE_MS = 50
const MAX_EDITOR_MOUNT_RECORDS = 32

let activeClick: NodeSelectClickRecord | null = null

/** 点击处理入口调用：登记本次选中的起点。 */
export function beginNodeSelectClick(nodeId: string, at: number): void {
  activeClick = { nodeId, clickAt: at }
}

/** `ops.selectNode(nodeId)` 返回后调用：记录点击到选中状态提交的同步耗时。 */
export function recordNodeSelectSelectCommit(nodeId: string, commitMs: number): void {
  if (!activeClick || activeClick.nodeId !== nodeId) return
  activeClick.selectCommitMs = Number.isFinite(commitMs) ? Math.max(0, commitMs) : 0
}

/**
 * 详情会话的选中 effect 领取与 startedAt（性能指标起点）对应的点击记录。
 * 领取即清空，避免同一份记录串到后续非点击触发的选中上。
 */
export function takeNodeSelectClick(nodeId: string, startedAt: number): NodeSelectClickRecord | null {
  const record = activeClick
  if (!record || record.nodeId !== nodeId) return null
  if (Math.abs(startedAt - record.clickAt) > CLICK_MATCH_TOLERANCE_MS) return null
  activeClick = null
  return record
}

interface EditorMountWaiter {
  sinceAt: number
  resolve: (result: NodeSelectEditorMountResult) => void
  timer: ReturnType<typeof setTimeout> | null
}

const editorMountWaiters = new Map<string, Set<EditorMountWaiter>>()
const editorMountRecords = new Map<string, number>()

function settleWaiter(waiter: EditorMountWaiter, result: NodeSelectEditorMountResult): void {
  if (waiter.timer !== null) {
    clearTimeout(waiter.timer)
    waiter.timer = null
  }
  waiter.resolve(result)
}

/**
 * 会话层在正文就绪后调用：等待同一文档的编辑器真实挂载。
 * sinceAt 传本次选中的起点（点击时刻），比编辑器挂载只认「本次选中之后」的信号。
 */
export function waitForNodeSelectEditorMount(
  documentKey: string,
  sinceAt: number,
  timeoutMs: number,
): { promise: Promise<NodeSelectEditorMountResult>; cancel: () => void } {
  const immediate = editorMountRecords.get(documentKey)
  if (immediate !== undefined && immediate >= sinceAt) {
    return {
      promise: Promise.resolve({ mountedAt: immediate, timedOut: false, skipped: false }),
      cancel: () => {},
    }
  }
  const waiters = editorMountWaiters.get(documentKey)
  const deferred: {
    resolve?: (result: NodeSelectEditorMountResult) => void
    waiter?: EditorMountWaiter
  } = {}
  const promise = new Promise<NodeSelectEditorMountResult>((resolve) => {
    deferred.resolve = resolve
  })
  const timer = setTimeout(() => {
    const current = deferred.waiter
    if (!current) return
    const group = editorMountWaiters.get(documentKey)
    if (group) {
      group.delete(current)
      if (group.size === 0) editorMountWaiters.delete(documentKey)
    }
    current.timer = null
    current.resolve({ mountedAt: null, timedOut: true, skipped: false })
  }, Math.max(0, timeoutMs))
  const waiter: EditorMountWaiter = {
    sinceAt,
    resolve: (result) => {
      deferred.resolve?.(result)
    },
    timer,
  }
  deferred.waiter = waiter
  if (waiters) waiters.add(waiter)
  else editorMountWaiters.set(documentKey, new Set([waiter]))
  return {
    promise,
    cancel: () => {
      const group = editorMountWaiters.get(documentKey)
      if (group) {
        group.delete(waiter)
        if (group.size === 0) editorMountWaiters.delete(documentKey)
      }
      settleWaiter(waiter, { mountedAt: null, timedOut: false, skipped: true })
    },
  }
}

/**
 * 编辑器子树真实提交（懒加载完成且 BlockNote 等初始化完成后的 effect）时调用。
 */
export function notifyNodeSelectEditorMounted(documentKey: string, at: number = performance.now()): void {
  if (!documentKey) return
  editorMountRecords.set(documentKey, at)
  if (editorMountRecords.size > MAX_EDITOR_MOUNT_RECORDS) {
    const oldest = editorMountRecords.keys().next().value
    if (typeof oldest === 'string') editorMountRecords.delete(oldest)
  }
  const waiters = editorMountWaiters.get(documentKey)
  if (!waiters) return
  let settled = false
  for (const waiter of [...waiters]) {
    if (at < waiter.sinceAt) continue
    waiters.delete(waiter)
    settleWaiter(waiter, { mountedAt: at, timedOut: false, skipped: false })
    settled = true
  }
  if (settled && waiters.size === 0) editorMountWaiters.delete(documentKey)
}

/** 文档明确没有可挂载的编辑器（已下线类型 / 无文档）时调用：提前结束等待。 */
export function skipNodeSelectEditorMount(documentKey: string): void {
  if (!documentKey) return
  const waiters = editorMountWaiters.get(documentKey)
  if (!waiters) return
  editorMountWaiters.delete(documentKey)
  for (const waiter of [...waiters]) {
    settleWaiter(waiter, { mountedAt: null, timedOut: false, skipped: true })
  }
}
