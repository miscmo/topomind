/**
 * 远景节点细节挂载硬预算（2026-12-22）。
 *
 * 【为什么需要】30% 远景下视口里可能同时挂载数百张卡片；即使 L2 远景档已卸掉正文 /
 * 装饰 / 缩放控件，每张卡仍挂着标题、描边层与 Handle 元素。触控板连续平移时这些
 * DOM 的绘制与合成随节点数线性增长，是远景掉帧的主要来源。
 *
 * 语义（参照 htmlcard/htmlCardFrameBudget 的跨实例硬上限思路）：
 *   - 每个 scope（= 每个标签页的 ReactFlow store api 实例）同时最多保留
 *     `FAR_VIEW_DETAIL_MAX_ACTIVE` 张「完整 L2 骨架」卡片；
 *   - 超出时淘汰 priority 最大（= 距视口中心最远）的一张，被淘汰方收到 `demote()`
 *     回调后降为纯底色壳（只留锚点壳 + 视觉壳底色，不挂标题 / 描边 / Handle）；
 *   - 租约幂等：重复 acquire 同一 nodeId 只更新 priority / 回调；释放只删自己那一份；
 *   - 选中 / 连线目标节点由调用方直接跳过预算（不占名额、恒完整渲染）。
 *
 * 本模块刻意是**纯 TS**（不 import React / DOM），门禁脚本可直接在 Node 里真跑淘汰语义。
 */

/** 每个 scope 同时保留完整 L2 骨架的卡片上限。 */
export const FAR_VIEW_DETAIL_MAX_ACTIVE = 96

interface DetailLease {
  /** 距视口中心的世界坐标距离：越大越远，优先被淘汰。 */
  priority: number
  /** 通知宿主降为纯底色壳（必须幂等：预算侧已经把它从表里摘掉了）。 */
  demote: () => void
}

const scopes = new Map<object, Map<string, DetailLease>>()
let evictedTotal = 0

/** 当前保留完整骨架的卡片数；不传 scope 时返回所有 scope 的合计。 */
export function activeFarViewDetailCount(scope?: object): number {
  if (scope) return scopes.get(scope)?.size ?? 0
  let total = 0
  for (const leases of scopes.values()) total += leases.size
  return total
}

/** 会话累计降级次数（跨 scope 合计）。 */
export function evictedFarViewDetailCount(): number {
  return evictedTotal
}

function normalizePriority(priority: number): number {
  if (!Number.isFinite(priority)) return Number.MAX_SAFE_INTEGER
  return Math.max(0, priority)
}

function evictFarthest(leases: Map<string, DetailLease>): boolean {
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
  // 先摘表再回调：demote() 会让宿主 setState → 触发它自己的 cleanup → 再次 release，
  // 顺序反了就会把刚换上的新租约一起删掉。
  victim?.demote()
  return true
}

/**
 * 申请一张「完整 L2 骨架」租约；返回释放函数。
 *
 * @param scope    隔离域（每个标签页的 ReactFlow store api）
 * @param nodeId   节点 id
 * @param priority 距视口中心的世界坐标距离（越小越优先保留）
 * @param demote   被淘汰时的回调
 */
export function acquireFarViewDetailLease(
  scope: object,
  nodeId: string,
  priority: number,
  demote: () => void,
): () => void {
  let leases = scopes.get(scope)
  if (!leases) {
    leases = new Map()
    scopes.set(scope, leases)
  }
  const table = leases
  const normalized = normalizePriority(priority)
  const existing = table.get(nodeId)
  if (existing) {
    // 重复申请：换一张新租约对象替换旧表项，不占新名额、不触发淘汰。
    // 旧 release 闭包按身份比对自然失效，不会误删新租约。
    const renewed: DetailLease = { priority: normalized, demote }
    table.set(nodeId, renewed)
    return () => {
      if (table.get(nodeId) === renewed) {
        table.delete(nodeId)
        if (table.size === 0 && scopes.get(scope) === table) scopes.delete(scope)
      }
    }
  }
  // 预留一个位置：先腾位置再入表，保证表大小任何时刻都不超过上限。
  while (table.size >= FAR_VIEW_DETAIL_MAX_ACTIVE && evictFarthest(table)) {
    // evictFarthest 返回 false 表示表已空（理论上不会发生，防御性兜底）
  }
  const lease: DetailLease = { priority: normalized, demote }
  table.set(nodeId, lease)
  return () => {
    if (table.get(nodeId) === lease) {
      table.delete(nodeId)
      if (table.size === 0 && scopes.get(scope) === table) scopes.delete(scope)
    }
  }
}

/** 只更新淘汰优先级（节点拖拽 / 视口移动后调用），不重挂卡片。 */
export function updateFarViewDetailPriority(scope: object, nodeId: string, priority: number): void {
  const lease = scopes.get(scope)?.get(nodeId)
  if (!lease) return
  lease.priority = normalizePriority(priority)
}

/** 测试 / 门禁用：清空登记表与计数，避免跨用例串味。 */
export function resetFarViewDetailBudget(): void {
  scopes.clear()
  evictedTotal = 0
}
