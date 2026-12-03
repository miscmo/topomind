/**
 * Pi 会话树只读窗口（一期）。
 *
 * 几何 / header / tab / footer 与 AgentSettingsWindow 共用同一套覆盖层契约：
 *   left = --tm-workspace-left-boundary、right = 0、inset-y = 0，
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
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import {
  Braces, ChevronDown, ChevronRight, GitBranch, GitFork, RefreshCw,
  Route, Search, X,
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
  SESSION_TREE_FILTERS, SESSION_TREE_VIEWS, buildTimeline, entryKindLabel,
  entryTone, filterRawLines, formatCost, formatCount, formatEntryTime,
  highlightSegments, tokenizeJson,
  type RawLineView, type SessionTreeViewId, type TimelineEntryItem,
} from '../sessionTree/model/sessionTreeProjection'
import {
  computeLaneLayout, flattenLaneNodes, laneTipOf,
  type LaneLayout, type LaneMode,
} from '../sessionTree/model/laneLayout'

const VIEW_ICONS: Record<SessionTreeViewId, typeof GitBranch> = {
  tree: GitBranch,
  path: Route,
  raw: Braces,
  lane: GitFork,
}

/** 旁路层级的缩进步长；两个 CSS 变量供树杈横线定位与 GUI 断言使用。 */
const RAIL_INDENT_PX = 22
const railStyle = (railDepth: number): CSSProperties => ({
  paddingLeft: `calc(var(--space-sm) + ${railDepth * RAIL_INDENT_PX}px)`,
  '--tm-tree-rail-depth': String(railDepth),
  '--tm-tree-rail-indent': `${railDepth * RAIL_INDENT_PX}px`,
} as CSSProperties)

const EMPTY_STATS: PiSessionTreeSnapshot['stats'] = {
  totalEntries: 0, nodeCount: 0, byType: {}, branchPoints: 0, maxDepth: 0,
  truncated: false, messageCount: 0, totalTokens: 0, totalCost: 0,
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={TM_UI.sessionTreeField}>
      <span>{label}</span>
      <span>{children}</span>
    </div>
  )
}

function Stat({ value, label }: { value: string; label: string }) {
  return (
    <span className={TM_UI.sessionTreeStat}>
      <strong className={TM_UI.sessionTreeStatValue}>{value}</strong>
      <span className={TM_UI.sessionTreeStatLabel}>{label}</span>
    </span>
  )
}

/** 只切片、不改写字符：高亮后整行 textContent 仍与磁盘原文逐字一致。 */
function JsonText({ text, query }: { text: string; query: string }) {
  return (
    <>
      {tokenizeJson(text).map((token, tokenIndex) => (
        <span key={tokenIndex} data-tm-tree-json-token={token.kind}>
          {highlightSegments(token.text, query).map((segment, segmentIndex) => segment.match
            ? <mark key={segmentIndex} className={TM_UI.sessionTreeMark}>{segment.text}</mark>
            : <span key={segmentIndex}>{segment.text}</span>)}
        </span>
      ))}
    </>
  )
}

function RawLine({ row, query }: { row: RawLineView; query: string }) {
  return (
    <div
      className={TM_UI.sessionTreeRawline}
      data-tm-tree-raw-type={row.type}
      data-tm-tree-raw-index={row.index}
    >
      <span>{row.index}</span>
      <span className={TM_UI.sessionTreeRawKind} data-tm-tree-tone={row.tone}>{row.kindLabel}</span>
      <span><JsonText text={row.text} query={query} /></span>
    </div>
  )
}

interface LanePaneProps {
  layout: LaneLayout
  laneMode: LaneMode
  previewHeadId: string | null
  selectedId: string | null
  noFile: boolean
  onSelect: (id: string) => void
  onCheckout: (id: string) => void
  onMode: (mode: LaneMode) => void
  onClearPreview: () => void
}

