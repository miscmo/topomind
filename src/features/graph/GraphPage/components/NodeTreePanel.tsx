/**

 * 左侧 Dock 外壳（AI Agent 页 / 画布设置页共用）。
 *
 * 布局契约：与右栏一样 absolute 贴在 #app-layout 左侧、固定 z-30。
 * 默认展开是**盖在画布上方的浮窗**：展开 / 收缩 / 拖宽都不改变画布层任何
 * 元素的坐标与尺寸（画布层 CSS 不直接读左边界 B）；
 * 锁定（leftDockLocked）后改为与画布并列的常驻栏：主画布按 geometry.canvasInsetLeft
 * 让开位置，右栏仍保持水平互斥。
 *
 * 【2026-12-24 去继承型 CSS 变量】拖拽期间直接写面板非继承 width，以及需要同步
 * 跟手的画布左内缩 / 最大化右栏 / AI 浮层 left；不再往 #app-layout 写继承型
 * 自定义属性，避免整棵工作区（含右栏长文档编辑器）每帧重算样式。mouseup 才提交 store。
 *
 * 【2026-12-08】「节点结构」功能已整体下线：树数据源、按房间的展开态持久化、
 * 节点搜索、子房间懒加载与同级拖动排序全部删除。本文件只剩多页面共用外壳、
 * 可拖宽度、折叠语义与 GUI 稳定选择器；AI Agent 与画布设置两页行为不变。
 *
 * 【命名说明】文件名 / `nodeTreePanelStore` / `data-tm-node-tree-panel` 是历史沿用下来的
 * 「左栏」真源：workspaceGeometry 与一批 GUI 回归都依赖它们。它们不再代表节点树功能，
 * 重命名只会制造第二份状态并波及其它页面，故按项目既有约定保留。
 */
import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { TM_UI } from '@/shared/ui/controlStyles'
import { useResizePanel } from '@/hooks/useResizePanel'
import { resolveWorkspaceContainer } from '@/features/layout/public'
import { computeGeometry, type WorkspaceGeometry } from '@/domain/layout/workspaceGeometry'
import AgentPlaceholder from './AgentPlaceholder'
import CanvasSettingsPanel from './CanvasSettingsPanel'
import {
  NODE_TREE_PANEL_WIDTH,
  useNodeTreePanelStore,
} from '../../../../stores/nodeTreePanelStore'

interface LeftDockPanelProps {
  tabId: string
  isActive: boolean
  /** 由 GraphPage 统一计算的三边栏几何；左栏只读结果，不订阅其它边栏状态。 */
  geometry: WorkspaceGeometry
}

export default memo(function NodeTreePanel({ tabId, isActive, geometry }: LeftDockPanelProps) {
  const collapsed = useNodeTreePanelStore((state) => state.collapsed)
  const locked = useNodeTreePanelStore((state) => state.leftDockLocked)
  const leftDockOpacity = useNodeTreePanelStore((state) => state.leftDockOpacity)

  // 折叠态直接不渲染：左栏没有任何第二套显隐入口，开合只由 NavRail 竖 tab 负责。
  if (!isActive || collapsed) return null
  return <LeftDockBody tabId={tabId} geometry={geometry} locked={locked} opacity={leftDockOpacity} />
})

