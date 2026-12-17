/**
 * 组 header —— 组框的「选中 / 移动 / 改名」统一入口。
 *
 * 【为什么是覆盖层而不是节点】组不是 xyflow 节点（它是 `groups` 表 + ViewportPortal
 * 覆盖层），成员也仍是独立的画布节点。这里只把**视觉与交互**补成与普通节点一致的
 * 「header + body」：header 负责选中 / 拖动整组 / 改名，body（组框内部）保持透明，
 * 成员照常可点可拖。几何、归属判定、移动事务、落盘字段一律不动。
 *
 * 【2026-12-17 方案 3：标题进框】header 现在画在**显示框内的顶部标题区**：
 * 显示框 = 落盘 frame 向上扩 `planGroupHeaderMinRow` 行（`planGroupDisplayFrame`），
 * 标题区就是显示框顶上那一条。因此：
 *   - 标题不再额外占用组外的画布空间 ⇒ 组可以贴到世界原点（row 0），
 *     彻底解决「组拖不到画布最上沿 / 标题进不了第一行」；
 *   - 标题区**透明**、只画一条底边分界线：它不遮盖显示框自己的内外线，
 *     成员包围盒（落盘 frame）上方那 `headerRows` 行本来就是空的。
 * 上方放不下整条标题（`frame.row < headerRows`，历史组 / 成员贴世界原点）时
 * 退化为 `below`：标题仍画在框外下方，描边为下 / 左 / 右三边。
 *
 * 【显隐】缺省**常驻**（与节点 header 一致）；组表里显式 `showHeader === false` 时
 * 回到浮出态（指针进组 / 已选中 / 按住层级键才出现），由 `visible` 表达。
 *
 * 【隐藏态为什么用 visibility】`NodeHeader` 内部带 `pointer-events-auto` 的段，
 * 父级 `pointer-events: none` 挡不住它们；`visibility: hidden` 才能让整棵子树
 * 真正不可命中，同时 `getBoundingClientRect` 仍然可测。
 *
 * 【落盘字段】组名走既有 `NodeGroup.name`（`renameGroup`），显隐走 `NodeGroup.showHeader`；
 * 成员数 / 子组数由显式归属派生，组表没有表情 / 文档字段，因此 header 不渲染表情与文档图标。
 *
 * 【边框与组框同一套】header 必须一眼看出「它是组的一部分」：
 *   - 外线 / 内线**与组框同色、同宽、同样式**（stroke / frameStyle / lineWidth 由编排层
 *     按组框同一份判定传入，header 自己不做任何状态判断）；
 *   - above 只画**底边分界线**（标题区与组内容的交界），左右两边由显示框外线提供，
 *     不重复画线；below 画下 / 左 / 右三边；
 *   - 双线样式下 above 在分界线下方留一个 gap 再画一条内线款横线，与显示框内线同偏移，
 *     双线轮廓在「标题区 + 组内容」上闭合成一整圈。
 */
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { NodeHeader } from '../nodes/shared/nodeHeader'
import { NODE_TITLE_HEADER_HEIGHT } from '../nodes/KnowledgeCard/model/cardSizeLimits'
import {
  NODE_GROUP_FRAME_DOUBLE_GAP,
  NODE_GROUP_FRAME_RADIUS_PX,
  type GroupHeaderPlacement,
  type GroupPixelRect,
  type NodeGroup,
} from '../../../../domain/graph/nodeGroups'
import type { NodeTitleAlign } from '../../../../domain/style/nodeTitleAlign'

/** header 高度与节点 header 同源（全局唯一），不另立常量。 */
export const GROUP_HEADER_HEIGHT = NODE_TITLE_HEADER_HEIGHT
/** header 的水平内边距：浮层标签条比节点 header（2px）略宽松。 */
const GROUP_HEADER_PADDING = 6

