/**
 * 左侧 Dock 浮层外壳（AI Agent 页 / 画布设置页共用）。
 *
 * 布局契约（勿回灌 flex 两栏）：与右栏一样 absolute 贴在 #app-layout 左侧、固定 z-30，
 * 画布 #graph-panel 仍是 absolute inset-0 isolate，宽度与 React Flow viewport 恒定。
 * 【2026-12-10】左栏只是**盖在画布上方的浮窗**：展开 / 收缩 / 拖宽都不改变画布层任何
 * 元素的坐标与尺寸（画布层 CSS 禁止再读 `--tm-node-tree-offset` / 左边界 B）；
 * 画布 React 代码同样不订阅本面板状态。
 *
 * 【2026-12-08】「节点结构」功能已整体下线：树数据源、按房间的展开态持久化、
 * 节点搜索、子房间懒加载与同级拖动排序全部删除。本文件只剩多页面共用外壳、
 * 可拖宽度、折叠语义与 GUI 稳定选择器；AI Agent 与画布设置两页行为不变。
 *
 * 【命名说明】文件名 / `nodeTreePanelStore` / `data-tm-node-tree-panel` /
 * `--tm-node-tree-offset` 是历史沿用下来的「左栏」真源：导航栏、右栏、
 * workspaceGeometry 与一批 GUI 回归都依赖它们。它们不再代表节点树功能，
 * 重命名只会制造第二份状态并波及其它页面，故按项目既有约定保留。
 */
import { memo, useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { TM_UI } from '@/shared/ui/controlStyles'
import { useResizePanel } from '@/hooks/useResizePanel'
import { applyGeometryPatch, resolveWorkspaceContainer } from '@/features/layout/public'
import type { WorkspaceGeometry } from '@/domain/layout/workspaceGeometry'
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
  const leftDockOpacity = useNodeTreePanelStore((state) => state.leftDockOpacity)

  // 背板透明度只写一根全局 CSS 变量，由 controls.css 的 color-mix 消费；
  // 不把 opacity 施加到整个面板，否则文字 / 控件也会跟着变淡。
  useEffect(() => {
    document.documentElement.style.setProperty('--tm-left-dock-alpha', `${leftDockOpacity}%`)
  }, [leftDockOpacity])

  // 只有激活标签页写这个变量；非激活页连清理都不做，避免多标签互相覆盖。
  // 值统一取 B（导航栏 + 左栏）；#app-layout 上由 useWorkspaceGeometry 写的同名
  // 变量优先级更高，这里是兼容兜底。
  useEffect(() => {
    if (!isActive) return
    const root = document.documentElement
    root.style.setProperty('--tm-node-tree-offset', `${geometry.boundary}px`)
    return () => { root.style.removeProperty('--tm-node-tree-offset') }
  }, [isActive, geometry.boundary])

  // 折叠态直接不渲染：左栏没有任何第二套显隐入口，开合只由 NavRail 竖 tab 负责。
  if (!isActive || collapsed) return null
  return <LeftDockBody tabId={tabId} geometry={geometry} />
})

function LeftDockBody({ tabId, geometry }: { tabId: string; geometry: WorkspaceGeometry }) {
  const activePanelId = useNodeTreePanelStore((state) => state.activePanelId)
  const setLeftDockWidth = useNodeTreePanelStore((state) => state.setLeftDockWidth)
  const resetLeftDockWidth = useNodeTreePanelStore((state) => state.resetLeftDockWidth)
  const panelWidth = geometry.leftWidth
  const [resizeHint, setResizeHint] = useState<string | null>(null)
  const dockRef = useRef<HTMLDivElement>(null)

  // 【左栏拖宽】两页共用一个宽度偏好；拖拽期间只重算并写 #app-layout 上的
  // CSS 变量，右栏会同步收缩到新的 B 之外，全程零 React 重渲染。
  const { isResizing: isDockResizing, handleMouseDown: handleDockResizeMouseDown } = useResizePanel({
    initialWidth: panelWidth,
    direction: 'left',
    minWidth: geometry.leftMin,
    maxWidth: geometry.leftMax,
    onWidthChange: (width) => {
      applyGeometryPatch(resolveWorkspaceContainer(dockRef.current), { leftDesiredWidth: width })
    },
    onResizeChange: ({ rawWidth }) => {
      // 到界不是「拖不动」：手柄变粗并说明卡在什么规则上。
      if (rawWidth >= geometry.leftMax) setResizeHint('已到左栏可拖最大宽度')
      else if (rawWidth <= geometry.leftMin) setResizeHint('已到左栏最小宽度')
      else setResizeHint(null)
    },
    onResizeEnd: ({ width }) => {
      setResizeHint(null)
      setLeftDockWidth(width)
    },
  })

  const handleDockResizeStart = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    setResizeHint(null)
    handleDockResizeMouseDown(event)
  }, [handleDockResizeMouseDown])

  const handleDockResizeDoubleClick = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    setResizeHint(null)
    resetLeftDockWidth()
  }, [resetLeftDockWidth])

  return (
    <div
      ref={dockRef}
      data-tm-node-tree-panel=""
      data-tm-node-tree-collapsed="false"
      data-tm-node-tree-width={NODE_TREE_PANEL_WIDTH}
      data-tm-left-dock-width={panelWidth}
      data-tm-left-dock-panel={activePanelId}
      data-tm-left-dock-active-panel={activePanelId}
      style={{ width: 'var(--tm-left-dock-width, 280px)' }}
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
