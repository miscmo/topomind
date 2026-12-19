import { create } from 'zustand'
import { DB } from '../../../core/db-backend'
import { useWorkspaceStore } from '../../../stores/workspaceStore'
import {
  deriveSummaryFromDurationByDate,
  type DailyRecord,
  type LearningSession,
} from '../../../shared/utils/learningAnalytics'
import { resolveLearningSessionContext } from './learningTrackerContextStore'
import { auditInterval } from '../../../core/observe'
import { logger } from '../../../core/logger'

// 学习统计的分析算法已收敛到 shared/utils，供本引擎与学习统计插件共用。
// 这里转出类型，保持既有引用方（以及本文件内部）不变。
export type { DailyRecord, LearningSession }

export interface LearningStatsMeta {
  version: "1.0"
  settings: {
    idleThreshold: number // seconds
    dailyGoal: number     // seconds
  }
  summary: {
    totalDuration: number
    currentStreak: number
    longestStreak: number
    lastActiveDate: string
  }
}

interface LearningTrackerState {
  isActive: boolean
  lastActiveTime: number
  todayDuration: number // seconds
  lastFlushedDuration: number // 记录当前日期上次 flush 时的时长快照
  currentDateStr: string // 记录当前的日期字符串，用于判断跨天
  currentSession: LearningSession | null
  meta: LearningStatsMeta | null
  
  // Actions
  init: () => Promise<void>
  recordActivity: () => void
  tick: () => void
  flush: (rootDirOverride?: string | null, stateSnapshot?: LearningTrackerState) => Promise<void>
  setIdle: () => void
  shutdown: (rootDirOverride?: string | null) => Promise<void>
}

const IDLE_THRESHOLD = 180 // 3 minutes

/**
 * 摘要派生只依赖「日期 → 当日时长」的轻量索引（主进程 json_extract 一次 SQL 产出）。
 * 1000 天足够覆盖现有历史且不超过千行数字，避免把 5.7MB 明细跨 IPC 传回渲染层。
 */
const LEARNING_SUMMARY_LOOKBACK_DAYS = 1000

