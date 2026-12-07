/**
 * TopoMind 知识卡片节点
 * React Flow 自定义节点
 *
 * @file components/GraphCanvas/nodes/KnowledgeCard/KnowledgeCard.tsx
 */
import { memo, useMemo, useState, useEffect, useRef, useCallback, useSyncExternalStore, type CSSProperties } from 'react'
import { Handle, NodeResizer, Position, type NodeProps } from '@xyflow/react'
import type { KnowledgeNode } from '../../../../../types'
import { cn } from '@/lib/utils'
import { EmojiGlyph } from '@/shared/ui/emoji/EmojiGlyph'
import { EmojiPickerPanel } from '@/shared/ui/emoji/EmojiPickerPanel'
import { useKnowledgeCardModel } from './model/useKnowledgeCardModel'
import { getTitleClampStyle } from './model/cardSizeLimits'
import { buildCenteredNodeStroke, getKnowledgeCardStyles } from './utils/styles'
import QuickNodeToolbar from './QuickNodeToolbar'
import { useGraphContext } from '../../../../../contexts/GraphContext'
import { Link2 } from 'lucide-react'
import { NodeDocumentPreview } from './NodeDocumentPreview'
import { refreshNodeBodyPreview, useNodeBodyPreview } from './model/nodeBodyPreviewStore'
import { NODE_BODY_MIN_HEIGHT, NODE_TITLE_HEADER_HEIGHT } from './model/cardSizeLimits'
import { useLinkedDocumentStore } from '../../../linkedDocumentStore'
import { tabStore } from '../../../../../stores/tabs/tabStore'
import { useRightPanelStore } from '../../../../../stores/rightPanelStore'
import { useDetailPanelStore } from '../../../../../features/right-panel/model/detailPanelStore'
import { useActiveCanvasReadOnly } from '../../../../../stores/canvasReadOnlyStore'
import { useGraphUiStore } from '../../../../../stores/graphUiStore'
import {
  getCollapsedCount,
  subscribeCollapsedCount,
} from '../../model/lodCollapseStore'

type KnowledgeCardProps = NodeProps<KnowledgeNode>

type AddEmojiEvent = CustomEvent<{ nodeId: string; position?: { x: number; y: number } }>
type AddEmojiListener = (event: AddEmojiEvent) => void

// 标题截断样式是纯常量，提到模块级，避免每个节点每次渲染都新建样式对象。
const TITLE_CLAMP_STYLE = getTitleClampStyle()

// hover 临时反馈层（高亮描边 + 四角 resize 方块）需要脱离同层 DOM 顺序；
// 与 xyflow elevateNodesOnSelect 的选中态层级保持一致。
const HOVER_FEEDBACK_Z_INDEX = '1000'

const addEmojiListeners = new Map<string, AddEmojiListener>()

function dispatchAddEmojiEvent(event: Event) {
  const customEvent = event as AddEmojiEvent
  const nodeId = customEvent.detail?.nodeId
  if (!nodeId) return
  addEmojiListeners.get(nodeId)?.(customEvent)
}

function subscribeToAddEmoji(nodeId: string, listener: AddEmojiListener) {
  addEmojiListeners.set(nodeId, listener)
  if (addEmojiListeners.size === 1 && typeof document !== 'undefined') {
    document.addEventListener('topomind:add-emoji', dispatchAddEmojiEvent)
  }

  return () => {
    if (addEmojiListeners.get(nodeId) !== listener) return
    addEmojiListeners.delete(nodeId)
    if (addEmojiListeners.size === 0 && typeof document !== 'undefined') {
      document.removeEventListener('topomind:add-emoji', dispatchAddEmojiEvent)
    }
  }
}

/**
 * 【P1.75】折叠子树徽标：缩小镜头时主干仍留在画面上，这里告诉用户「底下收了多少」。
 * 计数由 useSemanticLod 广播到运行时 store，按 nodeId 精确订阅 —— 计数不变的
 * 卡片不会因缩放重渲染，也不需要在 nodes[].data 上加字段（7 处白名单 / 落盘全不碰）。
 * 挂在视觉壳内部。远景字形补偿已下线，徽标与节点一起等比缩放。
 */
