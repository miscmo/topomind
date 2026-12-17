/**
 * 组 header 的 hover 判定（宿主几何版，单例）。
 *
 * 【为什么不能用 CSS `:hover`】header 画在组框**外侧上方**，隐藏态是
 * `visibility: hidden`（不可命中）。若靠 `:hover` 判定，「hover 才出现的 header」
 * 会死锁：指针要碰到 header 才会 hover，而 header 未 hover 时又不可命中 ——
 * 与容器节点控制层在跨源 iframe 上的死锁同源。
 *
 * 【判定口径】用宿主**最后一次可见的指针位置**做几何命中，命中面由订阅方给出
 * （= 组框矩形 ∪ header 条，等价于把框上沿上扩一个 header 高度）：
 *   - 指针在成员节点上移动 ⇒ 宿主照常收到 pointermove（成员是同源 DOM，
 *     不像跨源 iframe 会吞事件）⇒ hover 成立；
 *   - 指针移到 header 上 ⇒ 仍在扩展矩形内 ⇒ 状态保持，header 不会闪没；
 *   - 指针移出扩展矩形 / 离开窗口 / 窗口失焦 ⇒ 收起。
 *
 * 【为什么不在这里做命中】命中口径（最内层组、header 上扩）属于领域几何，
 * 由订阅方用 `resolveGroupAtPoint` 表达；这里只负责「单例监听 + rAF 节流 +
 * 变化才回调」，避免 N 个组各挂一套监听、也避免几何真源出现第二份。
 */
import { subscribeInput } from '../../../../shared/input/inputBus.ts'
interface GroupHoverEntry {
  resolve: (point: { x: number; y: number } | null) => string | null
  current: string | null
  notify: (groupId: string | null) => void
}

const entries = new Set<GroupHoverEntry>()
let installed = false
let frame = 0
let lastPoint: { x: number; y: number } | null = null
let unsubscribe: (() => void) | null = null

function evaluate(): void {
  frame = 0
  const point = lastPoint
  for (const entry of entries) {
    const next = entry.resolve(point)
    if (next === entry.current) continue
    entry.current = next
    entry.notify(next)
  }
}

function schedule(): void {
  if (frame || typeof requestAnimationFrame !== 'function') return
  frame = requestAnimationFrame(evaluate)
}

function onMove(event: PointerEvent): void {
  lastPoint = { x: event.clientX, y: event.clientY }
  schedule()
}

function onLeave(): void {
  lastPoint = null
  schedule()
}

/**
 * 【2026-12-16 输入总线】hover 只观测不仲裁：订阅 observer 档位，永不被消费标记挡住，
 * 也不再自己挂 window 捕获监听（那会让「谁先注册谁先赢」继续隐式存在）。
 */
function install(): void {
  if (installed || typeof window === 'undefined') return
  installed = true
  unsubscribe = subscribeInput<PointerEvent>({
    id: 'group-hover-tracker',
    phase: 'observer',
    types: ['pointermove', 'pointerdown', 'pointerleave', 'windowblur'],
    handle: (ctx) => {
      if (ctx.type === 'pointerleave' || ctx.type === 'windowblur') {
        onLeave()
        return
      }
      onMove(ctx.event as PointerEvent)
    },
  })
}

function uninstall(): void {
  if (!installed) return
  installed = false
  unsubscribe?.()
  unsubscribe = null
  if (frame) cancelAnimationFrame(frame)
  frame = 0
  lastPoint = null
}

/**
 * 订阅「当前指针落在哪个组内」。
 *
 * `resolve` 每次指针移动后被调用（rAF 节流），返回 null 表示不在任何组内；
 * 返回值变化时才回调 `notify`，所以拖组逐帧改组表不会引发高频重渲染。
 */
export function subscribeGroupHover(
  resolve: (point: { x: number; y: number } | null) => string | null,
  notify: (groupId: string | null) => void,
): () => void {
  const entry: GroupHoverEntry = { resolve, current: null, notify }
  entries.add(entry)
  install()
  return () => {
    entries.delete(entry)
    if (entries.size === 0) uninstall()
  }
}
