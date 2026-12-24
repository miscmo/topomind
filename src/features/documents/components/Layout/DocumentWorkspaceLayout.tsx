import { memo, useState, useCallback, useRef, useEffect, type PointerEvent as ReactPointerEvent } from 'react'
import { FileText, Link2, ListTree, Lock, LockOpen, Pin, PinOff } from 'lucide-react'
import type { DetailSidebarTab, DocumentSaveStatus, DocumentWorkspaceLayoutProps, TocItem } from '../../types/workspaceTypes'
import { useResizePanel } from '../../../../hooks/useResizePanel'
import { logAction } from '../../../../core/log-backend'
import { recordStep } from '../../../../core/traceBuffer'
import { useRightPanelStore } from '@/stores/rightPanelStore'
import { useDetailLockStore } from '../../../right-panel/model/detailLockStore'
import { useGraphStore, useSelectedNodeId } from '../../../../stores/graphStore'
import { useTabStore, useGraphSession } from '../../../../stores/tabs/tabStore'
import { scrollChildIntoView } from '../../SmartDocumentEditor/smartDocumentUtils'
import {
  freezeHeavyEditorWidthIn,
  restoreEditorWidthFreeze,
  type EditorWidthFreezeEntry,
} from '../../model/editorDragWidthFreeze'

// 目录固定状态持久化；旧的 topomind_toc_panel_position（自由拖动位置）已废弃，不再读取。
const TOC_PINNED_KEY = 'topomind_toc_pinned'
// 触发条只保留「上下拖动」：存相对编辑器正文区可用高度的比例 0~1，窗口缩放后位置仍合理。
const TOC_RAIL_Y_KEY = 'topomind_toc_rail_y'
// 鼠标从触发条移到面板之间可能短暂离开命中区，延迟关闭避免面板闪烁。
const TOC_CLOSE_DELAY_MS = 150
// 极短的展开延迟：给「按住触发条直接拖动」留出抓取窗口，同时不影响 hover 的即时感。
const TOC_OPEN_DELAY_MS = 90
// 触发条尺寸：收起态也能一眼看到「目录 + 可拖动」。高度 69 ≈ 原 104 的 2/3。
const TOC_RAIL_WIDTH = 22
const TOC_RAIL_HEIGHT = 69
const TOC_RAIL_EDGE = 12
const TOC_HEADER_HEIGHT = 36
// 触发条与面板不再是两个物体，而是同一个 morph 容器的两种形态：
// 宽/高/圆角/底色/边框/阴影连续过渡。展开宽度按目录项内容自适应，夹在 [MIN, MAX] 之间；
// 超过 MAX 的单个目录项用省略号截断（title 可看全文），不出现横向滚动条。
// 下限 320→160→240（用户最终拍板 240）：320px≈24 个汉字会把窄/宽目录一起钳住，看着像固定宽度。
// 240px≈18 个汉字：13 字以内的短目录落在下限是用户接受的预期，21 字起进入自适应区间，
// 37 字左右一路撑到 480 才封顶；标题栏（图钉/目录/数量）在 240 下也不挤。
const TOC_PANEL_MIN_WIDTH = 240
// 480 = 原 320 × 1.5：长标题能多显示一截，仍封顶、仍不出现横向滚动条。
const TOC_PANEL_MAX_WIDTH = 480
// 目录列表左右 padding（pl-2 + pr-4），测量内容自然宽度时补回。
const TOC_LIST_PADDING_X = 8 + 16
// 目录项共用样式：真实按钮与离屏宽度探针必须用同一套字号/缩进/间距，测量才准。
const TOC_ROW_CLASS = 'flex min-w-0 items-center gap-1.5 text-left text-[length:var(--font-size-base)] leading-[1.5] py-1 px-1.5 rounded-md border-none bg-transparent'
const TOC_PANEL_MIN_HEIGHT = TOC_RAIL_HEIGHT + TOC_HEADER_HEIGHT
const TOC_MORPH_MS = 300
// 标准缓动而非前载的 easeOutQuint：前 1/4 时间只张开约 1/3，才看得出「竖条在长成面板」。
const TOC_MORPH_EASING = 'cubic-bezier(0.4, 0, 0.2, 1)'
// 左侧分区导航：图标按钮，与面板内列表共用同一套细边框 / 圆角 / hover 语言。
const RAIL_BUTTON = 'flex h-7 w-7 items-center justify-center rounded-md border border-transparent text-[color:var(--color-text-muted)] bg-transparent cursor-pointer transition-colors hover:bg-[var(--color-hover-bg)] hover:text-[color:var(--color-accent)] disabled:opacity-40 disabled:cursor-not-allowed'
const RAIL_BUTTON_ACTIVE = '!bg-[var(--color-accent-soft)] !text-[color:var(--color-accent)]'

