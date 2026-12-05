import { memo, useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import { Background, Panel, ReactFlow, type BackgroundVariant, type Edge, type Node, type NodeTypes } from '@xyflow/react'
import SelectionMirrorMenu from './components/SelectionMirrorMenu'
import { useGraphStore } from '../../../stores/graphStore'
import { MIRROR_MIN_SELECTED_NODES } from '../../../domain/graph/mirrorSelection'
import { PaintRoller } from 'lucide-react'
import KnowledgeCard from './nodes/KnowledgeCard'
import ContainerCard from './nodes/ContainerCard'
// 容器注册表静态装配（副作用）：必须在任何节点渲染前完成注册。
import './containers/registerContainers'
import FloatingEdge from './edges/FloatingEdge'
import { SmartGuidesRenderer } from './SmartGuidesRenderer'
import { CardSnappedConnectionLine } from './components/CardSnappedConnectionLine'
import { NodeSearchBox } from './components/NodeSearchBox'
import { EdgeRelationPicker, EdgeRelationQuickEditor } from './components/EdgeRelationPicker'
import CanvasDiagnostics from './components/CanvasDiagnostics'
import CanvasReadOnlyBanner from './components/CanvasReadOnlyBanner'
import CanvasZoomBridge from './components/CanvasZoomBridge'
import RoomBreadcrumb from './components/RoomBreadcrumb'
import ViewportReturnButton from './components/ViewportReturnButton'
import { useGraphCanvasModel, type UseGraphCanvasModelProps } from './model/useGraphCanvasModel'
import { useSemanticLod } from './model/useSemanticLod'
import { useGraphUiStore } from '../../../stores/graphUiStore'
import { normalizeGraphProfileId } from '../../../domain/graph/graphProfiles'
import {
  clampPendingWheelDelta,
  clampWheelDelta,
  wheelDeltaStep,
  semanticZoomVarsForZoom,
  wheelSensitivityForZoom,
  formatZoomPercent,
} from '../../../domain/graph/zoomScale'
import {
  CANVAS_EDITABLE_STATE,
  computeCanvasReadOnly,
} from '../../../domain/graph/canvasReadOnly'
import {
  NORMAL_SEMANTIC_ZOOM_VARS,
  ZOOM_MODE_BOUNDS,
  isCompactZoomForMode,
  screenCompensationForMode,
} from '../../../domain/graph/zoomModes'
import {
  clearCanvasReadOnly,
  publishCanvasEditable,
  publishCanvasReadOnly,
} from '../../../stores/canvasReadOnlyStore'
import { useActiveContainerStore, deactivateActiveContainer } from './containers/activeContainerStore'
import {
  CANVAS_GRID_CELL_WIDTH,
  CANVAS_GRID_CELL_HEIGHT,
} from '../../../domain/graph/canvasGrid'

const nodeTypes = { knowledgeCard: KnowledgeCard, containerCard: ContainerCard }
const edgeTypes = {
  smoothstep: FloatingEdge,
  straight: FloatingEdge,
  curve: FloatingEdge,
}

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
  const { state, graph, actions, visibleNodesRef } = useGraphCanvasModel({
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
    zoomLevel,
    lodZoom,
    lodTier,
    zoomMode,
    roomPath,
    selectedNodeId,
    guideLines,
    isFormatPainterActive,
    isEdgeFormatPainterActive,
    isShiftPressed,
    isSearchOpen,
  } = state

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

  // 语义缩放的视觉变量挂在最外层容器上，由所有节点继承。
  // 必须用连续 zoomLevel（不是 2% 台阶的 lodZoom）：compensation ≈ glyphScale/ratio，
  // 在 30% 附近一个量化台阶会被放大成 20%+ 的跳变，看起来一格一格蹦。
  // 只写 CSS 变量、不进 React state，节点组件不订阅 zoom，缩放期间零重渲染。
  useEffect(() => {
    const element = containerRef.current
    if (!element) return
    // 远景分支保留原有的「连续 zoom → 语义变量」换算（逐值不变）；
    // 普通模式全部恒等，节点与文字只跟 viewport 一起等比缩放。
    const farVars = semanticZoomVarsForZoom(zoomLevel)
    const vars = zoomMode === 'far' ? farVars : NORMAL_SEMANTIC_ZOOM_VARS
    element.style.setProperty('--tm-glyph-comp', vars.glyphCompensation.toFixed(6))
    element.style.setProperty('--tm-detail-alpha', vars.detailAlpha.toFixed(4))
    element.style.setProperty('--tm-detail-hit', vars.detailHit)
    // 内嵌富内容（节点正文预览）：远景抵消 viewport × 视觉壳两层 transform，存总屏幕
    // 倍率的倒数；普通模式恒等 1。只写 CSS 变量、不进 React state，缩放期零重渲染。
    const screenCompensation = screenCompensationForMode(zoomMode, zoomLevel, vars.glyphCompensation)
    element.style.setProperty('--tm-screen-comp', screenCompensation.toFixed(6))
  }, [zoomLevel, zoomMode])

  // 房间图型是「视图意图」：存全局 _config.json 的 roomProfiles（roomPath → id），
  // 不进 _graph.json 索引、不碰节点/边字段 7 处白名单；旧房间无配置即为 auto。
  // 写盘入口已迁到左栏「画布设置」页，画布这里只消费当前房间的图型。
  const roomProfiles = useGraphUiStore((s) => s.roomProfiles)
  const currentRoom = roomPath || tabId
  const configuredProfileId = normalizeGraphProfileId(roomProfiles[currentRoom])
  // 缩放边界按模式分流：远景 5%~100%，普通 30%~200%，唯一真源是 zoomModes。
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
  // 参考线候选只认真正渲染出来的节点：渲染期同步 ref，拖动发生时已是最新集合。
  visibleNodesRef.current = lod.visibleNodes as Node[]
  // 【画布只读 2026-11-11】判定唯一源是 domain 纯函数：显示比没到 100% 或还有隐藏节点
  // 就整张画布禁写。UI（props / 提示）与写操作闸门（useGraph 读 store）共用这一份状态，
  // 由 layout effect 在浏览器绘制前发布，避免「画面已缩小、闸门还没合上」的一帧空窗。
  const hiddenNodeCount = lod.visibility.hiddenNodeIds.size
  // 远景分支保留既有只读判定；普通模式任意比例都可编辑。
  const farReadOnlyState = computeCanvasReadOnly(zoomLevel, hiddenNodeCount)
  const readOnlyState = zoomMode === 'far' ? farReadOnlyState : CANVAS_EDITABLE_STATE
  const canvasReadOnly = readOnlyState.readOnly
  // 选中操作菜单：选区 >=1 且画布可写才出现；镜像区另要求 >=2。
  // 只读时整块收起，避免与 top-center 的只读提示条叠在一起（隐藏节点也不该被批量选中）。
  const selectedNodeCount = useGraphStore((s) => s.selectedNodeCount)
  const selectedNodeIds = useGraphStore((s) => s.selectedNodeIds)
  const showSelectionMirror = selectedNodeCount >= MIRROR_MIN_SELECTED_NODES && !canvasReadOnly
  const showSelectionMenu = selectedNodeCount >= 1 && !canvasReadOnly
  // 【恢复固定步进 2026-11-11 晚】灵敏度统一取 zoomScale 规则源：当前配置关闭密度
  // 自适应，渐隐区与紧凑区都恒为 1（一格约 10 个百分点）。保留这个调用点，
  // 开关切回 true 即恢复大图限速，无需改接线。
  const compactZoom = isCompactZoomForMode(zoomMode, zoomLevel)
  const wheelSensitivity = zoomMode === 'far'
    ? wheelSensitivityForZoom(
      zoomLevel,
      lod.visibility.totalNodeCount,
      lod.visibility.treeMaxDepth,
    )
    : 1
  useLayoutEffect(() => {
    if (zoomMode === 'far') publishCanvasReadOnly(tabId, zoomLevel, hiddenNodeCount)
    else publishCanvasEditable(tabId)
  }, [tabId, zoomLevel, hiddenNodeCount, zoomMode])
  useLayoutEffect(() => {
    // 卡片 / 容器 / 连线拿不到 roomKey，只读这份活跃模式决定是否降级细节。
    useGraphUiStore.getState().setActiveZoomMode(zoomMode)
  }, [zoomMode])
  useLayoutEffect(() => () => clearCanvasReadOnly(tabId), [tabId])

  // 节点/连线两个格式刷共用同一套"应用模式"视觉（光标 + 顶部提示条），但彼此互斥
  const isAnyFormatPainterActive = isFormatPainterActive || isEdgeFormatPainterActive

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
    const step = wheelDeltaStep(anim.remaining, dt)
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
  }, [runWheelAnimation, wheelSensitivity])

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
      data-tm-canvas-wheel-sensitivity={wheelSensitivity.toFixed(3)}
      data-tm-canvas-zoom-percent={formatZoomPercent(zoomLevel)}
      onMouseDown={actions.handleCanvasMouseDown}
      onContextMenu={actions.handleCanvasContextMenuFallback}
      onWheelCapture={handleWheelCapture}
      onMouseEnter={actions.handleCanvasMouseEnter}
      onMouseMove={actions.handleCanvasMouseMove}
      onMouseLeave={actions.handleCanvasMouseLeave}
      data-shortcut-scope="canvas"
      tabIndex={-1}
    >
      {isAnyFormatPainterActive && !canvasReadOnly && (
        <>
          <style>{`
            .format-painter-active, .format-painter-active * {
              cursor: url("data:image/svg+xml;base64,PHN2ZyB4bWxucz0naHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmcnIHdpZHRoPScyNCcgaGVpZ2h0PScyNCcgdmlld0JveD0nMCAwIDI0IDI0JyBmaWxsPSdub25lJyBzdHJva2U9JyMwMDAwMDAnIHN0cm9rZS13aWR0aD0nMicgc3Ryb2tlLWxpbmVjYXA9J3JvdW5kJyBzdHJva2UtbGluZWpvaW49J3JvdW5kJz48cGF0aCBkPSdtMTMuNSA4LjUtNC00Jy8+PHBhdGggZD0nTTEwLjUgMTMuNSA2IDkuNWw0LTQgNC41IDQuNWMuOC44LjUgMi0uNSAzbC0xLjUgMS41Yy0xIDEtMi4yIDEuMi0zIC41Jy8+PHBhdGggZD0nbTQgMTQuNSAxLjUgMS41Jy8+PHBhdGggZD0nTTE4LjUgMTkgNiAxNC41bC00IDRhMi4xMiAyLjEyIDAgMCAwIDMgM2wzLjUtMi41eicvPjxwYXRoIGQ9J00yMSAyMXYtNGEyIDIgMCAwIDAtMi0yaC00Jy8+PHBhdGggZD0nTTE1IDE1di00YTIgMiAwIDAgMSAyLTJoNCcvPjwvc3ZnPg==") 4 14, crosshair !important;
            }
          `}</style>
          <div className="tm-fade-enter absolute top-6 left-1/2 -translate-x-1/2 z-[100] bg-[var(--color-surface)] text-[var(--color-text)] border border-[var(--color-border-strong)] px-4 py-2.5 rounded-full shadow-[var(--shadow-popover)] flex items-center gap-2.5 pointer-events-none transition-all">
            <div className="bg-[var(--color-accent)] text-[var(--color-text-inverse)] p-1 rounded-full flex items-center justify-center">
              <PaintRoller className="w-3.5 h-3.5" />
            </div>
            <span className="text-[13px] font-medium tracking-wide">
              {isEdgeFormatPainterActive
                ? "格式刷已激活，点击连线应用样式。按 Esc 退出"
                : "格式刷已激活，点击节点应用样式。按 Esc 退出"}
            </span>
          </div>
        </>
      )}

      {/* 已有选中节点时改显示选中操作菜单，避免两个 top-center 浮层叠在一起。 */}
      {isShiftPressed && state.isMouseOverCanvas && !isFormatPainterActive && !state.isInputFocused
        && !canvasReadOnly && !showSelectionMirror && !showSelectionMenu && (
        <div className="tm-fade-enter absolute top-6 left-1/2 -translate-x-1/2 z-[100] bg-[var(--color-surface)] text-[var(--color-text)] border border-[var(--color-border-strong)] px-4 py-2.5 rounded-full shadow-[var(--shadow-popover)] flex items-center gap-2.5 pointer-events-none transition-all">
          <div className="bg-[var(--color-primary)] text-[var(--color-text-inverse)] p-1 px-2 rounded flex items-center justify-center font-bold text-[12px]">
            Shift
          </div>
          <span className="text-[13px] font-medium tracking-wide">
            按住 Shift 并拖拽鼠标进行多选，多选后可批量移动节点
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
      <ReactFlow
        id={tabId}
        nodes={lod.visibleNodes as Node[]}
        edges={lod.visibleEdges as Edge[]}
        onlyRenderVisibleElements
        nodeTypes={nodeTypes as NodeTypes}
        edgeTypes={edgeTypes}

        onNodesChange={handleNodesChange}
        onEdgesChange={graph.onEdgesChange}

        onConnect={graph.onConnect}
        onConnectStart={graph.onConnectStart}
        onConnectEnd={graph.onConnectEnd}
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
        zoomOnScroll
        panOnDrag={[0]}

        proOptions={{ hideAttribution: true }}
        
        snapToGrid={true}
        snapGrid={[CANVAS_GRID_CELL_WIDTH, CANVAS_GRID_CELL_HEIGHT]}

        selectionOnDrag={false}
        selectionKeyCode="Shift"
        multiSelectionKeyCode="Shift"
        deleteKeyCode={null}

        nodesDraggable={!canvasReadOnly}
        nodesConnectable={!canvasReadOnly}
        nodesFocusable={!canvasReadOnly}
        elementsSelectable
        elevateNodesOnSelect
        style={{ 
          width: '100%', 
          height: '100%', 
          background: 'var(--color-canvas-bg)'
        }}
      >
        <SmartGuidesRenderer guideLines={guideLines} />
        {/* 【画布顶部浮层 2026-11-27】唯一一个 top-center Panel 统一托管三行内容，
            按「只读提示条 → 房间面包屑 → 选中操作菜单」纵向排列：缩放比例滑动条已下线，
            房间面包屑占据它原来的位置；多个同位置 Panel 会互相遮挡，这里绝不再拆。 */}
        <Panel position="top-center" className="!m-3">
          <div className="pointer-events-none flex flex-col items-center gap-2">
            <CanvasReadOnlyBanner state={readOnlyState} zoomLevel={zoomLevel} />
            <RoomBreadcrumb tabId={tabId} />
            {showSelectionMenu && (
              <SelectionMirrorMenu
                selectedCount={selectedNodeCount}
                selectedIds={selectedNodeIds}
                canMirror={showSelectionMirror}
                onSelectSubtree={graph.selectSubtree}
                onFlip={graph.flipSelectionHorizontally}
              />
            )}
          </div>
        </Panel>
        <CanvasDiagnostics
          visibility={lod.visibility}
          readOnlyState={readOnlyState}
          zoomLevel={zoomLevel}
          effectiveMode={lod.effectiveMode}
          policySource={lod.policySource}
          profileId={lod.profileId}
          effectiveProfileId={lod.effectiveProfileId}
        />
        <ViewportReturnButton tabId={tabId} />
        <CanvasZoomBridge hostRef={containerRef} zoomMode={zoomMode} />
        {showGrid && (
          <Background
            id={tabId}
            variant={'lines' as BackgroundVariant}
            gap={[CANVAS_GRID_CELL_WIDTH, CANVAS_GRID_CELL_HEIGHT]}
            lineWidth={1}
            color="var(--color-canvas-grid)"
          />
        )}
      </ReactFlow>
    </div>
  )
})
