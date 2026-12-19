import { useCallback } from 'react'
import type { GraphSession } from '../../stores/tabs/tabStore'
import { logger } from '../../core/logger'

interface UseGraphPersistenceOptions {
  getActiveGraphSession: () => GraphSession
  saveNow: (dirPath: string) => Promise<void>
  /** debounced 全量落盘：节点/边/组等编辑走这条。 */
  saveLater: (dirPath: string) => Promise<void>
  /** debounced 仅视口落盘：缩放结束这类只改 zoom/pan 的手势走轻量载荷。 */
  saveViewport: (dirPath: string) => Promise<void>
  hasPendingSave: (dirPath: string) => boolean
}

export function useGraphPersistence(options: UseGraphPersistenceOptions) {
  const { getActiveGraphSession, saveNow, saveViewport, hasPendingSave } = options

  const flushCurrentRoomSave = useCallback(async () => {
    const dirPath = getActiveGraphSession().roomPath
    if (dirPath) {
      await saveNow(dirPath)
    }
  }, [getActiveGraphSession, saveNow])

  /**
   * 相机变化后调用：把当前房间（tab 会话的 roomPath）排进 debounced 视口写盘队列。
   * 同一房间的连续滚轮 / 滑块事件由 coordinator 合并，且关闭窗口时
   * close-guard 的 flushCurrentRoomSave 会把最新 store 立即写盘，不会丢镜头。
   * 失败只记日志：镜头保存不该打断手势或弹出错误，也不产生未处理的 rejection。
   */
  const scheduleCurrentRoomSave = useCallback(async () => {
    const dirPath = getActiveGraphSession().roomPath
    if (!dirPath) return
    try {
      await saveViewport(dirPath)
    } catch (error) {
      logger.catch('useGraphPersistence', 'scheduleCurrentRoomSave', error)
    }
  }, [getActiveGraphSession, saveViewport])

  const hasPendingCurrentRoomSave = useCallback(() => {
    const dirPath = getActiveGraphSession().roomPath
    if (!dirPath) return false
    return hasPendingSave(dirPath)
  }, [getActiveGraphSession, hasPendingSave])

  return { flushCurrentRoomSave, scheduleCurrentRoomSave, hasPendingCurrentRoomSave }
}
