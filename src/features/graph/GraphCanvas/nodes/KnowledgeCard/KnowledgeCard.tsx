/**
 * TopoMind 知识卡片节点
 * React Flow 自定义节点
 *
 * @file components/GraphCanvas/nodes/KnowledgeCard/KnowledgeCard.tsx
 */
import { memo, useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react'
import type { NodeProps } from '@xyflow/react'
import { Handle, NodeResizer, Position, useStoreApi } from '../../native/nativeFlow'
import type { KnowledgeNode } from '../../../../../types'
import { cn } from '@/lib/utils'
import { useKnowledgeCardModel } from './model/useKnowledgeCardModel'
import { acquireFarViewDetailLease, updateFarViewDetailPriority } from './model/farViewDetailBudget'
import { buildCenteredNodeStroke, buildNodeBorderClipPath, getKnowledgeCardStyles } from './utils/styles'
import { useGraphContext } from '../../../../../contexts/GraphContext'
import { NodeDocumentPreview } from './NodeDocumentPreview'
import { refreshNodeBodyPreview, useNodeBodyPreview } from './model/nodeBodyPreviewStore'
import { NODE_BODY_MIN_HEIGHT, NODE_TITLE_HEADER_HEIGHT } from './model/cardSizeLimits'
import { useLinkedDocumentStore } from '../../../linkedDocumentStore'
import { tabStore } from '../../../../../stores/tabs/tabStore'
import { useRightPanelStore } from '../../../../../stores/rightPanelStore'
import { useDetailPanelStore } from '../../../../../features/right-panel/model/detailPanelStore'
import { useActiveCanvasReadOnly } from '../../../../../stores/canvasReadOnlyStore'
import { useGraphUiStore } from '../../../../../stores/graphUiStore'
import { resolveNodeTitleAlign } from '../../../../../domain/style/nodeTitleAlign'
import { resolveNodeStyleColor } from '../../../../../domain/style/nodeStyleColors'
import { detailLevelForCanvasTier } from '../../../../../domain/graph/canvasDetailBudget.ts'
import {
  NodeHeader,
  NodeHeaderLeading,
  NodeHeaderTrailing,
  useNodeHeaderEmoji,
} from '../shared/nodeHeader'
type KnowledgeCardProps = NodeProps<KnowledgeNode> & { hiddenBorderSides?: string }

// 【交互契约】hover 不产生任何视觉反馈：节点在鼠标悬停时保持完全静止，
// 只有点击选中（xyflow 的 selected + elevateNodesOnSelect 抬层）才出现
// 高亮描边 / 快捷工具条 / 四角 resize 控件。旧版 hover 瞬间的 z-index 抬层、
// 描边换色、控件挂载会让卡片看起来「动一下」，已整体下线。

/**
 * 节点正文区：**只有真正挂了主文档的节点才挂载这个子组件**。
 *
 * 旧实现在每张卡片顶层无条件调用 useNodeBodyPreview：即使没有正文，也会挂
 * 3 个 useSyncExternalStore 订阅 + 2 个 effect（读盘 / 订阅右栏保存），
 * 2000 节点就是 6000 个订阅和 4000 个 effect。文档变更时的全局 emit 更会
 * 唤醒所有卡片的 getSnapshot。挪进条件子组件后，纯标题节点的这部分成本为零，
 * 有正文节点的 DOM 结构 / data 属性 / 重试行为逐字不变。
 */
const NodeBodySection = memo(function NodeBodySection({
  cardPath,
  documentId,
  nodeId,
  showNodeTitle,
}: {
  cardPath: string
  documentId: string
  nodeId: string
  showNodeTitle: boolean
}) {
  const entry = useNodeBodyPreview(cardPath, documentId)
  const handleRetry = useCallback(() => refreshNodeBodyPreview(documentId), [documentId])
  return (
    <div
      data-tm-node-body={nodeId}
      data-tm-node-body-document-id={documentId}
      className={cn("relative flex min-h-0 flex-1 flex-col", showNodeTitle && "border-t border-[var(--color-border-light)]")}
    >
      {/* 正文跟着画布镜头等比缩放，不再反向撑大：远景的 --tm-screen-comp
          补偿层（viewport × 视觉壳两层 transform 抵消）已随该模式整体下线。
          data-tm-node-body-screen 保留为稳定的语义宿主。 */}
      <div
        data-tm-node-body-screen=""
        className="absolute inset-0 flex min-h-0 flex-col"
      >
        <div className="min-h-0 flex-1">
          <NodeDocumentPreview entry={entry} onRetry={handleRetry} />
        </div>
      </div>
    </div>
  )
})

function KnowledgeCard({ id, data, selected, dragging, width, height, hiddenBorderSides }: KnowledgeCardProps) {
  const { state, actions, refs } = useKnowledgeCardModel(id, data, selected, width, height)
  // 只读时把「加号连线手柄 / emoji 编辑」这类视觉编辑入口一并收起，
  // 只订阅布尔，缩放期间不会让所有卡片重渲染。
  const canvasReadOnly = useActiveCanvasReadOnly()
  // 连线手柄开关：关闭后画布整体禁连，这里也不再渲染可见的「+」手柄。
  const connectHandlesEnabled = useGraphUiStore((s) => s.nodeConnectHandlesEnabled !== false)
  // 语义层标记：与右槽位的「自身文档」纸片图标分离，不进格式刷。
  // 装饰的显示条件与数量统一来自 state.decorations，渲染侧单一真源。
  const {
    linkedDocumentCount,
    emojis,
    hasDetail,
    childCount,
    horizontalPadding,
  } = state.decorations

  // 远景 detail 预算（L0 完整 / L1 低细节 / L2 远景）：
  // 昂贵交互部件（resizer / 标题装饰 / 正文订阅 / 手柄加号）按镜头档位逐级卸载，
  // 但锚点壳、标题、描边层与 Handle 元素恒保留 —— 拓扑 1:1、选中与命中照旧。
  // 缩放进行中 + 大房间额外临时降到 0（190ms 内恢复），压住视口边界 mount/unmount 成本。
  const {
    titleEditing,
    showSelectionControls,
    showResizeLabel,
    resizeLabel,
    resizeCells,
    visuallySelected,
    isConnectTarget,
    isConnectSource,
    contentInteractionsEnabled,
    isMultiSelected,
    canvasDetailTier,
    nodeStyle,
    nodeWidth,
    nodeHeight,
    grid,
    cardPath,
    hasNodeBody,
    showNodeTitle,
    titleLayout,
  } = state

  // L0 完整(2) / L1 低细节(1) / L2 远景(0)。
  const detailLevel = detailLevelForCanvasTier(canvasDetailTier)
  const isMinimalDetail = detailLevel === 0
  const isLowDetail = detailLevel < 2

  const {
    startResizePreview,
    updateResizePreview,
    hideResizePreviewSoon,
    handleDrillDown,
    confirmTitleEdit,
    cancelTitleEdit,
    startTitleEdit,
    selectNode
  } = actions

  const { selectNode: selectGraphNode } = useGraphContext()
  // 文档图标的点击在 pointerdown 阶段就执行：hover 引起的卡片微布局变化可能让
  // mousedown/mouseup 落到不同元素，click 被浏览器重定向到节点本体，表现为
  // 「第一下只选中、第二下才展开」。click 只兜底键盘/程序化触发（detail === 0）。
  const openOwnDocument = useCallback(() => {
    selectGraphNode(id)
    const rightPanel = useRightPanelStore.getState()
    rightPanel.applyRightPanelAutoVisibility(true)
    rightPanel.setRightPanelTab('detail')
    useDetailPanelStore.getState().setDetailViewForNode(id, 'own')
  }, [id, selectGraphNode])
  // header 的表情能力（右键「添加表情」事件订阅 + 选择器面板）已抽到共享 header：
  // 容器节点挂同一套 header 后也自动获得这个能力。
  const { rootRef: cardRootRef, openPickerAt, pickerElement } = useNodeHeaderEmoji({
    nodeId: id,
    emojis,
    canvasReadOnly,
  })

  const { titleInputRef, titleDraftRef } = refs

  // 【2026-12-22 P3 远景细节挂载硬预算】L2 远景下每张卡即使已最小化仍要挂标题 / 描边 /
  // Handle 元素；卡片数超出硬上限时按「距视口中心距离」保留最近的一批，其余降为纯底色壳
  // （保留锚点壳 / 视觉壳 / Handle）。选中 / 连线目标节点跳过预算：恒完整渲染且不占名额。
  // flowStore 实例按标签页隔离，作为预算 scope；租约在卡片卸载时自动释放。
  const flowStore = useStoreApi()
  const budgetKey = isMinimalDetail && !visuallySelected && !isConnectTarget && !isConnectSource
    ? id
    : null
  // 新挂载的 L2 卡片默认先按骨架渲染：名额已满时直接进入等待表，不会先渲染完整
  // 骨架再被 demote（避免每帧边缘节点进出都触发一次结构 DOM 抖动）；只有拿到活跃
  // 名额的卡片才经 onActive 恢复完整 L2 骨架。
  const [budgetDemotedKey, setBudgetDemotedKey] = useState<string | null>(() => budgetKey)
  if (budgetDemotedKey !== null && budgetDemotedKey !== budgetKey) setBudgetDemotedKey(null)
  const budgetSkeleton = budgetKey !== null && budgetDemotedKey === budgetKey
  const demoteCard = useCallback(() => { setBudgetDemotedKey(budgetKey) }, [budgetKey])
  const restoreCard = useCallback(() => { setBudgetDemotedKey(null) }, [])
  const computeBudgetPriority = useCallback((fallbackWidth: number, fallbackHeight: number) => {
    if (budgetKey === null) return 0
    const state = flowStore.getState()
    const internals = state.nodeLookup.get(budgetKey)?.internals
    const position = internals?.positionAbsolute
    const zoom = state.transform[2] || 1
    const centerX = (state.width / 2 - state.transform[0]) / zoom
    const centerY = (state.height / 2 - state.transform[1]) / zoom
    const measuredWidth = internals?.userNode.measured?.width ?? fallbackWidth ?? 0
    const measuredHeight = internals?.userNode.measured?.height ?? fallbackHeight ?? 0
    return position
      ? Math.hypot(position.x + measuredWidth / 2 - centerX, position.y + measuredHeight / 2 - centerY)
      : 0
  }, [budgetKey, flowStore])
  useEffect(() => {
    if (budgetKey === null) return
    const state = flowStore.getState()
    const internals = state.nodeLookup.get(budgetKey)?.internals
    const measuredWidth = internals?.userNode.measured?.width ?? 0
    const measuredHeight = internals?.userNode.measured?.height ?? 0
    return acquireFarViewDetailLease(flowStore, budgetKey, computeBudgetPriority(measuredWidth, measuredHeight), demoteCard, {
      restore: restoreCard,
      onActive: restoreCard,
      width: measuredWidth,
      height: measuredHeight,
    })
  }, [budgetKey, computeBudgetPriority, demoteCard, flowStore, restoreCard])
  // 尺寸变化只更新优先级（可能触发被淘汰卡片与最远活跃卡片的互换），不重挂租约。
  useEffect(() => {
    if (budgetKey === null) return
    updateFarViewDetailPriority(flowStore, budgetKey, computeBudgetPriority(width ?? 0, height ?? 0))
  }, [budgetKey, computeBudgetPriority, flowStore, height, width])

  // ===== 节点正文：只读预览 =====
  // 只读是硬边界：这里不创建编辑器实例、不写盘、不注册任何模块级单例 handler。
  // 文档节点默认只显示正文；首次创建与再次编辑都走节点右键菜单，交给右栏唯一主编辑器。
  // 订阅 / 读盘 effect 全部收进 NodeBodySection，只有带主文档的节点才挂载。
  const primaryDocumentId = typeof data.primaryDocumentId === 'string' && data.primaryDocumentId
    ? data.primaryDocumentId
    : null

  // 显示标题时标题栏不再占满整张卡片：取固定标题高度，剩余全部给正文区。
  // 节点整体尺寸由格子决定，改标题文字不会撑大卡片；标题隐藏时整张卡片都归正文。
  const titleHeaderHeight = hasNodeBody && showNodeTitle
    ? Math.max(24, Math.min(NODE_TITLE_HEADER_HEIGHT, nodeHeight - NODE_BODY_MIN_HEIGHT))
    : undefined

  const {
    borderRadius,
    badgeStyle,
    docIconStyle,
    docIconSvgStyle,
    headerStyle,
    titleFieldStyle
  } = useMemo(() => getKnowledgeCardStyles(nodeStyle), [nodeStyle])

  // 【模板化改造 P3】边框色一律听模板：节点不再有自定义边框色，域色(domainColor)
  // 也不再抢优先级，否则同一模板里的节点会因为域不同而边框不一致。
  // 颜色统一走 --tm-card-border 这一个变量：描边层（居中 box-shadow）只读它，
  // 于是 hover / 选中 / 连接目标态改的只是描边颜色，中心线永远不变，
  // 看起来就是「格子系统那几条线局部变了色」。
  // 「锚点壳」保持 React Flow 认定的节点盒：尺寸绝不随镜头变化，
  // Handle / NodeResizer / 拖拽命中 / measured 尺寸 / 落盘 width/height 全部留在这里。
  const cardStyle = useMemo(() => {
    const style: CSSProperties & Record<string, string | number> = {
      cursor: dragging ? 'grabbing' : 'default',
      '--tm-card-border': isConnectTarget
        ? 'var(--color-success)'
        : visuallySelected
          ? 'var(--color-accent)'
          : resolveNodeStyleColor('borderColor', nodeStyle.borderColor),
      width: nodeWidth,
      height: nodeHeight,
    }
    return style
  }, [
    dragging,
    isConnectTarget,
    nodeHeight,
    nodeStyle,
    nodeWidth,
    visuallySelected,
  ])

  // 「视觉壳」与锚点壳严格 1:1：不做任何 transform。
  // 远景字形补偿 scale(--tm-glyph-comp) 曾让这一层按节点自身宽度放大，
  // 描边中心线随之离开格线 → 同一格列的边界互相错开，已整体下线。
  // 视觉壳只负责不透明底色与内容，描边交给它最后一个子节点（strokeLayerStyle）。
  const glyphLayerStyle = useMemo<CSSProperties>(() => ({ borderRadius: 0 }), [])

  // 描边层：视觉壳的**最后一个子节点**，绝对定位铺满，盖在所有内容之上。
  // 【为什么不能挂在视觉壳自己身上】box-shadow 的 inset 那一半画在「背景之上、
  // 内容之下」，而视觉壳里的内容层（标题栏默认跟随主题底色不透明、无正文时还 h-full
  // 铺满整张卡；正文预览 / 容器预览同理）会整块盖掉它 —— 结果只剩外扩的 0.5px
  // 可见；接缝处这半边又被邻居的不透明底色盖掉，于是「右边有邻居」的竖边比
  // 「右边留空」的整整偏 1px（真机实测：自由边落在边界右侧 1px、接缝边落在左侧
  // 1px，zoom 100/125/172% 全都如此）。描边必须画在内容之上，内外两半才都在。
  const strokeWidth = isConnectTarget ? 2 : (nodeStyle.borderWidth ?? 1)
  const strokeLayerStyle = useMemo<CSSProperties>(() => {
    const clipPath = buildNodeBorderClipPath(nodeWidth, nodeHeight, strokeWidth, hiddenBorderSides)
    return {
      ...buildCenteredNodeStroke(isConnectTarget ? 2 : (nodeStyle.borderWidth ?? 1)),
      borderRadius: 0,
      ...(clipPath ? { clipPath } : null),
    }
  }, [hiddenBorderSides, nodeHeight, nodeStyle.borderWidth, nodeWidth, isConnectTarget, strokeWidth])

  // Handle 元素恒保留：React Flow 靠恒在的 `.source` / `.target` class 测量端点、
  // 画已有连线，与「能不能拉新线」无关，所以不能条件卸载。
  // 但「关闭开关」必须在 Handle 组件自己的语义层生效，只改 className 不够：
  // xyflow 会给 isConnectable !== false 的 handle 挂 connectionindicator，其 CSS
  // `.react-flow__handle.connectionindicator { pointer-events: all; cursor: crosshair }`
  // 特异性 (0,2,0) 压过 Tailwind `.pointer-events-none` (0,1,0)，于是留下 20×20
  // 透明命中区 + 十字光标；onPointerDown 只看 isConnectableStart，仍会启动拉线。
  const handleConnectable = connectHandlesEnabled && !canvasReadOnly && !isMultiSelected
  // 多选时拉线手柄无意义（选区里的节点不该被单独拖出一条线）：整组收起。
  // 开关关闭 / 画布只读 / 未选中同理；这里只管可见控件，不改可连接性。
  const showConnectHandle = handleConnectable && showSelectionControls

  // Handle 元素必须恒保留（包括远景预算降级骨架分支）：React Flow 靠 .source/.target
  // 的 DOM 测量端点来画已有连线，骨架壳省略它会让被淘汰节点的边消失或错位。
  // 隐藏态用 visibility:hidden（invisible）而不是 opacity:0：opacity < 1 会创建
  // 合成/绘制层，1500 节点 × 2 手柄在 30% 缩放下会显著推高每帧 Layerize；
  // visibility 隐藏不参与绘制但保留布局与测量盒，React Flow 测量不受影响。
  const nodeHandleElements = (
    <>
      <Handle type="target" position={Position.Left} className="w-0 h-0 border-none invisible" isConnectable={false} />
      <Handle
        type="source"
        position={Position.Right}
        // 三个开关一起下发：isConnectable 决定 connectable / connectionindicator class，
        // isConnectableStart 决定 onPointerDown 是否启动拉线，isConnectableEnd 决定
        // 能否作为终点。只传 isConnectable 会漏掉后两者；指望 ReactFlow 的
        // nodesConnectable 更不行 —— 自定义节点里显式渲染的 Handle 收不到它。
        isConnectable={handleConnectable}
        isConnectableStart={handleConnectable}
        isConnectableEnd={handleConnectable}
        className={cn(
          "w-5 h-5 border-[1.5px] border-accent rounded-full shadow-[var(--shadow-sm)] !-right-[18px] z-30 flex items-center justify-center transition-all duration-75",
          // crosshair 只在手柄真正可见 / 可连接时挂，隐藏时不再留下十字光标。
          showConnectHandle ? "opacity-100 cursor-crosshair" : "invisible pointer-events-none",
          isConnectSource
            ? "bg-[var(--color-accent-soft)] text-[color:var(--color-accent)] ring-2 ring-[var(--color-accent-soft)]"
            : "bg-[var(--color-surface)] text-[color:var(--color-text-primary)] hover:bg-[var(--color-accent-soft)] hover:text-[color:var(--color-accent)]"
        )}
      >
        {/* Handle 元素本身必须保留：React Flow 靠它测量端点位置来画连线，
            去掉会让边画不出来；但内部的加号图标在极低缩放下纯属浪费。 */}
        {!isMinimalDetail && (
        <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 5v14" />
          <path d="M5 12h14" />
        </svg>
        )}
      </Handle>
    </>
  )

  // 标题栏三段装饰与对齐规则已抽进共享 header（nodes/shared/nodeHeader.tsx）：
  // 容器节点挂的是同一份 DOM 与同一套交互，这里只提供数据与回调。
  // 元素与顺序恒定：链环+表情 → 标题 → 文档图标+徽章。
  const isVerticalTitle = titleLayout === 'vertical'
  // 【2026-12-10 标题文字对齐】模板 headerTextAlign 只对横向标题栏生效；
  // 竖向恒回落 center（resolveNodeTitleAlign 真源）。
  const titleAlign = resolveNodeTitleAlign(nodeStyle.headerTextAlign, titleLayout)

  const decorationProps = {
    nodeId: id,
    isVerticalTitle,
    linkedDocumentCount,
    emojis,
    hasDetail,
    childCount,
    badgeStyle,
    docIconStyle,
    docIconSvgStyle,
    canvasReadOnly,
    onEmojiClick: (index: number, position: { x: number; y: number }) => openPickerAt(index, position),
    onOpenLinkedDocuments: () => {
      const rightPanel = useRightPanelStore.getState()
      rightPanel.applyRightPanelAutoVisibility(true)
      rightPanel.setRightPanelTab('detail')
      useLinkedDocumentStore.getState().requestLinkedView(id, tabStore.getState().activeTabId ?? '')
    },
    onOpenDocument: openOwnDocument,
    onDrillDown: handleDrillDown,
  }

  if (budgetSkeleton) {
    return (
      <div
        ref={cardRootRef}
        onPointerDownCapture={selectNode}
        data-tm-card-anchor="true"
        data-tm-node-budget-skeleton="true"
        data-tm-node-title-visible={showNodeTitle ? 'true' : 'false'}
        data-tm-node-layout={titleLayout}
        className="relative w-full h-full overflow-visible box-border"
        style={cardStyle}
      >
        {/* 预算外的最低成本壳：无标题 / 描边 / 交互控件，只保留视觉壳底色与连线测量 Handle。 */}
        <div
          data-tm-glyph-layer="true"
          className="relative flex items-stretch justify-stretch overflow-visible w-full h-full box-border bg-[var(--color-surface)]"
          style={glyphLayerStyle}
        />
        {nodeHandleElements}
      </div>
    )
  }

  return (
    <div
      ref={cardRootRef}
      onPointerDownCapture={selectNode}
      data-tm-card-anchor="true"
      data-tm-node-title-visible={showNodeTitle ? 'true' : 'false'}
      data-tm-node-layout={titleLayout}
      className="relative w-full h-full overflow-visible box-border"
      style={cardStyle}
    >
      {/* 【P4】选中节点上方不再挂载浮动工具栏：节点外观统一由全局模板管理，
          模板切换 / 排版配置全部收归左栏「画布设置 → 节点样式模板 / 选中节点」。 */}

      {/* 多选时整组缩放手柄都不渲染：
          ① 多选本来就不支持单个节点 resize，手柄纯属干扰；
          ② NodeResizer 只保留四角 resize 手柄（有意收窄，不渲染四边控制条），
             框选时每多选中一个节点就要挂载一整组，选中几十上百个节点时这笔
             DOM / reconciliation 开销相当可观。
          显隐只跟随选中 / 连线态：hover 不挂载任何控件，节点悬停时保持静止。 */}
      {!isLowDetail && !isMultiSelected && !canvasReadOnly && (
      <NodeResizer
        isVisible={showSelectionControls && !canvasReadOnly}
        // 唯一的尺寸下限是几何下限「1 格 × 1 格」，不设上限；
        // 松手后由 applyCanvasGridSnap 把宽高吸附到整数格。
        minWidth={grid.width}
        minHeight={grid.height}
        handleClassName="w-2 h-2 bg-[var(--color-surface)] border-[1.5px] border-[var(--color-accent)] rounded-sm shadow-sm z-30"
        onResizeStart={(_, params) => startResizePreview(params)}
        onResize={(_, params) => updateResizePreview(params)}
        onResizeEnd={(_, params) => hideResizePreviewSoon(params)}
      />
      )}

      {showResizeLabel && !isLowDetail && (
        <div
          data-tm-resize-label=""
          data-tm-resize-columns={resizeCells.columns}
          data-tm-resize-rows={resizeCells.rows}
          className="absolute -bottom-6 left-1/2 -translate-x-1/2 bg-[var(--color-surface)] border border-[var(--color-border)] rounded px-2 py-0.5 text-xs text-[color:var(--color-text-muted)] shadow-sm pointer-events-none whitespace-nowrap z-50"
        >
          {resizeLabel}
        </div>
      )}

      {nodeHandleElements}

      {/* 视觉壳与锚点壳严格 1:1，不做任何 transform；它只提供不透明底色与内容，
          描边在它最后一个子节点上（见 strokeLayerStyle），中心线因此恒落在盒边界
          （=格线）上，缩放镜头也不会离开格线。
          锚点壳承载 Handle / NodeResizer / 拖拽命中 / measured 尺寸 / 落盘宽高。 */}
      <div
        data-tm-glyph-layer="true"
        className={cn(
          "relative flex items-stretch justify-stretch overflow-visible bg-[var(--color-surface)] w-full h-full box-border",
          // 常驻 shadow-sm 与 active 外扩环会向左右溢出中心线，在相邻接缝叠加压暗，
          // 已整体下线。选中 / 连线目标态也只换 --tm-card-border 的颜色、不再叠
          // 任何外扩环：描边是这一层唯一的 box-shadow，多一层就会破坏重合契约。
          !isLowDetail && "transition-opacity duration-75",
          (visuallySelected || isConnectTarget) && "z-10",
          dragging && "opacity-90"
        )}
        style={glyphLayerStyle}
      >
      <div className="flex flex-1 flex-col items-stretch justify-start overflow-hidden pointer-events-none min-w-0 min-h-0" style={{ borderRadius }}>
        {/* Header 层：普通节点常驻；文档节点默认隐藏，只保留文档内容 */}
        {showNodeTitle && (
          <NodeHeader
            nodeId={id}
            label={data.label}
            titleLayout={titleLayout}
            titleAlign={titleAlign}
            headerStyle={headerStyle}
            titleFieldStyle={titleFieldStyle}
            horizontalPadding={horizontalPadding}
            height={titleHeaderHeight}
            fillHeight={!hasNodeBody}
            editing={titleEditing}
            inputRef={titleInputRef}
            onDraftChange={(value) => { titleDraftRef.current = value }}
            onStartEdit={contentInteractionsEnabled ? startTitleEdit : undefined}
            editTitleHint={contentInteractionsEnabled ? '双击编辑标题' : undefined}
            onConfirmEdit={(options) => { void confirmTitleEdit(options) }}
            onCancelEdit={(options) => { cancelTitleEdit(options) }}
            leading={isLowDetail ? undefined : <NodeHeaderLeading {...decorationProps} />}
            trailing={isLowDetail ? undefined : <NodeHeaderTrailing {...decorationProps} />}
          />
        )}
        {hasNodeBody && primaryDocumentId && !isMinimalDetail && (
          isLowDetail ? (
            // L1 低细节：正文只留静态占位，不挂 NodeBodySection（3 个订阅 + 2 个 effect）。
            // L2 远景整块不挂载（上面的 !isMinimalDetail 已剪掉）。
            <div
              data-tm-node-body={id}
              data-tm-node-body-document-id={primaryDocumentId}
              data-tm-node-body-static="true"
              className={cn(
                "relative min-h-0 flex-1 bg-[color:color-mix(in_srgb,var(--color-surface)_86%,var(--color-text-muted))]",
                showNodeTitle && "border-t border-[var(--color-border-light)]"
              )}
            />
          ) : (
            <NodeBodySection
              cardPath={cardPath}
              documentId={primaryDocumentId}
              nodeId={id}
              showNodeTitle={showNodeTitle}
            />
          )
        )}
      </div>
        {/* 描边层必须是视觉壳的最后一个子节点：它要盖在标题栏 / 正文之上，
            否则内容层会吃掉 inset 那一半，只剩外扩 0.5px，接缝处就偏 1px。
            pointer-events-none 保证不拦拖拽 / resize / 手柄命中。 */}
        <div
          data-tm-node-stroke="true"
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
          style={strokeLayerStyle}
        />
      </div>

      {pickerElement}
    </div>
  )
}

export default memo(KnowledgeCard)
