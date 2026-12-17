/**
 * 宿主手势护盾：宿主指针按下期间，**所有** HTML 卡片 iframe 临时不可命中。
 *
 * 【为什么必须有】指针一旦落进跨源 iframe，宿主的 window 就再也收不到
 * `pointermove` / `pointerup`（iframe 是独立文档，事件不会冒泡给宿主）。
 * 内容区改成「恒可交互」之后，拖别的节点划过卡片、框选、拉连线、resize 划过卡片
 * 都会因此收不到松手 → 宿主手势永远卡在 dragging，节点再也选不中。
 *
 * 护盾的判定刻意只认「宿主自己看见的指针」：iframe 内的按下宿主根本收不到，
 * 所以卡片自己的交互不会被误伤；只有宿主发起的于势才会让所有卡片临时让出命中。
 *
 * 模块级单例 + `useSyncExternalStore`：N 张卡片共用一份总线订阅，
 * 万级房间里不会为每张卡片各挂一套。
 */
import { subscribeInput } from '../../../../../shared/input/inputBus.ts'
let installed = false
let snapshot = false
let unsubscribe: (() => void) | null = null
const activePointers = new Set<number>()
const listeners = new Set<() => void>()

function emit(): void {
  const next = activePointers.size > 0
  if (next === snapshot) return
  snapshot = next
  for (const listener of listeners) listener()
}

function install(): void {
  if (installed || typeof window === 'undefined') return
  installed = true
  // 只观测不仲裁：走输入总线 observer 档位，不再自己挂 window 捕获监听。
  unsubscribe = subscribeInput<PointerEvent>({
    id: 'htmlcard-host-gesture',
    phase: 'observer',
    types: ['pointerdown', 'pointerup', 'pointercancel', 'windowblur'],
    handle: (ctx) => {
      // 松手事件可能落在窗口外（拖出应用），blur 兜底清空，否则护盾会永久挂着。
      if (ctx.type === 'windowblur') {
        activePointers.clear()
        emit()
        return
      }
      const event = ctx.event as PointerEvent
      if (ctx.type === 'pointerdown') {
        activePointers.add(event.pointerId ?? 0)
        emit()
        return
      }
      activePointers.delete(event.pointerId ?? 0)
      emit()
    },
  })
}

function uninstall(): void {
  if (!installed) return
  installed = false
  unsubscribe?.()
  unsubscribe = null
  activePointers.clear()
  snapshot = false
}

/** `useSyncExternalStore` 的 subscribe：首次订阅时才装监听器。 */
export function subscribeHostGesture(listener: () => void): () => void {
  install()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) uninstall()
  }
}

/** `useSyncExternalStore` 的 getSnapshot：必须是稳定布尔值，不能每次返回新对象。 */
export function isHostGestureActive(): boolean {
  return snapshot
}
