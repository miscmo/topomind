/**
 * 吞掉「紧跟拖拽手势的那一次 click」。
 *
 * 手势结束后浏览器仍会合成一次 click，xyflow 的 onPaneClick / onNodeClick 会把刚建立
 * 的选区 / 选中清掉。这里在输入总线上订阅一次 click（gesture 档位），命中即消费并
 * 自摘除；120ms 后自动退订 —— 若浏览器根本没派发 click，也不会误吞用户的下一次点击。
 *
 * 【为什么走总线】旧实现各自 `window.addEventListener('click', ..., true)` +
 * `stopPropagation()`，等于用传播抢仲裁：既可能饿死下游监听器，也让「谁先注册谁先赢」
 * 继续隐式存在。
 */
import { subscribeInput } from './inputBus.ts'

const SUPPRESS_WINDOW_MS = 120

export function suppressFollowUpClick(): void {
  let unsubscribe: (() => void) | null = null
  const cleanup = () => {
    unsubscribe?.()
    unsubscribe = null
    if (typeof window !== 'undefined') window.clearTimeout(timer)
  }
  const timer = typeof window !== 'undefined' ? window.setTimeout(cleanup, SUPPRESS_WINDOW_MS) : 0
  unsubscribe = subscribeInput<MouseEvent>({
    id: 'suppress-follow-up-click',
    phase: 'gesture',
    // 高于普通手势：这一次 click 必须被吃掉，不能被更晚的声明抢先。
    priority: 80,
    types: ['click'],
    handle: (ctx) => {
      ctx.consume('suppress-follow-up-click')
      ctx.requestNativeStop()
      ctx.requestPreventDefault()
      cleanup()
    },
  })
}
