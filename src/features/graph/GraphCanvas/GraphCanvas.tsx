import { memo, useCallback, useEffect, useLayoutEffect, useRef, useMemo, type CSSProperties } from 'react'
import type { Edge, Node } from '@xyflow/react'
import { NativeFlow as ReactFlow, Panel, type NativeConnectionLineComponent, type NativeNodeComponent } from './native/nativeFlow'
import { PaintRoller } from 'lucide-react'
import KnowledgeCard from './nodes/KnowledgeCard'
import ContainerCard from './nodes/ContainerCard'
// 容器注册表静态装配（副作用）：必须在任何节点渲染前完成注册。
import './containers/registerContainers'
import CanvasEdgesLayer from './edges/CanvasEdgesLayer'
import EdgeArrowMarkerDefs from './edges/edgeArrowMarkers'
import { CardSnappedConnectionLine } from './components/CardSnappedConnectionLine'
import { NodeSearchBox } from './components/NodeSearchBox'
import { EdgeRelationPicker, EdgeRelationQuickEditor } from './components/EdgeRelationPicker'
import CanvasReadOnlyBanner from './components/CanvasReadOnlyBanner'
import CanvasZoomBridge from './components/CanvasZoomBridge'
import CanvasScrollFrame from './components/CanvasScrollFrame'
import CanvasGridBackground from './components/CanvasGridBackground'
import { CanvasLayerPortalProvider } from './components/CanvasLayerPortals'
import CellRegionShiftPreview from './components/CellRegionShiftPreview'
import CanvasGroupFrames from './components/CanvasGroupFrames'
import { useCellRegionShiftDraft } from '../../../stores/cellRegionShiftPreviewStore'
import ViewportReturnButton from './components/ViewportReturnButton'
import { useGraphCanvasModel, type UseGraphCanvasModelProps } from './model/useGraphCanvasModel'
import { useCellRangeSelectionGesture } from './model/useCellRangeSelectionGesture'
import { useCanvasDragAutoPan } from './model/useCanvasDragAutoPan'
import { useCanvasVisibilityWindow } from './model/useCanvasVisibilityWindow'
import { useCanvasNodePoolVisibility } from './model/canvasNodePoolVisibility'
import { computeHiddenNodeBorderSides } from './model/nodeBorderFusion'
import {
  beginCanvasDragSession,
  endCanvasDragSession,
  useCanvasDragSessionActive,
} from './model/canvasDragSession'
import CellRangeSelectionOverlay from './components/CellRangeSelectionOverlay'
import { bindCanvasZoomPercentHost } from './model/canvasZoomRuntime'
import { useGraphUiStore } from '../../../stores/graphUiStore'
import { CANVAS_EDITABLE_STATE } from '../../../domain/graph/canvasReadOnly'
import {
  NORMAL_SEMANTIC_ZOOM_VARS,
  ZOOM_MODE_BOUNDS,
} from '../../../domain/graph/zoomModes'
import {
  computeScrollContentBounds,
  unionScrollContentBounds,
  type ScrollContentBounds,
  type ScrollNodeRect,
} from '../../../domain/graph/canvasPan'
import { resolveCanvasRulerVisible } from '../../../domain/graph/canvasRuler'
import {
  clearCanvasReadOnly,
  publishCanvasEditable,
} from '../../../stores/canvasReadOnlyStore'
import { useActiveContainerStore, deactivateActiveContainer } from './containers/activeContainerStore'
import {
  CANVAS_GRID_LINE_WIDTH,
  DEFAULT_CANVAS_GRID_SIZE,
} from '../../../domain/graph/canvasGrid'
import type { KnowledgeNode } from '../../../types'

const nodeTypes = { knowledgeCard: KnowledgeCard, containerCard: ContainerCard }
// 连线不再交给 xyflow EdgeRenderer（每条边一个 svg 包装）：
// 由 CanvasEdgesLayer 挂进 .react-flow__edges 的单根 svg 批量绘制。
// 传模块级稳定空数组，避免 StoreUpdater 每帧 setEdges。
const NO_FLOW_EDGES: Edge[] = []