export interface GroupHeaderProps {
  group: NodeGroup
  /**
   * header 所属的像素矩形（编排层算好传入）：
   * - above：显示框（落盘 frame 向上扩标题行），header 画在它的顶部标题区；
   * - below：落盘 frame，header 画在它下方之外。
   */
  frame: GroupPixelRect
  /**
   * 标题区高度（px）：
   * - above：`grid.height`（**恒 1 行**，`planGroupHeaderBandRows`），header 本体 clamp 进区内；
   * - below：`GROUP_HEADER_HEIGHT`（框外兜底，不受格高约束）。
   */
  bandHeight: number
  /** 放置：由编排层按显示框与落盘 frame 是否同源判定传入（header 不自己算）。 */
  placement: GroupHeaderPlacement
  /** 指针在组内 / 组已选中 / 按住层级键时为 true。 */
  visible: boolean
  /** 描边颜色：与组框外线 / 内线同一个值（编排层算好传入，header 不自己判断状态）。 */
  stroke: string
  /** 外线宽度：与组框外线**同一个数**（含 scoped / 拖入高亮的加粗），header 不自己算。 */
  lineWidth: number
  /** 内线宽度：与组框内线同一个数（由全局编组样式模板换算，header 不自己算）。 */
  innerWidth: number
  /** 边框样式：与组框同一份归一化结果（double 画内线，solid 不画）。 */
  frameStyle: string
  /** 标题外观：全部来自全局「编组样式」模板（编排层解析好传入，header 不读 store）。 */
  headerFontSize: number
  headerColor: string
  headerFontWeight: 'normal' | 'bold'
  headerFontStyle: 'normal' | 'italic'
  headerTextAlign: NodeTitleAlign
  onRename: (groupId: string, name: string) => void
}

