/**
 * 图谱页面：铺满的 React Flow 图谱 + 贴在右边缘的详情/样式浮层
 */
import { memo, useEffect, useRef } from 'react'
import { GraphContextProvider } from '../../../contexts/GraphContext'
import { useSelectedNodeId, useGraphStoreApi } from '../../../stores/graphStore'
import { registerGraphApi } from '../linkedDocumentStore'
import { useLearningTrackerContextStore } from '../../learning-tracker/model/learningTrackerContextStore'
import RightPanelContainer from '../../right-panel/RightPanelContainer'
import GraphCanvas from '../GraphCanvas'
import { ContainerFullscreenEditorHost } from '../GraphCanvas/containers/ContainerFullscreenEditorHost'
import GraphPageContextMenu from './components/GraphPageContextMenu'
import NodeTreePanel from './components/NodeTreePanel'
import { NodeMoveToRoomDialog } from './components/NodeMoveToRoomDialog'
import { PasteImportDialog } from './components/PasteImportDialog'
import { useGraphPageController } from './model/useGraphPageController'
import { useGraphPageActions } from './model/useGraphPageActions'
import { createContextMenuStore, type ContextMenuStoreApi } from './model/contextMenuStore'
import { settleStartupLayout } from './model/startupLayoutSettlement'
import { useShortcut } from '../../../hooks/useShortcut'
import { useTabStore } from '../../../stores/tabs/tabStore'
import { useRightPanelStore } from '@/stores/rightPanelStore'
import { useWorkspaceGeometry } from '@/features/layout/public'
import AgentSettingsWindow from '@/features/ai-agent/components/AgentSettingsWindow'
import SessionTreeWindow from '@/features/ai-agent/components/SessionTreeWindow'

interface GraphPageProps {
  tabId: string
  isActive?: boolean
}

