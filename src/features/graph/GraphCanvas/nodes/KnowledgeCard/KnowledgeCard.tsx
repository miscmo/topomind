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

// 【交互契约】hover 不产生任何视觉反馈：节点在鼠标悬停时保持完全静止，
// 只有点击选中（xyflow 的 selected + elevateNodesOnSelect 抬层）才出现
// 高亮描边 / 快捷工具条 / 四角 resize 控件。旧版 hover 瞬间的 z-index 抬层、
// 描边换色、控件挂载会让卡片看起来「动一下」，已整体下线。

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
    horizontalPadding,
  } = state.decorations

  // 昂贵交互部件恒为完整档（2），只在「缩放进行中 + 大房间」临时降到 0，
  // 避免视口边界反复进出造成的成批 mount/unmount（缩放时每帧挂载十几个 DOM 元素）。
  // 远景按镜头卸载 resizer / 工具栏 / 手柄的分档已随该模式一起下线：
  // 节点边框与四角控制点在任何比例下都完整可用。
  const zoomDetailLevel = 2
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
    titleLayout,
  } = state

  // 缩放期间强制降到最低档：缩放会让大批节点在视口边界反复进出
  // （实测 2~3 秒可达 1600+ 次 mount/unmount），按最低档渲染能把每次挂载的成本
  // 从 ~12 个 DOM 元素压到 ~2 个。只在"开始/结束缩放"各翻转一次，不是每帧变化；
  // 且只有大房间才降级，小房间不牺牲缩放时的可读性。
  const detailLevel = zoomDegradedDuringZoom ? 0 : zoomDetailLevel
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
    updateHeaderBackgroundColor,
    updateHeaderColor,
    resetHeaderColor,
    updateHeaderFontSize,
    toggleBold,
    toggleItalic,
    toggleFormatPainter,
    toggleNodeTitle,
    toggleTitleLayout,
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

  const { titleInputRef, titleDraftRef } = refs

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
  } = useMemo(() => getKnowledgeCardStyles(nodeStyle, nodeBadgeSize), [nodeStyle, nodeBadgeSize])

  // 边框色优先级：节点显式自定义 > 域色(domainColor) > 默认样式。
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
    visuallySelected,
  ])

  // 「视觉壳」与锚点壳严格 1:1：不做任何 transform。
  // 远景字形补偿 scale(--tm-glyph-comp) 曾让这一层按节点自身宽度放大，
  // 描边中心线随之离开格线 → 同一格列的边界互相错开，已整体下线。
  // 视觉壳只负责不透明底色与内容，描边交给它最后一个子节点（strokeLayerStyle）。
  const glyphLayerStyle = useMemo<CSSProperties>(() => ({ borderRadius: 0 }), [])

  // 描边层：视觉壳的**最后一个子节点**，绝对定位铺满，盖在所有内容之上。
  // 【为什么不能挂在视觉壳自己身上】box-shadow 的 inset 那一半画在「背景之上、
  // 内容之下」，而视觉壳里的内容层（标题栏默认 #f8fafc 不透明、无正文时还 h-full
  // 铺满整张卡；正文预览 / 容器预览同理）会整块盖掉它 —— 结果只剩外扩的 0.5px
  // 可见；接缝处这半边又被邻居的不透明底色盖掉，于是「右边有邻居」的竖边比
  // 「右边留空」的整整偏 1px（真机实测：自由边落在边界右侧 1px、接缝边落在左侧
  // 1px，zoom 100/125/172% 全都如此）。描边必须画在内容之上，内外两半才都在。
  const strokeLayerStyle = useMemo<CSSProperties>(() => ({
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

  // 标题栏三段装饰在两种主轴下共用同一份 JSX：横版仍钉在右侧绝对槽位（逐像素不变），
  // 竖版把它放回正常流内排在标题之后。元素与顺序恒定：链环+表情 → 标题 → 文档图标+徽章。
  // 只由 nodeStyle.titleLayout 决定，不按宽高比 / 可用宽度做任何自动判定。
  const isVerticalTitle = titleLayout === 'vertical'
  // 三段内容内部的主轴与标题栏主轴一致：竖版里多个表情 / 多个徽章也沿竖直方向排。
  const segmentAxis = isVerticalTitle ? 'flex-col' : 'flex-row'

  const leadingDecorations = (
    <>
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
        <div
          data-tm-node-title-emojis=""
          className={cn(
            "tm-card-detail flex items-center shrink-0 gap-[2px]",
            // 竖版：多个表情沿主轴竖排，而不是挤成一行。
            isVerticalTitle ? "flex-col pb-[2px]" : "flex-row pr-[2px]"
          )}
          onDoubleClick={e => e.stopPropagation()}
        >
          {emojis.map((emoji, index) => (
            <div
              key={`${index}-${emoji}`}
              className="inline-flex items-center justify-center cursor-pointer rounded-md px-[2px] transition-colors leading-none hover:bg-[var(--color-hover-subtle)]"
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
    </>
  )

  const trailingDecorations = (
    <>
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
    </>
  )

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
      {showQuickToolbar && !dragging && !isLowDetail && (
        <QuickNodeToolbar
          hasNodeBody={hasNodeBody}
          showNodeTitle={showNodeTitle}
          titleLayout={titleLayout}
          onToggleNodeTitle={() => { void toggleNodeTitle() }}
          onToggleTitleLayout={() => { void toggleTitleLayout() }}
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
             选中几十上百个节点时这笔 DOM / reconciliation 开销相当可观。
          显隐只跟随选中 / 连线态：hover 不挂载任何控件，节点悬停时保持静止。 */}
      {!isLowDetail && !isMultiSelected && !canvasReadOnly && (
      <NodeResizer
        isVisible={showSelectionControls && !canvasReadOnly}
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
        // 三个开关一起下发：isConnectable 决定 connectable / connectionindicator class，
        // isConnectableStart 决定 onPointerDown 是否启动拉线，isConnectableEnd 决定
        // 能否作为终点。只传 isConnectable 会漏掉后两者；指望 ReactFlow 的
        // nodesConnectable 更不行 —— 自定义节点里显式渲染的 Handle 收不到它。
        isConnectable={handleConnectable}
        isConnectableStart={handleConnectable}
        isConnectableEnd={handleConnectable}
        className={cn(
          "w-5 h-5 border-[1.5px] border-accent rounded-full shadow-[0_2px_4px_var(--color-accent-soft)] !-right-[18px] z-30 flex items-center justify-center transition-all duration-75",
          // crosshair 只在手柄真正可见 / 可连接时挂，隐藏时不再留下十字光标。
          showConnectHandle ? "opacity-100 cursor-crosshair" : "opacity-0 pointer-events-none",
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
        <div
          data-tm-node-title={id}
          data-tm-node-title-layout={titleLayout}
          className={cn(
            isVerticalTitle
              ? "relative flex w-full shrink-0 min-h-0 flex-col items-stretch justify-start"
              : "relative flex w-full items-center justify-center shrink-0 min-h-0",
            !hasNodeBody && "h-full"
          )}
          style={titleHeaderHeight === undefined ? headerStyle : { ...headerStyle, height: titleHeaderHeight }}
        >
          {/* 统一布局：三段共用一条主轴，两侧装饰段是「可伸缩的留白」。
              · 宽松（文字短、装饰少）：两段各 flex:1 1 0 等分余量，段内装饰用
                justify-end / justify-start 主动朝标题靠拢，整组紧凑地居中，
                标题段因此精确落在节点中心（上下 / 左右都居中）。
              · 紧张（文字多、装饰多）：装饰段先被压回内容尺寸、自然贴到两端，
                标题段是唯一可收缩项，吃掉剩余空间；装饰 shrink 到内容下限，
                永远完整可见，不会被裁掉，也不会和折行文字叠在一起。
              纯 flex，不做任何 JS 测量 / 尺寸自适应；横竖共用同一套规则。 */}
          <div
            data-tm-node-title-group=""
            className={cn(
              "flex w-full rounded-md transition-colors duration-75 min-w-0 pointer-events-auto select-none break-words whitespace-pre-wrap",
              isVerticalTitle ? "min-h-0 flex-1 flex-col" : "h-full",
              titleEditing && "bg-[color-mix(in_srgb,var(--color-surface)_20%,transparent)] shadow-[inset_0_0_0_1px_var(--color-border-light)] focus-within:bg-[color-mix(in_srgb,var(--color-surface)_40%,transparent)] focus-within:shadow-[inset_0_0_0_1px_var(--color-border),0_0_0_2px_var(--color-accent-soft)]"
            )}
            style={{
              ...titleFieldStyle,
              flexDirection: isVerticalTitle ? 'column' : 'row',
              // 居中由两侧等分的装饰段承担，不能用 center：溢出时会首尾一起裁掉。
              justifyContent: 'flex-start',
              // 零段间 gap：三段之间每多 1px gap 就直接从标题可用宽度里扣。
              // 装饰与文字的呼吸位由装饰元素自身既有的 2px 内边距承担。
              gap: 0,
              // 唯一内边距，2px 仅防文字贴到描边；其余宽度全部给内容。
              paddingLeft: `${horizontalPadding}px`,
              paddingRight: `${horizontalPadding}px`,
            }}
            onDoubleClick={contentInteractionsEnabled ? startTitleEdit : undefined}
            title={contentInteractionsEnabled ? '双击编辑标题' : undefined}
          >
            {/* 即使没有装饰也恒渲染，两段等分才成立，标题才始终精确居中。 */}
            <div
              data-tm-node-title-leading=""
              className={cn("flex items-center justify-end gap-[3px]", segmentAxis)}
              style={{ flex: '1 1 0' }}
            >
              {leadingDecorations}
            </div>

            {titleEditing ? (
              <input
                ref={titleInputRef}
                className="w-full px-[3px] py-[1px] border-none rounded-none bg-transparent text-inherit font-inherit leading-inherit outline-none box-border pointer-events-auto shadow-none caret-current transition-colors duration-75 nodrag nowheel text-center"
                style={{ flex: '0 1 auto', minHeight: 0 }}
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
              // 标题不设行数上限：文字按卡片实际高度自然折行，节点越高显示越多；
              // 节点尺寸仍不随标题变化，超出可视区域的部分由卡片盒裁切，tooltip 可看全文。
              // 竖版里 w-full 占满交叉轴，文字仍水平书写、宽度不够自动折成竖列。
              <span
                data-tm-node-title-label=""
                className={cn(
                  "min-w-0 break-words whitespace-pre-wrap text-center leading-[inherit] tracking-[-0.005em]",
                  isVerticalTitle && "w-full"
                )}
                style={{ flex: '0 1 auto', minHeight: 0 }}
                title={data.label}
              >{data.label}</span>
            )}

            <div
              data-tm-node-title-trailing=""
              className={cn("tm-card-detail flex items-center justify-start gap-[2px]", segmentAxis)}
              style={{ flex: '1 1 0' }}
            >
              {trailingDecorations}
            </div>
          </div>
        </div>
        )}
        {hasNodeBody && primaryDocumentId && (
          <NodeBodySection
            cardPath={cardPath}
            documentId={primaryDocumentId}
            nodeId={id}
            showNodeTitle={showNodeTitle}
          />
        )}
      </div>
        <LodCollapseBadge nodeId={id} />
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
