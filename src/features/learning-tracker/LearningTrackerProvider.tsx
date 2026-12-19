import { useEffect, useState } from 'react'
import { useLearningTrackerStore } from './model/learningTrackerStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { isHomeKBListReady, onHomeKBListReady } from '../kb/model/homeKBListReady'
import { onIpc } from '../../core/ipc.ts'
import { logger } from '../../core/logger'

export function LearningTrackerProvider({ children }: { children: React.ReactNode }) {
  const { init, recordActivity, setIdle, shutdown } = useLearningTrackerStore()
  const workspacePath = useWorkspaceStore(s => s.currentWorkDir)

  // shutdown 只跟工作区生命周期走，不因下面的首屏就绪状态变化被误触发。
  useEffect(() => {
    if (!workspacePath) return
    return () => {
      shutdown(workspacePath).catch((error) => {
        void logger.catch('LearningTracker', 'shutdown', error)
      })
    }
  }, [workspacePath, shutdown])

  /**
   * 启动期实测：init 的 readAllLearningStatsData 会一次读回 132 天 / 5.7MB
   * 学习统计 JSON，主进程解析 + 跨 IPC 结构化克隆要占住近 10 秒事件循环，
   * 把同一批发出的 db:listKBs / getAttachmentAbsoluteUrl 全部拖成慢调用。
   * 统计与首页列表无关，改成「首页就绪 + 空闲」后再初始化。
   */
  const [homeReady, setHomeReady] = useState(isHomeKBListReady)
  useEffect(() => onHomeKBListReady(() => setHomeReady(true)), [])
  useEffect(() => {
    if (!workspacePath || !homeReady) return
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number
      cancelIdleCallback?: (handle: number) => void
    }
    let cancelled = false
    const start = () => {
      if (cancelled) return
      void init().catch((error) => {
        void logger.catch('LearningTracker', 'init', error)
      })
    }
    if (typeof win.requestIdleCallback === 'function') {
      const handle = win.requestIdleCallback(start, { timeout: 2000 })
      return () => { cancelled = true; win.cancelIdleCallback?.(handle) }
    }
    const timer = window.setTimeout(start, 0)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [workspacePath, homeReady, init])

  useEffect(() => {
    if (!workspacePath) return

    let throttleTimer: ReturnType<typeof setTimeout> | null = null
    const handleActivity = () => {
      if (!throttleTimer) {
        recordActivity()
        throttleTimer = setTimeout(() => {
          throttleTimer = null
        }, 1000) // Throttle 1 second
      }
    }

    const handleScrollActivity = () => {
      if (document.visibilityState === 'visible') handleActivity()
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') {
        setIdle()
      }
    }

    const handleWindowStateChange = (...args: unknown[]) => {
      const state = args[0] as { isFocused: boolean } | undefined
      if (state && !state.isFocused) {
        setIdle()
      }
    }

    const handleWindowBlur = () => {
      setIdle()
    }

    window.addEventListener('mousemove', handleActivity)
    window.addEventListener('mousedown', handleActivity)
    window.addEventListener('keydown', handleActivity)
    window.addEventListener('scroll', handleScrollActivity, true)
    window.addEventListener('blur', handleWindowBlur)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    const offWindowState = onIpc('app:window-state-change', handleWindowStateChange)

    return () => {
      window.removeEventListener('mousemove', handleActivity)
      window.removeEventListener('mousedown', handleActivity)
      window.removeEventListener('keydown', handleActivity)
      window.removeEventListener('scroll', handleScrollActivity, true)
      window.removeEventListener('blur', handleWindowBlur)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      offWindowState()
      if (throttleTimer) clearTimeout(throttleTimer)
    }
  }, [workspacePath, recordActivity, setIdle])

  return <>{children}</>
}
