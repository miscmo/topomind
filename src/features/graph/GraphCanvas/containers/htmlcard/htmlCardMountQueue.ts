/**
 * HTML 卡片 iframe 的**串行挂载队列**。
 *
 * 背景（2026-12-16 实测，Electron 41 / Chromium 146）：
 *   - srcdoc 单张启动 ~80ms，且**几乎全是固定管线成本**（极简卡也要 70~85ms）；
 *   - blob URL 单张启动 ~11ms（p50），7 倍差距；
 *   - 但 24 张**一次性并发**插入只要 ~150ms，**分批**（每批 4 张 + rAF）反而要 2.3~3.1s。
 *     ⇒ 并发不是瓶颈，「让用户先看到东西」才是：一次性并发会把 N 张卡片的启动挤在同一帧，
 *       首张卡片要等全部排完队；分批则被 rAF 串行化，白白多等十几倍。
 *
 * 因此本队列的语义是「**一张一张来，但每张都很快**」：
 *   - 同一 scope（= 一个标签页）同一时刻只有 **1 张**卡片在启动；
 *   - 启动完成（卡片回传 boot / iframe load / 超时兜底）后立刻放行下一张；
 *   - 排队顺序 = 紧急（已选中 / 持有焦点）→ 视口内 → 从上到下 → 从左到右；
 *   - 卡片被卸载（滚出视口 / 节点删除）必须 cancel，绝不能占着名额不放。
 *
 * 「已放行」是**粘性**的：队列只管启动阶段的排队，卡片启动完就不再占用名额，
 * 之后的内容版本变化 / 心跳重载原地重挂，不需要重新排队（否则用户正在看的卡片会被排到最后）。
 *
 * 本模块刻意是**纯 TS**（不 import React / storage / DOM），门禁脚本可以在 Node 里
 * 真跑它的排序与放行语义 —— 队列写错了不会有任何报错，只会让卡片「永远不出现」。
 */

/** 单张卡片的启动名额超时：卡片脚本卡死时不能把整条队列堵死。 */
export const HTMLCARD_MOUNT_TIMEOUT_MS = 1500

/** 排队顺序：紧急 > 视口内 > 从上到下 > 从左到右。 */
export interface CardMountOrder {
  /** 已选中 / 持有键盘焦点：插队到最前（用户正在看它）。 */
  urgent: boolean
  /** 节点是否与视口相交。 */
  inView: boolean
  /** flow 坐标 y（越小越靠上）。 */
  y: number
  /** flow 坐标 x（越小越靠左）。 */
  x: number
}

interface PendingEntry {
  key: string
  order: CardMountOrder
  /** 登记序号：顺序完全相同时按先来后到，保证确定性。 */
  seq: number
  grant: () => void
}

interface ScopeQueue {
  pending: PendingEntry[]
  active: { key: string; timer: ReturnType<typeof setTimeout> } | null
  seq: number
  scheduled: ReturnType<typeof setTimeout> | null
}

const scopes = new Map<object, ScopeQueue>()

function getScope(scope: object): ScopeQueue {
  let queue = scopes.get(scope)
  if (!queue) {
    queue = { pending: [], active: null, seq: 0, scheduled: null }
    scopes.set(scope, queue)
  }
  return queue
}

/** 严格小于：a 是否应排在 b 之前。 */
function before(a: PendingEntry, b: PendingEntry): boolean {
  if (a.order.urgent !== b.order.urgent) return a.order.urgent
  if (a.order.inView !== b.order.inView) return a.order.inView
  if (a.order.y !== b.order.y) return a.order.y < b.order.y
  if (a.order.x !== b.order.x) return a.order.x < b.order.x
  return a.seq < b.seq
}

function pickNext(queue: ScopeQueue): PendingEntry | null {
  if (queue.pending.length === 0) return null
  let best = 0
  for (let i = 1; i < queue.pending.length; i += 1) {
    if (before(queue.pending[i], queue.pending[best])) best = i
  }
  const [entry] = queue.pending.splice(best, 1)
  return entry ?? null
}