/**
 * 【缩放热路径 / 2026-12-08】React Flow 12 的 StoreUpdater 对 `snapGrid` 等
 * ~60 个 props 做「引用相等」追踪：任何一个新建对象都会触发
 * `store.setState({ [field]: value })`，进而把这次更新广播给**每一个**
 * NodeWrapper / Handle / Edge / Panel 的 selector（O(N × 订阅数)）。
 * 镜头每帧都在变，如果这些 props 是渲染期字面量，一次 O(1) 的 transform
 * 更新就被放大成全图刷新（2000 节点实测缩放 p95 帧耗时 62ms）。
 * 因此所有非响应式 props 一律提到模块级常量；随房间格子变化的两个数组
 * 用 useMemo 固定在 [grid.width, grid.height] 上。
 * 契约：这里只改引用稳定性，不改任何值 / 类型 / 渲染结构。
 */
const FLOW_STYLE: CSSProperties = {
  width: '100%',
  height: '100%',
  background: 'var(--color-canvas-bg)',
}
const PRO_OPTIONS = { hideAttribution: true }

type GraphCanvasProps = UseGraphCanvasModelProps

export default memo(function GraphCanvas({
  tabId,
  onNodeContextMenu,
  onEdgeContextMenu,
  onPaneContextMenu,
  onSelectionContextMenu,
  onCloseContextMenu,
  onGroupMoveToRoom,
}: GraphCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const { state, graph, actions } = useGraphCanvasModel({
    tabId,
    onNodeContextMenu,
    onEdgeContextMenu,
    onPaneContextMenu,
    onSelectionContextMenu,
    onCloseContextMenu,
  })

  const {
    showGrid,
    nodes,
    edges,
    renderViewport,
    zoomMode,
    roomPath,
    isEdgeFormatPainterActive,
    isNodeTemplatePainterActive,
    isSearchOpen,
  } = state
  // 房间级格子尺寸：运行时镜像由 loadRoom 从 _graph.json 灌入，缺省回落 30×24。
  const grid = useGraphUiStore((s) => s.roomGrids[roomPath] ?? DEFAULT_CANVAS_GRID_SIZE)
  // 【2026-12-11 全模式统一】Shift / Ctrl 一律进入「格区域选区」手势。
  // 捕获阶段掐断 xyflow 拖拽与卡片自身的 onPointerDownCapture，起手落在节点上也不会移动节点。
  const rangeGesture = useCellRangeSelectionGesture({
    tabId,
    grid,
    containerRef,
    selectNodeIds: graph.selectNodeIds,
    deselectNode: graph.deselectNode,
  })
  // 格子数组必须在 [width, height] 上稳定：snapGrid / Background.gap 的引用
  // 每次渲染都变会让 xyflow 每帧回写 store（见文件头注释）。
  const snapGrid = useMemo<[number, number]>(() => [grid.width, grid.height], [grid.width, grid.height])
  const backgroundGap = useMemo<[number, number]>(() => [grid.width, grid.height], [grid.width, grid.height])
  // 区域平移预览草稿由左栏面板发布；按 tabId 隔离，只在本标签页的画布上画。
  const cellRegionShiftDraft = useCellRegionShiftDraft()
  const activeCellRegionShiftDraft = cellRegionShiftDraft?.tabId === tabId ? cellRegionShiftDraft : null
  const backgroundOffset = useMemo<[number, number]>(() => [grid.width / 2, grid.height / 2], [grid.width, grid.height])
  // 可见性窗口（改造二）：自己维护外扩窗口并批量换窗，替代 React Flow 每帧严格裁剪。
  const visibilityWindow = useCanvasVisibilityWindow(tabId, nodes as Node[], edges)
  // 相邻节点公共边融合：端点相同的节点边框只由叠放优先级最高的节点绘制一次。
  // 只在池窗口内已挂载的节点之间判定：未挂载邻居的描边不会被画出来，若让它充当
  // 胜出者会把可见节点共用边裁空；同时避免每次拖动都对整张图做 O(N) 端点分组。
  const nodeBorderHiddenSides = useMemo(
    () => computeHiddenNodeBorderSides(visibilityWindow.nodes as Node[]),
    [visibilityWindow.nodes],
  )
  // 节点池可见性：池内但可见窗口外的节点直写 visibility:hidden，不产生 paint chunk。
  // poolRect 变化（池换批）时重建元素缓存；每帧只写发生变化的元素。
  useCanvasNodePoolVisibility(tabId, containerRef, visibilityWindow.poolRect)
  // 节点连线手柄开关（工作区 _config.json，缺省开启）：关闭时画布整体禁连，
  // 卡片 / 容器也会收起右侧手柄，不留下「看得见却拖不动」的死入口。
  const connectHandlesEnabled = useGraphUiStore((s) => s.nodeConnectHandlesEnabled !== false)
  // 行列标头按房间记忆（_config.json 的 roomCanvasRulers），缺省开启。
  const rulersVisible = useGraphUiStore((s) => resolveCanvasRulerVisible(s.roomCanvasRulers, roomPath || tabId))
  // 远景档位写宿主属性供 GUI 回归读取 / CSS 作用域使用；直写 DOM，避免跨档时
  // 重渲染整个 GraphCanvas（含 ReactFlow 子树与 StoreUpdater 比较）。
  useEffect(() => {
    const host = containerRef.current
    if (!host) return
    const applyTier = (tier: string) => {
      if (host.getAttribute('data-tm-canvas-detail-tier') !== tier) {
        host.setAttribute('data-tm-canvas-detail-tier', tier)
      }
    }
    applyTier(String(useGraphUiStore.getState().canvasDetailTier))
    return useGraphUiStore.subscribe((state, previous) => {
      if (state.canvasDetailTier !== previous.canvasDetailTier) {
        applyTier(String(state.canvasDetailTier))
      }
    })
  }, [])
  // 内容边界：左上角恒为世界原点 (0,0)，右 / 下按节点最大边界 + 留白动态扩展；
  // 节点坐标全局已钳制为非负，老房间负坐标在加载时带备份整体平移归位。
  // 【拖拽热帧】会话期间 nodes 每帧新建但只换 K 个节点引用：按引用差异只对
  // 变化的节点做并集扩展（会话内只增不减），松手后回到全量重算收紧。
  const dragSessionActive = useCanvasDragSessionActive()
  const boundsScanRef = useRef<{ nodes: KnowledgeNode[]; bounds: ScrollContentBounds } | null>(null)
  const tightContentBounds = useMemo(() => {
    const options = { fallbackWidth: grid.width * 4, fallbackHeight: grid.height * 3 }
    const scanned = boundsScanRef.current
    if (dragSessionActive && scanned && scanned.nodes.length === nodes.length) {
      let next = scanned.bounds
      for (let i = 0; i < nodes.length; i += 1) {
        const node = nodes[i]
        if (node === scanned.nodes[i]) continue
        next = unionScrollContentBounds(
          next,
          computeScrollContentBounds([node] as unknown as readonly ScrollNodeRect[], options),
        )
      }
      boundsScanRef.current = { nodes, bounds: next }
      return next
    }
    const computed = computeScrollContentBounds(nodes as unknown as readonly ScrollNodeRect[], options)
    boundsScanRef.current = { nodes, bounds: computed }
    return computed
  }, [nodes, grid.width, grid.height, dragSessionActive])
  // 【2026-12-16 拖拽期间画布不缩小】拖节点 / 拖组时往回拖会让 tight 包围盒立刻
  // 收缩 ⇒ spacer 变短 ⇒ 浏览器把 scrollLeft/Top 钳回新上界 ⇒ 屏幕内容整体跳一下。
  // 会话期间用一份**只增不减**的 floor 把包围盒托住；松手后 floor 清空，
  // 右下范围内确实没有节点了才自动收紧（用户要的手感）。
  // 写 ref 放在 useMemo 里：union 幂等且单调，StrictMode 双渲染不会漂。
  const boundsFloorRef = useRef<ScrollContentBounds | null>(null)
  const contentBounds = useMemo(() => {
    if (!dragSessionActive) {
      boundsFloorRef.current = null
      return tightContentBounds
    }
    const next = unionScrollContentBounds(tightContentBounds, boundsFloorRef.current)
    boundsFloorRef.current = next
    return next
  }, [tightContentBounds, dragSessionActive])

  // 【2026-12-16 拖节点 / 拖组贴边自动滚】跟随循环只在拖拽会话期间常驻，
  // 且只写 scrollLeft/Top（镜头唯一真源），滚动后下一帧补发合成 move 事件，
  // 让 xyflow / 组手势按新 transform 重算 —— 节点与组始终跟手。
  useCanvasDragAutoPan(containerRef)

  const {
    handleNodesChange,
    handlePaneClick,
    handleMove,
    handleMoveEnd,
    handleNodeContextMenu,
    handleEdgeClick,
    handleEdgeDoubleClick,
    handleEdgeContextMenu,
    handlePaneContextMenu,
    setIsSearchOpen,
    handleSearchSelectNode,
  } = actions

  // 切房间：属于本标签页的全屏会话必须在房间重建前收口（宿主卸载时会先 flush）。
  // v1.4 不再按缩放失活：全屏编辑器独立于画布镜头，缩小画布不该强制关闭它。
  useEffect(() => {
    const current = useActiveContainerStore.getState().session
    if (current?.tabId === tabId) deactivateActiveContainer(current.nodeId)
  }, [tabId, roomPath])

  // 点击画布空白 = 失焦，同样先 flush 再回到只读预览。
  const handlePaneClickWithDeactivate = useCallback((event?: React.MouseEvent) => {
    deactivateActiveContainer()
    handlePaneClick(event)
  }, [handlePaneClick])

  // 比例读数是高频数据：直接写容器属性，不进 React state（见 canvasZoomRuntime）。
  // 该属性同时是 GUI 回归的唯一读数源与 __tmZoomTo 的宿主标记。
  useEffect(() => bindCanvasZoomPercentHost(containerRef.current), [])

  // 纯几何等比缩放：语义视觉变量恒等，节点与文字只跟 viewport 一起缩放。
  // 远景字形补偿已下线——它曾让节点视觉壳按节点宽度放大，边框离开格线坐标。
  // 只写 CSS 变量、不进 React state，缩放期间零重渲染。
  useEffect(() => {
    const element = containerRef.current
    if (!element) return
    const vars = NORMAL_SEMANTIC_ZOOM_VARS
    element.style.setProperty('--tm-glyph-comp', vars.glyphCompensation.toFixed(6))
    element.style.setProperty('--tm-detail-alpha', vars.detailAlpha.toFixed(4))
    element.style.setProperty('--tm-detail-hit', vars.detailHit)
    // 节点正文预览不再反向撑大：恒等 1，跟着镜头等比缩放。
    element.style.setProperty('--tm-screen-comp', '1.000000')
  }, [])

  // 缩放边界唯一真源是 zoomModes：纯几何等比缩放 30%~200%。
  const zoomBounds = ZOOM_MODE_BOUNDS[zoomMode]

  // 【2026-12-13】语义缩放 LOD 管线整体删除：画布恒用全量 nodes/edges，
  // 不隐藏节点、不做紧凑行程，任意比例都可编辑。
  const hiddenNodeCount = 0
  const readOnlyState = CANVAS_EDITABLE_STATE
  const canvasReadOnly = readOnlyState.readOnly
  const compactZoom = false
  useLayoutEffect(() => {
    publishCanvasEditable(tabId)
  }, [tabId])
  useLayoutEffect(() => {
    // 卡片 / 容器 / 连线拿不到 roomKey，只读这份活跃模式决定是否降级细节。
    useGraphUiStore.getState().setActiveZoomMode(zoomMode)
  }, [zoomMode])
  useLayoutEffect(() => () => clearCanvasReadOnly(tabId), [tabId])

  // 两个格式刷共用同一份「应用模式」光标；只有连线格式刷才出顶部胶囊
  const isAnyFormatPainterActive = isEdgeFormatPainterActive || isNodeTemplatePainterActive

  // 【2026-12-12 自由画布下线】旧滚轮阻尼 / 逐帧缓动链（把 wheel 重派发成
  // xyflow 缩放）已整体移除：普通滚轮恒由原生滚动容器消费（上下 / Shift 左右），
  // Ctrl/⌘+滚轮与捏合由 CanvasScrollFrame 捕获成「视口左上角锚定」缩放。

  // 左下角比例控件已下线：比例读数改为画布容器的纯语义属性（不产生任何可见 UI），
  // 恢复 100% 统一走中间只读提示条；回归脚本从 data-tm-canvas-zoom-percent 取读数。
  return (
    // 稳定语义宿主：画布恒为固定左上角，GUI 回归仍从这里读模式。
    <div
      ref={containerRef}
      style={{ width: '100%', height: '100%', position: 'relative' }}
      className={[
        canvasReadOnly ? 'tm-canvas-readonly' : '',
        isAnyFormatPainterActive && !canvasReadOnly ? 'format-painter-active' : '',
      ].filter(Boolean).join(' ') || undefined}
      data-tm-canvas-readonly={canvasReadOnly ? 'true' : 'false'}
      data-tm-canvas-readonly-reason={readOnlyState.reason}
      data-tm-canvas-readonly-hidden={hiddenNodeCount}
      data-tm-canvas-compact={compactZoom ? 'true' : 'false'}
      data-tm-canvas-zoom-mode={zoomMode}
      data-tm-canvas-pan-mode="fixed"
      data-tm-canvas-ruler-visible={rulersVisible ? 'true' : 'false'}
      onMouseDown={actions.handleCanvasMouseDown}
      onPointerDownCapture={rangeGesture.handlePointerDownCapture}
      onContextMenu={actions.handleCanvasContextMenuFallback}
      onMouseMove={actions.handleCanvasMouseMove}
      onMouseLeave={actions.handleCanvasMouseLeave}
      data-shortcut-scope="canvas"
      tabIndex={-1}
    >
      {isAnyFormatPainterActive && !canvasReadOnly && (
        <style>{`
            .format-painter-active, .format-painter-active * {
              cursor: url("data:image/svg+xml;base64,PHN2ZyB4bWxucz0naHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmcnIHdpZHRoPScyNCcgaGVpZ2h0PScyNCcgdmlld0JveD0nMCAwIDI0IDI0JyBmaWxsPSdub25lJyBzdHJva2U9JyMwMDAwMDAnIHN0cm9rZS13aWR0aD0nMicgc3Ryb2tlLWxpbmVjYXA9J3JvdW5kJyBzdHJva2UtbGluZWpvaW49J3JvdW5kJz48cGF0aCBkPSdtMTMuNSA4LjUtNC00Jy8+PHBhdGggZD0nTTEwLjUgMTMuNSA2IDkuNWw0LTQgNC41IDQuNWMuOC44LjUgMi0uNSAzbC0xLjUgMS41Yy0xIDEtMi4yIDEuMi0zIC41Jy8+PHBhdGggZD0nbTQgMTQuNSAxLjUgMS41Jy8+PHBhdGggZD0nTTE4LjUgMTkgNiAxNC41bC00IDRhMi4xMiAyLjEyIDAgMCAwIDMgM2wzLjUtMi41eicvPjxwYXRoIGQ9J00yMSAyMXYtNGEyIDIgMCAwIDAtMi0yaC00Jy8+PHBhdGggZD0nTTE1IDE1di00YTIgMiAwIDAgMSAyLTJoNCcvPjwvc3ZnPg==") 4 14, crosshair !important;
            }
          `}</style>
      )}
      {isEdgeFormatPainterActive && !canvasReadOnly && (
        <div className="tm-fade-enter absolute top-6 left-1/2 -translate-x-1/2 z-[var(--z-canvas-overlay)] bg-[var(--color-surface)] text-[color:var(--color-text)] border border-[var(--color-border-strong)] px-4 py-2.5 rounded-full shadow-[var(--shadow-popover)] flex items-center gap-2.5 pointer-events-none transition-all">
          <div className="bg-[var(--color-accent)] text-[color:var(--color-text-inverse)] p-1 rounded-full flex items-center justify-center">
            <PaintRoller className="w-3.5 h-3.5" />
          </div>
          <span className="text-[length:var(--font-size-md)] font-medium tracking-wide">
            格式刷已激活，点击连线应用样式。按 Esc 退出
          </span>
        </div>
      )}

      {isSearchOpen && (
        <NodeSearchBox
          nodes={nodes as Node[]}
          onSelectNode={(node) => {
            handleSearchSelectNode(node)
          }}
          onClose={() => setIsSearchOpen(false)}
        />
      )}

      {/* 两个关系浮层都 portal 到 document.body：新建贴在连线终点、双击贴在双击处 */}
      <EdgeRelationPicker />
      <EdgeRelationQuickEditor />

      {/* 【2026-12-15】连线箭头 marker 的共享 defs：按（颜色 / 尺寸 / 实心 / 不透明度）去重，
          画布只声明寥寥几种，每条边只引用 url(#id)，不再各自带一份 <defs>。
          必须在同一 document 内（这里与 ReactFlow 同根），且不能用 display:none。 */}
      <EdgeArrowMarkerDefs edges={edges} />

      {/* 【只读】拖节点 / 拉连线在 React Flow 手势层就停掉，不让用户「拖了却不动」；
          选择仍保留（只读也要能点节点看右栏），写操作另由 useGraph 闸门硬拦。 */}
      {/* 【固定左上角】原生滚动条 + 尺寸恒等于视口的 sticky 层；
          常驻缩放控件与冻结标头都挂在它的 sticky 层里。 */}
      <CanvasLayerPortalProvider>
      <CanvasScrollFrame
        tabId={tabId}
        bounds={contentBounds}
        grid={grid}
        rulersVisible={rulersVisible}
      >
      <ReactFlow
        id={tabId}
        nodes={visibilityWindow.nodes as Node[]}
        allNodes={nodes as Node[]}
        edges={NO_FLOW_EDGES}
        nodeTypes={nodeTypes as unknown as Record<string, NativeNodeComponent>}
        nodeBorderHiddenSides={nodeBorderHiddenSides}

        onNodesChange={handleNodesChange}

        onConnect={connectHandlesEnabled ? graph.onConnect : undefined}
        onConnectStart={connectHandlesEnabled ? graph.onConnectStart : undefined}
        onConnectEnd={connectHandlesEnabled ? graph.onConnectEnd : undefined}
        connectionRadius={12}
        connectionLineComponent={CardSnappedConnectionLine as unknown as NativeConnectionLineComponent}

        onNodeClick={graph.onNodeClick as (event: React.MouseEvent, node: Node) => void}
        onNodeContextMenu={handleNodeContextMenu}
        // 【2026-12-16】拖拽会话开关：打开贴边自动滚 + 拖拽期间包围盒单调。
        // xyflow 的 abort 路径（拖拽中删节点 / 多指 touch）不会回调 Stop，
        // 泄漏由 useCanvasDragAutoPan 的 blur / Escape / buttons===0 安全网 reset。
        onNodeDragStart={beginCanvasDragSession}
        onNodeDragStop={endCanvasDragSession}
        onSelectionDragStart={beginCanvasDragSession}
        onSelectionDragStop={endCanvasDragSession}
        onPaneClick={handlePaneClickWithDeactivate}
        onPaneContextMenu={handlePaneContextMenu}
        onMove={handleMove}
        onMoveEnd={handleMoveEnd}
        minZoom={zoomBounds.minRawZoom}
        maxZoom={zoomBounds.maxRawZoom}
        defaultViewport={renderViewport}
        zoomOnDoubleClick={false}
        // 镜头只允许由原生 scrollLeft/Top 驱动：xyflow 的滚轮缩放 / 拖拽平移 /
        // autoPan / 捏合缩放一律关掉，否则会绕过滚动条真源直接写 transform。
        zoomOnScroll={false}
        preventScrolling={false}
        panOnDrag={false}
        // 【2026-12-21 阅读模式】Space 已让给画布阅读模式（见 canvasReadingMode），
        // 不再把 Space 当 xyflow 的临时平移激活键；临时平移由阅读模式手势直接写 scroll。
        panActivationKeyCode={null}
        autoPanOnNodeDrag={false}
        autoPanOnConnect={false}
        autoPanOnNodeFocus={false}
        autoPanOnSelection={false}
        zoomOnPinch={false}

        proOptions={PRO_OPTIONS}
        
        snapToGrid={true}
        snapGrid={snapGrid}

        // 【2026-12-11 全模式统一】Shift 不再交给 xyflow：框选 / toggle / 累加三套语义
        // 全部下线，改由 cellRangeSelection 的单一状态机接管（见手势层注释）。
        selectionOnDrag={false}
        selectionKeyCode={null}
        multiSelectionKeyCode={null}
        deleteKeyCode={null}

        nodesDraggable={!canvasReadOnly}
        nodesConnectable={!canvasReadOnly && connectHandlesEnabled}
        nodesFocusable={!canvasReadOnly}
        elementsSelectable
        elevateNodesOnSelect
        style={FLOW_STYLE}
      >
        {/* 【连线批量绘制层】所有可见边共享一个 `<svg>`（挂在 .react-flow__edges 内），
            不再交给 xyflow EdgeRenderer 逐边建 `<svg>` 包装（见 CanvasEdgesLayer 注释）。 */}
        <CanvasEdgesLayer
          edges={edges}
          queryRect={visibilityWindow.queryRect}
          onEdgeClick={handleEdgeClick}
          onEdgeDoubleClick={handleEdgeDoubleClick}
          onEdgeContextMenu={handleEdgeContextMenu}
        />
        {/* 【画布顶部浮层】唯一一个 top-center Panel 只托管只读提示条。
            「已选 N 个节点」浮层已整体下线：水平镜像翻转收进多选右键菜单，
            选中子树本就在单选右键菜单里，绝不再挂第二个功能入口。
            【2026-12-11】房间面包屑由 CanvasScrollFrame 挂到顶部列标条槽位：
            ReactFlow 根容器 overflow:hidden，Panel 无法向上跨进标头层；这里再渲染就会挡视野。 */}
        <Panel position="top-center" className="!m-3">
          <div className="pointer-events-none flex flex-col items-center gap-2">
            <CanvasReadOnlyBanner state={readOnlyState} />
          </div>
        </Panel>
        <ViewportReturnButton tabId={tabId} />
        {activeCellRegionShiftDraft && (
          <CellRegionShiftPreview grid={grid} draft={activeCellRegionShiftDraft} />
        )}
        {/* 编组框：框画落盘矩形、成员几何派生；整层不接指针事件，命中靠 window 捕获分发。 */}
        <CanvasGroupFrames roomPath={roomPath} onGroupMoveToRoom={onGroupMoveToRoom} />
        {/* 表格式选区：世界坐标矩形，边界恒贴格线，pointer-events:none 不挡任何交互。
            只在拖拽期间可见：松手即收，不再留一层「停在原地」的矩形盖在画布上。
            状态本身保留（Esc / Ctrl 追加 / 选区内右键多选菜单仍按它判定），
            节点选中集合是独立真源，收起视觉不会回滚选中、也不触发命中重算。 */}
        <CellRangeSelectionOverlay
          regions={rangeGesture.selection?.dragging ? rangeGesture.regions : []}
          grid={grid}
        />
        <CanvasZoomBridge
          hostRef={containerRef}
          zoomMode={zoomMode}
          bounds={contentBounds}
        />
        {showGrid && (
          <CanvasGridBackground
            id={tabId}
            gap={backgroundGap}
            // 节点边框与格线「完美重合」的前提：格线中心必须落在格点上。
            // lines pattern 把线画在 tile 中心 (scaledGap/2)，而 offset=0 时
            // scaledOffset 会走 `offset*zoom || 1 + scaledGap/2` 的兜底，把线推到
            // pattern.x - 1（屏幕像素），格线因此恒比格点（=节点边界）偏 1px。
            // 传 gap/2 让 scaledOffset = scaledGap/2，线正好回到 tile 起点 = 格点；
            // 与 zoom 无关，格子尺寸变化时跟着 gap 一起变。
            offset={backgroundOffset}
            lineWidth={CANVAS_GRID_LINE_WIDTH}
            color="var(--color-canvas-grid)"
          />
        )}
      </ReactFlow>
      </CanvasScrollFrame>
      </CanvasLayerPortalProvider>
    </div>
  )
})
