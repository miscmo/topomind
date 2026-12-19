import { useCallback, useEffect, useRef, useState } from 'react'
import { useStorage, type Store } from '../../../core/storage'
import { logAction } from '../../../core/log-backend'
import { PERFORMANCE_METRICS, startPerformanceSpan } from '../../../core/performance-log'
import { logger } from '../../../core/logger'
import { tabStore } from '../../../stores/tabs/tabStore'
import { useAssetEpoch } from '@/core/storage/storageConfigEpoch'
import { markHomeKBListReady } from './homeKBListReady'

export interface KBItem {
  name: string
  nodeCount: number | null
  coverUrl: string | null
  coverOffset?: number
}

/** 开库日志的轻量摘要，见 toKBLogInfo。 */
export interface KBLogInfo {
  kbName: string
  nodeCount: number | null
  hasCover: boolean
  coverBytes: number
}

/**
 * 日志只需要「哪个库 / 有没有封面 / 封面多大」这类可诊断元数据。
 * KBItem.coverUrl 现在是稳定的 local-file://（或 COS 签名）地址；早期曾把整张
 * 封面图的 base64 data URI（单张 6.5~8.3 MB）写进 params，一次点击要经历两遍
 * 8MB 序列化 + IPC + 写盘 + 广播，11-21 单日 494MB 日志几乎全部来自这里。
 */
export function toKBLogInfo(kb: KBItem): KBLogInfo {
  return {
    kbName: kb.name,
    nodeCount: kb.nodeCount,
    hasCover: Boolean(kb.coverUrl),
    coverBytes: kb.coverUrl?.length ?? 0,
  }
}

const HOME_KB_IO_CONCURRENCY = 6

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  mapper: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workerCount = Math.min(limit, items.length)
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = nextIndex
      nextIndex += 1
      if (index >= items.length) return
      results[index] = await mapper(items[index], index)
    }
  }))
  return results
}

/** 首屏数据：initial 已足够渲染卡片；covers / counts 都是后台补的独立 promise。 */
interface HomeKBLoadData {
  initial: KBItem[]
  covers: Promise<(string | null)[]>
  counts: Promise<number[]>
}

/**
 * StrictMode 会把 useEffect 跑两遍。复用只放在「纯 IO」层：两次挂载共享同一份
 * 数据，但各自执行自己的 setState，否则第二次挂载的组件会拿不到列表。
 */
const homeKBLoadInFlight = new Map<string, Promise<HomeKBLoadData>>()

async function loadHomeKBData(storage: Store, workDir: string | null): Promise<HomeKBLoadData> {
  // 两条轻量读没有依赖关系：并发发出，避免主进程排队时串行叠加两个 RTT。
  const [list, config] = await Promise.all([storage.listKBs(), storage.readConfig()])
  logAction('kb.list_load', 'HomePage', {
    workDir,
    kbCount: (list || []).length,
    list: list,
  })

  const kbList = [...(list || [])]
  const kbCovers = config.kbCovers || {}
  const kbOrder = config.kbOrder || []

  // Sort according to kbOrder
  const orderMap = new Map(kbOrder.map((name, i): [string, number] => [name, i]))
  kbList.sort((a, b) => {
    const orderA = orderMap.has(a.name) ? orderMap.get(a.name)! : Infinity
    const orderB = orderMap.has(b.name) ? orderMap.get(b.name)! : Infinity
    if (orderA !== orderB) return orderA - orderB
    return a.name.localeCompare(b.name, 'zh-CN')
  })

  // 首屏只等名称与排序：卡片立刻可渲染，封面地址与节点数都挪到后台补。
  const initial: KBItem[] = kbList.map((kb) => ({
    name: kb.name,
    nodeCount: null,
    coverUrl: null,
    coverOffset: config.kbCoverOffsets?.[kb.name] ?? 50,
  }))

  // 封面只取稳定地址（本地回源缓存命中就是 local-file://），封面字节由 Chromium
  // 从协议直接读取，绝不再把 4~8MB 的 base64 字符串跨 IPC 塞进渲染进程。
  // 首次解析还要装配 COS 门面 / 凭证，实测可能占住主进程数秒，因此不能卡首屏。
  const covers: Promise<(string | null)[]> = mapWithConcurrency(
    initial,
    HOME_KB_IO_CONCURRENCY,
    async (kb) => {
      const ref = kbCovers[kb.name]
      if (!ref) return null
      return storage.getAttachmentAbsoluteUrl('__ROOT__', ref)
    },
  ).catch((err) => {
    logger.catch('HomePage', 'loadHomeKBData:getAttachmentAbsoluteUrl', err)
    return initial.map(() => null)
  })

  // 节点数不走首屏：一次批量摘要在主进程内读节点行并回一个数字，替代
  // countChildren = listCards().length 的「7 次 IPC + 整房间图元数据回渲染层」。
  const counts: Promise<number[]> = initial.length === 0
    ? Promise.resolve([])
    : storage.readRoomNodeSummaries(initial.map((kb) => kb.name))
      .then((summaries) => initial.map((kb) => summaries[kb.name]?.childCount ?? 0))
      .catch((err) => {
        logger.catch('HomePage', 'loadHomeKBData:readRoomNodeSummaries', err)
        logAction('kb.list_load_failed', 'HomePage', {
          kbName: 'nodeCount',
          error: err instanceof Error ? err.message : String(err),
        })
        return initial.map(() => 0)
      })

  return { initial, covers, counts }
}

