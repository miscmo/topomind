/**
 * 容器节点（v1.5）：关系树上的普通节点，**只读预览**，永远不挂载编辑器。
 *
 * 双击只把会话写进 activeContainerStore，由 ContainerFullscreenEditorHost 在
 * 画布层（#graph-panel）内开覆盖式编辑器；宿主落盘后 bump revision，本节点据此重读一次
 * 磁盘并重建 SVG 预览。编辑与画布缩放彻底解耦，也不再受 React Flow transform
 * 影响 Excalidraw 的指针坐标。
 *
 * v1.5：节点边框可拖拽调整尺寸。刻意拆成两层壳——
 *   - 锚点壳 overflow-visible：NodeResizer 的四角手柄画在边框外侧，
 *     若沿用单层 overflow-hidden，手柄会被直接裁掉（KnowledgeCard 同理用 overflow-visible）；
 *   - 视觉壳 overflow-hidden：只负责居中描边（中心线落在格线上、圆角恒 0）
 *     与 SVG 预览裁切。
 * 尺寸链路完全复用既有 NodeResizer → onNodesChange(dimensions) → applyNodeDimensionChanges
 * → buildMetaFromNodesEdges → _graph.json，不新增任何持久化字段。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import type { NodeProps } from '@xyflow/react'
import { Handle, NodeResizer, Position } from '../../native/nativeFlow'
import type { KnowledgeNode } from '../../../../../types'
import { useStorage } from '../../../../../core/storage'
import { tabStore } from '../../../../../stores/tabs/tabStore'
import { useActiveCanvasReadOnly } from '../../../../../stores/canvasReadOnlyStore'
import { useGraphStore, useGraphStoreApi } from '../../../../../stores/graphStore'
import { useGraphUiStore } from '../../../../../stores/graphUiStore'
import { useActiveRoomGrid } from '../../../../../hooks/useActiveRoomGrid'
import { snapCanvasGridDimensions } from '../../../../../domain/graph/canvasGrid'
import { buildCenteredNodeStroke, buildNodeBorderClipPath, getKnowledgeCardStyles } from '../KnowledgeCard/utils/styles'
import { useKnowledgeCardModel } from '../KnowledgeCard/model/useKnowledgeCardModel'
import { NODE_BODY_MIN_HEIGHT, NODE_TITLE_HEADER_HEIGHT } from '../KnowledgeCard/model/cardSizeLimits'
import {
  NodeHeader,
  NodeHeaderLeading,
  NodeHeaderTrailing,
  useNodeHeaderEmoji,
} from '../shared/nodeHeader'
import { resolveNodeTitleAlign } from '../../../../../domain/style/nodeTitleAlign'
import { useRightPanelStore } from '../../../../../stores/rightPanelStore'
import { useLinkedDocumentStore } from '../../../linkedDocumentStore'
import { resolveRoomChildRef } from '../../../../../domain/graph/path-utils'
import { useGraphContext } from '../../../../../contexts/GraphContext'
import { getContainerType } from '../../../../../domain/container/containerTypes'
import { getContainerRenderer } from '../../containers/containerRenderers'
import { getContainerTypeLabel } from '../../containers/containerTypeLabels'
import { subscribeNodeHover } from './nodeHoverTracker'
import { useActiveContainerStore } from '../../containers/activeContainerStore'
import { useHtmlCardSourcePanelStore } from '@/features/documents/public'
import { HTMLCARD_CONTAINER_TYPE } from '@/features/documents/public'

/**
 * 图片首次适配时的内容上限：只用于把超大原图压到可读范围，不是节点的尺寸约束。
 * 节点尺寸一律由格子决定（最小 1 格、不设上限），这里不参与 NodeResizer。
 */
const CONTAINER_FIT_MAX_WIDTH = 1600
const CONTAINER_FIT_MAX_HEIGHT = 1200
/** 外框控制层向外扩出的命中环宽度（px），与 `-inset-1.5`（0.375rem）保持一致。 */
const NODE_CONTROL_FRAME_INSET_PX = 6

