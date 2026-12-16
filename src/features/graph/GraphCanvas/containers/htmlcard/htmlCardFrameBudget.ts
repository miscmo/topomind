/**
 * HTML 卡片 iframe 挂载预算与淘汰。
 *
 * 卡片是**保留模式**的跨源 iframe：内存随节点数线性增长，而且不像 canvas 那样画完
 * 只剩位图 —— 每个存活的 iframe 都带着一整份 JS 上下文。这是本方案唯一的性能风险，
 * 因此必须有一个跨实例的硬上限，而不是指望「房间里不会有那么多卡片」。
 *
 * 语义：
 *   - 同时存活的 iframe 数有硬上限 `HTMLCARD_MAX_ACTIVE_FRAMES`；
 *   - 超出时淘汰 **priority 最大**（= 距视口中心最远）的那一张，被淘汰方收到
 *     `evict()` 回调后卸载 iframe、只保留摘要（原始 html 仍在磁盘上，绝不丢）；
 *   - 租约是幂等的：重复 acquire 同一个 documentId 只更新 priority / 回调，
 *     释放时也只删自己那一份，不会误删后来者。
 *
 * 【2026-12-16 画布常驻挂载】预算改为**按 scope（= 每个标签页的 graph store 实例）隔离**。
 * 此前是全局一张表：标签页失活时整张画布会被卸载，所以「全局」等价于「当前标签页」。
 * 画布改为常驻后，全局表会让后台标签页的卡片与用户正在看的卡片抢同一个 24 名额 ——
 * 后台卡片按自己的视口算出的 priority 可能更小，于是把前台卡片挤成「已暂停渲染」占位。
 * 隔离后每个标签页各自保有一份预算：切换标签页不会互相淘汰，卡片原地存活。
 * 代价是内存上界变成「标签页数 × 上限」，换来的是切换零重建。
 *
 * 本模块刻意是**纯 TS**（不 import React / storage / DOM），门禁脚本可以直接在 Node
 * 里真跑它的淘汰语义 —— 淘汰逻辑写错了不会有任何报错，只会在大房间里悄悄把用户
 * 正在看的卡片卸掉。
 */

/** 同时存活的卡片 iframe 上限（**每个 scope**）。超出后按「距视口中心距离」淘汰最远者。 */
export const HTMLCARD_MAX_ACTIVE_FRAMES = 24

/**
 * 远景 LOD 阈值：缩放低于它就不挂 iframe，只给摘要。
 *
 * 远景下卡片只有几十个像素，iframe 里的内容既看不清又要占一整份 JS 上下文；
 * 摘要反而更可读。刻意选得比「看不清」更早一点：LOD 切换会卸载 / 重挂 iframe，
 * 频繁跨越阈值比一直挂着更糟。
 */
export const HTMLCARD_LOD_MIN_ZOOM = 0.35

interface FrameLease {
  /** 越大越容易被淘汰；0 = 正在交互，绝不淘汰。 */
  priority: number
  /** 通知宿主卸载 iframe（保留摘要）。必须幂等：预算侧已经把它从表里摘掉了。 */
  evict: () => void
}

/**
 * scope → (documentId → 租约)。scope 用对象身份（graph store api）而不是字符串，
 * 免得为了拿 tabId 再穿一层 context；每个标签页一个 store 实例，天然隔离。
 */
const scopes = new Map<object, Map<string, FrameLease>>()
let evictedTotal = 0

/** 当前存活的 iframe 数；不传 scope 时返回所有 scope 的合计（指标用）。 */
export function activeFrameCount(scope?: object): number {
  if (scope) return scopes.get(scope)?.size ?? 0
  let total = 0
  for (const leases of scopes.values()) total += leases.size
  return total
}

/** 会话累计淘汰次数（跨 scope 合计）。 */
export function evictedFrameCount(): number {
  return evictedTotal
}

function evictFarthest(leases: Map<string, FrameLease>): boolean {
  let victimId: string | null = null
  let victimPriority = Number.NEGATIVE_INFINITY
  for (const [id, lease] of leases) {
    if (lease.priority > victimPriority) {
      victimPriority = lease.priority
      victimId = id
    }
  }
  if (victimId === null) return false
  const victim = leases.get(victimId)
  leases.delete(victimId)
  evictedTotal += 1
  // 先摘表再回调：evict() 会让宿主 setState → 触发它自己的 cleanup → 再次 release，
  // 顺序反了就会把刚换上的新租约一起删掉。
  victim?.evict()
  return true
}

/**
 * 申请一个 iframe 租约；返回释放函数。
 *
 * @param scope      隔离域（每个标签页的 graph store api）；淘汰只发生在同一 scope 内
 * @param documentId 卡片文档 id（同一文档只有一个 iframe，天然去重）
 * @param priority   距视口中心的距离（flow 坐标）；选中 / 交互中的卡片传 0
 * @param evict      被淘汰时的回调
 */
export function acquireFrameLease(
  scope: object,
  documentId: string,
  priority: number,
  evict: () => void,
): () => void {
  let leases = scopes.get(scope)
  if (!leases) {
    leases = new Map()
    scopes.set(scope, leases)
  }
  const table = leases
  const normalized = Number.isFinite(priority) ? Math.max(0, priority) : Number.MAX_SAFE_INTEGER
  const existing = table.get(documentId)
  if (existing) {
    existing.priority = normalized
    existing.evict = evict
    return () => {
      if (table.get(documentId) === existing) {
        table.delete(documentId)
        // 空表及时摘掉：标签页关闭后不留任何强引用。
        if (table.size === 0 && scopes.get(scope) === table) scopes.delete(scope)
      }
    }
  }
  // 预留一个位置：先腾位置再入表，保证表大小任何时刻都不超过上限。
  while (table.size >= HTMLCARD_MAX_ACTIVE_FRAMES && evictFarthest(table)) {
    // evictFarthest 返回 false 表示表已空（理论上不会发生，防御性兜底）
  }
  const lease: FrameLease = { priority: normalized, evict }
  table.set(documentId, lease)
  return () => {
    if (table.get(documentId) === lease) {
      table.delete(documentId)
      if (table.size === 0 && scopes.get(scope) === table) scopes.delete(scope)
    }
  }
}

/** 只更新淘汰优先级（选中态变化 / 视口移动后调用），不重挂 iframe。 */
export function updateFramePriority(scope: object, documentId: string, priority: number): void {
  const lease = scopes.get(scope)?.get(documentId)
  if (!lease) return
  lease.priority = Number.isFinite(priority) ? Math.max(0, priority) : Number.MAX_SAFE_INTEGER
}

/** 测试 / 门禁用：清空登记表与计数，避免跨用例串味。 */
export function resetFrameBudget(): void {
  scopes.clear()
  evictedTotal = 0
}