function getHomeKBLoadData(key: string, storage: Store, workDir: string | null): Promise<HomeKBLoadData> {
  const existing = homeKBLoadInFlight.get(key)
  if (existing) return existing
  const task = loadHomeKBData(storage, workDir)
  homeKBLoadInFlight.set(key, task)
  void task.finally(() => {
    if (homeKBLoadInFlight.get(key) === task) homeKBLoadInFlight.delete(key)
  }).catch(() => undefined)
  return task
}

interface UseHomeKnowledgeBasesOptions {
  currentWorkDir: string | null
  setMessage: (message: string) => void
  setMessageError: (isError: boolean) => void
}

export function useHomeKnowledgeBases(options: UseHomeKnowledgeBasesOptions) {
  const { currentWorkDir, setMessage, setMessageError } = options
  const storage = useStorage()
  // 方案 B：存储配置变更后重跑加载，且不复用配置前的在途封面解析结果。
  const epoch = useAssetEpoch()
  // 首屏必然走一次 loadKBList，因此初始就是 loading；换目录 / 换 epoch 时在渲染期重置。
  const [loading, setLoading] = useState(true)
  const loadKey = `${epoch}:${currentWorkDir ?? ''}`
  const [prevLoadKey, setPrevLoadKey] = useState(loadKey)
  if (prevLoadKey !== loadKey) {
    setPrevLoadKey(loadKey)
    setLoading(true)
  }
  const [kbs, setKbs] = useState<KBItem[]>([])
  const requestSeqRef = useRef(0)
  const latestKbsRef = useRef<KBItem[]>([])
  const confirmedOrderRef = useRef<string[]>([])
  const latestOrderRef = useRef<string[]>([])
  const reorderSeqRef = useRef(0)
  const reorderQueueRef = useRef(Promise.resolve())

  const loadKBList = useCallback(async () => {
    const requestSeq = ++requestSeqRef.current
    const isCurrentRequest = () => requestSeqRef.current === requestSeq
    const perfSpan = startPerformanceSpan(PERFORMANCE_METRICS.kbListLoad, {
      module: 'HomePage',
      params: { workDir: currentWorkDir },
    })
    let perfError: unknown = null
    try {
      const { initial, covers, counts } = await getHomeKBLoadData(`${epoch}:${currentWorkDir ?? ''}`, storage, currentWorkDir)
      if (!isCurrentRequest()) return
      latestKbsRef.current = initial
      confirmedOrderRef.current = initial.map((kb) => kb.name)
      latestOrderRef.current = [...confirmedOrderRef.current]
      setKbs(initial)
      // 首屏可见口径：名称与排序一落定就结束 spinner 与埋点；封面地址和
      // 节点数都在后台补，卡片先显示默认封面与「··· 个节点」。
      setLoading(false)
      perfSpan.end({ kbCount: initial.length })

      void covers.then((urls) => {
        if (!isCurrentRequest()) return
        const urlByName = new Map(initial.map((kb, i) => [kb.name, urls[i] ?? null]))
        const withCovers = latestKbsRef.current.map((kb) => ({
          ...kb,
          coverUrl: urlByName.get(kb.name) ?? kb.coverUrl,
        }))
        latestKbsRef.current = withCovers
        setKbs(withCovers)
      })

      void counts.then((nodeCounts) => {
        if (!isCurrentRequest()) return
        const countByName = new Map(initial.map((kb, i) => [kb.name, nodeCounts[i] ?? 0]))
        // 期间用户可能拖拽排序或刷新过列表：按名字对齐，别把旧顺序写回去。
        const completed = latestKbsRef.current.map((kb) => ({
          ...kb,
          nodeCount: countByName.get(kb.name) ?? kb.nodeCount,
        }))
        latestKbsRef.current = completed
        setKbs(completed)
        logAction('kb.node_count_load', 'HomePage', { totalNodes: nodeCounts.reduce((a, b) => a + b, 0) })
      })
    } catch (err) {
      perfError = err
      const msg = err instanceof Error ? err.message : String(err)
      logger.catch('HomePage', 'loadKBList', err)
      logAction('kb.list_load_failed', 'HomePage', { error: msg })
      if (isCurrentRequest()) {
        setMessage(msg || '加载知识库列表失败')
        setMessageError(true)
      }
    } finally {
      if (perfError) perfSpan.fail(perfError)
      else perfSpan.end({ kbCount: latestKbsRef.current.length })
      if (isCurrentRequest()) setLoading(false)
      // 无论成败，首屏链路已结束，才允许画布 chunk 预热抢空闲时间。
      markHomeKBListReady()
    }
  }, [currentWorkDir, setMessage, setMessageError, storage, epoch])

  useEffect(() => {
    // 首屏加载延后一个微任务再发起：effect 只做调度，避免把异步链路里的 setLoading/setKbs
    // 在同步阶段计入级联渲染；StrictMode 双挂载时只有第二次真正触发。
    let cancelled = false
    void Promise.resolve().then(() => {
      if (!cancelled) void loadKBList()
    })
    return () => { cancelled = true }
  }, [loadKBList])

  const openKB = useCallback(async (kb: KBItem) => {
    const opened = tabStore.getState().openKnowledgeBase(kb)
    if (!opened) return
    logAction('kb.open', 'HomePage', { kbInfo: toKBLogInfo(kb) })
  }, [])

  const refreshKBList = useCallback(async () => {
    setLoading(true)
    await loadKBList()
  }, [loadKBList])

  const reorderKBs = useCallback((newOrder: string[]) => {
    const previous = latestKbsRef.current.length > 0 ? latestKbsRef.current : kbs
    const requestSeq = ++reorderSeqRef.current
    const nextOrder = [...newOrder]
    const reordered = [...previous].sort((a, b) => {
      const orderA = nextOrder.indexOf(a.name)
      const orderB = nextOrder.indexOf(b.name)
      return (orderA !== -1 ? orderA : Infinity) - (orderB !== -1 ? orderB : Infinity)
    })
    latestOrderRef.current = nextOrder
    latestKbsRef.current = reordered
    setKbs(reordered)

    reorderQueueRef.current = reorderQueueRef.current
      .catch(() => undefined)
      .then(async () => {
        const config = await storage.readConfig()
        config.kbOrder = latestOrderRef.current
        await storage.writeConfig(config)
        confirmedOrderRef.current = [...latestOrderRef.current]
        logAction('kb.sort', 'HomePage', { newOrder: latestOrderRef.current })
      })
      .catch((err) => {
        logger.catch('HomePage', 'reorderKBs', err)
        if (requestSeq === reorderSeqRef.current) {
          latestOrderRef.current = [...confirmedOrderRef.current]
          const restored = [...previous].sort((a, b) => {
            const orderA = latestOrderRef.current.indexOf(a.name)
            const orderB = latestOrderRef.current.indexOf(b.name)
            return (orderA !== -1 ? orderA : Infinity) - (orderB !== -1 ? orderB : Infinity)
          })
          latestKbsRef.current = restored
          setKbs(restored)
          setMessage('知识库排序保存失败，已恢复原顺序')
          setMessageError(true)
        }
      })
  }, [kbs, setMessage, setMessageError, storage])

  return {
    loading,
    kbs,
    openKB,
    refreshKBList,
    reorderKBs,
  }
}