/**
 * 分支图（lane）视图的左栏：顶部统计 / 显示模式 / 预览提示，下面是一层 SVG 轨道
 * 加绝对定位卡片。坐标全部来自 computeLaneLayout()，这里不含任何布局算法。
 * checkout 只调 onCheckout 改本地预览 head，不触发 IPC、不写盘、不改真实会话。
 */
function LanePane({
  layout, laneMode, previewHeadId, selectedId, noFile,
  onSelect, onCheckout, onMode, onClearPreview,
}: LanePaneProps) {
  return (
    <div
      className={TM_UI.sessionTreeLane}
      data-tm-ai-tree-lane=""
      data-tm-lane-mode={laneMode}
    >
      <div className={TM_UI.sessionTreeLaneBar} data-tm-ai-tree-lane-bar="">
        <span data-tm-ai-tree-lane-stats="">
          {layout.lanes} 列 · {layout.segments} 分支 · 峰值 {layout.peak}
        </span>
        <div className={TM_UI.sessionTreeSegment} role="group" aria-label="分支图显示模式">
          {(['hybrid', 'rail'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              aria-pressed={laneMode === mode}
              data-tm-ai-tree-lane-mode={mode}
              data-tm-lane-mode-active={laneMode === mode}
              className={TM_UI.sessionTreeFilter}
              onClick={() => onMode(mode)}
            >
              {mode === 'hybrid' ? '混合' : '轨道'}
            </button>
          ))}
        </div>
        {previewHeadId && (
          <>
            <span className={TM_UI.sessionTreeLaneHint} data-tm-ai-tree-lane-preview="">
              预览分支 {previewHeadId.slice(0, 8)} · 不影响会话
            </span>
            <button
              type="button"
              className={TM_UI.button}
              data-tm-ai-tree-lane-reset=""
              onClick={onClearPreview}
            >
              回到当前
            </button>
          </>
        )}
      </div>
      {noFile || layout.rows.length === 0 ? (
        <div className={TM_UI.sessionTreeEmpty}>
          <GitFork className={TM_UI.iconLg} />
          <span>{noFile ? '当前会话还没有写入 JSONL 文件（发出第一条消息后出现）。' : '等待会话树数据…'}</span>
        </div>
      ) : (
        <div
          className={TM_UI.sessionTreeLaneStage}
          data-tm-ai-tree-lane-stage=""
          data-tm-lane-lanes={layout.lanes}
          data-tm-lane-segments={layout.segments}
          style={{ height: layout.height }}
        >
          <svg
            className={TM_UI.sessionTreeLaneSvg}
            width={layout.cardX}
            height={layout.height}
            role="img"
            aria-label="会话分支连线"
            data-tm-ai-tree-lane-svg=""
          >
            {layout.paths.map((path) => (
              <path
                key={path.id}
                d={path.d}
                data-tm-lane-kind={path.kind}
                data-tm-lane-segment={path.segment % 5}
                data-tm-lane-active={path.active}
              />
            ))}
            {layout.rows.map((row) => (
              <circle
                key={`dot:${row.node.id}`}
                className={TM_UI.sessionTreeLaneDot}
                cx={row.dotX}
                cy={row.dotY}
                r={row.isHead ? 5 : (row.active ? 4 : 3.5)}
                data-tm-lane-entry-id={row.node.id}
                data-tm-lane-segment={row.segment % 5}
                data-tm-lane-active={row.active}
                data-tm-lane-dimmed={row.dimmed}
                data-tm-lane-head={row.isHead}
                onClick={() => onCheckout(row.node.id)}
              />
            ))}
          </svg>
          {layout.rows.map((row) => {
            const node = row.node
            const selected = node.id === selectedId
            const select = () => { onSelect(node.id); onCheckout(node.id) }
            return (
              <div
                key={row.node.id}
                className={TM_UI.sessionTreeLaneCard}
                data-tm-ai-tree-lane-row=""
                data-tm-lane-entry-id={node.id}
                data-tm-lane-index={row.index}
                data-tm-lane-column={row.lane}
                data-tm-lane-segment={row.segment}
                data-tm-lane-active={row.active}
                data-tm-lane-selected={selected}
                data-tm-lane-dimmed={row.dimmed}
                data-tm-lane-matched={row.matched}
                data-tm-lane-head={row.isHead}
                style={{ left: row.cardX, top: row.y, height: row.h, right: 6 }}
                role="button"
                tabIndex={0}
                aria-pressed={selected}
                aria-label={`${entryKindLabel(node)} ${node.preview}`}
                onClick={select}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' && event.key !== ' ') return
                  event.preventDefault()
                  select()
                }}
              >
                <span className={TM_UI.sessionTreeKind} data-tm-tree-tone={entryTone(node)}>
                  {entryKindLabel(node)}
                </span>
                {row.forks > 1 && (
                  <span className={TM_UI.sessionTreeTag} data-tm-tree-tag="fork">分叉 {row.forks}</span>
                )}
                <span className={TM_UI.sessionTreePreview}>{node.preview || '（空）'}</span>
                <span className={TM_UI.sessionTreeRowMeta}>{formatEntryTime(node.timestamp)}</span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export default function SessionTreeWindow() {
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
  const noFile = snapshot?.ok && snapshot.reason === 'no_file'
  const filterLabel = SESSION_TREE_FILTERS.find((option) => option.id === filter)?.label ?? filter

  const renderRow = (item: TimelineEntryItem) => {
    const node = item.row.node
    const selected = node.id === selectedId
    const tone = entryTone(node)
    const fork = item.fork
    // 同时是分叉点和旁路头时只显示分叉控件，避免两个 chevron 挤在一起；
    // 展开该旁路仍可走条目下方的「查看更多」。
    const head = !fork && item.head && item.head.remaining > 0 ? item.head : undefined
    const forkLabel = fork
      ? `${fork.expanded ? '收起' : '展开'} ${fork.sideCount} 条旁路`
      : ''
    return (
      <div
        key={node.id}
        role="treeitem"
        tabIndex={0}
        aria-selected={selected}
        aria-expanded={fork ? fork.expanded : undefined}
        data-tm-ai-tree-row=""
        data-tm-tree-entry-id={node.id}
        data-tm-tree-dimmed={item.row.dimmed}
        data-tm-tree-in-path={node.inPath}
        data-tm-tree-rail-depth={item.railDepth}
        data-tm-tree-compact={tone === 'meta'}
        data-tm-tree-side={item.side}
        data-tm-tree-side-head={item.head ? 'true' : 'false'}
        data-tm-ai-tree-fork={fork?.key ?? ''}
        className={tmUI(TM_UI.sessionTreeRow, item.side ? TM_UI.sessionTreeSide : '')}
        style={railStyle(item.railDepth)}
        onClick={() => setSelectedId(node.id)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          setSelectedId(node.id)
        }}
      >
        <span
          className={TM_UI.sessionTreeRail}
          data-tm-tree-in-path={node.inPath}
          aria-hidden="true"
        >
          <span className={TM_UI.sessionTreeDot} data-tm-tree-tone={tone} />
        </span>
        <div className={TM_UI.sessionTreeRowMain}>
          <div className="flex min-w-0 items-center gap-1">
            {fork ? (
              <button
                type="button"
                title={forkLabel}
                aria-label={forkLabel}
                data-tm-ai-tree-fork-toggle=""
                data-tm-tree-fork-expanded={fork.expanded}
                className={TM_UI.sessionTreeToggle}
                onClick={(event) => { event.stopPropagation(); toggleFork(fork.key, fork.expanded) }}
              >
                {fork.expanded
                  ? <ChevronDown className={TM_UI.iconSm} />
                  : <ChevronRight className={TM_UI.iconSm} />}
              </button>
            ) : head ? (
              <button
                type="button"
                title="展开这条旁路的后续条目"
                aria-label="展开更多"
                data-tm-ai-tree-more-inline=""
                className={TM_UI.sessionTreeToggle}
                onClick={(event) => { event.stopPropagation(); showMore(head.key) }}
              >
                <ChevronRight className={TM_UI.iconSm} />
              </button>
            ) : (
              <span className="w-3 shrink-0" aria-hidden="true" />
            )}
            <span className={TM_UI.sessionTreeKind} data-tm-tree-tone={tone}>
              {entryKindLabel(node)}
            </span>
            {fork && (
              <span className={TM_UI.sessionTreeTag} data-tm-tree-tag="fork">
                {fork.sideCount} 条旁路
              </span>
            )}
            {item.head && (
              <span className={TM_UI.sessionTreeTag} data-tm-tree-tag="head">旁路 · 首条</span>
            )}
            {node.label && <span className={TM_UI.badgeAccent}>{node.label}</span>}
            <span className={TM_UI.sessionTreeRowMeta}>
              {node.isLeaf && <span className={TM_UI.badgeAccent}>leaf</span>}
              {node.tokens !== undefined && <span>{formatCount(node.tokens)} tok</span>}
              <span>{formatEntryTime(node.timestamp)}</span>
            </span>
          </div>
          <div className={TM_UI.sessionTreePreview}>{node.preview || '（空）'}</div>
        </div>
      </div>
    )
  }

  return (
    <aside
      role="region"
      aria-label="Pi 会话树"
      data-tm-ai-tree-window=""
      data-tm-ai-tree-view={activeView}
      data-tm-keep-right-panel=""
      className={tmUI(TM_UI.aiSettingsWindow, 'absolute inset-y-0 right-0 tm-fade-enter')}
      style={{ left: 'var(--tm-workspace-left-boundary, 0px)' }}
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
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-2" data-tm-ai-tree-raw="">
          <div className={TM_UI.sessionTreeRawBar}>
            <span data-tm-ai-tree-raw-count="">显示 {rawView.rows.length} / 共 {rawView.total} 行</span>
            <span>过滤「{filterLabel}」{query.trim() ? ` · 搜索「${query.trim()}」` : ''}</span>
            {snapshot?.rawTruncated && <span>文件过大，已截断展示</span>}
            <span>原文只读，着色不改变内容；完整单条请回「会话时间线」点选查看</span>
          </div>
          {noFile || rawView.total === 0 ? (
            <div className={TM_UI.sessionTreeEmpty}>
              <Braces className={TM_UI.iconLg} />
              <span>当前会话还没有写入 JSONL 文件（发出第一条消息后出现）。</span>
            </div>
          ) : rawView.rows.length === 0 ? (
            <div className={TM_UI.sessionTreeEmpty}>
              <Search className={TM_UI.iconLg} />
              <span>没有符合当前过滤 / 搜索条件的行。</span>
            </div>
          ) : (
            <div className={TM_UI.sessionTreeRaw}>
              {rawView.rows.map((row) => <RawLine key={row.index} row={row} query={query} />)}
            </div>
          )}
        </div>
      ) : (
        <div className={TM_UI.sessionTreeBody}>
          {activeView === 'lane' ? (
            <LanePane
              layout={laneLayout}
              laneMode={laneMode}
              previewHeadId={previewHeadId}
              selectedId={selectedId}
              noFile={Boolean(noFile)}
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
              <div
                key={item.key}
                className={tmUI(TM_UI.sessionTreeMore, TM_UI.sessionTreeSide)}
                data-tm-ai-tree-more=""
                data-tm-tree-more-key={item.branchKey}
                style={railStyle(item.railDepth)}
              >
                <button
                  type="button"
                  className={TM_UI.button}
                  data-tm-ai-tree-more-btn=""
                  onClick={() => showMore(item.branchKey)}
                >
                  <ChevronDown className={TM_UI.iconSm} />
                  {item.label}
                </button>
              </div>
            ) : renderRow(item))}
          </div>
          )}

          <div className={TM_UI.sessionTreeDetail} data-tm-ai-tree-detail="">
            {!selectedNode ? (
              <div className={TM_UI.sessionTreeEmpty}>
                <GitBranch className={TM_UI.iconLg} />
                <strong>点击左侧任意条目，查看它的完整字段与原始 JSON</strong>
                <span>
                  共 {stats.totalEntries} 条 entry · {stats.messageCount} 条消息
                  · {stats.branchPoints} 个分支点 · 最大深度 {stats.maxDepth}
                </span>
                <span>主线始终平铺；只有分叉点能收起旁路，旁路默认只露首条、每次展开 10 条。</span>
                {stats.truncated && <span>节点数超出展示上限，已截断。</span>}
              </div>
            ) : (
              <>
                <div className={tmUI(TM_UI.label, 'mb-1')}>条目详情（只读）</div>
                <div className={TM_UI.sessionTreeDetailGroup}>基本信息</div>
                <Field label="类型">{entryKindLabel(selectedNode)} · {selectedNode.type}</Field>
                {selectedNode.role && <Field label="角色">{selectedNode.role}</Field>}
                <Field label="时间">{formatEntryTime(selectedNode.timestamp)} · {selectedNode.timestamp || '—'}</Field>
                <Field label="entry id">{selectedNode.id}</Field>
                <Field label="parentId">{selectedNode.parentId ?? '(根)'}</Field>

                <div className={TM_UI.sessionTreeDetailGroup}>结构与位置</div>
                <Field label="深度 / 子级">第 {selectedNode.depth} 层 · {selectedNode.childCount} 个子条目</Field>
                <Field label="生效路径">{selectedNode.inPath ? '是（root → leaf）' : '否（旁路分支）'}</Field>
                {selectedNode.label && <Field label="标记">{selectedNode.label}</Field>}

                <div className={TM_UI.sessionTreeDetailGroup}>内容与用量</div>
                {selectedNode.model && <Field label="模型">{selectedNode.model}</Field>}
                {selectedNode.stopReason && <Field label="停止原因">{selectedNode.stopReason}</Field>}
                {selectedNode.tokens !== undefined && <Field label="tokens">{formatCount(selectedNode.tokens)}</Field>}
                {selectedNode.cost !== undefined && <Field label="cost">{formatCost(selectedNode.cost)}</Field>}
                {selectedNode.toolCalls && selectedNode.toolCalls.length > 0 && (
                  <Field label="工具调用">{selectedNode.toolCalls.join('、')}</Field>
                )}
                <Field label="原文字符数">{formatCount(selectedNode.chars)}</Field>

                <div className={TM_UI.sessionTreeDetailGroup}>摘要</div>
                <div className={TM_UI.sessionTreeQuote}>{selectedNode.preview || '（空）'}</div>
                <div className="mt-2 flex flex-wrap gap-1">
                  <button
                    type="button"
                    title="按需读取这条 entry 的完整 JSON"
                    onClick={() => setShowRawJson(!showRawJson)}
                    className={showRawJson ? TM_UI.buttonActive : TM_UI.button}
                    data-tm-ai-tree-json-toggle=""
                  >
                    {showRawJson ? '收起原始 JSON' : '查看原始 JSON'}
                  </button>
                </div>
                {showRawJson && (
                  detailLoading
                    ? <div className={tmUI(TM_UI.hint, 'mt-2')}>正在读取原始条目…</div>
                    : (
                      <pre className={TM_UI.sessionTreeJson} data-tm-ai-tree-entry-json="">
                        {detail?.json || detail?.reason || '（无内容）'}
                      </pre>
                    )
                )}
                {detail?.truncated && <div className={tmUI(TM_UI.hint, 'mt-1')}>原始条目过长，已截断展示。</div>}
              </>
            )}
          </div>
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
