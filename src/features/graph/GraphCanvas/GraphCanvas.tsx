import { memo, useCallback, useEffect, useLayoutEffect, useRef, useMemo, type CSSProperties } from 'react'
import { Background, Panel, ReactFlow, type BackgroundVariant, type Edge, type Node, type NodeTypes } from '@xyflow/react'
import { PaintRoller } from 'lucide-react'
import KnowledgeCard from './nodes/KnowledgeCard'
import ContainerCard from './nodes/ContainerCard'
// 容器注册表静态装配（副作用）：必须在任何节点渲染前完成注册。
import './containers/registerContainers'
import FloatingEdge from './edges/FloatingEdge'
import { CardSnappedConnectionLine } from './components/CardSnappedConnectionLine'
import { NodeSearchBox } from './components/NodeSearchBox'
import { EdgeRelationPicker, EdgeRelationQuickEditor } from './components/EdgeRelationPicker'
import CanvasDiagnostics from './components/CanvasDiagnostics'
import CanvasReadOnlyBanner from './components/CanvasReadOnlyBanner'
import CanvasZoomBridge from './components/CanvasZoomBridge'
import CanvasZoomIndicator from './components/CanvasZoomIndicator'
import CanvasScrollFrame from './components/CanvasScrollFrame'
import CellRegionShiftPreview from './components/CellRegionShiftPreview'
import CanvasGroupFrames from './components/CanvasGroupFrames'
import { useCellRegionShiftDraft } from '../../../stores/cellRegionShiftPreviewStore'
import RoomBreadcrumb from './components/RoomBreadcrumb'
import ViewportReturnButton from './components/ViewportReturnButton'
import { useGraphCanvasModel, type UseGraphCanvasModelProps } from './model/useGraphCanvasModel'
import { useCellRangeSelectionGesture } from './model/useCellRangeSelectionGesture'
import CellRangeSelectionOverlay from './components/CellRangeSelectionOverlay'
import { useSemanticLod } from './model/useSemanticLod'
import { bindCanvasZoomPercentHost } from './model/canvasZoomRuntime'
import { useGraphUiStore } from '../../../stores/graphUiStore'
import { normalizeGraphProfileId } from '../../../domain/graph/graphProfiles'
import {
  clampPendingWheelDelta,
  clampWheelDelta,
  wheelDeltaStep,
  wheelSmoothTauForGraph,
  WHEEL_SMOOTH_TAU_MS,
} from '../../../domain/graph/zoomScale'
import { CANVAS_EDITABLE_STATE } from '../../../domain/graph/canvasReadOnly'
import {
  NORMAL_SEMANTIC_ZOOM_VARS,
  ZOOM_MODE_BOUNDS,
} from '../../../domain/graph/zoomModes'
import {
  computeScrollContentBounds,
  resolveCanvasPanMode,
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

const nodeTypes = { knowledgeCard: KnowledgeCard, containerCard: ContainerCard }
const edgeTypes = {
  smoothstep: FloatingEdge,
  straight: FloatingEdge,
  curve: FloatingEdge,
}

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
/** panOnDrag 只放行左键（0），数组字面量同样会被 StoreUpdater 追踪。 */
const PAN_ON_DRAG: [number] = [0]

type GraphCanvasProps = UseGraphCanvasModelProps

export default memo(function GraphCanvas({
  tabId,
  onNodeContextMenu,
  onEdgeContextMenu,
  onPaneContextMenu,
  onSelectionContextMenu,
  onCloseContextMenu,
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
    lodZoom,
    lodTier,
    zoomMode,
    roomPath,
    selectedNodeId,
    isEdgeFormatPainterActive,
    isNodeTemplatePainterActive,
    isSearchOpen,
  } = state
  // 房间级格子尺寸：运行时镜像由 loadRoom 从 _graph.json 灌入，缺省回落 30×24。
  const grid = useGraphUiStore((s) => s.roomGrids[roomPath] ?? DEFAULT_CANVAS_GRID_SIZE)
  // 【2026-12-11 全模式统一】Shift / Ctrl 一律进入「格区域选区」手势，与 panMode 无关。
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
  // 节点连线手柄开关（工作区 _config.json，缺省开启）：关闭时画布整体禁连，
  // 卡片 / 容器也会收起右侧手柄，不留下「看得见却拖不动」的死入口。
  const connectHandlesEnabled = useGraphUiStore((s) => s.nodeConnectHandlesEnabled !== false)
  // 画布平移模式按房间记忆（_config.json 的 roomCanvasPanModes），缺省自由画布。
  // 房间键与模型层 / 左栏设置页严格同源（roomPath 为空时用 tabId 兜底）。
  const panMode = useGraphUiStore((s) => resolveCanvasPanMode(s.roomCanvasPanModes, roomPath || tabId))
  const fixedPan = panMode === 'fixed'
  // 行列标头按房间记忆（_config.json 的 roomCanvasRulers），缺省开启；只在固定
  // 模式生效，自由画布连 DOM 都不产生。
  const rulersVisible = useGraphUiStore((s) => resolveCanvasRulerVisible(s.roomCanvasRulers, roomPath || tabId))
  // 固定模式的内容边界：左上角恒为世界原点 (0,0)，右 / 下按节点最大边界 + 留白
  // 动态扩展；节点坐标全局已钳制为非负，老房间负坐标在加载时带备份整体平移归位。
  // 自由模式不算，避免多余派生。
  const contentBounds = useMemo(
    () => fixedPan
      ? computeScrollContentBounds(nodes as unknown as readonly ScrollNodeRect[], {
        fallbackWidth: grid.width * 4,
        fallbackHeight: grid.height * 3,
      })
      : null,
    [fixedPan, nodes, grid.width, grid.height],
  )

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
    handleSelectionContextMenu,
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

  // 房间图型是「视图意图」：存全局 _config.json 的 roomProfiles（roomPath → id），
  // 不进 _graph.json 索引、不碰节点/边字段 7 处白名单；旧房间无配置即为 auto。
  // 写盘入口已迁到左栏「画布设置」页，画布这里只消费当前房间的图型。
  const roomProfiles = useGraphUiStore((s) => s.roomProfiles)
  const currentRoom = roomPath || tabId
  const configuredProfileId = normalizeGraphProfileId(roomProfiles[currentRoom])
  // 缩放边界唯一真源是 zoomModes：纯几何等比缩放 30%~200%。
  const zoomBounds = ZOOM_MODE_BOUNDS[zoomMode]

  // 语义缩放：只派发 hidden 属性，节点/边数据本身不动（位置、选中、连线全部保住）。
  // LOD 只消费全量 nodes/edges 生成渲染副本；搜索仍走全量 nodes，避免找不到被隐藏的节点。
  const lod = useSemanticLod({
    nodes,
    edges,
    zoom: lodZoom,
    stage: lodTier,
    roomPath: currentRoom,
    configuredProfileId,
    selectedNodeId,
    zoomMode,
  })
  // 【画布只读】远景模式下的「缩小 / 有隐藏节点即整张画布禁写」随该模式一起下线。
  // 现在任意比例都可编辑：判定、UI 提示、写操作闸门共用这一份恒等状态。
  const hiddenNodeCount = lod.visibility.hiddenNodeIds.size
  const readOnlyState = CANVAS_EDITABLE_STATE
  const canvasReadOnly = readOnlyState.readOnly
  // 滚轮阻尼恒为 1：远景的密度自适应限速与「紧凑行程」已随该模式一起下线。
  const compactZoom = false
  const wheelSensitivity = 1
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

  // 滚轮阻尼 + 逐帧缓动：
  //  d3-zoom 一格 deltaY=220 会直接跳掉约 26% 缩放，节点必然成批进出。
  //  捕获阶段拦下原始事件，钳制单格 deltaY 后把「剩余增量」交给 rAF 逐帧派发小步；
  //  `2^(-deltaY*0.002)` 是可乘的，累计缩放量与原来一格完全相同，但 transform
  //  逐帧连续变化，镜头是「滑」过去的而不是一格一格跳。
  //  这里**不用** CSS transition: transform —— 那会让 React Flow 内部 viewport
  //  先跳到终值、画面慢慢追，缩放后立刻点节点就会点到错误的位置；逐帧派发让
  //  内部坐标与画面始终一致。d3 的「朝光标缩放」与触控板细粒度事件也原样保留。
  const wheelAnimRef = useRef<{
    remaining: number
    lastTime: number
    raf: number | null
    pane: Element | null
    clientX: number
    clientY: number
    deltaMode: number
  } | null>(null)

  // 【P0 镜头节流】缓动时间常数按房间节点数分级：小图维持 62ms 顺滑手感，
  // 大图收紧到 22ms，让一次滚轮手势的 viewport 更新次数降到约 1/3。
  // 刻意用 ref 而不是 useCallback 依赖：动画链正在跑时若因 tau 变化重建回调，
  // 旧 rAF 仍持有旧引用，会和新事件派发的链分裂成两条；ref 让每帧读到当前值。
  const wheelTauRef = useRef(WHEEL_SMOOTH_TAU_MS)
  wheelTauRef.current = wheelSmoothTauForGraph(nodes.length)

  const dispatchWheelStep = useCallback((deltaY: number) => {
    const anim = wheelAnimRef.current
    if (!anim || !anim.pane || Math.abs(deltaY) < 0.3) return
    const normalized = new WheelEvent('wheel', {
      deltaY,
      deltaMode: anim.deltaMode,
      clientX: anim.clientX,
      clientY: anim.clientY,
      bubbles: true,
      cancelable: true,
    })
    ;(normalized as WheelEvent & { __tmNormalizedWheel?: boolean }).__tmNormalizedWheel = true
    anim.pane.dispatchEvent(normalized)
  }, [])

  // 显式标注类型：回调内会递归调度自己，避免 TS 陷入自引用类型推断。
  const runWheelAnimation: (now: number) => void = useCallback((now: number) => {
    const anim = wheelAnimRef.current
    if (!anim) return
    // 首帧（或新一格滚轮追加后）按 16ms 计算，避免 dt=0 卡住动画。
    const dt = anim.lastTime === 0 ? 16 : now - anim.lastTime
    anim.lastTime = now
    const step = wheelDeltaStep(anim.remaining, dt, wheelTauRef.current)
    anim.remaining -= step
    dispatchWheelStep(step)
    if (Math.abs(anim.remaining) > 0.3) {
      anim.raf = window.requestAnimationFrame(runWheelAnimation)
    } else {
      anim.remaining = 0
      anim.raf = null
    }
  }, [dispatchWheelStep])

  useEffect(() => () => {
    const anim = wheelAnimRef.current
    if (anim?.raf != null) window.cancelAnimationFrame(anim.raf)
    wheelAnimRef.current = null
  }, [])

  const handleWheelCapture = useCallback((event: React.WheelEvent<HTMLDivElement>) => {
    // 固定模式：普通滚轮必须原样冒泡到原生滚动容器（上下 / Shift 左右滚动），
    // 绝不能被这里的「缩放阻尼」拦下重派发；Ctrl/⌘+滚轮由 CanvasScrollFrame
    // 在捕获阶段接管为「视口左上角锚定」缩放。
    if (fixedPan) return
    const native = event.nativeEvent as WheelEvent & { __tmNormalizedWheel?: boolean }
    if (native.__tmNormalizedWheel) return
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const target = event.target as Element | null
    if (!target) return
    // 全屏编辑器 portal 在 body 上，滚轮已不会流到画布；保留 active-surface 判断作
    // 防御，万一未来把宿主搬回画布内，白板缩放/平移也不会被外层镜头接管。
    if (target.closest('[data-tm-container-surface="active"]')) return
    const pane = target.closest('.react-flow__pane')
    if (!pane) return
    if (target.closest('.react-flow__panel, .nowheel')) return
    event.stopPropagation()
    // 只缩放「操作量」，不改 zoom→显示比换算与 LOD 阈值公式：小图逐值不变。
    const delta = clampWheelDelta(native.deltaY) * wheelSensitivity
    if (!delta) return
    let anim = wheelAnimRef.current
    if (!anim) {
      anim = { remaining: 0, lastTime: 0, raf: null, pane: null, clientX: 0, clientY: 0, deltaMode: 0 }
      wheelAnimRef.current = anim
    }
    // 连续滚轮只需追加剩余量；每帧消费一小步，天然形成指数缓出。
    anim.remaining = clampPendingWheelDelta(anim.remaining + delta)
    anim.pane = pane
    anim.clientX = native.clientX
    anim.clientY = native.clientY
    anim.deltaMode = native.deltaMode
    anim.lastTime = 0
    if (anim.raf === null) anim.raf = window.requestAnimationFrame(runWheelAnimation)
  }, [fixedPan, runWheelAnimation, wheelSensitivity])

  // 左下角比例控件已下线：比例读数改为画布容器的纯语义属性（不产生任何可见 UI），
  // 恢复 100% 统一走中间只读提示条；回归脚本从 data-tm-canvas-zoom-percent 取读数。
  return (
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
      data-tm-canvas-pan-mode={panMode}
      data-tm-canvas-ruler-visible={fixedPan && rulersVisible ? 'true' : 'false'}
      data-tm-canvas-wheel-sensitivity={wheelSensitivity.toFixed(3)}
      onMouseDown={actions.handleCanvasMouseDown}
      onPointerDownCapture={rangeGesture.handlePointerDownCapture}
      onContextMenu={actions.handleCanvasContextMenuFallback}
      onWheelCapture={handleWheelCapture}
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
        <div className="tm-fade-enter absolute top-6 left-1/2 -translate-x-1/2 z-[100] bg-[var(--color-surface)] text-[var(--color-text)] border border-[var(--color-border-strong)] px-4 py-2.5 rounded-full shadow-[var(--shadow-popover)] flex items-center gap-2.5 pointer-events-none transition-all">
          <div className="bg-[var(--color-accent)] text-[var(--color-text-inverse)] p-1 rounded-full flex items-center justify-center">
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
            // 命中被 LOD 隐藏的节点时临时显示它（跨档位自动清空）。
            lod.revealNode(node.id)
            handleSearchSelectNode(node)
          }}
          onClose={() => setIsSearchOpen(false)}
        />
      )}

      {/* 两个关系浮层都 portal 到 document.body：新建贴在连线终点、双击贴在双击处 */}
      <EdgeRelationPicker recommendedRelation={lod.recommendedRelation} />
      <EdgeRelationQuickEditor />

      {/* 【只读】拖节点 / 拉连线在 React Flow 手势层就停掉，不让用户「拖了却不动」；
          选择仍保留（只读也要能点节点看右栏），写操作另由 useGraph 闸门硬拦。 */}
      {/* 【固定左上角 2026-12-08】这一外壳只在 fixedPan 时产生 DOM（原生滚动条 +
          尺寸恒等于视口的 sticky 层）；自由画布下是纯 Fragment，DOM 结构与
          缩放热路径完全不变。常驻缩放控件也挂在它的 sticky 层里。 */}
      <CanvasScrollFrame
        enabled={fixedPan}
        tabId={tabId}
        bounds={contentBounds}
        grid={grid}
        rulersVisible={rulersVisible}
      >
      <ReactFlow
        id={tabId}
        nodes={lod.visibleNodes as Node[]}
        edges={lod.visibleEdges as Edge[]}
        onlyRenderVisibleElements
        nodeTypes={nodeTypes as NodeTypes}
        edgeTypes={edgeTypes}

        onNodesChange={handleNodesChange}
        onEdgesChange={graph.onEdgesChange}

        onConnect={connectHandlesEnabled ? graph.onConnect : undefined}
        onConnectStart={connectHandlesEnabled ? graph.onConnectStart : undefined}
        onConnectEnd={connectHandlesEnabled ? graph.onConnectEnd : undefined}
        connectionRadius={12}
        connectionLineComponent={CardSnappedConnectionLine}

        onNodeClick={graph.onNodeClick as (event: React.MouseEvent, node: Node) => void}
        onNodeContextMenu={handleNodeContextMenu}
        onEdgeClick={handleEdgeClick}
        onEdgeDoubleClick={handleEdgeDoubleClick}
        onPaneClick={handlePaneClickWithDeactivate}
        onPaneContextMenu={handlePaneContextMenu}
        onSelectionContextMenu={handleSelectionContextMenu}
        onEdgeContextMenu={handleEdgeContextMenu}

        onMove={handleMove}
        onMoveEnd={handleMoveEnd}
        minZoom={zoomBounds.minRawZoom}
        maxZoom={zoomBounds.maxRawZoom}
        defaultViewport={renderViewport}
        zoomOnDoubleClick={false}
        zoomOnScroll={!fixedPan}
        // 固定模式：普通滚轮必须能冒泡到原生滚动容器，不能被 d3 的 preventDefault 吃掉。
        // Ctrl/⌘+滚轮与捏合仍由 CanvasScrollFrame 捕获成「视口左上角锚定」缩放。
        preventScrolling={!fixedPan}
        panOnDrag={fixedPan ? false : PAN_ON_DRAG}
        // 【2026-12-11 组选择层级】空格已让给「按住切到组感知态」，两种平移模式统一
        // 不再把 Space 当 xyflow 的临时平移激活键（panOnDrag 在自由模式由 PAN_ON_DRAG
        // 提供，fixed 由原生滚动条驱动）；否则按住空格拖动会同时平移视口与移动整组。
        panActivationKeyCode={null}
        // 【2026-12-09 第四轮】xyflow 的 autoPan 系列默认 true，拖节点 / 连线 /
        // 框选 / 节点 focus 到容器边缘会通过 panBy 直接写 transform，绕过滚动条真源：
        // 左 / 上方向的正偏移被 Math.max(0, …) 静默吞掉，永不触发 scroll 事件纠正，
        // 于是无限网格向负世界漂移。固定模式的镜头只允许由滚动条驱动，全部关掉。
        // 都是标量，不新增对象引用，StoreUpdater 的缩放热路径不受影响。
        autoPanOnNodeDrag={!fixedPan}
        autoPanOnConnect={!fixedPan}
        autoPanOnNodeFocus={!fixedPan}
        autoPanOnSelection={!fixedPan}
        // Ctrl/⌘+滚轮与捏合已在 CanvasScrollFrame 捕获层接管为「左上角锚定」缩放，
        // 别让 d3 再按光标位置缩放（会写出不在合法域里的 transform）。
        zoomOnPinch={!fixedPan}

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
        {/* 【画布顶部浮层】唯一一个 top-center Panel 只托管只读提示条与（自由模式的）房间面包屑。
            「已选 N 个节点」浮层已整体下线：水平镜像翻转收进多选右键菜单，
            选中子树本就在单选右键菜单里，绝不再挂第二个功能入口。
            【2026-12-11】固定模式的面包屑改由 CanvasScrollFrame 挂到顶部列标条槽位：
            ReactFlow 根容器 overflow:hidden，Panel 无法向上跨进标头层；这里再渲染就会挡视野。 */}
        <Panel position="top-center" className="!m-3">
          <div className="pointer-events-none flex flex-col items-center gap-2">
            <CanvasReadOnlyBanner state={readOnlyState} />
            {!fixedPan && <RoomBreadcrumb tabId={tabId} />}
          </div>
        </Panel>
        <CanvasDiagnostics
          visibility={lod.visibility}
          readOnlyState={readOnlyState}
          effectiveMode={lod.effectiveMode}
          policySource={lod.policySource}
          profileId={lod.profileId}
          effectiveProfileId={lod.effectiveProfileId}
        />
        <ViewportReturnButton tabId={tabId} />
        {activeCellRegionShiftDraft && (
          <CellRegionShiftPreview grid={grid} draft={activeCellRegionShiftDraft} />
        )}
        {/* 编组框：框画落盘矩形、成员几何派生；整层不接指针事件，命中靠 window 捕获分发。 */}
        <CanvasGroupFrames roomPath={roomPath} />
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
          panMode={panMode}
          bounds={contentBounds}
        />
        {showGrid && (
          <Background
            id={tabId}
            variant={'lines' as BackgroundVariant}
            gap={backgroundGap}
            // 节点边框与格线「完美重合」的前提：格线中心必须落在格点上。
            // xyflow 的 lines pattern 把线画在 tile 中心 (scaledGap/2)，而 offset=0 时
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
      {/* 固定模式的常驻缩放控件在 CanvasScrollFrame 的 sticky 层里；
          自由模式仍用下面这行只在缩放时短暂出现的瞬时读数。 */}
      {!fixedPan && <CanvasZoomIndicator />}
    </div>
  )
})
