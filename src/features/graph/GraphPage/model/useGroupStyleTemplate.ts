/**
 * 全局「编组样式」预设的 UI 侧唯一写入口。
 *
 * 真源是工作区 _config.json；hydrate 后镜像在 graphUiStore。所有变更都先改运行时
 * 让画面即时生效，再异步写盘；写盘失败回滚到变更前快照并显示错误，
 * 避免「界面改了、刷新又变回去」。与节点模板库同一口径。
 */
import { useCallback, useState } from 'react'
import { useStorage } from '@/core/storage'
import { useGraphUiStore } from '@/stores/graphUiStore'
import type { GroupStyleTemplate } from '@/domain/style/groupStyleTemplate'

export function useGroupStyleTemplate() {
  const template = useGraphUiStore((state) => state.groupStyleTemplate)
  const storage = useStorage()
  const [error, setError] = useState('')

  const commit = useCallback((next: GroupStyleTemplate) => {
    const previous = useGraphUiStore.getState().groupStyleTemplate
    useGraphUiStore.getState().setGroupStyleTemplate(next)
    setError('')
    void storage.writeConfig({ groupStyleTemplate: next }).catch((caught) => {
      useGraphUiStore.getState().setGroupStyleTemplate(previous)
      setError(caught instanceof Error ? caught.message : String(caught))
    })
  }, [storage])

  /** 连续输入时从 store 最新快照读，避免闭包里的旧模板互相覆盖。 */
  const readLatest = useCallback(() => useGraphUiStore.getState().groupStyleTemplate, [])

  return { template, commit, readLatest, error, setError }
}