function LodCollapseBadge({ nodeId }: { nodeId: string }) {
  const subscribe = useCallback(
    (listener: () => void) => subscribeCollapsedCount(nodeId, listener),
    [nodeId],
  )
  const getSnapshot = useCallback(() => getCollapsedCount(nodeId), [nodeId])
  const count = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  if (count <= 0) return null
  return (
    <div
      data-tm-lod-collapse-badge={nodeId}
      data-tm-lod-collapse-count={count}
      className="tm-lod-collapse-badge absolute -bottom-[7px] -left-[7px] z-[60] flex h-[15px] min-w-[15px] items-center justify-center rounded-full border border-[var(--color-border-light)] bg-[var(--color-surface)] px-[3px] text-[9px] font-semibold leading-none tabular-nums text-[var(--color-accent)] shadow-sm pointer-events-none select-none"
      title={`已收起 ${count} 个下级节点（缩小画布时自动折叠）`}
    >
      +{count}
    </div>
  )
}

function KnowledgeCard({ id, data, selected, dragging, width, height }: KnowledgeCardProps) {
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
    trailingWidth,
    horizontalPadding,
  } = state.decorations

  // 昂贵交互部件恒为完整档（2），只在「缩放进行中 + 大房间」临时降到 0，
  // 避免视口边界反复进出造成的成批 mount/unmount（缩放时每帧挂载十几个 DOM 元素）。
  // 远景按镜头卸载 resizer / 工具栏 / 手柄的分档已随该模式一起下线：
  // 节点边框与四角控制点在任何比例下都完整可用。
  const zoomDetailLevel = 2
  const {
    titleEditing,
    showHoverControls,
    showResizeLabel,
    resizeLabel,
    resizeCells,
    visuallySelected,
    visuallyHovered,
    isConnectTarget,
    isConnectSource,
    contentInteractionsEnabled,
    isMultiSelected,
    zoomDegradedDuringZoom,
    nodeStyle,
    nodeWidth,
    nodeHeight,
    grid,
    nodeBadgeSize,
    showQuickToolbar,
    isFormatPainterActive,
    cardPath,
    hasNodeBody,
    showNodeTitle,
  } = state

  // 缩放期间强制降到最低档：缩放会让大批节点在视口边界反复进出
  // （实测 2~3 秒可达 1600+ 次 mount/unmount），按最低档渲染能把每次挂载的成本
  // 从 ~12 个 DOM 元素压到 ~2 个。只在"开始/结束缩放"各翻转一次，不是每帧变化；
  // 且只有大房间才降级，小房间不牺牲缩放时的可读性。
  const detailLevel = zoomDegradedDuringZoom ? 0 : zoomDetailLevel
  const isMinimalDetail = detailLevel === 0
  const isLowDetail = detailLevel < 2

  const {
    setIsHovered,
    startResizePreview,
    updateResizePreview,
    hideResizePreviewSoon,
    handleDrillDown,
    confirmTitleEdit,
    cancelTitleEdit,
    startTitleEdit,
    updateHeaderBackgroundColor,
    updateHeaderColor,
    resetHeaderColor,
    updateHeaderFontSize,
    toggleBold,
    toggleItalic,
    toggleFormatPainter,
    toggleNodeTitle,
    selectNode
  } = actions

  const { updateNodeEmojis, selectNode: selectGraphNode } = useGraphContext()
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
  const [editingEmojiIndex, setEditingEmojiIndex] = useState<number | null>(null)
  const [emojiPickerPosition, setEmojiPickerPosition] = useState<{ x: number, y: number } | null>(null)
  const cardRootRef = useRef<HTMLDivElement>(null)

  // 【hover 临时反馈层】高亮描边与 NodeResizer 的四角方块都有一半跨在节点盒外。
  // 同 z-index 的定位兄弟元素按 DOM 顺序绘制，右/下邻居后画的不透明背景会把
  // 这半条线吞掉（表现为高亮框只剩 L 形残角）。选中态由 xyflow 的
  // elevateNodesOnSelect 抬到 1000 才没暴露，hover 态没有这层保护。
  // 这里只在 hover 期间把 xyflow 的 wrapper 临时抬层，离开/卸载时精确还原原值；
  // 节点本体仍是同层平铺，不引入第二套层叠关系。
  const hoverWrapperRef = useRef<HTMLElement | null>(null)
  const hoverZIndexRef = useRef<string | null>(null)
  const setHoverElevated = useCallback((elevated: boolean) => {
    if (elevated) {
      const wrapper = cardRootRef.current?.closest<HTMLElement>('.react-flow__node')
      if (!wrapper) return
      hoverWrapperRef.current = wrapper
      hoverZIndexRef.current = wrapper.style.zIndex
      wrapper.style.zIndex = HOVER_FEEDBACK_Z_INDEX
    } else if (hoverZIndexRef.current !== null) {
      hoverWrapperRef.current?.style.setProperty('z-index', hoverZIndexRef.current)
      hoverZIndexRef.current = null
      hoverWrapperRef.current = null
    }
  }, [])
  useEffect(() => () => {
    if (hoverZIndexRef.current !== null && hoverWrapperRef.current) {
      hoverWrapperRef.current.style.setProperty('z-index', hoverZIndexRef.current)
      hoverZIndexRef.current = null
      hoverWrapperRef.current = null
    }
  }, [])

  const { titleInputRef, titleDraftRef } = refs

  // ===== 节点正文：只读预览 =====
  // 只读是硬边界：这里不创建编辑器实例、不写盘、不注册任何模块级单例 handler。
  // 文档节点默认只显示正文；首次创建与再次编辑都走节点右键菜单，交给右栏唯一主编辑器。
  const primaryDocumentId = typeof data.primaryDocumentId === 'string' && data.primaryDocumentId
    ? data.primaryDocumentId
    : null
  const nodeBodyPreview = useNodeBodyPreview(cardPath, primaryDocumentId)
  const handleRetryNodeBody = useCallback(() => {
    if (primaryDocumentId) refreshNodeBodyPreview(primaryDocumentId)
  }, [primaryDocumentId])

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
  } = useMemo(() => getKnowledgeCardStyles(nodeStyle, nodeBadgeSize), [nodeStyle, nodeBadgeSize])

  // 边框色优先级：节点显式自定义 > 域色(domainColor) > 默认样式。
  // 颜色统一走 --tm-card-border 这一个变量：描边层（outline）只读它，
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
          : visuallyHovered
            ? 'var(--color-border-strong)'
            : (data.nodeStyle?.borderColor ?? data.domainColor ?? nodeStyle.borderColor),
      width: nodeWidth,
      height: nodeHeight,
    }
    return style
  }, [
    data.domainColor,
    data.nodeStyle,
    dragging,
    isConnectTarget,
    nodeHeight,
    nodeStyle,
    nodeWidth,
    visuallyHovered,
    visuallySelected,
  ])

  // 「视觉壳」与锚点壳严格 1:1：不做任何 transform。
  // 远景字形补偿 scale(--tm-glyph-comp) 曾让这一层按节点自身宽度放大，
  // 描边中心线随之离开格线 → 同一格列的边界互相错开，已整体下线。
  // 描边走 buildCenteredNodeStroke：outline 的中心线落在盒边界（=格线）上；
  // 圆角恒 0 保证四角也贴着直线格线。契约详见 utils/styles.ts。
  const glyphLayerStyle = useMemo<CSSProperties>(() => ({
    ...buildCenteredNodeStroke(isConnectTarget ? 2 : (nodeStyle.borderWidth ?? 1)),
    borderRadius: 0,
  }), [isConnectTarget, nodeStyle.borderWidth])

  useEffect(() => {
    let emojiTimer: ReturnType<typeof setTimeout> | null = null
    const handleAddEmojiEvent: AddEmojiListener = (_e) => {
      if (canvasReadOnly) return
      emojiTimer = setTimeout(() => {
        const cardRect = cardRootRef.current?.getBoundingClientRect()
        if (!cardRect) return
        // 只记录触发点，面板位置交给 floating-ui 做翻转与视口钳制
        setEmojiPickerPosition({ x: cardRect.right, y: cardRect.top })
        setEditingEmojiIndex(null) // null means append new emoji
      }, 10)
    }
    const unsubscribe = subscribeToAddEmoji(id, handleAddEmojiEvent)
    return () => {
      unsubscribe()
      if (emojiTimer) clearTimeout(emojiTimer)
    }
  }, [id, canvasReadOnly])

  const hasChildBadge = childCount > 0
  // 多选时拉线手柄无意义（选区里的节点不该被单独拖出一条线）：整组收起。
  // 开关关闭 / 画布只读同理；Handle 元素本身仍保留，React Flow 要用它测量连线端点。
  const showConnectHandle = connectHandlesEnabled && !isMultiSelected
    && !canvasReadOnly && showHoverControls

  return (
    <div
      ref={cardRootRef}
      onPointerEnter={() => { setIsHovered(true); setHoverElevated(true) }}
      onPointerDownCapture={selectNode}
      onPointerLeave={() => { setIsHovered(false); setHoverElevated(false) }}
      data-tm-card-anchor="true"
      data-tm-node-title-visible={showNodeTitle ? 'true' : 'false'}
      className="relative w-full h-full overflow-visible box-border"
      style={cardStyle}
    >
      {showQuickToolbar && !dragging && !isLowDetail && (
        <QuickNodeToolbar
          hasNodeBody={hasNodeBody}
          showNodeTitle={showNodeTitle}
          onToggleNodeTitle={() => { void toggleNodeTitle() }}
          fontSize={nodeStyle.headerFontSize ?? 11}
          backgroundColor={nodeStyle.headerBackgroundColor ?? 'var(--color-bg-muted)'}
          fontColor={data.nodeStyle?.headerColor}
          bold={nodeStyle.headerFontWeight === 'bold'}
          italic={nodeStyle.headerFontStyle === 'italic'}
          isFormatPainterActive={isFormatPainterActive}
          onBackgroundColorChange={(value) => { void updateHeaderBackgroundColor(value) }}
          onFontColorChange={(value) => { void updateHeaderColor(value) }}
          onFontColorReset={() => { void resetHeaderColor() }}
          onFontSizeChange={(value) => { void updateHeaderFontSize(value) }}
          onToggleBold={() => { void toggleBold() }}
          onToggleItalic={() => { void toggleItalic() }}
          onToggleFormatPainter={() => { void toggleFormatPainter() }}
        />
      )}

      {/* 多选时整组缩放手柄都不渲染：
          ① 多选本来就不支持单个节点 resize，手柄纯属干扰；
          ② NodeResizer 是 8 个句柄 + 4 条线，框选时每多选中一个节点就要挂载一整组，
             选中几十上百个节点时这笔 DOM / reconciliation 开销相当可观。 */}
      {!isLowDetail && !isMultiSelected && !canvasReadOnly && (
      <NodeResizer
        isVisible={showHoverControls && !canvasReadOnly}
        // 唯一的尺寸下限是几何下限「1 格 × 1 格」，不设上限；
        // 松手后由 applyCanvasGridSnap 把宽高吸附到整数格。
        minWidth={grid.width}
        minHeight={grid.height}
        handleClassName="w-2 h-2 bg-[var(--color-surface)] border-[1.5px] border-[var(--color-accent)] rounded-sm shadow-sm z-30"
        lineClassName="border-transparent z-20"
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
          className="absolute -bottom-6 left-1/2 -translate-x-1/2 bg-[var(--color-surface)] border border-[var(--color-border)] rounded px-2 py-0.5 text-xs text-[var(--color-text-muted)] shadow-sm pointer-events-none whitespace-nowrap z-50"
        >
          {resizeLabel}
        </div>
      )}

      <Handle type="target" position={Position.Left} className="w-0 h-0 border-none opacity-0" isConnectable={false} />
      <Handle 
        type="source" 
        position={Position.Right}
        // 传 undefined 时继承 ReactFlow 的 nodesConnectable（只读 / 开关关闭会整体禁连）；
        // 多选则显式禁掉这个手柄，避免选中集合里还能拉出单条线。
        isConnectable={isMultiSelected ? false : undefined}
        className={cn(
          "w-5 h-5 border-[1.5px] border-accent rounded-full shadow-[0_2px_4px_var(--color-accent-soft)] !-right-[18px] z-30 flex items-center justify-center transition-all duration-75 cursor-crosshair",
          showConnectHandle ? "opacity-100" : "opacity-0 pointer-events-none",
          isConnectSource
            ? "bg-[var(--color-accent-soft)] text-[var(--color-accent)] ring-2 ring-[var(--color-accent-soft)]"
            : "bg-[var(--color-surface)] text-[var(--color-text-primary)] hover:bg-[var(--color-accent-soft)] hover:text-[var(--color-accent)]"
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

      {/* 视觉壳与锚点壳严格 1:1，不做任何 transform：节点边框（outline）的
          中心线因此恒落在盒边界（=格线）上，缩放镜头也不会离开格线。
          锚点壳承载 Handle / NodeResizer / 拖拽命中 / measured 尺寸 / 落盘宽高。 */}
      <div
        data-tm-glyph-layer="true"
        className={cn(
          "relative flex items-stretch justify-stretch overflow-visible bg-[var(--color-surface)] w-full h-full box-border",
          // 常驻 shadow-sm 与 active 外扩环会向左右溢出中心线，在相邻接缝叠加压暗，
          // 已整体下线；选中 / 连线目标这类临时态外扩环按配置保留。
          !isLowDetail && "transition-opacity duration-75",
          selected && "shadow-[0_0_0_1px_var(--color-accent)] z-10",
          isConnectTarget && "shadow-[0_0_0_1px_var(--color-success)] z-10",
          dragging && "opacity-90"
        )}
        style={glyphLayerStyle}
      >
      <div className="flex flex-1 flex-col items-stretch justify-start overflow-hidden pointer-events-none min-w-0 min-h-0" style={{ borderRadius }}>
        {/* Header 层：普通节点常驻；文档节点默认隐藏，只保留文档内容 */}
        {showNodeTitle && (
        <div
          data-tm-node-title={id}
          className={cn("relative flex w-full items-center justify-center shrink-0 min-h-0", !hasNodeBody && "h-full")}
          style={titleHeaderHeight === undefined ? headerStyle : { ...headerStyle, height: titleHeaderHeight }}
        >
          <div
            className={cn("flex w-full rounded-md transition-colors duration-75 items-center justify-center h-full", titleEditing && "bg-[color-mix(in_srgb,var(--color-surface)_20%,transparent)] shadow-[inset_0_0_0_1px_var(--color-border-light)] focus-within:bg-[color-mix(in_srgb,var(--color-surface)_40%,transparent)] focus-within:shadow-[inset_0_0_0_1px_var(--color-border),0_0_0_2px_var(--color-accent-soft)]")}
            style={{
              ...titleFieldStyle,
              paddingLeft: `${horizontalPadding}px`,
              paddingRight: `${Math.max(horizontalPadding, trailingWidth)}px`,
            }}
          >
            {titleEditing ? (
              <input
                ref={titleInputRef}
                className="w-full h-full px-[3px] py-[1px] border-none rounded-none bg-transparent text-inherit font-inherit leading-inherit outline-none box-border pointer-events-auto shadow-none caret-current transition-colors duration-75 nodrag nowheel text-center"
                defaultValue={titleDraftRef.current}
                onChange={(event) => { titleDraftRef.current = event.target.value }}
                onBlur={() => void confirmTitleEdit({ restoreFocus: false })}
                onPointerDown={(event) => event.stopPropagation()}
                onDoubleClick={(event) => event.stopPropagation()}
                onKeyDown={(event) => {
                  event.stopPropagation()
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void confirmTitleEdit({ restoreFocus: true })
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    cancelTitleEdit({ restoreFocus: true })
                  }
                }}
              />
            ) : (
              // 纯几何等比缩放：标题跟着镜头一起放大缩小，不再反向补偿。
              // 装饰常显（--tm-detail-alpha 恒 1），放大缩小都不卸载细节。
              <div
                className="w-full h-full break-words whitespace-pre-wrap pointer-events-auto select-none flex items-center justify-center gap-[3px] min-w-0"
                onDoubleClick={contentInteractionsEnabled ? startTitleEdit : undefined}
                title={contentInteractionsEnabled ? '双击编辑标题' : undefined}
              >
                {linkedDocumentCount > 0 && (
                  <button
                    type="button"
                    className="tm-card-detail nodrag nowheel flex items-center gap-[1px] shrink-0 px-[2px] rounded text-[var(--color-accent)] hover:bg-[var(--color-accent-soft)] leading-none cursor-pointer border-none bg-transparent"
                    style={{ fontSize: '0.92em' }}
                    title={`${linkedDocumentCount} 篇关联文档 · 点击在右栏查看`}
                    onPointerDown={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation()
                      e.preventDefault()
                      const rightPanel = useRightPanelStore.getState()
                      rightPanel.applyRightPanelAutoVisibility(true)
                      rightPanel.setRightPanelTab('detail')
                      useLinkedDocumentStore.getState().requestLinkedView(id, tabStore.getState().activeTabId ?? '')
                    }}
                  >
                    <Link2 style={{ width: '1em', height: '1em' }} />
                    {linkedDocumentCount > 1 && <span className="font-semibold" style={{ fontSize: '0.82em' }}>{linkedDocumentCount}</span>}
                  </button>
                )}
                {emojis.length > 0 && (
                  <div className="tm-card-detail flex items-center gap-[2px] shrink-0 pr-[2px]" onDoubleClick={e => e.stopPropagation()}>
                    {emojis.map((emoji, index) => (
                      <div 
                        key={`${index}-${emoji}`}
                        className="inline-flex items-center justify-center cursor-pointer rounded-md px-[2px] transition-colors leading-none hover:bg-black/[0.045] dark:hover:bg-white/[0.06]"
                        style={{ fontSize: '1.08em', lineHeight: 1, transform: 'translateY(0.02em)' }}
                        onClick={(e) => {
                          e.stopPropagation()
                          if (canvasReadOnly) return
                          const rect = e.currentTarget.getBoundingClientRect()
                          setEmojiPickerPosition({ x: rect.left, y: rect.bottom })
                          setEditingEmojiIndex(index)
                        }}
                      >
                        <EmojiGlyph char={emoji} size="1.08em" />
                      </div>
                    ))}
                  </div>
                )}
                {/* 最多 4 行 + 省略号，行数上限由 cardSizeLimits.MAX_TITLE_LINES
                    单点定义；节点尺寸不再随标题变化，被省略的内容可通过 title 查看。 */}
                <span
                  className="min-w-0 flex-1 text-center leading-[inherit] tracking-[-0.005em]"
                  style={TITLE_CLAMP_STYLE}
                  title={data.label}
                >{data.label}</span>
              </div>
            )}
          </div>

          {/* 右槽位：常驻但由 --tm-detail-alpha 连续淡出；远景 --tm-detail-hit=none，
              淡出的徽章不吃鼠标事件。占位宽度始终由 decorations.trailingWidth 保留，
              卡片宽度不会因缩放抖动，测量侧与渲染侧仍然同源。 */}
          <div className="tm-card-detail absolute right-[6px] top-1/2 z-50 flex -translate-y-1/2 items-center justify-end gap-[2px] shrink-0">
            {hasDetail && (
              <button
                type="button"
                className="tm-card-doc-icon flex items-center justify-center shrink-0 text-[var(--color-text-muted)] hover:text-[var(--color-accent)] hover:bg-[var(--color-accent-soft)] rounded leading-none cursor-pointer border-none bg-transparent nodrag nowheel"
                title="包含详情 · 点击在右栏查看本节点文档"
                data-tm-doc-icon={id}
                style={docIconStyle}
                onPointerDownCapture={(event) => {
                  if (event.button !== 0 || !event.isPrimary) return
                  event.stopPropagation()
                  openOwnDocument()
                }}
                onPointerDown={(event) => event.stopPropagation()}
                onMouseDown={(event) => event.stopPropagation()}
                onDoubleClick={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation()
                  event.preventDefault()
                  // 真实鼠标已由 pointerdown 处理；这里只接键盘 / 程序化 click。
                  if (event.detail === 0) openOwnDocument()
                }}
              >
                <svg viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round" style={docIconSvgStyle}>
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
                  <polyline points="14 2 14 8 20 8"></polyline>
                  <line x1="16" y1="13" x2="8" y2="13"></line>
                  <line x1="16" y1="17" x2="8" y2="17"></line>
                  <polyline points="10 9 9 9 8 9"></polyline>
                </svg>
              </button>
            )}
            {hasChildBadge && (
              <div
                className="flex items-center justify-center bg-[var(--color-accent)] text-[var(--color-text-inverse)] cursor-pointer transition-colors duration-75 hover:bg-[var(--color-accent-hover)] font-bold select-none nodrag nowheel"
                onPointerDownCapture={(e) => {
                  e.stopPropagation()
                }}
                onClick={(e) => {
                  e.stopPropagation()
                  e.preventDefault()
                  handleDrillDown(e)
                }}
                title={`点击进入包含 ${childCount} 个子节点的画布`}
                style={badgeStyle}
              >
                {childCount}
              </div>
            )}
          </div>
        </div>
        )}
        {hasNodeBody && primaryDocumentId && (
          <div
            data-tm-node-body={id}
            data-tm-node-body-document-id={primaryDocumentId}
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
                <NodeDocumentPreview entry={nodeBodyPreview} onRetry={handleRetryNodeBody} />
              </div>
            </div>
          </div>
        )}
      </div>
        <LodCollapseBadge nodeId={id} />
      </div>

      {emojiPickerPosition && !canvasReadOnly && typeof document !== 'undefined' && (
        <EmojiPickerPanel
          anchor={emojiPickerPosition}
          title={editingEmojiIndex !== null ? '更换表情' : '添加表情'}
          onClose={() => {
            setEmojiPickerPosition(null)
            setEditingEmojiIndex(null)
          }}
          onRemove={editingEmojiIndex !== null ? () => {
            const newEmojis = [...emojis]
            newEmojis.splice(editingEmojiIndex, 1)
            void updateNodeEmojis(id, newEmojis.length > 0 ? newEmojis : undefined)
            setEmojiPickerPosition(null)
            setEditingEmojiIndex(null)
          } : undefined}
          onSelect={(emoji) => {
            const newEmojis = [...emojis]
            if (editingEmojiIndex !== null) {
              newEmojis[editingEmojiIndex] = emoji
            } else {
              newEmojis.push(emoji)
            }
            void updateNodeEmojis(id, newEmojis)
            setEmojiPickerPosition(null)
            setEditingEmojiIndex(null)
          }}
        />
      )}
    </div>
  )
}

export default memo(KnowledgeCard)
