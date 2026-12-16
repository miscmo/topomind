/**
 * 容器节点的 hover 判定（宿主几何版）。
 *
 * 【为什么不能用 CSS `:hover`】容器内容区可能是跨源 iframe（HTML 卡片）。指针一旦
 * 落进 iframe，父文档既收不到 `mouseleave`，**连 `:hover` 都不再成立**（实测：
 * 指针停在卡片 iframe 上时，祖先链的 `:hover` 全为 false）。于是「hover 才出现的
 * 控制层」会死锁：控制层在节点外侧环带上，指针要碰到它才会 hover，而它未 hover 时
 * 又不可命中 —— 用户永远看不到、也摸不到这条通道。
 *
 * 【判定口径】用宿主**最后一次可见的指针位置**做几何命中：
 *   - 指针在节点外扩矩形内（含内容区）⇒ hover 成立；
 *   - 指针进入 iframe 后宿主不再收到 pointermove，状态自然**保持**为 true
 *     （真实鼠标进入卡片必然先经过节点边界），控制层因此在卡片内交互时保持可见；
 *   - 指针移到节点外（宿主重新收到 pointermove）⇒ 立刻收起；
 *   - 指针离开窗口 / 窗口失焦 ⇒ 收起。
 *
 * 单例监听：全画布只有一个 window pointermove 监听，订阅者各自提供矩形测量函数，
 * 状态变化才回调，避免 N 个容器节点各挂一套监听。
 */

interface HoverEntry {
  measure: () => DOMRect | null
  padding: number
  inside: boolean
  notify: (inside: boolean) => void
}

const entries = new Set<HoverEntry>()
let installed = false
let frame = 0
let lastPoint: { x: number; y: number } | null = null

function evaluate(): void {
  frame = 0
  const point = lastPoint
  for (const entry of entries) {
    const rect = point ? entry.measure() : null
    const inside = Boolean(point && rect
      && point.x >= rect.left - entry.padding
      && point.x <= rect.right + entry.padding
      && point.y >= rect.top - entry.padding
      && point.y <= rect.bottom + entry.padding)
    if (inside === entry.inside) continue
    entry.inside = inside
    entry.notify(inside)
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

function install(): void {
  if (installed || typeof window === 'undefined') return
  installed = true
  window.addEventListener('pointermove', onMove, { passive: true, capture: true })
  window.addEventListener('pointerdown', onMove, { passive: true, capture: true })
  document.addEventListener('pointerleave', onLeave)
  window.addEventListener('blur', onLeave)
}

function uninstall(): void {
  if (!installed) return
  installed = false
  window.removeEventListener('pointermove', onMove, { capture: true } as EventListenerOptions)
  window.removeEventListener('pointerdown', onMove, { capture: true } as EventListenerOptions)
  document.removeEventListener('pointerleave', onLeave)
  window.removeEventListener('blur', onLeave)
  if (frame) cancelAnimationFrame(frame)
  frame = 0
  lastPoint = null
}

/**
 * 订阅一个矩形的 hover 态。`measure` 每次指针移动后被调用（rAF 节流），
 * 返回 null 视为「当前不可测量 = 不在 hover 内」。
 */
export function subscribeNodeHover(
  measure: () => DOMRect | null,
  padding: number,
  notify: (inside: boolean) => void,
): () => void {
  const entry: HoverEntry = { measure, padding, inside: false, notify }
  entries.add(entry)
  install()
  return () => {
    entries.delete(entry)
    if (entries.size === 0) uninstall()
  }
}