const getTodayDateStr = () => {
  const d = new Date()
  const year = d.getFullYear()
  const month = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

const getDateStrFromTime = (timestamp: number) => {
  const date = new Date(timestamp)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

const getStartOfNextDay = (timestamp: number) => {
  const date = new Date(timestamp)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime()
}

const splitSessionAcrossDates = (session: LearningSession): Array<LearningSession & { date: string }> => {
  const safeEndTime = Math.max(session.startTime, session.endTime)
  const totalDuration = Math.max(0, session.duration)
  const startDate = getDateStrFromTime(session.startTime)
  const endDate = getDateStrFromTime(safeEndTime)

  if (startDate === endDate || totalDuration === 0) {
    return [{ ...session, endTime: safeEndTime, date: startDate }]
  }

  const totalMs = Math.max(1, safeEndTime - session.startTime)
  const segments: Array<LearningSession & { date: string }> = []
  let cursor = session.startTime
  let remainingDuration = totalDuration

  while (cursor < safeEndTime) {
    const segmentEnd = Math.min(getStartOfNextDay(cursor), safeEndTime)
    const chunkMs = Math.max(0, segmentEnd - cursor)
    const isLast = segmentEnd >= safeEndTime
    const segmentDuration = isLast
      ? remainingDuration
      : Math.min(remainingDuration, Math.round((totalDuration * chunkMs) / totalMs))

    segments.push({
      ...session,
      startTime: cursor,
      endTime: segmentEnd,
      duration: Math.max(0, segmentDuration),
      date: getDateStrFromTime(cursor),
    })

    remainingDuration = Math.max(0, remainingDuration - segmentDuration)
    cursor = segmentEnd
  }

  if (segments.length === 0) {
    return [{ ...session, endTime: safeEndTime, date: startDate }]
  }

  return segments
}

export const useLearningTrackerStore = create<LearningTrackerState>((set, get) => {
  let tickInterval: ReturnType<typeof window.setInterval> | null = null
  let saveInterval: ReturnType<typeof window.setInterval> | null = null
  let activeFlush: Promise<void> | null = null
  let activeDateRollover: Promise<void> | null = null
  let queuedFlush = false

  const clearTimers = () => {
    if (tickInterval) {
      window.clearInterval(tickInterval)
      tickInterval = null
    }
    if (saveInterval) {
      window.clearInterval(saveInterval)
      saveInterval = null
    }
  }

  const resolveRootDir = (rootDirOverride?: string | null) => rootDirOverride ?? useWorkspaceStore.getState().currentWorkDir

  /** 轻量摘要：只走「近 N 天时长索引」，绝不读回全量 sessions 明细。 */
  const readDerivedSummary = async (rootDir: string) => {
    const durationByDate = await DB.readLearningStatsSummary(rootDir, LEARNING_SUMMARY_LOOKBACK_DAYS)
    return deriveSummaryFromDurationByDate(durationByDate)
  }

  const sameSummary = (a: LearningStatsMeta['summary'], b: LearningStatsMeta['summary']) =>
    a.totalDuration === b.totalDuration && a.currentStreak === b.currentStreak
    && a.longestStreak === b.longestStreak && a.lastActiveDate === b.lastActiveDate

  /**
   * 后台校正：meta 里的 summary 是持久化的统计结果，正常启动直接用它即可；
   * 只有它与时长索引不一致（旧库缺 summary / 外部导入数据）时才重算并写回。
   * 全程在首屏之后、只传千行数字，不阻塞用户界面。
   */
  const correctSummaryInBackground = async (rootDir: string, meta: LearningStatsMeta) => {
    try {
      const derived = await readDerivedSummary(rootDir)
      if (sameSummary(meta.summary, derived)) return
      const nextMeta = { ...meta, summary: derived }
      await DB.writeLearningStatsData(rootDir, null, nextMeta)
      if (useWorkspaceStore.getState().currentWorkDir === rootDir) {
        set((current) => current.meta ? { meta: nextMeta } : {})
      }
    } catch (err) {
      void logger.catch('learningTrackerStore', 'correctSummaryInBackground', err)
    }
  }

  const normalizeMeta = (meta: LearningStatsMeta | null | undefined): LearningStatsMeta => ({
    version: "1.0",
    settings: {
      idleThreshold: IDLE_THRESHOLD,
      dailyGoal: meta?.settings?.dailyGoal ?? 3600 * 2
    },
    summary: {
      totalDuration: meta?.summary?.totalDuration ?? 0,
      currentStreak: meta?.summary?.currentStreak ?? 0,
      longestStreak: meta?.summary?.longestStreak ?? 0,
      lastActiveDate: meta?.summary?.lastActiveDate ?? ""
    }
  })

  const doFlush = async (rootDirOverride?: string | null, stateSnapshot?: LearningTrackerState) => {
    const rootDir = resolveRootDir(rootDirOverride)
    if (!rootDir) return

    const state = stateSnapshot || get()
    if (!state.meta) return

    try {
      const nextMeta = normalizeMeta(state.meta)
      const sessionSegments = state.currentSession ? splitSessionAcrossDates(state.currentSession) : []
      const affectedDates = new Set<string>([state.currentDateStr, ...sessionSegments.map(segment => segment.date)])
      const dayRecords = new Map<string, DailyRecord>()

      for (const dateStr of affectedDates) {
        let dayData = await DB.readLearningStatsData(rootDir, dateStr) as DailyRecord
        if (!dayData || !dayData.date) {
          dayData = { date: dateStr, totalDuration: 0, sessions: [] }
        } else if (!Array.isArray(dayData.sessions)) {
          dayData.sessions = []
        }
        dayRecords.set(dateStr, dayData)
      }

      for (const segment of sessionSegments) {
        const dayData = dayRecords.get(segment.date)
        if (!dayData) continue

        const previousTotal = dayData.totalDuration || 0
        const existingIdx = dayData.sessions.findIndex(session => session.id === segment.id)
        const previousDuration = existingIdx >= 0 ? Math.max(0, dayData.sessions[existingIdx].duration || 0) : 0

        if (existingIdx >= 0) {
          dayData.sessions[existingIdx] = segment
        } else {
          dayData.sessions.push(segment)
        }

        const nextTotal = Math.max(0, previousTotal + (segment.duration - previousDuration))
        dayData.totalDuration = nextTotal
        dayData.sessions.sort((a, b) => a.startTime - b.startTime)
      }

      for (const [dateStr, dayData] of dayRecords.entries()) {
        await DB.writeLearningStatsData(rootDir, dateStr, dayData)
      }

      // 增量落盘：summary 只由时长索引派生（主进程一次 SQL），
      // 不再每 60s 全量读回 5.7MB 明细做重算。
      nextMeta.summary = await readDerivedSummary(rootDir)

      await DB.writeLearningStatsData(rootDir, null, nextMeta)

      set(current => {
        if (stateSnapshot && current.currentDateStr !== stateSnapshot.currentDateStr) {
          return { meta: nextMeta }
        }
        return {
          meta: nextMeta,
          lastFlushedDuration: state.todayDuration
        }
      })
    } catch (err) {
      void logger.catch('learningTrackerStore', 'flushLearningStats', err)
    }
  }

  const enqueueFlush = async (rootDirOverride?: string | null, stateSnapshot?: LearningTrackerState) => {
    if (activeFlush) {
      queuedFlush = true
      return activeFlush
    }

    activeFlush = (async () => {
      let override = rootDirOverride
      let snapshot = stateSnapshot
      do {
        queuedFlush = false
        await doFlush(override, snapshot)
        override = undefined
        snapshot = undefined
      } while (queuedFlush)
    })().finally(() => {
      activeFlush = null
    })

    return activeFlush
  }

  return {
    isActive: false,
    lastActiveTime: Date.now(),
    todayDuration: 0,
    lastFlushedDuration: 0,
    currentDateStr: getTodayDateStr(),
    currentSession: null,
    meta: null,

    init: async () => {
      const rootDir = useWorkspaceStore.getState().currentWorkDir
      if (!rootDir) return

      try {
        // 首屏只等两次轻量读：meta（统计结果已持久化）与今日记录。
        // 今日学习时长可以直接上屏；历史趋势 / 连续天数由插件按需读近 N 天索引。
        const meta = normalizeMeta(await DB.readLearningStatsData(rootDir) as LearningStatsMeta)
        const todayStr = getTodayDateStr()
        let todayData = await DB.readLearningStatsData(rootDir, todayStr) as DailyRecord
        if (!todayData || !todayData.date) {
          todayData = { date: todayStr, totalDuration: 0, sessions: [] }
        }

        set({
          isActive: false,
          meta,
          todayDuration: todayData.totalDuration,
          lastFlushedDuration: todayData.totalDuration,
          currentDateStr: todayStr,
          lastActiveTime: Date.now(),
          currentSession: null
        })

        clearTimers()
        // P2：1s 计时与 60s 落盘都只按分钟聚合，避免高频 tick 产生日志洪水。
        tickInterval = setInterval(auditInterval('learningTracker.tick', () => get().tick()), 1000)
        saveInterval = setInterval(auditInterval('learningTracker.flush', () => {
          void get().flush()
        }), 60000)

        // 统计结果的后台校正（含旧库缺 summary 的兼容），不参与首屏就绪。
        void correctSummaryInBackground(rootDir, meta)
      } catch (err) {
        void logger.catch('learningTrackerStore', 'init', err)
      }
    },

    recordActivity: () => {
      const rootDir = useWorkspaceStore.getState().currentWorkDir
      if (!rootDir) return

      const now = Date.now()
      const { isActive, currentSession } = get()
      const sessionContext = resolveLearningSessionContext()

      if (!isActive) {
        set({
          isActive: true,
          lastActiveTime: now,
          currentSession: {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
            startTime: now,
            endTime: now,
            duration: 0,
            context: sessionContext,
          }
        })
      } else {
        set({
          lastActiveTime: now,
          currentSession: currentSession
            ? {
                ...currentSession,
                context: sessionContext,
              }
            : null,
        })
      }
    },

    setIdle: () => {
      if (get().isActive) {
        set({ isActive: false })
        void get().flush()
      }
    },

    tick: () => {
      const now = Date.now()
      const state = get()
      const { isActive, lastActiveTime, currentSession, todayDuration, currentDateStr } = state
      const rootDir = useWorkspaceStore.getState().currentWorkDir
      if (!rootDir) return

      const todayStr = getTodayDateStr()
      if (todayStr !== currentDateStr) {
        if (activeDateRollover) return

        const keepActive = isActive && ((now - lastActiveTime) / 1000) <= IDLE_THRESHOLD
        
        // 先冻结旧日期的状态快照
        const snapshot = { ...state }

        // 立即更新 store 到新日期，避免后续 tick 污染旧状态
        set({
          currentDateStr: todayStr,
          todayDuration: 0,
          lastFlushedDuration: 0,
          currentSession: keepActive ? {
            id: now.toString(),
            startTime: now,
            endTime: now,
            duration: 0,
            context: resolveLearningSessionContext(),
          } : null,
          isActive: keepActive
        })

        // 异步 flush 旧快照
        activeDateRollover = enqueueFlush(rootDir, snapshot).finally(() => {
          activeDateRollover = null
        })
        return
      }

      if (isActive) {
        const threshold = get().meta?.settings.idleThreshold || IDLE_THRESHOLD
        const idleTime = (now - lastActiveTime) / 1000

        if (idleTime > threshold) {
          set({ isActive: false })
          void get().flush()
        } else {
          if (currentSession) {
            const newSession = { ...currentSession, endTime: now, duration: currentSession.duration + 1 }
            set({
              currentSession: newSession,
              todayDuration: todayDuration + 1
            })
          }
        }
      }
    },

    flush: async (rootDirOverride?: string | null, stateSnapshot?: LearningTrackerState) => {
      await enqueueFlush(rootDirOverride, stateSnapshot)
    },

    shutdown: async (rootDirOverride?: string | null) => {
      clearTimers()
      await enqueueFlush(rootDirOverride)
      set({
        isActive: false,
        currentSession: null
      })
    }
  }
})
