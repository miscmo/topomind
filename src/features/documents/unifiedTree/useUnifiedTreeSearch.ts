import { useEffect, useState } from 'react'
import type { DBDocumentCandidate } from '../../../core/db-backend'
import { PERFORMANCE_METRICS, measurePerformance } from '../../../core/performance-log'
import type { UnifiedTreeDataSource } from './types'

const SEARCH_DEBOUNCE_MS = 200

interface SearchState {
  key: string
  results: DBDocumentCandidate[]
  loading: boolean
  error: string | null
}

/**
 * 树形浏览之外的搜索通道：空 query 完全不请求（这是「打开控件不扫全库」的关键），
 * 输入后 debounce 才走主进程派生索引；旧结果会被取消，不会覆盖新输入。
 */
export function useUnifiedTreeSearch(dataSource: UnifiedTreeDataSource, limit = 80) {
  const [query, setQuery] = useState('')
  const [state, setState] = useState<SearchState | null>(null)
  const trimmedQuery = query.trim()
  // 结果按 query 归属：清空后旧结果自动不再展示；切换 query 时在结果到达前保留上一批，
  // 与旧的「effect 里同步清空」行为一致，且不需要在 effect 内同步 setState。
  const current = state && state.key === trimmedQuery ? state : null
  const isSearching = trimmedQuery.length > 0
  const results = isSearching ? (state?.results ?? []) : []
  const loading = isSearching && (!current || current.loading)
  const error = current ? current.error : null

  useEffect(() => {
    if (!trimmedQuery) return undefined
    let cancelled = false
    const timer = setTimeout(() => {
      if (cancelled) return
      setState({ key: trimmedQuery, results: [], loading: true, error: null })
      void measurePerformance(
        PERFORMANCE_METRICS.documentSearch,
        () => dataSource.search(trimmedQuery, limit),
        { module: 'UnifiedTree', params: { queryLength: trimmedQuery.length, limit } },
      )
        .then((list) => {
          if (cancelled) return
          setState({ key: trimmedQuery, results: Array.isArray(list) ? list : [], loading: false, error: null })
        })
        .catch((cause) => {
          if (cancelled) return
          setState({ key: trimmedQuery, results: [], loading: false, error: (cause as Error)?.message || String(cause) })
        })
    }, SEARCH_DEBOUNCE_MS)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [trimmedQuery, dataSource, limit])

  return {
    query,
    setQuery,
    results,
    loading,
    error,
    isSearching,
  }
}
