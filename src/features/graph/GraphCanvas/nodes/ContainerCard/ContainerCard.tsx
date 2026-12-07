/**
 * 容器节点（v1.5）：关系树上的普通节点，**只读预览**，永远不挂载编辑器。
 *
 * 双击只把会话写进 activeContainerStore，由 ContainerFullscreenEditorHost 在
 * document.body 上开全屏编辑器；宿主落盘后 bump revision，本节点据此重读一次
 * 磁盘并重建 SVG 预览。编辑与画布缩放彻底解耦，也不再受 React Flow transform
 * 影响 Excalidraw 的指针坐标。
 *
 * v1.5：节点边框可拖拽调整尺寸。刻意拆成两层壳——
 *   - 锚点壳 overflow-visible：NodeResizer 的 8 个手柄画在边框外侧，
 *     若沿用单层 overflow-hidden，手柄会被直接裁掉（KnowledgeCard 同理用 overflow-visible）；
 *   - 视觉壳 overflow-hidden：只负责居中描边（中心线落在格线上、圆角恒 0）
 *     与 SVG 预览裁切。
 * 尺寸链路完全复用既有 NodeResizer → onNodesChange(dimensions) → applyNodeDimensionChanges
 * → buildMetaFromNodesEdges → _graph.json，不新增任何持久化字段。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { Handle, NodeResizer, Position, type NodeProps } from '@xyflow/react'
import type { KnowledgeNode } from '../../../../../types'
import { useStorage } from '../../../../../core/storage'
import { tabStore } from '../../../../../stores/tabs/tabStore'
import { useActiveCanvasReadOnly } from '../../../../../stores/canvasReadOnlyStore'
import { useGraphStore, useGraphStoreApi } from '../../../../../stores/graphStore'
import { useGraphUiStore } from '../../../../../stores/graphUiStore'
import { useActiveRoomGrid } from '../../../../../hooks/useActiveRoomGrid'
import { snapCanvasGridDimensions } from '../../../../../domain/graph/canvasGrid'
import { buildCenteredNodeStroke } from '../KnowledgeCard/utils/styles'
import { resolveRoomChildRef } from '../../../../../domain/graph/path-utils'
import { useGraphContext } from '../../../../../contexts/GraphContext'
import { getContainerType } from '../../../../../domain/container/containerTypes'
import { getContainerRenderer } from '../../containers/containerRenderers'
import { useActiveContainerStore } from '../../containers/activeContainerStore'

/**
 * 图片首次适配时的内容上限：只用于把超大原图压到可读范围，不是节点的尺寸约束。
 * 节点尺寸一律由格子决定（最小 1 格、不设上限），这里不参与 NodeResizer。
 */
const CONTAINER_FIT_MAX_WIDTH = 1600
const CONTAINER_FIT_MAX_HEIGHT = 1200

function ContainerMessage({ text }: { text: string }) {
  return (
    <div className="flex h-full w-full items-center justify-center px-3 text-center text-[length:var(--font-size-sm)] leading-4 text-[var(--color-text-muted)]">
      {text}
    </div>
  )
}

function ContainerCard({ id, data, selected }: NodeProps<KnowledgeNode>) {
  const containerRef = data.container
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
  const docKey = `${cardPath}:${containerRef?.documentId ?? ''}`
  const content = loaded?.key === docKey ? loaded.value : undefined

  const [loadError, setLoadError] = useState(false)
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

  useEffect(() => {
    // 全屏编辑期间本节点只显示上一次的静态预览（且被覆盖层遮住），不读盘；
    // 退出后由 isEditingThis / revision 变化触发一次重读，拿到宿主刚落盘的内容。
    if (isEditingThis) return
    let cancelled = false
    setLoadError(false)
    if (!containerRef || !spec) return
    void storage.readTopoDocument(cardPath, containerRef.documentId).then((raw) => {
      if (cancelled) return
      try { setLoaded({ key: docKey, value: spec.normalize(raw, title) }) }
      catch { setLoadError(true) }
    }).catch(() => { if (!cancelled) setLoadError(true) })
    return () => { cancelled = true }
  }, [docKey, cardPath, containerRef?.documentId, spec, storage, title, revision, isEditingThis])

  const Preview = renderer?.Preview
  // 与 KnowledgeCard 同一套交互契约：hover 不产生任何反馈，只有点击选中后
  // 才出现四角 resize 控件。只读期 / 全屏会话中同样不挂手柄。
  const showResizeHandles = !canvasReadOnly && !isEditingThis && !!selected

  return (
    <div
      data-tm-container-card={id}
      data-tm-container-active={isEditingThis ? 'true' : 'false'}
      data-tm-container-resizable={showResizeHandles ? 'true' : 'false'}
      onPointerDownCapture={() => graph.selectNode(id)}
      onDoubleClick={(event) => {
        // 拖完边框松手时的双击余波落在手柄上，不能误开全屏编辑器。
        if ((event.target as Element | null)?.closest?.('.react-flow__resize-control')) return
        event.stopPropagation()
        if (!containerRef || !renderer) return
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
      title={`${title} · 双击进入全屏编辑（节点仅显示预览）；拖拽边框可调整节点大小`}
      aria-label={title}
    >
      <Handle type="target" position={Position.Left} className="w-0 h-0 border-none opacity-0" isConnectable={false} />
      <Handle
        type="source"
        position={Position.Right}
        className="w-0 h-0 border-none opacity-0"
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
          handleClassName="w-2 h-2 bg-[var(--color-surface)] border-[1.5px] border-[var(--color-accent)] rounded-sm shadow-sm z-30"
          lineClassName="border-transparent z-20"
        />
      )}

      <div
        className="absolute inset-0 overflow-hidden bg-[var(--color-surface)]"
        style={{ borderRadius: 0 } as CSSProperties}
      >
        {/* 【2026-11-23】容器节点默认不渲染 28px 标题栏，整块区域只放内容预览：
            节点名由外层 title / aria-label 与节点树承载，全屏编辑态由
            data-tm-container-active 暴露（GUI 回归与无障碍仍可识别），
            不再吃掉流程图的可视高度。 */}
        <div className="relative h-full w-full">
          {!renderer || !spec || !containerRef ? (
            <ContainerMessage text={`未知容器类型：${containerRef?.type ?? '未配置'}（原始数据已保留）`} />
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
            />
          ) : (
            <ContainerMessage text="容器缺少预览渲染器" />
          )}
        </div>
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
          '--tm-card-border': selected ? 'var(--color-accent)' : 'var(--color-border)',
        } as CSSProperties}
      />
    </div>
  )
}

export default memo(ContainerCard)