function GroupHeader({
  group,
  frame,
  bandHeight,
  placement,
  visible,
  stroke,
  lineWidth,
  innerWidth,
  frameStyle,
  headerFontSize,
  headerColor,
  headerFontWeight,
  headerFontStyle,
  headerTextAlign,
  onRename,
}: GroupHeaderProps) {
  const [editing, setEditing] = useState(false)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const draftRef = useRef(group.name)

  // 【2026-12-17】标题只渲染组名：成员数 / 子组数徽章已按需求移除
  // （成员数仍可在组右键菜单里看到），header 不再派生任何计数。

  useEffect(() => {
    if (!editing) return
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [editing])

  const startEdit = useCallback((event: React.MouseEvent) => {
    event.stopPropagation()
    draftRef.current = group.name
    setEditing(true)
  }, [group.name])

  const confirmEdit = useCallback(() => {
    setEditing(false)
    const next = draftRef.current.trim()
    if (next && next !== group.name) onRename(group.id, next)
  }, [group.id, group.name, onRename])

  const cancelEdit = useCallback(() => {
    setEditing(false)
    draftRef.current = group.name
  }, [group.name])

  const above = placement === 'above'
  // above：标题区就是显示框顶上那一条；below：标题区挂在落盘 frame 下方之外。
  const bandTop = above ? frame.y : frame.y + frame.height
  const bandWidth = frame.width
  /**
   * header 本体高度：above 时标题区只有 1 行（grid.height），**本体必须 clamp 到标题区内**，
   * 否则会溢出到成员区第一行；below（框外兜底）不受限，仍是节点 header 同源高度。
   */
  const bodyHeight = above ? Math.min(GROUP_HEADER_HEIGHT, bandHeight) : GROUP_HEADER_HEIGHT
  const headerOffset = above ? Math.max(0, (bandHeight - bodyHeight) / 2) : 0

  return (
    <div
      data-tm-group-header={group.id}
      data-tm-group-id={group.id}
      data-tm-group-header-visible={visible ? 'true' : 'false'}
      data-tm-group-header-editing={editing ? 'true' : 'false'}
      data-tm-group-header-style={frameStyle}
      data-tm-group-header-placement={placement}
      style={{
        position: 'absolute',
        left: frame.x,
        top: bandTop,
        width: bandWidth,
        height: bandHeight,
        boxSizing: 'border-box',
        zIndex: 2,
        borderRadius: NODE_GROUP_FRAME_RADIUS_PX,
        // above 透明：显示框自己的内外线必须完整可见，标题区只是「框内顶部的一条带」。
        background: above ? 'transparent' : 'var(--color-surface)',
        opacity: visible ? 1 : 0,
        visibility: visible ? 'visible' : 'hidden',
        pointerEvents: visible ? 'auto' : 'none',
        transition: 'opacity 75ms linear',
      }}
    >
      {/*
        外线：
        - above：只画底边分界线（标题区 | 组内容）。左右两边就是显示框外线本身，
          再画一遍会出现双倍线宽与错位；背景透明也不会盖掉它们。
        - below：画下 / 左 / 右三边，靠组框的那条上边由组框外线提供。
      */}
      <div
        data-tm-group-header-frame=""
        style={{
          position: 'absolute',
          inset: 0,
          boxSizing: 'border-box',
          ...(above
            ? {
              borderTop: 'none',
              borderBottom: `${lineWidth}px solid ${stroke}`,
              borderLeft: 'none',
              borderRight: 'none',
            }
            : {
              borderTop: 'none',
              borderBottom: `${lineWidth}px solid ${stroke}`,
              borderLeft: `${lineWidth}px solid ${stroke}`,
              borderRight: `${lineWidth}px solid ${stroke}`,
            }),
          borderRadius: NODE_GROUP_FRAME_RADIUS_PX,
          pointerEvents: 'none',
        }}
      />
      {/*
        内线：只有双线样式才画。
        - above：分界线下方留一个 gap 再画一条横线（左右与显示框内线同偏移），
          与显示框内线一起闭合成一整圈；
        - below：维持朝组框方向溢出一个 gap，与组框内线相接。
      */}
      {frameStyle === 'double' && (
        <div
          data-tm-group-header-frame-inner=""
          style={{
            position: 'absolute',
            left: NODE_GROUP_FRAME_DOUBLE_GAP,
            right: NODE_GROUP_FRAME_DOUBLE_GAP,
            boxSizing: 'border-box',
            ...(above
              ? {
                top: bandHeight,
                height: NODE_GROUP_FRAME_DOUBLE_GAP,
                borderTop: 'none',
                borderBottom: `${innerWidth}px solid ${stroke}`,
                borderLeft: 'none',
                borderRight: 'none',
              }
              : {
                top: -NODE_GROUP_FRAME_DOUBLE_GAP,
                bottom: NODE_GROUP_FRAME_DOUBLE_GAP,
                borderTop: 'none',
                borderBottom: `${innerWidth}px solid ${stroke}`,
                borderLeft: `${innerWidth}px solid ${stroke}`,
                borderRight: `${innerWidth}px solid ${stroke}`,
              }),
            borderRadius: NODE_GROUP_FRAME_RADIUS_PX,
            pointerEvents: 'none',
          }}
        />
      )}
      <div
        style={{
          position: 'absolute',
          left: 0,
          top: headerOffset,
          width: '100%',
          height: bodyHeight,
        }}
      >
        <NodeHeader
          nodeId={group.id}
          label={group.name}
          titleLayout="horizontal"
          titleAlign={headerTextAlign}
          headerStyle={{ width: '100%' }}
          titleFieldStyle={{
            flex: '1 1 auto',
            minWidth: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'flex-start',
            textAlign: headerTextAlign,
            lineHeight: 1.3,
            fontSize: headerFontSize,
            color: headerColor,
            fontWeight: headerFontWeight,
            fontStyle: headerFontStyle,
          }}
          horizontalPadding={GROUP_HEADER_PADDING}
          height={bodyHeight}
          editing={editing}
          inputRef={inputRef}
          draftRef={draftRef}
          onDraftChange={(value) => { draftRef.current = value }}
          onStartEdit={startEdit}
          editTitleHint="双击重命名"
          onConfirmEdit={confirmEdit}
          onCancelEdit={cancelEdit}
        />
      </div>
    </div>
  )
}

export default memo(GroupHeader)
