import { useCallback } from 'react'
import type { GraphSession } from '../../stores/tabs/tabStore'
import { logger } from '../../core/logger'

interface UseGraphPersistenceOptions {
  getActiveGraphSession: () => GraphSession
  saveNow: (dirPath: string) => Promise<void>
  /** debounced 全量落盘：视口（缩放比例 / 平移）这类高频手势只走这条链路。 */
  saveLater: (dirPath: string) => Promise<void>
  hasPendingSave: (dirPath: string) => boolean
}

export function useGraphPersistence(options: UseGraphPersistenceOptions) {
  const { getActiveGraphSession, saveNow, saveLater, hasPendingSave } = options

  const flushCurrentRoomSave = useCallback(async () => {
    const dirPath = getActiveGraphSession().roomPath
    if (dirPath) {
      await saveNow(dirPath)
    }
  }, [getActiveGraphSession, saveNow])

  /**
   * 相机变化后调用：把当前房间（tab 会话的 roomPath）排进 debounced 写盘队列。
   * 同一房间的连续滚轮 / 滑块事件由 layoutSaveCoordinator 合并，且关闭窗口时
   * close-guard 的 flushCurrentRoomSave 会把最新 store 立即写盘，不会丢镜头。
   * 失败只记日志：镜头保存不该打断手势或弹出错误，也不产生未处理的 rejection。
   */
  const scheduleCurrentRoomSave = useCallback(async () => {
    const dirPath = getActiveGraphSession().roomPath
    if (!dirPath) return
    try {
      await saveLater(dirPath)
    } catch (error) {
      logger.catch('useGraphPersistence', 'scheduleCurrentRoomSave', error)
    }
  }, [getActiveGraphSession, saveLater])

  const hasPendingCurrentRoomSave = useCallback(() => {
    const dirPath = getActiveGraphSession().roomPath
    if (!dirPath) return false
    return hasPendingSave(dirPath)
  }, [getActiveGraphSession, hasPendingSave])

  return { flushCurrentRoomSave, scheduleCurrentRoomSave, hasPendingCurrentRoomSave }
}
