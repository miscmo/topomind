/**
 * 首屏知识库链路就绪信号。
 *
 * 画布 chunk 的启动预热必须排在首页列表之后：原先 App 用 1200ms 的 idle 兜底
 * 就会挂载 StartupGraphWarmup，与 kb_list_load / 封面读取 / 节点计数撞在同一段
 * 主线程上，把两者都放大成「窗口出来后长时间转圈」。这里只放一个轻量模块级
 * 标志 + 自定义事件，不引入 store，也不会把 HomePage 的 lazy chunk 拉进首屏。
 */

const HOME_KB_LIST_READY_EVENT = 'topomind:home-kb-list-ready'

let ready = false

export function isHomeKBListReady(): boolean {
  return ready
}

export function markHomeKBListReady(): void {
  if (ready) return
  ready = true
  window.dispatchEvent(new Event(HOME_KB_LIST_READY_EVENT))
}

export function onHomeKBListReady(listener: () => void): () => void {
  window.addEventListener(HOME_KB_LIST_READY_EVENT, listener)
  return () => window.removeEventListener(HOME_KB_LIST_READY_EVENT, listener)
}
