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
 *     回调后降为纯底色壳（保留锚点壳 / 视觉壳 / Handle，不挂标题 / 描边）；
 *   - 被淘汰卡片进入 waitlist，视口平移 / 缩放（scope.subscribe 的 transform 变化）
 *     时按最新距视口中心距离重新评估，必要时与最远活跃卡片互换并调用 `restore()`；
 *   - 租约幂等：重复 acquire 同一 nodeId 只更新 priority / 回调；释放只删自己那一份；
 *   - 选中 / 连线目标节点由调用方直接跳过预算（不占名额、恒完整渲染）。
 *
 * 本模块刻意是**纯 TS**（不 import React / DOM），门禁脚本可直接在 Node 里真跑淘汰语义。
 */

/** 每个 scope 同时保留完整 L2 骨架的卡片上限。 */
export const FAR_VIEW_DETAIL_MAX_ACTIVE = 96
/**
 * 视口平移后的互换滞回：只有「被淘汰卡片」比「最远活跃卡片」近出视口对角线
 * 的这个比例，才批量互换细节名额。没有滞回时，每帧平移都会在 96 名边界反复
 * 换卡拉起几十次 DOM 结构变更，paint / Layerize 与 React 提交都随帧发生。
 */
export const FAR_VIEW_REBALANCE_HYSTERESIS_RATIO = 0.1

export interface FarViewDetailLeaseOptions {
  /** 被淘汰后重新获得名额时的回调（宿主应恢复完整 L2 骨架渲染）。 */
  restore?: () => void
  /** 新租约直接被接纳为活跃完整骨架时的回调（宿主可能默认按骨架渲染）。 */
  onActive?: () => void
  width?: number
  height?: number
}

interface DetailLease {
  /** 距视口中心的世界坐标距离：越大越远，优先被淘汰。 */
  priority: number
  /** 通知宿主降为纯底色壳（必须幂等：预算侧已经把它从表里摘掉了）。 */
  demote: () => void
  restore?: () => void
  width: number
  height: number
}

interface ScopeState {
  leases: Map<string, DetailLease>
  demoted: Map<string, DetailLease>
  unsubscribe: (() => void) | null
  cancelScheduled: (() => void) | null
  lastCenterX?: number
  lastCenterY?: number
  lastZoom?: number
}

const scopes = new Map<object, ScopeState>()
let evictedTotal = 0

/**
 * React Flow 的 `useStoreApi()` 每次调用都会 useMemo 出一个新的
 * `{ getState, setState, subscribe }` 包装对象（同一个底层 store 的 getState
 * 引用是稳定的）。卡片各自拿自己的包装对象当 scope 会让每张卡退化成独立预算域：
 * 上限失效，且每帧 transform 触发 N 份 subscribe → N 个 rAF 回调。
 * 这里按稳定的 `getState` 函数引用归一到同一个 scope。
 */
const canonicalScopeByGetState = new WeakMap<object, object>()
function canonicalScope(scope: object): object {
  const getState = (scope as { getState?: unknown }).getState
  if (typeof getState !== 'function') return scope
  const existing = canonicalScopeByGetState.get(getState as object)
  if (existing) return existing
  canonicalScopeByGetState.set(getState as object, scope)
  return scope
}

