/**
 * 「拖入组」高亮的轻量运行时（零 React 依赖，可被 hooks 层与 features 层共用）。
 *
 * 拖动中 pointermove 是高频事件：这里只在**目标组集合真正变化**时通知订阅者，
 * 不逐帧 setState、不复制任何状态。渲染层用 useSyncExternalStore 订阅稳定数组引用。
 * 多选拖动会同时高亮多个将编入的组，与落盘规划逐个节点用同一个纯函数判定。
 */
let current: readonly string[] = []
const listeners = new Set<() => void>()

export function setGroupDropTargets(groupIds: readonly string[]): void {
  if (current.length === groupIds.length && current.every((id, i) => id === groupIds[i])) return
  current = [...groupIds]
  for (const listener of listeners) listener()
}

export function getGroupDropTargets(): readonly string[] {
  return current
}

export function subscribeGroupDropTargets(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
