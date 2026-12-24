import { memo, useEffect, useRef, useState, useDeferredValue, useMemo } from 'react'
import { Search, SearchX, X } from 'lucide-react'
import type { Node } from '@xyflow/react'
import { EmptyState } from '../../../../shared/ui/EmptyState'
import { useGraphStoreApi } from '../../../../stores/graphStore'
import { CANVAS_OPERATIONS, PERFORMANCE_METRICS } from '../../../../shared/observability/performanceContract'
import { startCanvasSpan } from '../../../../hooks/useGraph/canvasPerformanceContext'

const MAX_RESULTS = 50

interface NodeSearchBoxProps {
  nodes: Node[]
  onSelectNode: (node: Node) => void
  onClose: () => void
}

export const NodeSearchBox = memo(function NodeSearchBox({
  nodes,
  onSelectNode,
  onClose
}: NodeSearchBoxProps) {
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  // Defer the heavy filter so typing stays responsive even with thousands of nodes.
  // The input updates immediately (query), but the O(n) scan runs against a deferred
  // value that React can interrupt, keeping keystrokes smooth under large graphs.
  const graphStoreApi = useGraphStoreApi()
  const deferredQuery = useDeferredValue(query)

  const filteredNodes = useMemo(() => {
    const q = deferredQuery.trim().toLowerCase()
    if (!q) return [] as Node[]
    const perfSpan = startCanvasSpan(graphStoreApi, {
      operation: CANVAS_OPERATIONS.search,
      metric: PERFORMANCE_METRICS.canvasQuery,
      module: 'nodeSearchBox',
      params: { queryLength: q.length, trigger: 'canvas-search' },
    })
    const result: Node[] = []
    for (const node of nodes) {
      const label = String(node.data?.label ?? '').toLowerCase()
      if (label.includes(q)) result.push(node)
    }
    perfSpan.end({ resultCount: result.length, capped: result.length > MAX_RESULTS })
    return result
  }, [nodes, deferredQuery, graphStoreApi])

  // Cap DOM nodes rendered; users rarely scroll past the first page of matches,
  // and rendering thousands of rows would defeat the deferred filter above.
  const visibleNodes = filteredNodes.slice(0, MAX_RESULTS)
  const hasMore = filteredNodes.length > visibleNodes.length

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  useEffect(() => {
    setSelectedIndex(0)
  }, [query])

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation()
      onClose()
      return
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setSelectedIndex(i => Math.min(i + 1, visibleNodes.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setSelectedIndex(i => Math.max(i - 1, 0))
    } else if (e.key === 'Enter' && visibleNodes.length > 0) {
      e.preventDefault()
      onSelectNode(visibleNodes[Math.min(selectedIndex, visibleNodes.length - 1)])
    }
  }

  return (
    <div className="tm-fade-enter absolute top-20 left-1/2 -translate-x-1/2 z-[var(--z-canvas-overlay)] w-[320px] bg-[var(--color-surface)] rounded-lg shadow-[var(--shadow-popover)] border border-[var(--color-border-strong)] flex flex-col overflow-hidden">
      <div className="flex items-center px-3 py-2 border-b border-[var(--color-border-subtle)]">
        <Search className="w-4 h-4 text-[color:var(--color-text-muted)] shrink-0" />
        <input
          ref={inputRef}
          aria-label="搜索画布中的节点"
          value={query}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="搜索画布中的节点..."
          className="flex-1 bg-transparent border-none outline-none px-2 text-[length:var(--font-size-md)] text-[color:var(--color-text-primary)] placeholder:text-[color:var(--color-text-muted)] min-w-0"
        />
        <button
          type="button"
          aria-label="关闭节点搜索"
          onClick={onClose}
          className="p-1 hover:bg-[var(--color-bg-muted)] rounded text-[color:var(--color-text-muted)] hover:text-[color:var(--color-text-primary)] transition-colors shrink-0"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {query && (
        <div className="max-h-[300px] overflow-y-auto">
          {filteredNodes.length > 0 ? (
            <div className="py-1">
              {visibleNodes.map((node, index) => (
                <div
                  key={node.id}
                  onClick={() => onSelectNode(node)}
                  className={`px-3 py-2 text-[length:var(--font-size-md)] cursor-pointer truncate ${
                    index === selectedIndex
                      ? 'bg-[var(--color-accent-soft)] text-[color:var(--color-accent)]'
                      : 'text-[color:var(--color-text-primary)] hover:bg-[var(--color-bg-muted)]'
                  }`}
                >
                  {String(node.data?.label ?? '')}
                </div>
              ))}
              {hasMore && (
                <div className="px-3 py-2 text-center text-[length:var(--font-size-base)] text-[color:var(--color-text-muted)]">
                  仅显示前 {MAX_RESULTS} 条，共匹配 {filteredNodes.length} 个节点
                </div>
              )}
            </div>
          ) : (
            <EmptyState
              size="sm"
              icon={<SearchX className="h-4 w-4" />}
              title="没有找到匹配的节点"
            />
          )}
        </div>
      )}
    </div>
  )
})
