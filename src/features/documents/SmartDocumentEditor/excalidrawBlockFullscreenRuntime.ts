/**
 * 「手绘流程图」块覆盖式编辑的在场信号（模块级单例，零依赖）。
 *
 * 覆盖层现在挂在**编辑器根**（[data-tm-editor]）内，而不是 document.body，所以
 * 过去靠 `MutationObserver(document.body, { childList: true })` 感知「全屏层挂载 / 卸载」
 * 的对齐浮层已经收不到事件了。这里给出一条显式通道：宿主挂载时登记、卸载时清空，
 * 订阅者（ExcalidrawBlockToolbar）收到变化后重算一次「是否该隐藏自己」。
 *
 * 用模块级单例而不是 React Context：块渲染器由 BlockNote 的节点视图持有，
 * 拿不到编辑器组件树的上下文；浮层本身也必须跨组件树通信。
 */

let activeBlockId: string | null = null
const listeners = new Set<() => void>()

export function getExcalidrawBlockFullscreenActive(): string | null {
  return activeBlockId
}

export function setExcalidrawBlockFullscreenActive(blockId: string | null): void {
  if (activeBlockId === blockId) return
  activeBlockId = blockId
  for (const listener of [...listeners]) listener()
}

export function subscribeExcalidrawBlockFullscreen(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