function LeftDockBody({
  tabId, geometry, locked, opacity,
}: {
  tabId: string
  geometry: WorkspaceGeometry
  locked: boolean
  opacity: number
}) {
  const activePanelId = useNodeTreePanelStore((state) => state.activePanelId)
  const setLeftDockWidth = useNodeTreePanelStore((state) => state.setLeftDockWidth)
  const resetLeftDockWidth = useNodeTreePanelStore((state) => state.resetLeftDockWidth)
  const panelWidth = geometry.leftWidth
  const [resizeHint, setResizeHint] = useState<string | null>(null)
  const resizeHintRef = useRef<string | null>(null)
  const [dragBounds, setDragBounds] = useState<{ min: number; max: number } | null>(null)
  const dockRef = useRef<HTMLDivElement>(null)
  const previewPanelRef = useRef<HTMLElement | null>(null)
  const previewLayoutRef = useRef<HTMLElement | null>(null)
  const previewActiveRef = useRef(false)

  const updateResizeHint = useCallback((next: string | null) => {
    if (resizeHintRef.current === next) return
    resizeHintRef.current = next
    setResizeHint(next)
  }, [])

  const resizeMin = dragBounds?.min ?? geometry.leftMin
  const resizeMax = dragBounds?.max ?? geometry.leftMax

  /**
   * 拖拽期实时改宽：只写左栏非继承 width 以及少数确实需要跟手的消费者 left，
   * 不碰 #app-layout 上的继承型 CSS 变量（会让右栏长文档编辑器整树重算样式）。
   * 不写 store，mouseup 后由 React 按新 geometry 接管。
   */
  const applyLeftPreviewWidth = useCallback((width: number) => {
    const panel = dockRef.current
    if (!panel) return
    previewActiveRef.current = true
    previewPanelRef.current = panel
    panel.style.width = `${width}px`
    const layout = resolveWorkspaceContainer(panel)
    if (!layout) return
    previewLayoutRef.current = layout
    if (locked) {
      const graphPanel = layout.querySelector<HTMLElement>('[data-tm-graph-panel]')
      if (graphPanel) graphPanel.style.left = `${width}px`
    }
    const maximizedRightPanel = layout.querySelector<HTMLElement>('[data-tm-right-panel-maximized="true"]')
    if (maximizedRightPanel) maximizedRightPanel.style.left = `${width}px`
    for (const follower of layout.querySelectorAll<HTMLElement>('[data-tm-left-boundary-follow]')) {
      follower.style.left = `${width}px`
    }
  }, [locked])

  const restoreLeftPreviewWidth = useCallback(() => {
    const panel = dockRef.current ?? previewPanelRef.current
    if (panel) panel.style.width = `${geometry.leftWidth}px`
    const layout = previewLayoutRef.current ?? resolveWorkspaceContainer(panel)
    if (!layout) return
    const graphPanel = layout.querySelector<HTMLElement>('[data-tm-graph-panel]')
    if (graphPanel) graphPanel.style.left = `${geometry.canvasInsetLeft}px`
    const maximizedRightPanel = layout.querySelector<HTMLElement>('[data-tm-right-panel-maximized="true"]')
    if (maximizedRightPanel) maximizedRightPanel.style.left = `${geometry.boundary}px`
    for (const follower of layout.querySelectorAll<HTMLElement>('[data-tm-left-boundary-follow]')) {
      follower.style.left = `${geometry.boundary}px`
    }
  }, [geometry.leftWidth, geometry.canvasInsetLeft, geometry.boundary])
  const restorePreviewRef = useRef(restoreLeftPreviewWidth)
  useEffect(() => {
    restorePreviewRef.current = restoreLeftPreviewWidth
  }, [restoreLeftPreviewWidth])

  // 拖拽中途组件被卸载（切库 / 折叠）时，把临时直写的消费者样式还原。
  useEffect(() => () => {
    if (previewActiveRef.current) restorePreviewRef.current()
  }, [])

  // 【左栏拖宽】两页共用一个宽度偏好；拖拽期间不写 store、不推进 React 渲染。
  const { isResizing: isDockResizing, handleMouseDown: handleDockResizeMouseDown } = useResizePanel({
    initialWidth: panelWidth,
    direction: 'left',
    minWidth: resizeMin,
    maxWidth: resizeMax,
    onWidthChange: applyLeftPreviewWidth,
    onResizeChange: ({ rawWidth }) => {
      // 到界不是「拖不动」：手柄变粗并说明卡在什么规则上。
      if (rawWidth >= resizeMax) updateResizeHint('已到左栏可拖最大宽度')
      else if (rawWidth <= resizeMin) updateResizeHint('已到左栏最小宽度')
      else updateResizeHint(null)
    },
    onResizeEnd: ({ width }) => {
      updateResizeHint(null)
      setDragBounds(null)
      previewActiveRef.current = false
      if (!Number.isFinite(width) || width <= 0) {
        restoreLeftPreviewWidth()
        return
      }
      setLeftDockWidth(width)
    },
  })

  const handleDockResizeStart = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    // 与右栏手柄一致：从 mousedown 时的实测宽度 / 容器宽度重算边界，避免后台标签页
    // 或布局中间帧的塌陷快照把宽度钳进死区。
    const panel = dockRef.current
    const livePanelWidth = panel ? Math.round(panel.getBoundingClientRect().width) : 0
    const container = resolveWorkspaceContainer(panel)
    const viewportWidth = container ? Math.round(container.getBoundingClientRect().width) : 0
    const startWidth = livePanelWidth > 0 ? livePanelWidth : geometry.leftWidth
    const live = viewportWidth > 0
      ? computeGeometry({
          viewportWidth,
          leftOpen: true,
          leftDesiredWidth: startWidth,
          rightDesiredWidth: 0,
          rightCollapsed: true,
          maximized: false,
          leftLocked: locked,
          rightLocked: false,
        })
      : null
    const min = live?.leftMin ?? geometry.leftMin
    const max = live?.leftMax ?? geometry.leftMax
    setDragBounds({ min, max })
    updateResizeHint(null)
    handleDockResizeMouseDown(event, { startWidth, minWidth: min, maxWidth: max })
  }, [geometry.leftWidth, geometry.leftMin, geometry.leftMax, handleDockResizeMouseDown, locked, updateResizeHint])

  const handleDockResizeDoubleClick = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    updateResizeHint(null)
    resetLeftDockWidth()
  }, [resetLeftDockWidth, updateResizeHint])

  return (
    <div
      ref={dockRef}
      data-tm-node-tree-panel=""
      data-tm-node-tree-collapsed="false"
      data-tm-node-tree-width={NODE_TREE_PANEL_WIDTH}
      data-tm-left-dock-width={panelWidth}
      data-tm-left-dock-locked={locked ? 'true' : 'false'}
      data-tm-left-dock-mode={locked ? 'docked' : 'floating'}
      data-tm-left-dock-panel={activePanelId}
      data-tm-left-dock-active-panel={activePanelId}
      data-tm-left-dock-resizing={isDockResizing ? 'true' : 'false'}
      style={{
        width: panelWidth,
        // 透明度只作用在左栏背板自身，变量挂在面板根节点而不是 documentElement，
        // 避免滑块每次变化都让整棵应用重算样式。
        '--tm-left-dock-alpha': `${opacity}%`,
      } as CSSProperties}
      className="absolute inset-y-0 left-0 z-30 flex flex-col border-r border-[var(--color-border-light)] bg-[var(--color-surface)] shadow-[var(--shadow-popover)]"
    >
      {activePanelId === 'agent'
        ? <AgentPlaceholder />
        : <CanvasSettingsPanel tabId={tabId} />}

      {/* 右边缘拖宽手柄：与右侧栏手柄形状一致、方向相反，双击复位到默认宽度。 */}
      <div
        data-tm-left-dock-resize=""
        className="group absolute right-0 top-0 bottom-0 z-20 w-2 cursor-col-resize select-none bg-transparent"
        onMouseDown={handleDockResizeStart}
        onDoubleClick={handleDockResizeDoubleClick}
        title="拖拽调整左栏宽度，双击恢复默认宽度"
      >
        <div className={`absolute top-0 bottom-0 right-0 w-px transition-all duration-200 group-hover:bg-[var(--color-accent)]/40 group-active:bg-[var(--color-accent)] group-active:w-[2px] ${isDockResizing ? 'bg-[var(--color-accent)] w-[2px]' : 'bg-transparent'} ${resizeHint ? '!bg-[var(--color-accent)] !w-[3px]' : ''}`} />
        {resizeHint && isDockResizing && (
          <div className={`pointer-events-none absolute right-3 top-3 z-20 whitespace-nowrap rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1 shadow-[var(--shadow-md)] ${TM_UI.hint}`}>
            {resizeHint}
          </div>
        )}
      </div>
    </div>
  )
}
