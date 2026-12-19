import { useCallback, useEffect, useState } from 'react'
import { useStorage } from '../../../../../core/storage'
import { logger } from '../../../../../core/logger'
import { logAction } from '../../../../../core/log-backend'
import type { DBTrashItem } from '../../../../../core/db-backend'
import { useConfirmStore } from '../../../../../shared/ui/ConfirmModal/confirmStore'

export function useTrashDialogModel(visible: boolean, refreshKBList: () => Promise<void>) {
  const storage = useStorage()
  const [loadState, setLoadState] = useState<{ loading: boolean; items: DBTrashItem[]; error: string }>({
    loading: visible,
    items: [],
    error: '',
  })
  const [wasVisible, setWasVisible] = useState(visible)
  const { items, loading, error } = loadState

  // 每次打开弹窗都从干净的加载态开始（渲染期调整，paint 前生效，无需 effect 内同步置位）。
  if (wasVisible !== visible) {
    setWasVisible(visible)
    if (visible) setLoadState({ loading: true, items: [], error: '' })
  }

  const loadItems = useCallback(async () => {
    if (!visible) return
    setLoadState((prev) => ({ ...prev, loading: true, error: '' }))
    try {
      const next = await storage.listAllTrashItems()
      setLoadState({ loading: false, items: next, error: '' })
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      setLoadState({ loading: false, items: [], error: message })
      logger.catch('useTrashDialogModel', 'loadItems', e)
    }
  }, [storage, visible])

  useEffect(() => {
    if (!visible) return undefined
    let cancelled = false
    storage.listAllTrashItems()
      .then((next) => {
        if (!cancelled) setLoadState({ loading: false, items: next, error: '' })
      })
      .catch((e) => {
        if (cancelled) return
        const message = e instanceof Error ? e.message : String(e)
        setLoadState({ loading: false, items: [], error: message })
        logger.catch('useTrashDialogModel', 'loadItems', e)
      })
    return () => { cancelled = true }
  }, [visible, storage])

  const handleRestore = useCallback(async (item: DBTrashItem) => {
    const confirmed = await useConfirmStore.getState().open({
      title: '确认恢复',
      message: `确定要恢复 ${item.businessName || item.originalName} 吗？\n恢复后它将回到原来的位置。`
    })
    
    if (!confirmed) return

    setLoadState((prev) => ({ ...prev, loading: true, error: '' }))
    try {
      const restoredName = await storage.restoreGlobalTrashItem(item.category!, item.trashName)
      await refreshKBList()
      await loadItems()
      logAction('kb.trash_restore', 'useTrashDialogModel', { trashName: item.trashName, restoredName, category: item.category })
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      setLoadState((prev) => ({ ...prev, loading: false, error: message }))
      logger.catch('useTrashDialogModel', 'handleRestore', e)
    } finally {
      setLoadState((prev) => ({ ...prev, loading: false }))
    }
  }, [loadItems, refreshKBList, storage])

  const handleClear = useCallback(async () => {
    if (items.length === 0) return
    const confirmed = await useConfirmStore.getState().open({
      title: '清空回收站',
      message: '确定要永久清空回收站中的所有项目吗（包括知识库、节点、文档、附件等）？该操作不可恢复。'
    })
    if (!confirmed) return
    
    setLoadState((prev) => ({ ...prev, loading: true, error: '' }))
    try {
      await storage.clearAllTrashItems()
      setLoadState({ loading: false, items: [], error: '' })
      logAction('kb.trash_clear', 'useTrashDialogModel', { count: items.length })
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      setLoadState((prev) => ({ ...prev, loading: false, error: message }))
      logger.catch('useTrashDialogModel', 'handleClear', e)
    } finally {
      setLoadState((prev) => ({ ...prev, loading: false }))
    }
  }, [items.length, storage])

  return {
    items,
    loading,
    error,
    handleRestore,
    handleClear
  }
}
