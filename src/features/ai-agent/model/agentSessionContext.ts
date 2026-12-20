/**
 * 活跃会话 id 的只读查询口（Phase 0）。
 *
 * 单独成文件用于打破依赖环：agentSessionListStore → agentDelegation → piToolEndpoint
 * 需要读取当前活跃会话，但 piToolEndpoint 不得回指 listStore 自身。
 * 数据真源仍只有 agentSessionListStore.activeSessionId：它在模块加载时注册 reader。
 */
type ActiveSessionReader = () => string | null

let reader: ActiveSessionReader = () => null

export function registerActiveSessionReader(fn: ActiveSessionReader): void {
  reader = fn
}

export function getActiveSessionId(): string | null {
  return reader()
}

/** 只有当前正在查看的会话才允许改渲染层投影；切走的会话过程由事件表重建。 */
export function isActiveSession(sessionId: string): boolean {
  const active = reader()
  return !sessionId || sessionId === active
}
