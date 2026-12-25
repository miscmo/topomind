import { memo, useCallback, useState } from 'react'
import {
  BaseEdge,
  getSmoothStepPath,
  getStraightPath,
  type EdgeProps,
  type InternalNode,
} from '@xyflow/react'
import { STYLE_CONFIG_DEFAULTS } from '../../../../domain/style/styleDefaults'
import { EDGE_LINE_WIDTH_LIMIT, clampNumber } from '../../../../domain/style/styleConstraints'
import type { EdgeStylePatch, KnowledgeEdge } from '../../../../types'
import { normalizeEdgeAnchor, type EdgeAnchorPatch } from '../../../../domain/graph/edgeAnchors'
import {
  describeEdgeSemantic,
  findEdgeRelationDefinition,
  readEdgeRelationId,
} from '../../../../domain/graph/edgeRelations'
import {
  DEFAULT_CURVE_CONTROL,
  hasCustomCurve,
  normalizeCurveControl,
  type CurveControl,
} from '../../../../domain/graph/edgeCurve'
import { useGraphContext } from '../../../../contexts/GraphContext'
import { useGraphUiStore } from '../../../../stores/graphUiStore'
import { useEdgeRelationEditorStore } from '../../../../stores/edgeRelationPickerStore'
import { useActiveCanvasReadOnly } from '../../../../stores/canvasReadOnlyStore'
import { useConfirmStore } from '../../../../shared/ui/ConfirmModal/confirmStore'
import { getEdgeParams, getInternalNodeRect, getCurvedEdgePath } from './floatingUtils'
import QuickEdgeToolbar from './QuickEdgeToolbar'
import type { QuickEdgeStyle } from './QuickEdgeStylePopover'
import EdgeAnchorHandles, { type EdgeAnchorPreview } from './EdgeAnchorHandles'
import EdgeBendHandle from './EdgeBendHandle'
import EdgeToolbarAnchor from './EdgeToolbarAnchor'
import { resolveEdgeMarkerSpec } from './edgeArrowMarkers'
import { CanvasEdgeLabelPortal } from '../components/CanvasLayerPortals'

/** 从连线数据里取出完整样式快照（缺字段回落到默认样式），供格式刷复制 */
function readEdgeStyleSnapshot(edgeData: KnowledgeEdge['data'] | undefined): EdgeStylePatch {
  const defaults = STYLE_CONFIG_DEFAULTS.defaultEdgeStyle
  return {
    lineMode: edgeData?.lineMode ?? defaults.lineMode,
    lineStyle: edgeData?.lineStyle ?? defaults.lineStyle,
    // 格式刷必须带走曲线形态，否则复制到目标连线时弯曲位置/幅度会丢失
    curveControl: normalizeCurveControl(edgeData?.curveControl),
    color: edgeData?.color ?? defaults.color,
    lineWidth: edgeData?.lineWidth ?? defaults.lineWidth,
    arrow: edgeData?.arrow ?? defaults.arrow,
    arrowSize: edgeData?.arrowSize ?? defaults.arrowSize,
    arrowShape: edgeData?.arrowShape ?? defaults.arrowShape,
    arrowPosition: edgeData?.arrowPosition ?? defaults.arrowPosition,
  }
}

/**
 * 批量绘制层传入渲染所需的字段：边几何从父层统一选取的节点引用推导，
 * 不再由每条边各自 `useInternalNode` 订阅 xyflow store（每次平移会被唤醒数千个订阅）。
 */
type EdgeBaseProps = Pick<EdgeProps, 'id' | 'style' | 'data'> & {
  sourceNode: InternalNode
  targetNode: InternalNode
}

type FloatingEdgeProps = EdgeBaseProps & Pick<EdgeProps, 'source' | 'target'>