export default memo(function GraphPage({ tabId, isActive = true }: GraphPageProps) {
  const { graph } = useGraphPageController({ tabId })
  // 每个标签页一份覆盖层状态源：GraphPage 只持有引用，从不订阅菜单状态。
  // 开关菜单因此不会触发本组件重渲染，画布 / 三边栏 / AI 窗口都不参与 reconciliation。
  const contextMenuStoreRef = useRef<ContextMenuStoreApi | null>(null)
  if (!contextMenuStoreRef.current) contextMenuStoreRef.current = createContextMenuStore()
  const contextMenuStore = contextMenuStoreRef.current
  const { canvasProps, moveDialogProps, pasteImportProps } = useGraphPageActions({ graph, tabId, contextMenuStore })
  const selectedNodeId = useSelectedNodeId()
  const graphStoreApi = useGraphStoreApi()
  // 【三边栏水平互斥 2026-11-25】几何由本标签页自己的 #app-layout 实测；
  // CSS 变量也只写这个容器，常驻挂载的其它知识库标签页互不影响。
  const layoutRef = useRef<HTMLDivElement>(null)
  const geometry = useWorkspaceGeometry({ containerRef: layoutRef, isActive })

  // 【启动归位】首帧之后把渲染管线的冷态一次性结算放进启动阶段。
  // 不做这一步，那笔成本就会一直悬着，直到用户第一次打开覆盖层时由交互同步买单。
  // settleStartupLayout 内部有全局一次性标记 + 超时兜底，多标签页/StrictMode 都安全。
  useEffect(() => {
    if (!isActive) return
    let cancelled = false
    const frame = requestAnimationFrame(() => {
      if (!cancelled) void settleStartupLayout(contextMenuStore)
    })
    return () => {
      cancelled = true
      cancelAnimationFrame(frame)
    }
  }, [isActive, contextMenuStore])

  // 关联对话框挂在 App 根（全局唯一实例），保存后需要把结果广播回各标签页的画布内存。
  useEffect(() => registerGraphApi(graphStoreApi), [graphStoreApi])
  const setSelectedNodeIdForTab = useLearningTrackerContextStore((s) => s.setSelectedNodeIdForTab)
  const clearTabContext = useLearningTrackerContextStore((s) => s.clearTabContext)
  const activeTabId = useTabStore((s) => s.activeTabId)

  useShortcut(['Control+Tab', 'Meta+Tab'], (event) => {
    if (activeTabId !== tabId) return
    event.preventDefault()
    const { rightPanelCollapsed, collapseRightPanel, expandRightPanel } = useRightPanelStore.getState()
    if (rightPanelCollapsed) {
      expandRightPanel()
    } else {
      collapseRightPanel()
    }
  }, { scope: 'global', preventDefault: true })

  useEffect(() => {
    setSelectedNodeIdForTab(tabId, selectedNodeId)
  }, [tabId, selectedNodeId, setSelectedNodeIdForTab])

  useEffect(() => {
    return () => {
      clearTabContext(tabId)
    }
  }, [tabId, clearTabContext])

  return (
    <GraphContextProvider graph={graph}>
      {/* overflow-clip 而非 hidden：这两层外壳只负责裁剪，**必须不可滚动**。
          它们被程序化滚动时（scrollIntoView/focus 会沿祖先链带动 hidden 容器），
          图谱 + 右栏 + 编辑器状态栏会作为整体上移、底部露白且无法滚回。 */}
      <div id="graph-page" className="w-full h-full overflow-clip bg-[var(--color-canvas-bg)] pt-0">
        {/* 【右栏默认浮层】未锁定时画布绝对铺满、右栏绝对贴右盖在它上面；锁定后几何层把
            右栏宽度写入画布右侧内缩，画布右侧让位形成并列布局。
            这里始终不做 flex 两栏，避免浮窗模式下展开/折叠改变画布容器与 Panel 定位。 */}
        <div id="app-layout" className="relative w-full h-full" ref={layoutRef}>
          {/* 画布锚点尺寸由几何层发布的两个内缩变量决定：
              未锁定（默认浮窗）时左右内缩恒为 0，#graph-panel 仍绝对铺满，面板开合不挤压画布；
              锁定任一侧栏后对应内缩变为侧栏宽度，画布实时让位（拖拽宽度期间也只改 CSS 变量）。
              仍然不做 flex 两栏：画布宽度变化由 React Flow 自身的 ResizeObserver 吸收。 */}
          <div
            id="graph-panel"
            data-tm-graph-panel=""
            className="absolute inset-0 isolate overflow-clip bg-[var(--color-canvas-bg)]"
            style={{
              // 两侧内缩都走 React 数值属性：锁定侧栏拖宽时直接写 style.left/right，
              // 提交后 geometry 数值变化由 React 正常接管；不经过继承型 CSS 变量以免整树重算样式。
              left: geometry.canvasInsetLeft,
              right: geometry.canvasInsetRight,
            }}
          >
            {/* 【2026-11-27】画布顶部只有 GraphCanvas 自己那一个 top-center 浮层：
                房间路径面包屑（仅二层及以上房间）、只读提示条与选中菜单共用同一容器。
                旧状态抽屉（最近打开 / 撤销前进 / 查看深度）与缩放滑动条已整体下线；
                视图配置项在左栏「画布设置」页。这里不叠第二层绝对定位组件。 */}

            {/* 【2026-12-16】画布必须**常驻挂载**，不能按 isActive 卸载。
                旧实现是 `isActive ? <GraphCanvas/> : <占位 div/>`：标签页一失活，
                整张画布（ReactFlow + 全部节点 + 全部 HTML 卡片 iframe）被 React 真实卸载，
                切回来要从头重建 —— GUI 实测切走 2ms 内 iframe 全从 DOM 消失，切回 93~125ms
                才全部回来，且全是新元素：卡片内部状态全丢、srcdoc 重新解析、文档重新读盘。
                App 层已经用 visibility:hidden + inert + pointer-events:none 把非活跃标签页
                藏起来（不绘制、不命中），这里只需要保住 React 树与 iframe 存活即可。
                注意：正因为画布常驻，App 层**不能**再给非活跃标签页加 content-visibility:hidden
                —— 那会跳过子树 layout，xyflow 读到 0×0 后 onlyRenderVisibleElements 会把节点全裁掉。 */}
            <GraphCanvas tabId={tabId} {...canvasProps} />
            {/* v1.4 覆盖式编辑：与 GraphCanvas 同级（不是它的后代），React 事件不会回流到画布；
                也不进 .react-flow__viewport，编辑层没有 CSS transform 祖先。
                【2026-12-10】宿主挂在 #graph-panel 内用 absolute inset-0 铺满**画布**，
                不再 portal 到 body 覆盖整窗：节点相关操作不逃离画布，标题栏 / 导航栏 /
                左右栏浮层都留在原位。 */}
            <ContainerFullscreenEditorHost tabId={tabId} isActive={isActive} />
          </div>
          <RightPanelContainer tabId={tabId} isActive={isActive} geometry={geometry} />
          {/* 【左侧 Dock 外壳】默认同样是 absolute 浮层；锁定后几何层把左栏宽度写入
              --tm-canvas-left-inset，画布左侧让位形成并列布局。 */}
          <NodeTreePanel tabId={tabId} isActive={isActive} geometry={geometry} />
          {/* AI 设置窗口：只挂在活跃知识库标签页内，按 geometry.boundary 贴住左栏右缘；
              层级高于右栏文档面板，展开文档时也会被整片盖住。
              常驻挂载的非活跃标签页不渲染，避免出现多份同 id 的浮层 DOM。 */}
          {isActive && <AgentSettingsWindow leftBoundary={geometry.boundary} />}
          {/* Pi 会话树窗口与 AI 设置共用同一块覆盖层、互斥显示；同样只挂活跃标签页，
              按 geometry.boundary 贴住左栏右缘。 */}
          {isActive && <SessionTreeWindow leftBoundary={geometry.boundary} />}
        </div>
        <GraphPageContextMenu store={contextMenuStore} isActive={isActive} />
        {moveDialogProps.moveState && (
          <NodeMoveToRoomDialog
            nodeIds={moveDialogProps.moveState.nodeIds}
            sourceRoomPath={moveDialogProps.moveState.sourceRoomPath}
            kbPath={moveDialogProps.moveState.kbPath}
            subjectLabel={moveDialogProps.subjectLabel}
            onConfirm={moveDialogProps.handleMoveNodesToRoom}
            onClose={moveDialogProps.closeMoveToRoom}
          />
        )}
        {pasteImportProps.origin && (
          <PasteImportDialog
            onConfirm={pasteImportProps.onConfirm}
            onClose={pasteImportProps.onClose}
          />
        )}
      </div>
    </GraphContextProvider>
  )
})