function pump(scope: object, queue: ScopeQueue): void {
  queue.scheduled = null
  if (queue.active) return
  const next = pickNext(queue)
  if (!next) {
    // 队列空了就把 scope 条目摘掉：标签页关闭后不留强引用。
    if (scopes.get(scope) === queue) scopes.delete(scope)
    return
  }
  const timer = setTimeout(() => {
    // 超时兜底：卡片没回 boot 也不能把后面的人堵死。
    if (queue.active?.key === next.key) {
      queue.active = null
      schedule(scope, queue)
    }
  }, HTMLCARD_MOUNT_TIMEOUT_MS)
  queue.active = { key: next.key, timer }
  next.grant()
}

function schedule(scope: object, queue: ScopeQueue): void {
  if (queue.scheduled !== null) return
  // 延到下一个宏任务：同一次 commit 里所有卡片的登记先到齐，再按顺序挑人，
  // 否则「谁先跑 effect 谁先挂」会盖掉视口 / 位置排序。
  queue.scheduled = setTimeout(() => pump(scope, queue), 0)
}

/**
 * 申请一个启动名额；返回取消函数（组件卸载 / 不再需要 iframe 时必须调用）。
 *
 * @param scope 隔离域（每个标签页的 graph store api）
 * @param key   卡片文档 id（同一文档只有一个实例，天然去重）
 * @param order 排队顺序
 * @param grant 轮到本卡片时调用：宿主据此 setState 把 iframe 挂上
 */
export function requestCardMount(
  scope: object,
  key: string,
  order: CardMountOrder,
  grant: () => void,
): () => void {
  const queue = getScope(scope)
  const existing = queue.pending.find((entry) => entry.key === key)
  if (existing) {
    existing.order = order
    existing.grant = grant
  } else {
    queue.seq += 1
    queue.pending.push({ key, order, seq: queue.seq, grant })
  }
  schedule(scope, queue)
  let cancelled = false
  return () => {
    if (cancelled) return
    cancelled = true
    const index = queue.pending.findIndex((entry) => entry.key === key)
    if (index >= 0) queue.pending.splice(index, 1)
    // 已经轮到它但组件先卸载了：名额必须还回去，否则整条队列卡住。
    if (queue.active?.key === key) {
      clearTimeout(queue.active.timer)
      queue.active = null
      schedule(scope, queue)
    }
  }
}

/** 只更新排队顺序（选中态变化 / 视口变化后调用），不重新排队、不重挂。 */
export function updateCardMountOrder(scope: object, key: string, order: CardMountOrder): void {
  const entry = scopes.get(scope)?.pending.find((item) => item.key === key)
  if (entry) entry.order = order
}

/** 启动完成（收到 boot / iframe load / 出错）：把名额让给下一张。幂等。 */
export function releaseCardMount(scope: object, key: string): void {
  const queue = scopes.get(scope)
  if (!queue || queue.active?.key !== key) return
  clearTimeout(queue.active.timer)
  queue.active = null
  schedule(scope, queue)
}

/** 排队中的卡片数（不传 scope 时返回全部标签页合计）。 */
export function pendingCardMountCount(scope?: object): number {
  if (scope) return scopes.get(scope)?.pending.length ?? 0
  let total = 0
  for (const queue of scopes.values()) total += queue.pending.length
  return total
}

/** 当前正在启动的卡片 key（门禁 / 诊断用）。 */
export function activeCardMountKey(scope: object): string | null {
  return scopes.get(scope)?.active?.key ?? null
}

/** 测试 / 门禁用：清空全部队列与定时器，避免跨用例串味。 */
export function resetCardMountQueue(): void {
  for (const queue of scopes.values()) {
    if (queue.scheduled !== null) clearTimeout(queue.scheduled)
    if (queue.active) clearTimeout(queue.active.timer)
  }
  scopes.clear()
}