function FloatingEdge({
  id,
  style,
  data,
  sourceNode,
  targetNode,
}: FloatingEdgeProps) {
  // EdgeProps 的 data 是宽松类型，这里按 KnowledgeEdge 的数据契约取值
  const edgeData = data as KnowledgeEdge['data'] | undefined
  // 选中态以 data.selected 为唯一来源（setSelectedEdgeInGraph 维护）
  const isSelected = edgeData?.selected === true
  const connectingSourceId = useGraphUiStore((s) => s.connectingSourceId)
  const edgeRelations = useGraphUiStore((s) => s.edgeRelations)
  const showRelationLabels = useGraphUiStore((s) => s.showEdgeRelationLabels)
  const isEdgeFormatPainterActive = useGraphUiStore((s) => s.edgeFormatPainterStyle !== null)
  // 远景 detail 预算档位：L1/L2 不挂中点浮层（关系名标签 / 锚点手柄 / 弯曲手柄 /
  // 工具栏），只保留一条 BaseEdge —— 远景下边界标签和手柄既看不清也点不准，
  // 又是每条边额外的 portal DOM。
  const canvasDetailTier = useGraphUiStore((s) => s.canvasDetailTier)
  // 双击本条边编辑关系名时，中点让位给关系名标签：工具栏 / 手柄不与编辑浮层抢位置。
  const isEditingThisEdge = useEdgeRelationEditorStore((s) => s.editing?.edgeId === id)
  const { updateEdgeStyle, updateEdgeAnchor, updateEdgeRelation, deleteEdge } = useGraphContext()
  const confirm = useConfirmStore((s) => s.open)
  // 只读时收起连线工具栏 / 锚点 / 弯曲控制柄，避免「拖了却不落盘」的假交互。
  const canvasReadOnly = useActiveCanvasReadOnly()
  // 拖动锚点 / 弯曲控制柄时只在这里做路径预览，松手才写 store：一次拖动 = 一条撤销记录、一次落盘
  const [anchorPreview, setAnchorPreview] = useState<EdgeAnchorPreview | null>(null)
  const [curvePreview, setCurvePreview] = useState<CurveControl | null>(null)
  // 工具栏下拉菜单展开时提层级，避免两端锚点手柄穿透菜单面板
  const [toolbarMenuOpen, setToolbarMenuOpen] = useState(false)

  // 远景模式的「极低缩放不画箭头」已随该模式一起下线：连线整体跟着镜头
  // 等比缩放，箭头在任何比例都完整保留。
  const showArrows = true

  const handleAnchorCommit = useCallback((patch: EdgeAnchorPatch) => {
    void updateEdgeAnchor(id, patch)
  }, [updateEdgeAnchor, id])

  const handleAnchorReset = useCallback(() => {
    void updateEdgeAnchor(id, { sourceAnchor: null, targetAnchor: null })
  }, [updateEdgeAnchor, id])

  /** 浮窗菜单（色块 / 快捷样式面板）所有样式改动的统一写入口 */
  const handleStyleChange = useCallback((patch: EdgeStylePatch) => {
    void updateEdgeStyle(id, patch)
  }, [updateEdgeStyle, id])

  /** 切换关系会套用该关系的默认样式，之后仍可用样式面板单条覆盖 */
  const handleRelationChange = useCallback(async (relationId: string) => {
    const accepted = await updateEdgeRelation(id, readEdgeRelationId(relationId))
    if (!accepted) {
      void confirm({
        title: '无法切换为「从属」',
        message: '从属是强关系：一个节点只能从属于一个父节点，且不能构成环或超过 100 层深度。本次切换已取消；如需保留这条线，请选择「关联」。',
        confirmText: '知道了',
        cancelText: '关闭',
        confirmVariant: 'default',
      })
    }
  }, [updateEdgeRelation, id, confirm])

  // 删除连线直接执行，不再弹二次确认；误删可用 Ctrl+Z 撤销。
  const handleDelete = useCallback(async () => {
    await deleteEdge(id)
  }, [deleteEdge, id])

  const handleCurveCommit = useCallback((control: CurveControl) => {
    void updateEdgeStyle(id, { curveControl: control })
  }, [updateEdgeStyle, id])

  const handleCurveReset = useCallback(() => {
    void updateEdgeStyle(id, { curveControl: null })
  }, [updateEdgeStyle, id])

  const toggleFormatPainter = useCallback(() => {
    // 只读期不允许启动「点击即写样式」的模式；已激活时允许点一次关掉。
    if (canvasReadOnly && useGraphUiStore.getState().edgeFormatPainterStyle === null) return
    const uiStore = useGraphUiStore.getState()
    if (uiStore.edgeFormatPainterStyle !== null) {
      uiStore.setEdgeFormatPainterStyle(null)
      return
    }
    uiStore.setEdgeFormatPainterStyle(readEdgeStyleSnapshot(edgeData))
  }, [edgeData, canvasReadOnly])

  // 连线格式刷激活时保留本条连线的工具栏，方便再点一次取消。
  const showToolbar =
    isSelected
    && connectingSourceId === null
    && !canvasReadOnly
    && !isEditingThisEdge
  // 格式刷/连线中隐藏手柄，避免挡住「点击连线应用样式」
  const showAnchorHandles =
    isSelected
    && connectingSourceId === null
    && !isEdgeFormatPainterActive
    && !canvasReadOnly
    && !isEditingThisEdge
  const hasCustomAnchors =
    normalizeEdgeAnchor(edgeData?.sourceAnchor) != null
    || normalizeEdgeAnchor(edgeData?.targetAnchor) != null
  const hasCurveCustomized = hasCustomCurve(normalizeCurveControl(edgeData?.curveControl))
  const isCurve = edgeData?.lineMode === 'curve' || data?.type === 'curve'
  // 浮窗快捷样式面板的回显数据：缺字段一律回落到默认样式，保证控件永远有合法值
  const defaults = STYLE_CONFIG_DEFAULTS.defaultEdgeStyle
  const quickEdgeStyle: QuickEdgeStyle = {
    lineMode: edgeData?.lineMode ?? defaults.lineMode,
    lineStyle: edgeData?.lineStyle ?? defaults.lineStyle,
    lineWidth: clampNumber(
      edgeData?.lineWidth ?? defaults.lineWidth,
      EDGE_LINE_WIDTH_LIMIT.min,
      EDGE_LINE_WIDTH_LIMIT.max
    ),
    color: edgeData?.color ?? defaults.color,
    curveControl: normalizeCurveControl(edgeData?.curveControl),
  }
  // 曲线模式且选中时，在「曲线上的控制点」处显示可二维拖动的手柄
  const showBendHandle =
    isSelected
    && isCurve
    && connectingSourceId === null
    && !isEdgeFormatPainterActive
    && !isEditingThisEdge

  if (!sourceNode || !targetNode) {
    return null
  }

  const sourceRect = getInternalNodeRect(sourceNode)
  const targetRect = getInternalNodeRect(targetNode)
  const sourceAnchor = anchorPreview?.side === 'source' ? anchorPreview.anchor : edgeData?.sourceAnchor
  const targetAnchor = anchorPreview?.side === 'target' ? anchorPreview.anchor : edgeData?.targetAnchor

  const {
    sx, sy, tx, ty, sourcePos, targetPos, sourceBorder, targetBorder,
  } = getEdgeParams(
    sourceNode,
    targetNode,
    { sourceAnchor, targetAnchor }
  )

  const isStraight = edgeData?.lineMode === 'straight' || data?.type === 'straight'
  // 拖动弯曲控制柄时只做路径预览，松手才写库；预览优先于已保存值
  const liveControl = curvePreview ?? normalizeCurveControl(edgeData?.curveControl) ?? DEFAULT_CURVE_CONTROL
  // showArrows 订阅已上移到组件顶部，保证 hook 顺序稳定
  // 【2026-12-15】箭头 marker 不再由本条边自带 <defs>：画布层按（颜色 / 尺寸 / 实心 /
  // 不透明度）去重后统一声明（见 edgeArrowMarkers.tsx），这里只解析「用哪一个」。
  // 推导口径与改造前逐字一致，只是收敛到共享函数，避免两边算出不同 id。
  const markerSpec = resolveEdgeMarkerSpec(edgeData, style, showArrows)
  const arrowEnabled = markerSpec !== null
  const arrowPosition = edgeData?.arrowPosition ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.arrowPosition
  const showStart = arrowEnabled && (arrowPosition === 'start' || arrowPosition === 'both')
  const showEnd = arrowEnabled && (arrowPosition === 'end' || arrowPosition === 'both')

  const markerId = markerSpec?.id ?? ''

  // 曲线模式下 label 点即「曲线上的控制点」（与 EdgeBendHandle 抓取点严格一致），
  // 既作为工具栏默认挂靠点，也并入工具栏避让锚点，避免工具条盖住弯曲手柄。
  const [edgePath, labelX, labelY] = isCurve
    ? getCurvedEdgePath(sx, sy, tx, ty, liveControl)
    : isStraight
      ? getStraightPath({
          sourceX: sx,
          sourceY: sy,
          targetX: tx,
          targetY: ty,
        })
      : getSmoothStepPath({
          sourceX: sx,
          sourceY: sy,
          sourcePosition: sourcePos,
          targetPosition: targetPos,
          targetX: tx,
          targetY: ty,
          borderRadius: 16,
        })
  const curveMid: { x: number; y: number } | null = isCurve ? { x: labelX, y: labelY } : null

  // 【用户决策 2026-11-09】语义契约只约束「关系名文字」（唯一规则源 edgeRelations.ts）：
  //   - 关联边：关系名恒显示（没写默认「关联」），不受「显示关系名」开关影响；
  //   - 从属边：恢复原样式，线条只走 BaseEdge 的 style（关系配置 / 单条边 / 格式刷可改），
  //     不加任何额外视觉标记；关系名是否显示仍由「显示关系名」开关控制。
  // 选中 / 连线中 / 格式刷时，中点浮层让位给工具栏。
  const semantic = describeEdgeSemantic(edgeData?.relation, edgeRelations, edgeData?.relationLabel)
  const relationDefinition = findEdgeRelationDefinition(semantic.kind, edgeRelations)
  const midpointAvailable =
    (!isSelected || isEditingThisEdge)
    && connectingSourceId === null
    && !isEdgeFormatPainterActive
  const showRelationLabel = (semantic.mandatoryLabel || showRelationLabels) && midpointAvailable

  return (
    <>
      <BaseEdge
        id={id}
        path={edgePath}
        markerStart={showStart ? `url(#${markerId})` : undefined}
        markerEnd={showEnd ? `url(#${markerId})` : undefined}
        style={style}
      />
      {canvasDetailTier === 0 && (showToolbar || showAnchorHandles || showRelationLabel) && (
        <CanvasEdgeLabelPortal>
          {showRelationLabel && (
            <div
              data-tm-edge-relation-label={relationDefinition.id}
              data-tm-edge-relation-mandatory={semantic.mandatoryLabel ? 'true' : undefined}
              data-tm-edge-relation-custom={edgeData?.relationLabel ? 'true' : undefined}
              className="nodrag nopan absolute rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-1.5 py-[3px] text-[length:var(--font-size-sm)] leading-none text-[color:var(--color-text-secondary)] shadow-[var(--shadow-sm)]"
              style={{
                transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
                pointerEvents: 'none',
                zIndex: 5,
              }}
            >
              {/* 关联边没写关系名时恒兜底「关联」；从属边沿用配置名，由开关决定是否显示 */}
              {semantic.label}
            </div>
          )}
          {/* 手柄贴在边框交点上，线头在其外侧 6px；工具栏按手柄位置避让 */}
          {showAnchorHandles && (
            <EdgeAnchorHandles
              sourceRect={sourceRect}
              targetRect={targetRect}
              sourcePoint={sourceBorder}
              targetPoint={targetBorder}
              sourceAnchor={sourceAnchor}
              targetAnchor={targetAnchor}
              onPreview={setAnchorPreview}
              onCommit={handleAnchorCommit}
            />
          )}
          {showBendHandle && (
            <EdgeBendHandle
              sx={sx}
              sy={sy}
              tx={tx}
              ty={ty}
              control={liveControl}
              onPreview={setCurvePreview}
              onCommit={handleCurveCommit}
              onReset={handleCurveReset}
            />
          )}
          {showToolbar && (
            <EdgeToolbarAnchor
              labelX={labelX}
              labelY={labelY}
              anchors={showBendHandle && curveMid ? [sourceBorder, targetBorder, curveMid] : [sourceBorder, targetBorder]}
              faded={anchorPreview !== null || curvePreview !== null}
              elevated={showToolbar && toolbarMenuOpen}
            >
              <QuickEdgeToolbar
                edgeStyle={quickEdgeStyle}
                isFormatPainterActive={isEdgeFormatPainterActive}
                hasCustomAnchors={hasCustomAnchors}
                hasCustomCurve={isCurve && hasCurveCustomized}
                onStyleChange={handleStyleChange}
                relations={edgeRelations}
                currentRelationId={relationDefinition.id}
                onRelationChange={handleRelationChange}
                onToggleFormatPainter={toggleFormatPainter}
                onResetAnchors={handleAnchorReset}
                onResetCurve={handleCurveReset}
                onDelete={handleDelete}
                onFloatingOpenChange={setToolbarMenuOpen}
              />
            </EdgeToolbarAnchor>
          )}
        </CanvasEdgeLabelPortal>
      )}
    </>
  )
}

