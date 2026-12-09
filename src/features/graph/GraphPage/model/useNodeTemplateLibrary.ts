/**
 * 节点样式模板库的 UI 侧唯一写入口（P2）。
 *
 * 真源是工作区 _config.json；hydrate 后镜像在 graphUiStore。所有变更都先改运行时
 * 让界面即时生效，再异步写盘；写盘失败回滚到变更前快照并显示错误，避免
 * 「界面改了、刷新又变回去」。与画布设置里其它 _config.json 分区同一口径。
 */
import { useCallback, useState } from 'react'
import { useStorage } from '@/core/storage'
import { useGraphUiStore } from '@/stores/graphUiStore'
import type { NodeStyleTemplateLibrary } from '@/domain/style/nodeStyleTemplate'

/** 生成不重名的新模板名（禁止重名约束的 UI 侧兜底）。 */
export function nextTemplateName(library: NodeStyleTemplateLibrary, base: string): string {
  const trimmed = base.trim() || '新模板'
  const taken = new Set(library.templates.map((template) => template.name))
  if (!taken.has(trimmed)) return trimmed
  let suffix = 2
  while (taken.has(`${trimmed} ${suffix}`)) suffix += 1
  return `${trimmed} ${suffix}`
}

export function useNodeTemplateLibrary() {
  const library = useGraphUiStore((state) => state.nodeStyleTemplates)
  const storage = useStorage()
  const [error, setError] = useState('')

  const commit = useCallback((next: NodeStyleTemplateLibrary) => {
    const previous = useGraphUiStore.getState().nodeStyleTemplates
    useGraphUiStore.getState().setNodeStyleTemplates(next)
    setError('')
    void storage.writeConfig({ nodeStyleTemplates: next }).catch((caught) => {
      useGraphUiStore.getState().setNodeStyleTemplates(previous)
      setError(caught instanceof Error ? caught.message : String(caught))
    })
  }, [storage])

  /** 所有 CRUD 都从 store 最新快照读，避免连续输入时闭包里的旧库互相覆盖。 */
  const readLatest = useCallback(() => useGraphUiStore.getState().nodeStyleTemplates, [])

  return { library, commit, readLatest, error, setError }
}