export const DocumentWorkspaceLayout = memo(function DocumentWorkspaceLayout({
  isDirty,
  onSave,
  documentType,
  detailHeader,
  documentsTabContent,
  backlinksTabContent,
  detailSidebarTab: controlledDetailSidebarTab,
  onDetailSidebarTabChange,
  detailSidebarCollapsed: controlledDetailSidebarCollapsed,
  detailSidebarFloating,
  onDetailSidebarCollapsedChange,
  onSidebarHoverChange,
  tocItems: providedTocItems,
  onTocItemClick,
  activeTocId,
  editorContent,
  statusBarContent,
  renderStatusBar
}: DocumentWorkspaceLayoutProps) {
  const [saveStatus, setSaveStatus] = useState<DocumentSaveStatus>('idle')
  const [saveError, setSaveError] = useState<string | null>(null)
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null)
  const [internalDetailSidebarCollapsed, setInternalDetailSidebarCollapsed] = useState(false)
  const [detailSidebarWidth, setDetailSidebarWidth] = useState(() => {
    const saved = localStorage.getItem('topomind_detail_sidebar_width')
    return saved ? parseInt(saved, 10) : 180
  })
  const [internalDetailSidebarTab, setInternalDetailSidebarTab] = useState<DetailSidebarTab>('documents')
  // 点击目录项时锁定高亮，屏蔽滚动联动的覆写，直到 scroll-spy 追上一致 / 用户手动滚动 / 超时
  const [manualActiveId, setManualActiveId] = useState<string | null>(null)

  // 目录默认收起成贴右缘的触发条：hover 展开、鼠标移出才隐藏；左上角图钉可固定常驻。
  // 面板始终吸附右侧（不再支持左右自由拖动），触发条只允许上下拖动。
  const [tocPinned, setTocPinned] = useState<boolean>(() => {
    try { return localStorage.getItem(TOC_PINNED_KEY) === 'true' } catch { return false }
  })
  const [tocHovered, setTocHovered] = useState(false)
  const tocExpanded = tocPinned || tocHovered
  const tocCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const tocOpenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const tocListRef = useRef<HTMLDivElement>(null)
  const tocPanelContentRef = useRef<HTMLDivElement>(null)

  const [tocRailRatio, setTocRailRatio] = useState<number>(() => {
    try {
      const raw = localStorage.getItem(TOC_RAIL_Y_KEY)
      const value = raw == null ? 0 : Number.parseFloat(raw)
      return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
    } catch { return 0 }
  })
  const tocRailRatioRef = useRef(tocRailRatio)
  // tocZoneRef 覆盖「顶部编号工具栏 + 正文滚动区」整块高度；拖动/定位只认正文滚动区的上下边界，
  // 否则向上拖会盖住编号工具栏。scroller 未就绪时回退到整块高度。
  const [tocZoneHeight, setTocZoneHeight] = useState(0)
  const [tocEditorTop, setTocEditorTop] = useState(0)
  const [tocEditorHeight, setTocEditorHeight] = useState(0)
  // 滚动条宽度之外再留 10px 视觉间隙，避免和原生滚动条挤成「两条细条」。
  const [tocRightInset, setTocRightInset] = useState(10)
  // 面板内容自然高度 / 目录项自然宽度（实测，收起态 visibility:hidden 仍有布局）。
  const [tocPanelHeight, setTocPanelHeight] = useState(TOC_PANEL_MIN_HEIGHT)
  // 初值 0：测量前不要先给一个假的自然宽度（旧版初值 320 会让首帧算出 344 的假面板宽度）。
  const [tocNaturalWidth, setTocNaturalWidth] = useState(0)
  const [tocDragging, setTocDragging] = useState(false)
  const tocZoneRef = useRef<HTMLDivElement>(null)
  const tocWidthProbeRef = useRef<HTMLDivElement>(null)
  const tocDragRef = useRef<{ startY: number; startTop: number; moved: boolean } | null>(null)
  const tocDraggingRef = useRef(false)
  const hasToc = (providedTocItems?.length ?? 0) > 0
  // 目录项内容签名：文字/层级/编号变化会改变自然宽度，需要重新测量。
  const tocItemsSignature = (providedTocItems ?? [])
    .map((item) => `${item.id}:${item.level}:${item.number ?? ''}:${item.text}`)
    .join('|')

  const tocBoundsTop = tocEditorHeight > 0 ? tocEditorTop : 0
  const tocBoundsBottom = tocEditorHeight > 0 ? tocEditorTop + tocEditorHeight : tocZoneHeight
  const tocBoundsHeight = Math.max(0, tocBoundsBottom - tocBoundsTop)
  // 正文区比触发条本身还矮时，触发条也按可用高度收缩，保证收起态底边同样不出界。
  const tocRailHeight = Math.min(TOC_RAIL_HEIGHT, Math.max(0, tocBoundsHeight - TOC_RAIL_EDGE * 2))
  // 锚点 = 触发条 top，按可用高度比例换算；只依赖正文区尺寸，不随形态/内容变化，持久化才稳定。
  const tocRailRange = Math.max(0, tocBoundsHeight - tocRailHeight - TOC_RAIL_EDGE * 2)
  const tocRailTop = tocBoundsTop + TOC_RAIL_EDGE + tocRailRange * tocRailRatio
  const tocMaxRailTop = tocBoundsTop + TOC_RAIL_EDGE + tocRailRange
  // 面板高度只由「自身内容」和「正文区总高度」决定，不随触发条位置变化 ——
  // 不再出现越往下拖面板越矮、越往上拖又变高的自适应压缩。
  // 上限严格受正文区总高约束（不设超过可用空间的下限），否则窗口很矮时面板底边仍会越界；
  // 列表 maxHeight 只依赖这个上限，不依赖实测高度，避免测量与布局互相钳制。
  const tocShellMaxHeight = Math.max(0, tocBoundsHeight - TOC_RAIL_EDGE * 2)
  const tocShellHeight = Math.min(Math.max(TOC_PANEL_MIN_HEIGHT, tocPanelHeight), tocShellMaxHeight)
  const tocListMaxHeight = Math.max(0, tocShellMaxHeight - TOC_HEADER_HEIGHT)
  // 触发条在底部时，展开的面板自动上移，保证底边仍贴住正文区底边（不与触发条死板对齐）。
  const tocMaxPanelTop = Math.max(
    tocBoundsTop + TOC_RAIL_EDGE,
    tocBoundsBottom - TOC_RAIL_EDGE - tocShellHeight,
  )
  const tocPanelTop = Math.min(tocRailTop, tocMaxPanelTop)
  // 宽度 = 目录项自然宽度 + 列表 padding，夹在 min/max 之间；超过 max 的行按面板宽度省略截断。
  const tocPanelWidth = Math.min(
    TOC_PANEL_MAX_WIDTH,
    Math.max(TOC_PANEL_MIN_WIDTH, tocNaturalWidth + TOC_LIST_PADDING_X),
  )
  // 内容层随容器左缘一起向左推（translateX = clip 右侧裁量），
  // 让文字从第一帧就贴着容器左缘出现，而不是等板子长完才从右侧空白里「迟到」。
  const tocClipRight = tocExpanded ? 0 : tocPanelWidth - TOC_RAIL_WIDTH
  const tocClipBottom = Math.max(
    0,
    tocPanelHeight - (tocExpanded ? tocShellHeight : tocRailHeight),
  )

  const toggleTocPinned = useCallback(() => {
    const next = !tocPinned
    setTocPinned(next)
    try { localStorage.setItem(TOC_PINNED_KEY, String(next)) } catch { /* ignore */ }
  }, [tocPinned])

  const cancelTocClose = useCallback(() => {
    if (tocCloseTimerRef.current != null) {
      clearTimeout(tocCloseTimerRef.current)
      tocCloseTimerRef.current = null
    }
  }, [])
  const cancelTocOpen = useCallback(() => {
    if (tocOpenTimerRef.current != null) {
      clearTimeout(tocOpenTimerRef.current)
      tocOpenTimerRef.current = null
    }
  }, [])

  // 鼠标进入：留 90ms 抓取窗口（按住即可直接拖动），随后展开；键盘 focus 立即展开。
  const handleTocEnter = useCallback(() => {
    cancelTocClose()
    if (tocDraggingRef.current) return
    if (tocPinned || tocHovered) {
      setTocHovered(true)
      return
    }
    cancelTocOpen()
    tocOpenTimerRef.current = setTimeout(() => setTocHovered(true), TOC_OPEN_DELAY_MS)
  }, [cancelTocClose, cancelTocOpen, tocPinned, tocHovered])
  const handleTocFocus = useCallback(() => {
    cancelTocOpen()
    cancelTocClose()
    if (!tocDraggingRef.current) setTocHovered(true)
  }, [cancelTocOpen, cancelTocClose])
  const handleTocLeave = useCallback(() => {
    cancelTocOpen()
    cancelTocClose()
    // 拖动过程中指针可能滑出容器，此时不要收起；唯一隐藏入口仍是「鼠标移出」。
    if (tocDraggingRef.current) return
    tocCloseTimerRef.current = setTimeout(() => setTocHovered(false), TOC_CLOSE_DELAY_MS)
  }, [cancelTocOpen, cancelTocClose])

  // 拖动指针挂在 morph 容器上：收起态整条 22px 都是把手，展开态整条标题栏（目录标题栏）
  // 都是把手（图钉按钮除外），这样捕获目标始终是同一个稳定元素，且不会抢走目录项 / 图钉的点击。
  const handleTocPointerDown = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0) return
    const fromHandle = !!(e.target as HTMLElement).closest?.('[data-toc-drag-handle]')
    // 标题栏（含图钉按钮）整体是把手，但图钉按钮是独立交互控件，按下它只切换固定态、不触发拖动。
    const onInteractive = !!(e.target as HTMLElement).closest?.('[data-toc-skip-drag]')
    if (tocExpanded && (!fromHandle || onInteractive)) return
    cancelTocOpen()
    cancelTocClose()
    tocDraggingRef.current = true
    // 展开态从「面板实际 top」起拖（可能已被自适应上移），收起态从触发条 top 起拖。
    tocDragRef.current = { startY: e.clientY, startTop: tocExpanded ? tocPanelTop : tocRailTop, moved: false }
    setTocDragging(true)
    e.currentTarget.setPointerCapture(e.pointerId)
  }, [tocExpanded, tocRailTop, tocPanelTop, cancelTocOpen, cancelTocClose])

  const handleTocPointerMove = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    const drag = tocDragRef.current
    if (!drag) return
    const dy = e.clientY - drag.startY
    if (!drag.moved && Math.abs(dy) < 3) return
    drag.moved = true
    // 展开态的最大 top 按「面板整高」算，到正文区底部即停住；收起态按触发条高度算。
    // 两者都不得越过正文区上边界（顶部编号工具栏），也不得越出下边界。
    const minTop = tocBoundsTop + TOC_RAIL_EDGE
    const maxTop = tocExpanded ? tocMaxPanelTop : tocMaxRailTop
    const nextTop = Math.min(maxTop, Math.max(minTop, drag.startTop + dy))
    const nextRatio = tocRailRange > 0 ? (nextTop - minTop) / tocRailRange : 0
    tocRailRatioRef.current = nextRatio
    setTocRailRatio(nextRatio)
  }, [tocExpanded, tocMaxPanelTop, tocMaxRailTop, tocBoundsTop, tocRailRange])

  const finishTocDrag = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    if (!tocDraggingRef.current) return
    const moved = tocDragRef.current?.moved ?? false
    tocDraggingRef.current = false
    tocDragRef.current = null
    setTocDragging(false)
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    if (moved) {
      try { localStorage.setItem(TOC_RAIL_Y_KEY, String(tocRailRatioRef.current)) } catch { /* ignore */ }
      return
    }
    // 收起态点击触发条：pointerdown 会取消 90ms 展开定时器，而展开原先只靠
    // button 的 focus 兜底，触摸 / 不产生 focus 的场景点不开。这里按「本次未发生
    // 拖动」补一次主动展开；拖动结束后不展开，避免干扰调位置。
    if (!tocExpanded) {
      cancelTocOpen()
      cancelTocClose()
      setTocHovered(true)
    }
  }, [tocExpanded, cancelTocOpen, cancelTocClose])

  useEffect(() => {
    const sync = (e: StorageEvent) => {
      if (e.key === TOC_PINNED_KEY) setTocPinned(e.newValue === 'true')
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [])
  useEffect(() => {
    return () => {
      if (tocCloseTimerRef.current != null) clearTimeout(tocCloseTimerRef.current)
      if (tocOpenTimerRef.current != null) clearTimeout(tocOpenTimerRef.current)
    }
  }, [])

  // 有效的当前标题 = 点击锁定的 id 优先，否则跟随滚动联动算出的 activeTocId
  const effectiveActiveId = manualActiveId ?? activeTocId

  // 点击锁定释放：scroll-spy 已追上到同一标题、或用户手动滚动（滚轮/方向键/空格/PageUp-Down/Home-End）时，解除锁定。
  // 注意：不再用固定 2s 超时无条件释放——否则当 scroll-spy 尚未追上（或算出不同 id）时会回退到错误的高亮项。
  useEffect(() => {
    if (!manualActiveId) return
    if (activeTocId === manualActiveId) {
      setManualActiveId(null)
      return
    }
    const release = () => setManualActiveId(null)
    const onUserScrollIntent = (e: Event) => {
      if (e.type === 'wheel') {
        release()
        return
      }
      if (e.type === 'keydown') {
        const k = (e as KeyboardEvent).key
        if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(k)) release()
      }
    }
    window.addEventListener('wheel', onUserScrollIntent, { passive: true })
    window.addEventListener('keydown', onUserScrollIntent)
    return () => {
      window.removeEventListener('wheel', onUserScrollIntent)
      window.removeEventListener('keydown', onUserScrollIntent)
    }
  }, [manualActiveId, activeTocId])

  // 滚动联动：当前所在标题在目录列表内自动滚动到可见区域（仅当展开时）
  // 只调整目录列表自身的 scrollTop（scrollChildIntoView），不用 scrollIntoView：
  // 后者会连带滚动祖先链上任何存在滚动空间的容器（html/body、图谱页、内容区），
  // 表现为「整个页面往上漂移、底部露出空白」，且漂移无法用滚轮滚回。
  useEffect(() => {
    if (!effectiveActiveId || !tocExpanded || !tocListRef.current) return
    const activeEl = tocListRef.current.querySelector<HTMLElement>(`[data-toc-id="${CSS.escape(effectiveActiveId)}"]`)
    if (!activeEl) return
    scrollChildIntoView(tocListRef.current, activeEl)
  }, [effectiveActiveId, tocExpanded])
  const containerRef = useRef<HTMLDivElement>(null)
  const detailSidebarRef = useRef<HTMLElement>(null)
  const sidebarFreezeRef = useRef<EditorWidthFreezeEntry[]>([])
  const sidebarFreezeAttemptedRef = useRef(false)
  const sidebarPreviewActiveRef = useRef(false)
  
  const tocItems = providedTocItems ?? []

  // 实测编辑器「正文滚动区」的上下边界与原生滚动条宽度：拖动/定位只在这个区间内，
  // 顶部编号工具栏不被覆盖；浮层贴滚动条内侧避免压住滚动条。ResizeObserver 同步窗口缩放、
  // 工具栏显隐、滚动条出现/消失（overlay 滚动条宽度为 0）。
  useEffect(() => {
    if (!hasToc) return
    const zone = tocZoneRef.current
    if (!zone) return
    const measure = () => {
      setTocZoneHeight(zone.clientHeight)
      const scroller = containerRef.current?.querySelector<HTMLElement>('.tm-smart-editor-scroll')
      if (scroller) {
        const zoneRect = zone.getBoundingClientRect()
        const rect = scroller.getBoundingClientRect()
        setTocEditorTop(rect.top - zoneRect.top)
        setTocEditorHeight(rect.height)
        const barWidth = Math.max(0, scroller.offsetWidth - scroller.clientWidth)
        setTocRightInset(barWidth + 10)
      }
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(zone)
    const scroller = containerRef.current?.querySelector<HTMLElement>('.tm-smart-editor-scroll')
    if (scroller) observer.observe(scroller)
    return () => observer.disconnect()
  }, [hasToc])

  // 面板内容自然高度：收起态 visibility:hidden 仍有布局，可直接量 scrollHeight。
  // 列表 maxHeight 只依赖正文区总高（不依赖这个实测值），避免测量与布局互相钳制形成坏的不动点。
  useEffect(() => {
    if (!hasToc) return
    const el = tocPanelContentRef.current
    if (!el) return
    const measure = () => setTocPanelHeight(el.scrollHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [hasToc])

  // 目录项自然宽度：离屏 probe 用 w-max，宽度由最长标题决定，不受面板当前宽度钳制。
  // 它不包住真实列表，所以超长标题既不会撑出横向滚动条，也不会让真实行失去截断基准。
  useEffect(() => {
    if (!hasToc) return
    const el = tocWidthProbeRef.current
    if (!el) return
    let cancelled = false
    const measure = () => {
      if (cancelled) return
      // scrollWidth 不受祖先 transform 缩放影响，与 rect 取较大值，避免缩放场景下把宽度测小。
      setTocNaturalWidth(Math.ceil(Math.max(el.getBoundingClientRect().width, el.scrollWidth)))
    }
    measure()
    // 只靠 ResizeObserver 有测量时机风险：首帧布局未稳、字体异步加载完成、从收起态
    // 展开时 visibility 变化都可能让文字宽度改变而回调未覆盖。补两次主动重测，
    // 保证面板宽度确实「被最长目录项撑开」，不会一直停在初始值。
    const raf = requestAnimationFrame(measure)
    void document.fonts?.ready.then(measure).catch(() => {})
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => {
      cancelled = true
      cancelAnimationFrame(raf)
      observer.disconnect()
    }
  }, [hasToc, tocItemsSignature, tocExpanded])

  // 目录缩进相对"当前目录里最顶级标题"，而非绝对等级：
  // 例如全文只有 H4 时，H4 的缩进应为 0（作为顶级），而不是固定的 H4 缩进。
  const minTocLevel = tocItems.reduce(
    (min, item) => (item.level < min ? item.level : min),
    Infinity,
  )
  const tocBaseLevel = Number.isFinite(minTocLevel) ? minTocLevel : 1

  const detailSidebarCollapsed = controlledDetailSidebarCollapsed ?? internalDetailSidebarCollapsed
  const detailSidebarTab = controlledDetailSidebarTab ?? internalDetailSidebarTab
  const effectiveFloating = detailSidebarFloating
  const showSidebarContent = !detailSidebarCollapsed || effectiveFloating
  const isSaving = saveStatus === 'saving'

  const isMaximized = useRightPanelStore((s) => s.rightPanelMaximized)
  const toggleMaximized = useRightPanelStore((s) => s.toggleRightPanelMaximized)
  const isRightPanelLocked = useRightPanelStore((s) => s.rightPanelLocked)
  const toggleRightPanelLocked = useRightPanelStore((s) => s.toggleRightPanelLocked)

  // 锁定按知识库(kbPath)维度隔离：只取当前知识库自己的锁定状态，避免切库后串扰。
  // 面板锁定同时固定当前展示节点（与画布并列入驻期间不随选中变化切换文档）。
  const selectedNodeIdRaw = useSelectedNodeId()
  const activeTabId = useTabStore((s) => s.activeTabId)
  const graphSession = useGraphSession(activeTabId)
  const kbPath = graphSession.kbPath
  const lockedTarget = useDetailLockStore((s) => (kbPath ? (s.lockedByKb[kbPath] ?? null) : null))
  const lockNode = useDetailLockStore((s) => s.lockNode)
  const unlock = useDetailLockStore((s) => s.unlock)
  const selectedNodeLabel = useGraphStore((s) => (selectedNodeIdRaw ? s.nodesMap.get(selectedNodeIdRaw)?.data.label ?? '' : ''))
  const selectedNodeChildCount = useGraphStore((s) => (selectedNodeIdRaw ? s.nodesMap.get(selectedNodeIdRaw)?.data.childCount ?? 0 : 0))

  const handleToggleRightPanelLock = useCallback(() => {
    const willLock = !useRightPanelStore.getState().rightPanelLocked
    toggleRightPanelLocked()
    if (!willLock) {
      unlock(kbPath)
      return
    }
    if (lockedTarget) {
      lockNode(kbPath, lockedTarget)
      return
    }
    if (!selectedNodeIdRaw) return
    lockNode(kbPath, {
      nodeId: selectedNodeIdRaw,
      roomPath: graphSession.roomPath || graphSession.kbPath,
      label: selectedNodeLabel,
      childCount: selectedNodeChildCount,
    })
  }, [
    kbPath,
    graphSession.kbPath,
    graphSession.roomPath,
    lockNode,
    lockedTarget,
    selectedNodeChildCount,
    selectedNodeIdRaw,
    selectedNodeLabel,
    toggleRightPanelLocked,
    unlock,
  ])

  const restoreSidebarPreview = useCallback(() => {
    const entries = sidebarFreezeRef.current
    sidebarFreezeRef.current = []
    sidebarFreezeAttemptedRef.current = false
    sidebarPreviewActiveRef.current = false
    restoreEditorWidthFreeze(entries)
  }, [])

  const applySidebarPreviewWidth = useCallback((width: number) => {
    // 先冻结超长正文宽度（以变更前宽度为基准），再改侧栏宽度：避免每帧整篇重排。
    if (!sidebarFreezeAttemptedRef.current) {
      sidebarFreezeAttemptedRef.current = true
      const entries = freezeHeavyEditorWidthIn(containerRef.current)
      if (entries.length > 0) sidebarFreezeRef.current = entries
    }
    const aside = detailSidebarRef.current
    if (!aside) return
    sidebarPreviewActiveRef.current = true
    aside.style.width = `${width}px`
  }, [])

  const finishSidebarResize = useCallback(({ width }: { width: number }) => {
    restoreSidebarPreview()
    if (!Number.isFinite(width) || width <= 0) {
      const aside = detailSidebarRef.current
      if (aside) aside.style.width = `${detailSidebarWidth}px`
      return
    }
    setDetailSidebarWidth(width)
    localStorage.setItem('topomind_detail_sidebar_width', String(width))
  }, [detailSidebarWidth, restoreSidebarPreview])

  // 拖拽中被卸载时还原正文冻结样式。
  useEffect(() => () => {
    if (sidebarPreviewActiveRef.current) restoreSidebarPreview()
  }, [restoreSidebarPreview])

  const { isResizing: isSidebarResizing, handleMouseDown: handleSidebarResizeMouseDown } = useResizePanel({
    initialWidth: detailSidebarWidth,
    onWidthChange: applySidebarPreviewWidth,
    onResizeEnd: finishSidebarResize,
    minWidth: 180,
    maxWidth: 360,
    direction: 'left',
  })

  const setDetailSidebarCollapsed = useCallback((collapsed: boolean) => {
    if (controlledDetailSidebarCollapsed === undefined) {
      setInternalDetailSidebarCollapsed(collapsed)
    }
    onDetailSidebarCollapsedChange?.(collapsed)
  }, [controlledDetailSidebarCollapsed, onDetailSidebarCollapsedChange])

  const setDetailSidebarTab = useCallback((tab: DetailSidebarTab) => {
    if (controlledDetailSidebarTab === undefined) {
      setInternalDetailSidebarTab(tab)
    }
    onDetailSidebarTabChange?.(tab)
  }, [controlledDetailSidebarTab, onDetailSidebarTabChange])

  const handleSave = useCallback(async () => {
    if (!isDirty || isSaving) return

    setSaveStatus('saving')
    setSaveError(null)
    try {
      await onSave()
      setLastSavedAt(Date.now())
      setSaveStatus('saved')
      // P7：实际写盘成功由 session 层写 1 条 document.save；UI 层只记内存步骤，
      // 失败路径仍保留 _failed（那是独立事实，不是重复上报）。
      recordStep({ name: 'document.save.ui_ack', outcome: 'saved', params: { documentType } })
    } catch (err) {
      setSaveStatus('error')
      setSaveError(err instanceof Error ? err.message : String(err))
      logAction('document.save_failed', 'DocumentWorkspaceLayout', { error: err instanceof Error ? err.message : String(err), documentType })
    }
  }, [isDirty, isSaving, onSave, documentType])

  const saveTimeoutRef = useRef<number | undefined>(undefined)
  // timer 触发时必须拿到最新的 handleSave（它依赖 isSaving / onSave），但不能把
  // handleSave 放进下面 effect 的依赖：saveStatus 一变它就会重建，导致重复排定。
  const handleSaveRef = useRef(handleSave)
  useEffect(() => { handleSaveRef.current = handleSave }, [handleSave])

  /**
   * 自动保存只由「草稿内容变化」(onSave 重建) 与 isDirty 驱动，刻意不把 saveStatus
   * 当闸门：写盘失败后 saveStatus 停在 error、isDirty 恒为 true，旧实现里两个分支
   * 都不命中，之后无论怎么输入都不会再排定定时器（自动保存永久停摆）。
   * 现在失败后保留错误展示，用户下一次输入重新 debounce 一次重试；同时避免
   * 依赖 saveStatus 造成的每 1.5s 无限空转重试。
   */
  useEffect(() => {
    if (!isDirty) {
      clearTimeout(saveTimeoutRef.current)
      setSaveStatus(lastSavedAt ? 'saved' : 'idle')
      setSaveError(null)
      return undefined
    }
    setSaveError(null)
    setSaveStatus('dirty')
    clearTimeout(saveTimeoutRef.current)
    saveTimeoutRef.current = window.setTimeout(() => {
      void handleSaveRef.current()
    }, 1500)
    return () => clearTimeout(saveTimeoutRef.current)
  }, [onSave, isDirty, lastSavedAt])

  const handleTocJump = useCallback((item: TocItem) => {
    setManualActiveId(item.id)
    if (onTocItemClick) {
      onTocItemClick(item)
    }
  }, [onTocItemClick])

  const handleRailTabClick = useCallback((tab: DetailSidebarTab) => {
    if (!detailSidebarCollapsed && detailSidebarTab === tab) {
      setDetailSidebarCollapsed(true)
    } else {
      setDetailSidebarTab(tab)
      setDetailSidebarCollapsed(false)
    }
  }, [detailSidebarCollapsed, detailSidebarTab, setDetailSidebarCollapsed, setDetailSidebarTab])

  // 右栏是贴窗口边缘的整片面板，外壳（RightPanelShell）为方形：这里保持直角，
  // 否则四个圆角会透出外壳底色，看起来像面板被磨圆了。
  return (
    <div 
      ref={containerRef}
      className={`flex flex-col h-full border border-[var(--color-border)] overflow-hidden bg-[var(--color-surface)] shadow-[var(--shadow-sm)] ${documentType}`} 
    >
      <div className="flex flex-1 overflow-hidden relative">
        {documentType === 'detail' && !effectiveFloating && (
          /* 顶部 40px 让给容器层的常驻折叠按钮；rail 自身顺序是 全屏 → 锁定。 */
          <div className="w-9 shrink-0 border-r border-[var(--color-border-light)] bg-[var(--color-surface)] flex flex-col items-center gap-1 pt-10 pb-2 z-10">
            <button
              type="button"
              className={RAIL_BUTTON}
              onClick={toggleMaximized}
              title={isMaximized ? "还原面板" : "最大化面板"}
              aria-label={isMaximized ? "还原面板" : "最大化面板"}
            >
              {isMaximized ? (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3"/></svg>
              ) : (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>
              )}
            </button>
            <button
              type="button"
              className={`${RAIL_BUTTON} ${isRightPanelLocked ? RAIL_BUTTON_ACTIVE : ''}`}
              onClick={handleToggleRightPanelLock}
              title={isRightPanelLocked ? '已锁定右侧栏与当前文档（点击解锁）' : '锁定右侧栏并固定当前文档（与画布并列，不自动折叠）'}
              aria-label={isRightPanelLocked ? '解锁右侧栏' : '锁定右侧栏'}
              data-tm-right-panel-lock={isRightPanelLocked ? 'true' : 'false'}
            >
              {isRightPanelLocked ? <Lock className="h-4 w-4" /> : <LockOpen className="h-4 w-4" />}
            </button>
            <div className="w-5 h-px bg-[var(--color-border-light)] my-0.5" />
            <button
              type="button"
              className={`${RAIL_BUTTON} ${!detailSidebarCollapsed && detailSidebarTab === 'documents' ? RAIL_BUTTON_ACTIVE : ''}`}
              onClick={() => handleRailTabClick('documents')}
              title="文档"
              aria-label="文档"
            >
              <FileText className="h-4 w-4" />
            </button>
            <button
              type="button"
              className={`${RAIL_BUTTON} ${!detailSidebarCollapsed && detailSidebarTab === 'backlinks' ? RAIL_BUTTON_ACTIVE : ''}`}
              onClick={() => handleRailTabClick('backlinks')}
              title="引用关系：谁引用了本页 / 本页引用了谁"
              aria-label="引用关系"
              data-tm-backlinks-rail=""
            >
              <Link2 className="h-4 w-4" />
            </button>
          </div>
        )}
        {documentType === 'detail' && (
          <aside
            ref={detailSidebarRef}
            data-tm-detail-sidebar=""
            className={`w-[180px] shrink-0 flex flex-col bg-[var(--color-surface)] ${
              effectiveFloating 
                ? 'absolute left-[12px] top-[42px] bottom-[16px] z-30 shadow-[var(--shadow-popover)] border border-[var(--color-border-strong)] rounded-lg overflow-hidden'
                : detailSidebarCollapsed 
                  ? '!w-0 !bg-transparent overflow-hidden' 
                  : ''
            }`}
            style={!showSidebarContent ? undefined : { width: detailSidebarWidth }}
            onMouseEnter={() => onSidebarHoverChange?.(true)}
            onMouseLeave={() => onSidebarHoverChange?.(false)}
          >
            {/* 分区标题条由各列表组件自己提供（h-10 细边框），
                这里不再叠一层大标题，避免同一侧栏出现两条标题栏。 */}
            {showSidebarContent && (
              <>
                <div className={`flex-1 min-h-0 flex flex-col ${detailSidebarTab === 'documents' ? '' : 'hidden'}`}>
                  {documentsTabContent}
                </div>
                <div className={`flex-1 min-h-0 flex flex-col ${detailSidebarTab === 'backlinks' ? '' : 'hidden'}`}>
                  {backlinksTabContent}
                </div>
              </>
            )}
          </aside>
        )}
        {/* 拖拽命中区必须与左右两侧同色（surface）：旧值 --color-bg 在暗色主题下比 surface
            深一截，而 1px 分隔线贴在右边缘，左侧那 5px 就成了一条「细缝」。只留这条线即可。 */}
        {documentType === 'detail' && showSidebarContent && !effectiveFloating && (
          <div
            data-tm-detail-sidebar-resize=""
            className={`w-[6px] h-full cursor-col-resize shrink-0 bg-[var(--color-surface)] relative select-none transition-colors duration-75 before:content-[""] before:absolute before:top-0 before:bottom-0 before:right-0 before:w-px before:bg-[var(--color-border-light)] before:transition-all before:duration-75 hover:before:bg-[var(--color-primary)] ${isSidebarResizing ? 'before:!bg-[var(--color-primary)]' : ''}`}
            onMouseDown={handleSidebarResizeMouseDown}
            title="拖拽调整侧栏宽度"
          />
        )}

        <div className={`flex flex-1 min-w-0 min-h-0 ${documentType === 'detail' ? 'flex-col' : ''}`}>
          {documentType === 'detail' && detailHeader && (
            <div className="shrink-0 border-b border-[var(--color-border-light)] bg-[color-mix(in_srgb,var(--color-surface)_94%,transparent)]">
              {detailHeader}
            </div>
          )}

          <div className="flex flex-1 min-w-0 min-h-0 relative">
            {editorContent && (
              <div className="flex-1 min-w-0 min-h-0 flex flex-col relative">
                {editorContent}
              </div>
            )}

            {/* 目录是「一个物体的两种形态」：同一个 morph 容器的宽/高/圆角/底色/边框连续过渡，
                触发条内容让位淡出，面板内容沿同一节奏从右往左揭开——看起来就是竖条长成了面板。
                唯一隐藏入口是鼠标移出；点击目录项、编辑器 focus 都不收起。
                容器贴右缘且落在原生滚动条内侧，Y 轴可拖动，位置按可用高度比例持久化。 */}
            {hasToc && (
              <div
                ref={tocZoneRef}
                className="absolute inset-y-0 right-0 z-20 pointer-events-none"
                style={{ width: 0 }}
              >
                <nav
                  id="topomind-toc-panel"
                  aria-label="文档目录"
                  data-toc-natural-width={tocNaturalWidth}
                  data-toc-panel-width={tocPanelWidth}
                  className="absolute select-none touch-none border border-r-0 backdrop-blur-[2px]"
                  style={{
                    // 触发条在底部时，展开的面板自动上移贴住正文区底边；切换形态时平滑滑过去，
                    // 拖动中则去掉 top 过渡保证跟手（否则每帧缓动会明显滞后）。
                    // 注意：竖直位置 top 不挂过渡——它的真实值来自 ResizeObserver 逐帧量正文滚动区，
                    // 工具栏展开/收起时正文随 flex 平滑移动，若这里再加自身缓动会永远滞后一截
                    // （表现为目录相对正文「慢半拍」）。去掉过渡即可每帧跟住，与正文同步。
                    top: tocExpanded ? tocPanelTop : tocRailTop,
                    right: tocRightInset,
                    width: tocExpanded ? tocPanelWidth : TOC_RAIL_WIDTH,
                    height: tocExpanded ? tocShellHeight : tocRailHeight,
                    borderRadius: tocExpanded ? '14px 0 0 14px' : '8px 0 0 8px',
                    backgroundColor: tocExpanded
                      ? 'color-mix(in srgb, var(--color-surface) 92%, transparent)'
                      : 'linear-gradient(to bottom, var(--color-surface), var(--color-bg))',
                    borderColor: tocExpanded ? 'var(--color-border-light)' : 'var(--color-border-strong)',
                    pointerEvents: 'auto',
                    cursor: tocDragging ? 'grabbing' : undefined,
                    transition: [
                      `width ${TOC_MORPH_MS}ms ${TOC_MORPH_EASING}`,
                      `height ${TOC_MORPH_MS}ms ${TOC_MORPH_EASING}`,
                      'top 0ms',
                      `border-radius ${TOC_MORPH_MS}ms ${TOC_MORPH_EASING}`,
                      `background-color ${TOC_MORPH_MS}ms ease`,
                      `border-color ${TOC_MORPH_MS}ms ease`,
                    ].join(', '),
                  }}
                  onMouseEnter={handleTocEnter}
                  onMouseLeave={handleTocLeave}
                  onFocus={handleTocFocus}
                  onPointerDown={handleTocPointerDown}
                  onPointerMove={handleTocPointerMove}
                  onPointerUp={finishTocDrag}
                  onPointerCancel={finishTocDrag}
                  onLostPointerCapture={finishTocDrag}
                >
                  {/* 两个 token 阴影层数不同，直接 transition box-shadow 会跳变；改为交叉淡入 */}
                  <div aria-hidden="true" className="absolute inset-0 pointer-events-none" style={{ borderRadius: 'inherit', boxShadow: 'var(--shadow-sm)', opacity: tocExpanded ? 0 : 1, transition: `opacity ${TOC_MORPH_MS}ms ease` }} />
                  <div aria-hidden="true" className="absolute inset-0 pointer-events-none" style={{ borderRadius: 'inherit', boxShadow: 'var(--shadow-popover)', opacity: tocExpanded ? 1 : 0, transition: `opacity ${TOC_MORPH_MS}ms ease` }} />

                  {/* 收起态：整条就是拖拽把手；展开后彻底让位（视觉上不复存在） */}
                  <button
                    type="button"
                    data-toc-drag-handle
                    aria-label="文档目录（悬停展开，上下拖动调整位置）"
                    aria-expanded={tocExpanded}
                    aria-hidden={tocExpanded}
                    tabIndex={tocExpanded ? -1 : 0}
                    title="悬停展开目录 · 上下拖动可调整位置"
                    className={`absolute top-0 right-0 flex flex-col items-center justify-center gap-2 text-[color:var(--color-text-muted)] ${tocDragging ? 'cursor-grabbing' : 'cursor-grab'}`}
                    style={{
                      width: TOC_RAIL_WIDTH,
                      height: tocRailHeight,
                      opacity: tocExpanded ? 0 : 1,
                      // 朝面板内部平移再淡出：像被「拉开融入」面板，而不是挂在右边原地缩小
                      transform: tocExpanded ? 'translateX(-26px) scale(0.9)' : 'none',
                      pointerEvents: tocExpanded ? 'none' : 'auto',
                      transition: `opacity 220ms ease-out ${tocExpanded ? 0 : 130}ms, transform ${TOC_MORPH_MS}ms ${TOC_MORPH_EASING} ${tocExpanded ? 0 : 130}ms`,
                    }}
                  >
                    <ListTree size={14} strokeWidth={2} aria-hidden="true" />
                    <span className="text-[length:var(--font-size-xs)] font-semibold leading-none tracking-[0.15em]" style={{ writingMode: 'vertical-rl' }}>目录</span>
                  </button>

                  {/* 展开态：内容层与容器左缘同步左移，clip-path 同时裁掉超出容器的右/下部分。
                      于是文字从第一帧就贴着左缘、随板子一起「摊开」，不存在空板期。 */}
                  <div
                    ref={tocPanelContentRef}
                    className="absolute top-0 right-0 flex flex-col"
                    style={{
                      width: tocPanelWidth,
                      transform: `translateX(${tocClipRight}px)`,
                      clipPath: `inset(0 ${tocClipRight}px ${tocClipBottom}px 0 round 14px 0 0 14px)`,
                      // 展开时立即不透明（不留空板）；收起时先快速淡出，再让触发条浮现
                      opacity: tocExpanded ? 1 : 0,
                      visibility: tocExpanded ? 'visible' : 'hidden',
                      pointerEvents: tocExpanded ? 'auto' : 'none',
                      transition: `transform ${TOC_MORPH_MS}ms ${TOC_MORPH_EASING}, clip-path ${TOC_MORPH_MS}ms ${TOC_MORPH_EASING}, opacity ${tocExpanded ? 0 : 140}ms ease, visibility ${TOC_MORPH_MS}ms`,
                    }}
                  >
                    <div
                      data-toc-drag-handle
                      className={`shrink-0 flex items-center gap-1.5 w-full pl-2 pr-2 py-1.5 text-[length:var(--font-size-sm)] font-semibold uppercase tracking-wide text-[color:var(--color-text-muted)] border-b border-[var(--color-border-light)] ${tocDragging ? 'cursor-grabbing' : 'cursor-grab'}`}
                      style={{
                        height: TOC_HEADER_HEIGHT,
                        boxSizing: 'border-box',
                      }}
                    >
                      <button
                        type="button"
                        data-toc-skip-drag
                        onClick={toggleTocPinned}
                        aria-pressed={tocPinned}
                        aria-label={tocPinned ? '取消固定目录' : '固定目录'}
                        title={tocPinned ? '取消固定（恢复自动隐藏）' : '固定目录（一直显示）'}
                        className={`shrink-0 flex items-center justify-center w-5 h-5 rounded-md cursor-pointer transition-colors duration-100 ${
                          tocPinned
                            ? 'bg-[var(--color-accent-soft)] text-[color:var(--color-accent)]'
                            : 'text-[color:var(--color-text-muted)] hover:bg-[var(--color-hover-bg)] hover:text-[color:var(--color-accent)]'
                        }`}
                      >
                        {tocPinned ? <PinOff size={12} aria-hidden="true" /> : <Pin size={12} aria-hidden="true" />}
                      </button>
                      <span className="flex-1 text-center select-none">目录</span>
                      <span className="shrink-0 text-[length:var(--font-size-xs)] font-normal tabular-nums opacity-80">{tocItems.length}</span>
                    </div>
                    <div
                      ref={tocListRef}
                      className="overflow-x-hidden overflow-y-auto pl-2 pr-4 pb-2 [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-thumb]:bg-[color-mix(in_srgb,var(--color-text-muted)_34%,transparent)] [&::-webkit-scrollbar-thumb]:rounded-full"
                      style={{ maxHeight: tocListMaxHeight }}
                    >
                      {tocItems.map((item, index) => {
                        const isActive = item.id === effectiveActiveId
                        return (
                          <button
                            key={item.id}
                            type="button"
                            data-toc-id={item.id}
                            aria-current={isActive ? 'true' : undefined}
                            className={`${TOC_ROW_CLASS} w-full cursor-pointer ${
                              isActive
                                ? 'bg-[var(--color-accent-soft)] text-[color:var(--color-accent)] font-semibold'
                                : 'text-[color:var(--color-text-secondary)] hover:bg-[var(--color-selected-bg)] hover:text-[color:var(--color-accent)]'
                            }`}
                            style={{
                              paddingLeft: `${10 + (item.level - tocBaseLevel) * 12}px`,
                              // 只做极轻的依次落位，不另做整体淡入（内容已由 clip-path 显现）
                              transform: tocExpanded ? 'translateX(0)' : 'translateX(6px)',
                              transition: `transform 240ms ${TOC_MORPH_EASING}, background-color 75ms`,
                              transitionDelay: tocExpanded ? `${Math.min(index, 7) * 14}ms` : '0ms',
                            }}
                            onClick={() => handleTocJump(item)}
                            title={item.number ? `${item.number} ${item.text}` : item.text}
                          >
                            {/* 编号与目录项文字同色同字重，不再压淡（与正文标题编号一致） */}
                            {item.number ? (
                              <span className="shrink-0 tabular-nums">{item.number}</span>
                            ) : null}
                            {/* 超出面板最大宽度的部分用省略号，全文仍可 hover 看 title */}
                            <span className="min-w-0 flex-1 truncate">{item.text}</span>
                          </button>
                        )
                      })}
                    </div>

                    {/* 离屏宽度探针：0×0 + overflow hidden 的包装不产生任何滚动溢出，也不撑高内容层；
                        内层 w-max 仍按最长目录项的自然宽度布局，供 tocPanelWidth 测量自适应宽度。 */}
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute left-0 top-0 h-0 w-0 overflow-hidden"
                    >
                      <div ref={tocWidthProbeRef} className="invisible w-max">
                        {tocItems.map((item) => (
                          <div
                            key={item.id}
                            className={`${TOC_ROW_CLASS} whitespace-nowrap`}
                            style={{ paddingLeft: `${10 + (item.level - tocBaseLevel) * 12}px` }}
                          >
                            {item.number ? (
                              <span className="shrink-0 tabular-nums">{item.number}</span>
                            ) : null}
                            <span className="whitespace-nowrap">{item.text}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                </nav>
              </div>
            )}
          </div>

          {(statusBarContent || renderStatusBar) && (
            <div className="shrink-0 relative z-20">
              {statusBarContent}
              {renderStatusBar?.({ saveStatus: isDirty && saveStatus === 'saved' ? 'dirty' : saveStatus, lastSavedAt, saveError })}
            </div>
          )}
        </div>
      </div>
    </div>
  )
})