export default memo(FloatingEdge)

/** SimpleEdge / 远景聚合边层共用的纯几何与箭头推导，保证两条渲染路径逐字同源。 */
export function resolveSimpleEdgeGeometry(
  data: EdgeProps['data'],
  style: EdgeProps['style'],
  sourceNode: InternalNode,
  targetNode: InternalNode,
): { edgePath: string; markerStart: string | undefined; markerEnd: string | undefined } {
  const edgeData = data as KnowledgeEdge['data'] | undefined
  const { sx, sy, tx, ty, sourcePos, targetPos } = getEdgeParams(
    sourceNode,
    targetNode,
    { sourceAnchor: edgeData?.sourceAnchor, targetAnchor: edgeData?.targetAnchor },
  )
  const isStraight = edgeData?.lineMode === 'straight' || data?.type === 'straight'
  const isCurve = edgeData?.lineMode === 'curve' || data?.type === 'curve'
  const liveControl = normalizeCurveControl(edgeData?.curveControl) ?? DEFAULT_CURVE_CONTROL
  const [edgePath] = isCurve
    ? getCurvedEdgePath(sx, sy, tx, ty, liveControl)
    : isStraight
      ? getStraightPath({
          sourceX: sx,
          sourceY: sy,
          targetX: tx,
          targetY: ty,
        })
      : getSmoothStepPath({
          sourceX: sx,
          sourceY: sy,
          sourcePosition: sourcePos,
          targetPosition: targetPos,
          targetX: tx,
          targetY: ty,
          borderRadius: 16,
        })
  const markerSpec = resolveEdgeMarkerSpec(edgeData, style, true)
  const arrowEnabled = markerSpec !== null
  const arrowPosition = edgeData?.arrowPosition ?? STYLE_CONFIG_DEFAULTS.defaultEdgeStyle.arrowPosition
  const showStart = arrowEnabled && (arrowPosition === 'start' || arrowPosition === 'both')
  const showEnd = arrowEnabled && (arrowPosition === 'end' || arrowPosition === 'both')
  const markerId = markerSpec?.id ?? ''
  return {
    edgePath,
    markerStart: showStart ? `url(#${markerId})` : undefined,
    markerEnd: showEnd ? `url(#${markerId})` : undefined,
  }
}

/**
 * 远景档（canvasDetailTier !== 0）的边只保留路径本体，不挂任何中点浮层；
 * 这些边由 CanvasEdgesLayer 按样式 + 世界分桶合并进少量聚合 `<path>`，跳过
 * 每条边的 React 组件与 reconciliation。几何 / 箭头推导与 FloatingEdge 共用
 * resolveSimpleEdgeGeometry，逐字同源；近景 tier 0 仍走 FloatingEdge。
 */