function ContainerMessage({ text }: { text: string }) {
  return (
    <div className="flex h-full w-full items-center justify-center px-3 text-center text-[length:var(--font-size-sm)] leading-4 text-[color:var(--color-text-muted)]">
      {text}
    </div>
  )
}

type ContainerCardProps = NodeProps<KnowledgeNode> & { hiddenBorderSides?: string }

function ContainerCard({ id, data, selected, width, height, hiddenBorderSides }: ContainerCardProps) {
  const containerRef = data.container
  const containerDocumentId = containerRef?.documentId
  const renderer = containerRef ? getContainerRenderer(containerRef.type) : undefined
  const spec = containerRef ? getContainerType(containerRef.type) : undefined
  const storage = useStorage()
  const graph = useGraphContext()
  const storeApi = useGraphStoreApi()
  const session = useActiveContainerStore((state) => state.session)
  const revision = useActiveContainerStore((state) => state.revision)
  const activate = useActiveContainerStore((state) => state.activate)
  // 只读闸门只影响「布局写操作」（拖节点 / 拉连线 / resize），不碰容器内容编辑：
  // 全屏宿主独立读写，缩小画布或大房间 LOD 隐藏节点时仍可双击进编辑器。
  const canvasReadOnly = useActiveCanvasReadOnly()
  // 多选 + 连线手柄开关 + 只读：三者都让容器不再参与拉线。容器手柄本身不可见，
  // 但 React Flow 仍会用它建立连接，所以必须在 Handle 语义层彻底声明不可连接；
  // 只改可见性会被 xyflow 的 connectionindicator 规则留下幽灵命中区（同 KnowledgeCard）。
  const connectHandlesEnabled = useGraphUiStore((state) => state.nodeConnectHandlesEnabled !== false)
  const isMultiSelected = useGraphStore((state) => state.selectedNodeCount > 1)
  const handleConnectable = connectHandlesEnabled && !canvasReadOnly && !isMultiSelected
  const grid = useActiveRoomGrid()
  const containerFitLimits = useMemo(() => ({
    minWidth: grid.width,
    minHeight: grid.height,
    maxWidth: CONTAINER_FIT_MAX_WIDTH,
    maxHeight: CONTAINER_FIT_MAX_HEIGHT,
  }), [grid.width, grid.height])
  const [loaded, setLoaded] = useState<{ key: string; value: unknown } | null>(null)

  // 这些派生值必须早于下面的尺寸自适应 useMemo/effect：依赖数组在渲染期求值，
  // 放在后面会踩 const 的 TDZ。
  const cardPath = useMemo(() => resolveRoomChildRef(
    typeof data.parent === 'string' ? data.parent : '',
    typeof data.cardRef === 'string' ? data.cardRef : id,
  ), [data.parent, data.cardRef, id])
  const title = String(data.label || '未命名容器')
  // 远景模式的「低于 60% 只给静态占位」已随该模式一起下线：容器预览在任何
  // 比例都完整渲染，跟着镜头等比缩放，不再额外排队 / 卸载 SVG。
  const isEditingThis = session?.nodeId === id
  const docKey = `${cardPath}:${containerDocumentId ?? ''}`
  const content = loaded?.key === docKey ? loaded.value : undefined

  // 读盘失败按 docKey 归属：换文档后旧错误自动失效，无需在 effect 里同步 setState。
  const [loadErrorFor, setLoadErrorFor] = useState<string | null>(null)
  const loadError = loadErrorFor === docKey
  // 图片类预览解码后上报原始像素；只作为运行时输入，绝不写进载荷。
  const [intrinsic, setIntrinsic] = useState<{ width: number; height: number } | null>(null)
  const lastFittedKeyRef = useRef('')

  const handleIntrinsicSize = useCallback((width: number, height: number) => {
    setIntrinsic((prev) => (prev?.width === width && prev?.height === height ? prev : { width, height }))
  }, [])

  // 由领域 spec 算出「载荷建议的节点尺寸」。目前只有图片容器实现，其他容器
  // 返回 null，本节点完全不介入尺寸，保持既有行为。
  const preferred = useMemo(() => {
    if (!spec || content === undefined) return null
    try {
      const fitted = spec.getPreferredNodeSize?.(content, containerFitLimits, intrinsic
        ? { intrinsicWidth: intrinsic.width, intrinsicHeight: intrinsic.height }
        : undefined)
      if (!fitted) return null
      // 所有节点一律整格：图片按外接矩形吸附，比例锁定下允许极轻微留白。
      return { ...fitted, ...snapCanvasGridDimensions(fitted, grid) }
    } catch { return null }
  }, [spec, content, containerFitLimits, intrinsic, grid])

  useEffect(() => {
    if (!preferred || canvasReadOnly || isEditingThis) return
    const node = storeApi.getState().nodesMap.get(id)
    if (!node) return
    const currentWidth = node.width ?? node.measured?.width ?? 0
    const currentHeight = node.height ?? node.measured?.height ?? 0
    if (currentWidth <= 0 || currentHeight <= 0) return
    if (Math.abs(currentWidth - preferred.width) < 1 && Math.abs(currentHeight - preferred.height) < 1) {
      lastFittedKeyRef.current = preferred.key
      return
    }

    // 重开房间 / 切 tab 会重挂节点，lastFittedKeyRef 归零；但用户手动拖过的尺寸
    // 不能被重新拉回适配值。三条判据，缺一不可：
    //
    //  1) imageChanged —— 本实例内见过别的 key（key = src + 解码后原始像素）。
    //     换图必须重新适配，哪怕用户之前手动调过。
    //  2) userResized —— applyNodeDimensionChanges 在手动 resize 时把
    //     widthMode/heightMode 切成 'manual' 并落盘，是唯一跨重挂存活的信号。
    //  3) ratioPlausible —— 当前尺寸得「看起来是这张图适配出来的」。
    //     不能拿当前比例去比 preferred 的比例：preferred 自己已经被吸附到整格
    //     （480×320 → 480×312，比例 1.5 → 1.5385），两个都被吸附过的比例几乎
    //     永远差超过 0.01，守卫会恒不成立、用户尺寸每次重开都被打回。
    //     这里改成按格子量子给容差：宽高各允许差一格，preferred 的比例落在
    //     [(w-cellW)/(h+cellH), (w+cellW)/(h-cellH)] 区间内即视为同一张图。
    const imageChanged = lastFittedKeyRef.current !== '' && lastFittedKeyRef.current !== preferred.key
    const userResized = node.data.widthMode === 'manual' || node.data.heightMode === 'manual'
    const targetRatio = preferred.width / preferred.height
    const minRatio = (currentWidth - grid.width) / (currentHeight + grid.height)
    const maxRatio = (currentWidth + grid.width) / Math.max(1, currentHeight - grid.height)
    const ratioPlausible = targetRatio >= minRatio - 1e-6 && targetRatio <= maxRatio + 1e-6
    lastFittedKeyRef.current = preferred.key
    if (userResized && !imageChanged && ratioPlausible) return

    // 尺寸只有一份：buildMetaFromNodesEdges 落盘用的就是 node.width/height。
    storeApi.getState().updateNode(id, (current) => ({
      ...current,
      width: preferred.width,
      height: preferred.height,
      measured: { ...(current.measured ?? {}), width: preferred.width, height: preferred.height },
    }))
    // effect 内不 await：节点预览不该阻塞渲染，落盘失败也不回滚界面尺寸。
    void graph.flushCurrentRoomSave()
  }, [preferred, canvasReadOnly, isEditingThis, id, storeApi, graph, grid.width, grid.height])

  const ownsDataRead = spec?.ownsDataRead === true
  useEffect(() => {
    // 全屏编辑期间本节点只显示上一次的静态预览（且被覆盖层遮住），不读盘；
    // 退出后由 isEditingThis / revision 变化触发一次重读，拿到宿主刚落盘的内容。
    if (isEditingThis) return
    // 预览自己读盘的类型（sketch）：本节点再读一次纯属浪费，而且会跟着全局
    // revision 一起重新 normalize —— 那正是 ownsDataRead 要消除的扇出。
    if (ownsDataRead) return
    let cancelled = false
    if (!containerDocumentId || !spec) return
    void storage.readTopoDocument(cardPath, containerDocumentId).then((raw) => {
      if (cancelled) return
      try {
        setLoaded({ key: docKey, value: spec.normalize(raw, title) })
        setLoadErrorFor((prev) => (prev === docKey ? null : prev))
      } catch {
        setLoadErrorFor(docKey)
      }
    }).catch(() => { if (!cancelled) setLoadErrorFor(docKey) })
    return () => { cancelled = true }
  }, [docKey, cardPath, containerDocumentId, spec, storage, title, revision, isEditingThis, ownsDataRead])

  const Preview = renderer?.Preview
  // 预览即最终形态的容器（HTML 卡片）：双击不 activating 全屏会话，内容区恒归卡片。
  const interactivePreview = renderer?.interactivePreview === true
  /**
   * 节点级操作全部交给外框控制层：hover 即出现，**不再要求先选中**。
   *
   * 【为什么要拆层】可交互容器（HTML 卡片）的内容区一旦裸露，指针落进跨源 iframe 后
   * 宿主就收不到 pointermove / pointerup —— 节点拖不动，宿主手势还会被吞掉松手而
   * 永久卡在 dragging。所以「节点控制」必须有一条宿主可命中的通道：四边 = 拖拽移动，
   * 四角 = resize（NodeResizer），右键 / 点击选中同样落在这条通道上。
   *
   * 【为什么不能用 CSS `group-hover`】实测：指针停在跨源 iframe 上时，父文档祖先链的
   * `:hover` 全部为 false。于是「hover 才可命中的环带」会死锁——指针要碰到环带才会
   * hover，而环带未 hover 时又不可命中。改为：
   *   - **命中恒开**：四边条带与四角手柄常驻可命中（它们画在节点矩形外侧 / 四角，
   *     不占内容区，不会抢走卡片交互）；
   *   - **可见性走宿主几何 hover**（`subscribeNodeHover`）：宿主最后一次可见指针位置
   *     落在节点外扩矩形内即显示；指针进入 iframe 后状态自然保持，移出节点立刻收起。
   */
  const showResizeHandles = !canvasReadOnly && !isEditingThis
  const handlesAlwaysVisible = !!selected
  const hoverRootRef = useRef<HTMLDivElement>(null)
  const [hovered, setHovered] = useState(false)
  useEffect(() => {
    if (!showResizeHandles) return
    return subscribeNodeHover(
      () => hoverRootRef.current?.getBoundingClientRect() ?? null,
      NODE_CONTROL_FRAME_INSET_PX,
      setHovered,
    )
  }, [showResizeHandles])
  const controlVisible = showResizeHandles && (handlesAlwaysVisible || hovered)

  // ===== 统一 header（与普通节点同一套组件 / 同一套交互） =====
  // 容器节点此前刻意不渲染标题栏，移动只能靠外框控制层；现在所有节点统一成
  // header + body：header 负责移动 / 标题 / 表情 / 徽章，body 一律 nodrag，
  // 内容区归内容本身。容器与普通节点唯一的区别是 header 可以隐藏。
  const { state: cardState, actions: cardActions, refs: cardRefs } = useKnowledgeCardModel(id, data, selected, width, height)
  const { emojis, childCount, linkedDocumentCount, horizontalPadding } = cardState.decorations
  const { nodeStyle, titleLayout, titleEditing, contentInteractionsEnabled, nodeWidth, nodeHeight } = cardState
  const { startTitleEdit, confirmTitleEdit, cancelTitleEdit, handleDrillDown } = cardActions
  const { titleInputRef, titleDraftRef } = cardRefs
  const titleAlign = resolveNodeTitleAlign(nodeStyle.headerTextAlign, titleLayout)
  const { badgeStyle, docIconStyle, docIconSvgStyle, headerStyle, titleFieldStyle } = useMemo(
    () => getKnowledgeCardStyles(nodeStyle),
    [nodeStyle],
  )
  const { rootRef: emojiRootRef, openPickerAt, pickerElement } = useNodeHeaderEmoji({
    nodeId: id,
    emojis,
    canvasReadOnly,
  })
  const setRootRefs = useCallback((element: HTMLDivElement | null) => {
    hoverRootRef.current = element
    emojiRootRef.current = element
  }, [emojiRootRef])
  // 「隐藏标题栏」是节点级排版开关（data.nodeStyle.showNodeTitle），与普通节点共用
  // 同一个落盘字段；容器默认显示（缺省 = 显示），显式 false 才隐藏。
  const headerPinned = data.nodeStyle?.showNodeTitle !== false
  const headerHeight = Math.max(24, Math.min(NODE_TITLE_HEADER_HEIGHT, nodeHeight - NODE_BODY_MIN_HEIGHT))
  const openContainerDocument = useCallback(() => {
    if (!containerRef) return
    if (interactivePreview) {
      // 预览即最终形态（HTML 卡片）：没有全屏编辑器，文档图标打开只读源码面板。
      if (containerRef.type !== HTMLCARD_CONTAINER_TYPE) return
      useHtmlCardSourcePanelStore.getState().open({
        nodeId: id,
        documentId: containerRef.documentId,
        cardPath,
        title,
      })
      return
    }
    activate({
      nodeId: id,
      tabId: tabStore.getState().activeTabId,
      cardPath,
      documentId: containerRef.documentId,
      containerType: containerRef.type,
      title,
    })
  }, [containerRef, interactivePreview, id, cardPath, title, activate])
  const decorationProps = {
    nodeId: id,
    isVerticalTitle: titleLayout === 'vertical',
    linkedDocumentCount,
    emojis,
    // 容器载荷本身就是一份文档：只要挂了 documentId 就出文档图标。
    hasDetail: Boolean(containerRef?.documentId),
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
    onOpenDocument: openContainerDocument,
    documentIconTitle: interactivePreview ? '查看卡片源码' : '打开容器编辑器',
    onDrillDown: handleDrillDown,
  }
  const headerNode = (
    <NodeHeader
      nodeId={id}
      label={title}
      titleLayout={titleLayout}
      titleAlign={titleAlign}
      headerStyle={headerStyle}
      titleFieldStyle={titleFieldStyle}
      horizontalPadding={horizontalPadding}
      height={headerHeight}
      editing={titleEditing}
      inputRef={titleInputRef}
      onDraftChange={(value) => { titleDraftRef.current = value }}
      onStartEdit={contentInteractionsEnabled ? startTitleEdit : undefined}
      editTitleHint={contentInteractionsEnabled ? '双击编辑标题' : undefined}
      onConfirmEdit={(options) => { void confirmTitleEdit(options) }}
      onCancelEdit={(options) => { cancelTitleEdit(options) }}
      leading={<NodeHeaderLeading {...decorationProps} />}
      trailing={(
        <>
          <NodeHeaderTrailing {...decorationProps} />
          <span
            data-tm-container-type-chip={containerRef?.type ?? ''}
            className="shrink-0 select-none rounded px-[3px] leading-none text-[color:var(--color-text-muted)] bg-[var(--color-hover-subtle)]"
            style={{ fontSize: '0.82em' }}
          >{getContainerTypeLabel(containerRef?.type)}</span>
        </>
      )}
      floating={!headerPinned}
      floatingVisible={controlVisible}
    />
  )

  return (
    <div
      ref={setRootRefs}
      data-tm-container-card={id}
      data-tm-container-active={isEditingThis ? 'true' : 'false'}
      data-tm-container-resizable={showResizeHandles ? 'true' : 'false'}
      onPointerDownCapture={() => graph.selectNode(id)}
      onDoubleClick={(event) => {
        // 拖完边框松手时的双击余波落在手柄上，不能误开全屏编辑器。
        if ((event.target as Element | null)?.closest?.('.react-flow__resize-control')) return
        event.stopPropagation()
        if (!containerRef || !renderer) return
        // 预览即最终形态（HTML 卡片）：没有全屏编辑器可进，双击只保留选中态。
        // 选中态由 onPointerDownCapture 已经写好了，这里直接返回，绝不 activate。
        if (interactivePreview) return
        activate({
          nodeId: id,
          tabId: tabStore.getState().activeTabId,
          cardPath,
          documentId: containerRef.documentId,
          containerType: containerRef.type,
          title,
        })
      }}
      className="relative h-full w-full overflow-visible"
      title={interactivePreview
        ? `${title} · 鼠标移入即可与卡片交互；拖外框可移动节点，拖四角可调整大小`
        : `${title} · 双击进入全屏编辑（节点仅显示预览）；拖外框可移动节点，拖四角可调整大小`}
      aria-label={title}
    >
      <Handle type="target" position={Position.Left} className="w-0 h-0 border-none invisible" isConnectable={false} />
      <Handle
        type="source"
        position={Position.Right}
        className="w-0 h-0 border-none invisible"
        // 与 KnowledgeCard 同一套三开关：nodesConnectable 不会传导到自定义节点里
        // 显式渲染的 Handle，只关可见性会残留 connectionindicator 的十字命中区。
        isConnectable={handleConnectable}
        isConnectableStart={handleConnectable}
        isConnectableEnd={handleConnectable}
      />

      {showResizeHandles && (
        <NodeResizer
          isVisible
          // 唯一的尺寸下限是几何下限「1 格 × 1 格」，不设上限；
          // 松手后由 applyCanvasGridSnap 把宽高吸附到整数格。
          minWidth={grid.width}
          minHeight={grid.height}
          // 图片容器节点已被纠正成图片的宽高比，锁住比例后任意拖边框都不会
          // 让图片与节点之间出现空隙或拉伸；其他容器保持自由 resize。
          keepAspectRatio={Boolean(preferred)}
          // 四角 = resize；命中恒开（见上方「为什么不能用 CSS group-hover」），
          // 可见性由宿主几何 hover / 选中态决定。四边交给外框控制层做「移动」，
          // NodeResizer 只渲染角手柄（有意收窄），不会与边线移动抢命中。
          handleClassName={`w-2 h-2 bg-[var(--color-surface)] border-[1.5px] border-[var(--color-accent)] rounded-sm shadow-sm z-30 transition-opacity ${controlVisible ? 'opacity-100' : 'opacity-0'}`}
        />
      )}

      {showResizeHandles && (
        // 外框控制层：画在节点矩形**外侧**，不占内容区；命中恒开、hover / 选中时可见。
        // 四边命中区归 xyflow 的节点拖拽（它们是节点 DOM 的后代，天然可拖、可选中、可右键）。
        // 代价：紧贴节点 6px 的画布空白不再能起框选 / 平移——这是让 hover 通道在
        // 跨源 iframe 上不死锁的必要取舍。
        <div
          data-tm-node-control-frame="true"
          aria-hidden="true"
          className={`pointer-events-none absolute -inset-1.5 z-20 border border-dashed border-[var(--color-accent)] transition-opacity ${controlVisible ? 'opacity-100' : 'opacity-0'}`}
        >
          <div data-tm-node-frame="top" className="pointer-events-auto absolute inset-x-0 top-0 h-1.5 cursor-move" />
          <div data-tm-node-frame="bottom" className="pointer-events-auto absolute inset-x-0 bottom-0 h-1.5 cursor-move" />
          <div data-tm-node-frame="left" className="pointer-events-auto absolute inset-y-0 left-0 w-1.5 cursor-move" />
          <div data-tm-node-frame="right" className="pointer-events-auto absolute inset-y-0 right-0 w-1.5 cursor-move" />
        </div>
      )}

      <div
        className="absolute inset-0 flex flex-col overflow-hidden bg-[var(--color-surface)]"
        style={{ borderRadius: 0 } as CSSProperties}
      >
        {/* header：常驻时占固定高度；隐藏时（showNodeTitle === false）改为浮出态，
            hover / 选中才临时盖在 body 顶部 —— body 尺寸不因 hover 跳动。 */}
        {headerPinned && headerNode}
        {/* body：内容区恒归内容本身。nodrag / nowheel 让指针落进 body 不再启动
            节点拖拽，节点移动统一走 header（或外框控制层兜底）。 */}
        <div
          data-tm-node-body={id}
          className={`relative min-h-0 flex-1 nodrag nowheel${headerPinned ? ' border-t border-[var(--color-border-light)]' : ''}`}
        >
          {!renderer || !spec || !containerRef ? (
            <ContainerMessage text={`未知容器类型：${containerRef?.type ?? '未配置'}（原始数据已保留）`} />
          ) : ownsDataRead ? (
            // 预览自持读盘与错误态：content 恒为 undefined，本节点不做任何判空，
            // 否则「正在加载」会永远停在这里。
            Preview ? (
              <Preview
                nodeId={id}
                documentId={containerRef.documentId}
                cardPath={cardPath}
                content={undefined}
                title={title}
                visible
                onIntrinsicSize={handleIntrinsicSize}
                nodeData={data}
                selected={Boolean(selected)}
                readOnly={canvasReadOnly}
              />
            ) : (
              <ContainerMessage text="容器缺少预览渲染器" />
            )
          ) : loadError ? (
            <ContainerMessage text="载荷读取失败或版本不受支持，原始文件已保留" />
          ) : content === undefined ? (
            <ContainerMessage text="正在加载容器内容..." />
          ) : Preview ? (
            <Preview
              nodeId={id}
              documentId={containerRef.documentId}
              cardPath={cardPath}
              content={content}
              title={title}
              visible
              onIntrinsicSize={handleIntrinsicSize}
              nodeData={data}
              selected={Boolean(selected)}
              readOnly={canvasReadOnly}
            />
          ) : (
            <ContainerMessage text="容器缺少预览渲染器" />
          )}
        </div>
        {!headerPinned && headerNode}
      </div>

      {/* 描边层：与 KnowledgeCard 同一套重合契约 —— 中心线落在盒边界（=格线）上，
          恒直角，颜色统一走 --tm-card-border（只改色不动中心线）。
          必须是内容层的兄弟、且排在它之后：box-shadow 的 inset 那一半画在「背景之上、
          内容之下」，容器预览的不透明底色会整块盖掉它，只剩外扩 0.5px；接缝处这半边
          又被邻居盖掉，同一条格线上的竖边就偏 1px。 */}
      <div
        data-tm-node-stroke="true"
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{
          ...buildCenteredNodeStroke(1),
          borderRadius: 0,
          clipPath: buildNodeBorderClipPath(nodeWidth, nodeHeight, 1, hiddenBorderSides),
          '--tm-card-border': selected ? 'var(--color-accent)' : 'var(--color-border)',
        } as CSSProperties}
      />

      {pickerElement}
    </div>
  )
}

export default memo(ContainerCard)
