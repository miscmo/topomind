/**
 * Pi 会话树只读窗口（一期）。
 *
 * 几何 / header / tab / footer 与 AgentSettingsWindow 共用同一套覆盖层契约：
 *   left = geometry.boundary、right = 0、inset-y = 0，
 *   data-tm-keep-right-panel 让右栏失焦自动折叠不把本窗口当成「离开」。
 * 两者互斥（同一覆盖层只显示一个）：本窗口打开时关 AI 设置；AI 设置打开时由
 * AgentSettingsWindow 的 effect 关掉本窗口，组件里再兜一层 settingsOpen 短路。
 *
 * 数据源：**绝不解析 JSONL 建树**。主进程用 SessionManager.getTree() 给出防御性
 * 树副本，这里只做时间线投影 / 过滤 / 搜索 / 折叠；单条完整 entry 在点选后按需取。
 * 「原始 JSONL」视图的浅解析只取 type/role 用于筛选与着色，不重建 parentId 关系。
 *
 * 布局（2026-12-02 用户定调）：会话 = 主线链表 + 挂在分叉点上的旁路链表。
 * 主线恒不缩进、永不断开；只有分叉点有折叠控件，且只收纳旁路。旁路默认只露
 * 头节点，每条独立按 10 条递增展示；搜索命中折叠的旁路时自动展开。
 * 一期纯只读：不提供分支、续写、删除、导出，也没有任何写盘入口。
 *
 * 视图组件已拆分：分支图 SessionTreeLanePane / 原始 JSONL SessionTreeRawView /
 * 详情 SessionTreeDetailPane / 列表行 SessionTreeRow（均为纯展示，状态留在本组件）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Braces, GitBranch, GitFork, RefreshCw, Route, Search, X,
} from 'lucide-react'
import { TM_UI, tmUI } from '@/shared/ui/controlStyles'
import {
  getPiSessionEntry, getPiSessionTree, subscribePiEvent,
  type PiSessionEntryDetail, type PiSessionTreeSnapshot, type PiSessionTreeNode,
} from '@/core/pi-backend'
import { useAgentSessionListStore } from '../model/agentSessionListStore'
import { useAgentSettingsWindowStore } from '../model/agentSettingsWindowStore'
import { useSessionTreeWindowStore } from '../model/sessionTreeWindowStore'
import {
  SESSION_TREE_FILTERS, SESSION_TREE_VIEWS, buildTimeline,
  filterRawLines, formatCost, formatCount,
  type SessionTreeViewId,
} from '../sessionTree/model/sessionTreeProjection'
import {
  computeLaneLayout, flattenLaneNodes, laneTipOf,
} from '../sessionTree/model/laneLayout'
import { SessionTreeLanePane } from './SessionTreeLanePane'
import { SessionTreeRawView } from './SessionTreeRawView'
import { SessionTreeDetailPane } from './SessionTreeDetailPane'
import { SessionTreeMoreRow, SessionTreeRow } from './SessionTreeRow'

const VIEW_ICONS: Record<SessionTreeViewId, typeof GitBranch> = {
  tree: GitBranch,
  path: Route,
  raw: Braces,
  lane: GitFork,
}

const EMPTY_STATS: PiSessionTreeSnapshot['stats'] = {
  totalEntries: 0, nodeCount: 0, byType: {}, branchPoints: 0, maxDepth: 0,
  truncated: false, messageCount: 0, totalTokens: 0, totalCost: 0,
}

function Stat({ value, label }: { value: string; label: string }) {
  return (
    <span className={TM_UI.sessionTreeStat}>
      <strong className={TM_UI.sessionTreeStatValue}>{value}</strong>
      <span className={TM_UI.sessionTreeStatLabel}>{label}</span>
    </span>
  )
}

export default function SessionTreeWindow({ leftBoundary = 0 }: { leftBoundary?: number }) {
  const open = useSessionTreeWindowStore((state) => state.open)
  const settingsOpen = useAgentSettingsWindowStore((state) => state.open)
  const activeView = useSessionTreeWindowStore((state) => state.activeView)
  const filter = useSessionTreeWindowStore((state) => state.filter)
  const query = useSessionTreeWindowStore((state) => state.query)
  const forkExpanded = useSessionTreeWindowStore((state) => state.forkExpanded)
  const branchPage = useSessionTreeWindowStore((state) => state.branchPage)
  const selectedId = useSessionTreeWindowStore((state) => state.selectedId)
  const showRawJson = useSessionTreeWindowStore((state) => state.showRawJson)
  const laneMode = useSessionTreeWindowStore((state) => state.laneMode)
  const previewHeadId = useSessionTreeWindowStore((state) => state.previewHeadId)
  const closeWindow = useSessionTreeWindowStore((state) => state.closeWindow)
  const setActiveView = useSessionTreeWindowStore((state) => state.setActiveView)
  const setFilter = useSessionTreeWindowStore((state) => state.setFilter)
  const setQuery = useSessionTreeWindowStore((state) => state.setQuery)
  const toggleFork = useSessionTreeWindowStore((state) => state.toggleFork)
  const showMore = useSessionTreeWindowStore((state) => state.showMore)
  const setSelectedId = useSessionTreeWindowStore((state) => state.setSelectedId)
  const setShowRawJson = useSessionTreeWindowStore((state) => state.setShowRawJson)
  const setLaneMode = useSessionTreeWindowStore((state) => state.setLaneMode)
  const setPreviewHeadId = useSessionTreeWindowStore((state) => state.setPreviewHeadId)
  const resetTreeUi = useSessionTreeWindowStore((state) => state.resetTreeUi)
  const activeSessionId = useAgentSessionListStore((state) => state.activeSessionId)

  const visible = open && !settingsOpen
  const [snapshot, setSnapshot] = useState<PiSessionTreeSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [refreshKey, setRefreshKey] = useState(0)
  const [detail, setDetail] = useState<PiSessionEntryDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const treeSeq = useRef(0)
  const detailSeq = useRef(0)

  // 切会话时清空选中态、折叠/分页瞬态与详情，避免把上一条会话的状态挂到新树上。
  useEffect(() => {
    resetTreeUi()
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDetail(null)
  }, [activeSessionId, resetTreeUi])

  const loadTree = useCallback(async () => {
    if (!visible || !activeSessionId) return
    const seq = ++treeSeq.current
    setLoading(true)
    setLoadError('')
    try {
      const next = await getPiSessionTree(activeSessionId)
      if (seq !== treeSeq.current) return
      setSnapshot(next)
      if (!next.ok) setLoadError(next.message || next.reason)
    } catch (error) {
      if (seq !== treeSeq.current) return
      setLoadError(error instanceof Error ? error.message : '会话树读取失败')
    } finally {
      if (seq === treeSeq.current) setLoading(false)
    }
  }, [visible, activeSessionId])

  // 打开窗口 / 切会话 / 手动刷新 / 收敛事件去重后的重拉；loadTree 内部先置 loading
  // 再 await IPC，是标准的「effect 里发异步请求」，rule 的同步 setState 判定属误报。
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void loadTree() }, [loadTree, refreshKey])

  // 只在窗口打开时订阅：流式期间的 token delta 一律不触发重拉，收敛事件才去抖刷新。
  useEffect(() => {
    if (!visible) return
    let timer: number | null = null
    const off = subscribePiEvent((event) => {
      if (event.type !== 'settled' && event.type !== 'error' && event.type !== 'started') return
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        setRefreshKey((value) => value + 1)
        timer = null
      }, 400)
    })
    return () => {
      off()
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [visible])

  // 单条完整原文按需取：只有展开「原始 JSON」时才发 IPC。
  useEffect(() => {
    if (!visible || !activeSessionId || !selectedId || !showRawJson) return
    const seq = ++detailSeq.current
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDetailLoading(true)
    void getPiSessionEntry(activeSessionId, selectedId)
      .then((next) => { if (seq === detailSeq.current) setDetail(next) })
      .catch(() => { if (seq === detailSeq.current) setDetail(null) })
      .finally(() => { if (seq === detailSeq.current) setDetailLoading(false) })
  }, [visible, activeSessionId, selectedId, showRawJson])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (document.querySelector('[role="dialog"], [role="menu"]')) return
      event.preventDefault()
      useSessionTreeWindowStore.getState().closeWindow()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open])

  const timeline = useMemo(() => buildTimeline(snapshot?.nodes ?? [], {
    forkExpanded,
    branchPage,
    filter,
    query,
    mode: activeView === 'path' ? 'path' : 'tree',
  }), [snapshot, activeView, forkExpanded, branchPage, filter, query])

  // 原始 JSONL 与树视图共享同一组过滤 / 搜索状态，切换视图不会「按钮失灵」。
  const rawView = useMemo(
    () => filterRawLines(snapshot?.rawLines ?? [], filter, query),
    [snapshot, filter, query],
  )

  const selectedNode = useMemo((): PiSessionTreeNode | null => {
    if (!selectedId || !snapshot) return null
    const find = (nodes: PiSessionTreeNode[]): PiSessionTreeNode | null => {
      for (const node of nodes) {
        if (node.id === selectedId) return node
        const hit = find(node.children)
        if (hit) return hit
      }
      return null
    }
    return find(snapshot.nodes)
  }, [selectedId, snapshot])

  // lane 视图：行序取主进程给的写盘索引 order；预览 head 只影响这里的列分配，
  // 不触发任何 IPC。过滤 / 搜索在 lane 里只做 dim，绝不删行，否则折线会断。
  const laneNodes = useMemo(() => flattenLaneNodes(snapshot?.nodes ?? []), [snapshot])
  const laneLayout = useMemo(() => computeLaneLayout(snapshot?.nodes ?? [], {
    headId: snapshot?.leafId ?? null,
    previewHeadId,
    mode: laneMode,
    filter,
    query,
  }), [snapshot, previewHeadId, laneMode, filter, query])

  /** 视觉 checkout：把预览 head 挪到被点分支的 tip；指向真实 leaf 时视为未预览。 */
  const checkoutLane = useCallback((id: string) => {
    const tip = laneTipOf(laneNodes, id, laneLayout.headPath)
    setPreviewHeadId(tip === snapshot?.leafId ? null : tip)
  }, [laneNodes, laneLayout.headPath, snapshot, setPreviewHeadId])

  if (!visible) return null

  const stats = snapshot?.stats ?? EMPTY_STATS
  const noFile = Boolean(snapshot?.ok && snapshot.reason === 'no_file')
  const filterLabel = SESSION_TREE_FILTERS.find((option) => option.id === filter)?.label ?? filter

  return (
    <aside
      role="region"
      aria-label="Pi 会话树"
      data-tm-ai-tree-window=""
      data-tm-ai-tree-view={activeView}
      data-tm-keep-right-panel=""
      data-tm-left-boundary-follow=""
      className={tmUI(TM_UI.aiSettingsWindow, 'absolute inset-y-0 right-0 tm-fade-enter')}
      style={{ left: leftBoundary }}
    >
      <div className={TM_UI.aiSettingsHeader} data-tm-ai-tree-header="">
        <span className={TM_UI.aiSettingsTitle}>
          <GitBranch className={TM_UI.iconLg} />
          Pi 会话树
        </span>
        <div role="tablist" aria-label="会话树视图" className={TM_UI.aiSettingsTabs} data-tm-ai-tree-tabs="">
          {SESSION_TREE_VIEWS.map((view) => {
            const Icon = VIEW_ICONS[view.id]
            const active = activeView === view.id
            return (
              <button
                key={view.id}
                type="button"
                role="tab"
                title={view.hint}
                aria-selected={active}
                data-tm-ai-tree-tab={view.id}
                onClick={() => setActiveView(view.id)}
                className={active ? TM_UI.aiSettingsTabActive : TM_UI.aiSettingsTab}
              >
                <Icon className={TM_UI.aiSettingsTabIcon} />
                {view.label}
              </button>
            )
          })}
        </div>
        <button
          type="button"
          title="重新读取会话树"
          aria-label="重新读取会话树"
          onClick={() => setRefreshKey((value) => value + 1)}
          className={TM_UI.iconButton}
          data-tm-ai-tree-refresh=""
        >
          <RefreshCw className={TM_UI.icon} />
        </button>
        <button
          type="button"
          title="关闭会话树"
          aria-label="关闭会话树"
          onClick={closeWindow}
          className={tmUI(TM_UI.iconButton, TM_UI.aiSettingsClose)}
          data-tm-ai-tree-close=""
        >
          <X className={TM_UI.icon} />
        </button>
      </div>

      <div className={TM_UI.sessionTreeSummary} data-tm-ai-tree-summary="">
        <Stat value={formatCount(stats.totalEntries)} label="条目" />
        <Stat value={formatCount(stats.messageCount)} label="消息" />
        <Stat value={formatCount(stats.branchPoints)} label="分支点" />
        <Stat value={formatCount(stats.totalTokens)} label="tokens" />
        <Stat value={formatCost(stats.totalCost)} label="成本" />
        <span className={tmUI(TM_UI.hint, 'ml-auto shrink-0')}>
          {stats.branchPoints === 0 ? '线性会话 · 无分叉' : `${stats.branchPoints} 处分叉`}
        </span>
      </div>

      <div className={TM_UI.sessionTreeToolbar} data-tm-ai-tree-toolbar="">
        <div className="flex min-w-0 flex-1 items-center gap-1">
          <Search className={TM_UI.iconSm} aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索正文 / 类型 / id / JSON 字段"
            aria-label="搜索会话条目"
            className={tmUI(TM_UI.input, 'min-w-0 flex-1')}
            data-tm-ai-tree-search=""
          />
        </div>
        <div className={TM_UI.sessionTreeSegment} role="group" aria-label="条目类型过滤">
          {SESSION_TREE_FILTERS.map((option) => (
            <button
              key={option.id}
              type="button"
              title={option.hint}
              aria-pressed={filter === option.id}
              onClick={() => setFilter(option.id)}
              className={TM_UI.sessionTreeFilter}
              data-tm-ai-tree-filter={option.id}
              data-tm-tree-filter-active={filter === option.id}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>

      {loading && <div className={tmUI(TM_UI.hint, 'shrink-0 px-3 py-1')}>正在读取会话树…</div>}
      {loadError && (
        <div className={tmUI(TM_UI.hint, 'shrink-0 px-3 py-1')} data-tm-ai-tree-error="">
          读取失败：{loadError}
        </div>
      )}

      {activeView === 'raw' ? (
        <SessionTreeRawView
          rows={rawView.rows}
          total={rawView.total}
          query={query}
          noFile={noFile}
          truncated={Boolean(snapshot?.rawTruncated)}
          filterLabel={filterLabel}
        />
      ) : (
        <div className={TM_UI.sessionTreeBody}>
          {activeView === 'lane' ? (
            <SessionTreeLanePane
              layout={laneLayout}
              laneMode={laneMode}
              previewHeadId={previewHeadId}
              selectedId={selectedId}
              noFile={noFile}
              onSelect={setSelectedId}
              onCheckout={checkoutLane}
              onMode={setLaneMode}
              onClearPreview={() => setPreviewHeadId(null)}
            />
          ) : (
          <div className={TM_UI.sessionTreeList} data-tm-ai-tree-list="" role="tree" aria-label="会话条目树">
            {noFile && (
              <div className={TM_UI.sessionTreeEmpty}>
                <GitBranch className={TM_UI.iconLg} />
                <span>当前会话还没有写入 JSONL 文件（发出第一条消息后出现）。</span>
              </div>
            )}
            {!noFile && timeline.length === 0 && (
              <div className={TM_UI.sessionTreeEmpty}>
                <Search className={TM_UI.iconLg} />
                <span>{snapshot ? '没有符合当前过滤 / 搜索条件的条目。' : '等待会话树数据…'}</span>
              </div>
            )}
            {timeline.map((item) => item.kind === 'more' ? (
              <SessionTreeMoreRow key={item.key} item={item} onShowMore={showMore} />
            ) : (
              <SessionTreeRow
                key={item.row.node.id}
                item={item}
                selected={item.row.node.id === selectedId}
                onSelect={setSelectedId}
                onToggleFork={toggleFork}
                onShowMore={showMore}
              />
            ))}
          </div>
          )}

          <SessionTreeDetailPane
            selectedNode={selectedNode}
            stats={stats}
            showRawJson={showRawJson}
            detailLoading={detailLoading}
            detail={detail}
            onToggleRawJson={() => setShowRawJson(!showRawJson)}
          />
        </div>
      )}

      <div className={TM_UI.aiSettingsFooter} data-tm-ai-tree-footer="">
        <span className={TM_UI.aiSessionOpenDot} aria-hidden="true" />
        <span className="shrink-0">
          {stats.totalEntries} 条 · {stats.messageCount} 消息 · {stats.branchPoints} 分支点 · {formatCount(stats.totalTokens)} tokens
        </span>
        <span className="min-w-0 flex-1 truncate" title={snapshot?.filePath || '尚无 JSONL 文件'}>
          {snapshot?.filePath || '尚无 JSONL 文件'}
        </span>
        <span className="shrink-0">一期只读，不提供分支与导出</span>
      </div>
    </aside>
  )
}