/** 当前保留完整骨架的卡片数；不传 scope 时返回所有 scope 的合计。 */
export function activeFarViewDetailCount(scope?: object): number {
  if (scope) return scopes.get(canonicalScope(scope))?.leases.size ?? 0
  let total = 0
  for (const state of scopes.values()) total += state.leases.size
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

function releaseLease(scope: object, state: ScopeState, nodeId: string, lease: DetailLease): void {
  let removed = false
  if (state.leases.get(nodeId) === lease) {
    state.leases.delete(nodeId)
    removed = true
  }
  if (state.demoted.get(nodeId) === lease) {
    state.demoted.delete(nodeId)
    removed = true
  }
  if (!removed || state.leases.size > 0 || state.demoted.size > 0) return
  state.cancelScheduled?.()
  state.cancelScheduled = null
  state.unsubscribe?.()
  state.unsubscribe = null
  if (scopes.get(scope) === state) scopes.delete(scope)
}

function priorityOf(scope: object, nodeId: string, lease: DetailLease): number | null {
  const source = scope as { getState?: () => unknown }
  if (typeof source.getState !== 'function') return null
  let state: {
    nodeLookup?: Map<string, { internals?: { positionAbsolute?: { x: number; y: number }; userNode?: { measured?: { width?: number; height?: number } } } }>
    transform?: [number, number, number]
    width?: number
    height?: number
  }
  try {
    state = (source.getState() ?? {}) as typeof state
  } catch {
    return null
  }
  const internals = state.nodeLookup?.get(nodeId)?.internals
  const position = internals?.positionAbsolute
  if (!position) return 0
  const transform = state.transform ?? [0, 0, 1]
  const zoom = transform[2] || 1
  const centerX = ((state.width ?? 0) / 2 - transform[0]) / zoom
  const centerY = ((state.height ?? 0) / 2 - transform[1]) / zoom
  const measuredWidth = internals?.userNode?.measured?.width ?? lease.width
  const measuredHeight = internals?.userNode?.measured?.height ?? lease.height
  return Math.hypot(
    position.x + measuredWidth / 2 - centerX,
    position.y + measuredHeight / 2 - centerY,
  )
}

function scheduleRebalance(scope: object, state: ScopeState): void {
  if (state.cancelScheduled) return
  let settled = false
  const run = () => {
    if (settled) return
    settled = true
    state.cancelScheduled = null
    rebalanceScope(scope, state)
  }
  if (typeof requestAnimationFrame === 'function') {
    const id = requestAnimationFrame(run)
    state.cancelScheduled = () => {
      if (settled) return
      settled = true
      cancelAnimationFrame(id)
      state.cancelScheduled = null
    }
  } else {
    const id = setTimeout(run, 0)
    state.cancelScheduled = () => {
      if (settled) return
      settled = true
      clearTimeout(id)
      state.cancelScheduled = null
    }
  }
}

function attachTicker(scope: object, state: ScopeState): void {
  const source = scope as {
    subscribe?: (listener: (next: unknown, prev: unknown) => void) => unknown
    getState?: () => unknown
  }
  if (typeof source.subscribe !== 'function' || typeof source.getState !== 'function') return
  try {
    const unsubscribe = source.subscribe((next, prev) => {
      const nextTransform = next && typeof next === 'object' ? (next as { transform?: unknown }).transform : null
      const prevTransform = prev && typeof prev === 'object' ? (prev as { transform?: unknown }).transform : null
      if (nextTransform === prevTransform) return
      scheduleRebalance(scope, state)
    })
    state.unsubscribe = typeof unsubscribe === 'function' ? unsubscribe as () => void : null
  } catch {
    state.unsubscribe = null
  }
}

function ensureScope(scope: object): ScopeState {
  scope = canonicalScope(scope)
  let state = scopes.get(scope)
  if (!state) {
    state = { leases: new Map(), demoted: new Map(), unsubscribe: null, cancelScheduled: null }
    scopes.set(scope, state)
    attachTicker(scope, state)
  }
  return state
}

interface ViewportGeometry {
  centerX: number
  centerY: number
  zoom: number
  diagonal: number
}

function readViewportGeometry(scope: object): ViewportGeometry | null {
  const source = scope as { getState?: () => unknown }
  if (typeof source.getState !== 'function') return null
  try {
    const state = (source.getState() ?? {}) as {
      width?: number
      height?: number
      transform?: [number, number, number]
    }
    const zoom = state.transform?.[2] || 1
    if (!Number.isFinite(zoom) || zoom <= 0) return null
    const width = state.width ?? 0
    const height = state.height ?? 0
    const [tx, ty] = state.transform ?? [0, 0, 1]
    return {
      centerX: (width / 2 - tx) / zoom,
      centerY: (height / 2 - ty) / zoom,
      zoom,
      diagonal: Math.hypot(width / zoom, height / zoom),
    }
  } catch {
    return null
  }
}

function rebalanceScope(scope: object, state: ScopeState, force = false): void {
  const view = readViewportGeometry(scope)
  if (!force && view
    && state.lastZoom === view.zoom
    && state.lastCenterX !== undefined
    && state.lastCenterY !== undefined) {
    const moved = Math.hypot(view.centerX - state.lastCenterX, view.centerY - state.lastCenterY)
    const minMove = view.diagonal * FAR_VIEW_REBALANCE_HYSTERESIS_RATIO * 0.4
    if (moved < minMove) return
  }
  if (view) {
    state.lastCenterX = view.centerX
    state.lastCenterY = view.centerY
    state.lastZoom = view.zoom
  }
  for (const [id, lease] of state.leases) {
    const next = priorityOf(scope, id, lease)
    if (next !== null) lease.priority = normalizePriority(next)
  }
  for (const [id, lease] of state.demoted) {
    const next = priorityOf(scope, id, lease)
    if (next !== null) lease.priority = normalizePriority(next)
  }
  while (state.leases.size < FAR_VIEW_DETAIL_MAX_ACTIVE && state.demoted.size > 0) {
    let bestId: string | null = null
    let bestPriority = Number.POSITIVE_INFINITY
    for (const [id, lease] of state.demoted) {
      if (lease.priority < bestPriority) {
        bestPriority = lease.priority
        bestId = id
      }
    }
    if (bestId === null) break
    const lease = state.demoted.get(bestId)
    if (!lease) continue
    state.demoted.delete(bestId)
    state.leases.set(bestId, lease)
    lease.restore?.()
  }
  // 视口变化后，让被淘汰但明显更靠近中心的卡片与当前最远活跃卡片互换，避免永久
  // 骨架化；滞回阈值避免平移每帧在名额边界抖换卡片（DOM 结构 / paint 抖动）。
  const hysteresis = (view?.diagonal ?? 0) * FAR_VIEW_REBALANCE_HYSTERESIS_RATIO
  let guard = 0
  while (state.leases.size > 0 && state.demoted.size > 0 && guard < FAR_VIEW_DETAIL_MAX_ACTIVE * 2) {
    guard += 1
    let farId: string | null = null
    let farPriority = Number.NEGATIVE_INFINITY
    for (const [id, lease] of state.leases) {
      if (lease.priority > farPriority) {
        farPriority = lease.priority
        farId = id
      }
    }
    let nearId: string | null = null
    let nearPriority = Number.POSITIVE_INFINITY
    for (const [id, lease] of state.demoted) {
      if (lease.priority < nearPriority) {
        nearPriority = lease.priority
        nearId = id
      }
    }
    if (farId === null || nearId === null || farPriority - nearPriority <= hysteresis) break
    const farLease = state.leases.get(farId)
    const nearLease = state.demoted.get(nearId)
    if (!farLease || !nearLease) break
    state.leases.delete(farId)
    state.demoted.set(farId, farLease)
    state.demoted.delete(nearId)
    state.leases.set(nearId, nearLease)
    evictedTotal += 1
    farLease.demote()
    nearLease.restore?.()
  }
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
  options: FarViewDetailLeaseOptions = {},
): () => void {
  scope = canonicalScope(scope)
  const state = ensureScope(scope)
  const normalized = normalizePriority(priority)
  const width = Math.max(0, Number(options.width) || 0)
  const height = Math.max(0, Number(options.height) || 0)
  const existing = state.leases.get(nodeId)
  if (existing) {
    // 重复申请：换一张新租约对象替换旧表项，不占新名额、不触发淘汰。
    // 旧 release 闭包按身份比对自然失效，不会误删新租约。
    const renewed: DetailLease = {
      priority: normalized,
      demote,
      restore: options.restore ?? existing.restore,
      width: width || existing.width,
      height: height || existing.height,
    }
    state.leases.set(nodeId, renewed)
    return () => releaseLease(scope, state, nodeId, renewed)
  }
  /**
   * 尝试把租约接纳入活跃池；返回释放函数，未接纳时返回 null（调用方决定放等待表）。
   * 名额已满时新进入视野的卡片通常离中心更远，不能无条件抢走活跃名额（否则每挂载
   * 一个边缘节点就淘汰一张中心卡，骨架结构每帧来回切换）；只有明显更靠近中心时
   * 才替换最远活跃卡。
   */
  const admitLease = (candidate: DetailLease, restored: boolean): (() => void) | null => {
    if (state.leases.size < FAR_VIEW_DETAIL_MAX_ACTIVE) {
      state.leases.set(nodeId, candidate)
      if (restored) candidate.restore?.()
      options.onActive?.()
      return () => releaseLease(scope, state, nodeId, candidate)
    }
    let farId: string | null = null
    let farPriority = Number.NEGATIVE_INFINITY
    for (const [id, activeLease] of state.leases) {
      if (activeLease.priority > farPriority) {
        farPriority = activeLease.priority
        farId = id
      }
    }
    const hysteresis = (readViewportGeometry(scope)?.diagonal ?? 0) * FAR_VIEW_REBALANCE_HYSTERESIS_RATIO
    if (farId === null || candidate.priority + hysteresis >= farPriority) return null
    const victim = state.leases.get(farId)
    if (victim) {
      state.leases.delete(farId)
      state.demoted.set(farId, victim)
      evictedTotal += 1
      victim.demote()
    }
    state.leases.set(nodeId, candidate)
    if (restored) candidate.restore?.()
    options.onActive?.()
    return () => releaseLease(scope, state, nodeId, candidate)
  }
  const demotedExisting = state.demoted.get(nodeId)
  if (demotedExisting) {
    state.demoted.delete(nodeId)
    const renewed: DetailLease = {
      priority: normalized,
      demote,
      restore: options.restore ?? demotedExisting.restore,
      width: width || demotedExisting.width,
      height: height || demotedExisting.height,
    }
    // 重新进入活跃池也必须遵守上限：名额已满时按同一滞回规则决定是否替换
    // 最远活跃卡，否则直接放回等待表（不能把 leases 推到 96 以上）。
    const release = admitLease(renewed, true)
    if (release) return release
    state.demoted.set(nodeId, renewed)
    return () => releaseLease(scope, state, nodeId, renewed)
  }
  const lease: DetailLease = { priority: normalized, demote, restore: options.restore, width, height }
  const release = admitLease(lease, false)
  if (release) return release
  state.demoted.set(nodeId, lease)
  lease.demote()
  return () => releaseLease(scope, state, nodeId, lease)
}

/** 只更新淘汰优先级（节点拖拽 / 视口移动后调用），不重挂卡片。 */
export function updateFarViewDetailPriority(scope: object, nodeId: string, priority: number): void {
  scope = canonicalScope(scope)
  const state = scopes.get(scope)
  if (!state) return
  const lease = state.leases.get(nodeId) ?? state.demoted.get(nodeId)
  if (!lease) return
  lease.priority = normalizePriority(priority)
  if (state.demoted.size > 0) rebalanceScope(scope, state, true)
}

/** 测试 / 门禁用：清空登记表与计数，避免跨用例串味。 */
export function resetFarViewDetailBudget(): void {
  for (const state of scopes.values()) {
    state.cancelScheduled?.()
    state.unsubscribe?.()
  }
  scopes.clear()
  evictedTotal = 0
}
