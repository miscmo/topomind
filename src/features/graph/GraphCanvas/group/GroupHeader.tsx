/**
 * 组 header —— 组框的「选中 / 移动 / 改名」统一入口。
 *
 * 【为什么是覆盖层而不是节点】组不是 xyflow 节点（它是 `groups` 表 + ViewportPortal
 * 覆盖层），成员也仍是独立的画布节点。这里只把**视觉与交互**补成与普通节点一致的
 * 「header + body」：header 负责选中 / 拖动整组 / 改名，body（组框内部）保持透明，
 * 成员照常可点可拖。几何、归属判定、移动事务、落盘字段一律不动。
 *
 * 【为什么画在框外】组框是成员包围盒（零留白），框内顶部必然压住成员第一行；
 * 框外只在浮出时临时盖住邻居一个 header 高度，与容器节点「隐藏 header 后
 * 浮出盖住自己 body 顶部」同性质。**header 永不进入框内**：上方放不下时改画到
 * 框外下方（placement = below），见下方注释。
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
 * 【边框与组框同一套（2026-12-16）】header 必须一眼看出「它是组的一部分」：
 *   - 外线 / 内线**与组框同色、同宽、同样式**（stroke / frameStyle / emphasized 由编排层
 *     按组框同一份判定传入，header 自己不做任何状态判断）；
 *   - header 只画**三边**，**靠组框的那条边不画**：组框外线正好落在 header 与组框
 *     交界的那条线上，那条线就是「header | 组内容」的分界线 —— 与组框完全同款，
 *     不需要第二套色；above 画上 / 左 / 右，below 画下 / 左 / 右；
 *   - 双线样式下 header 的内线朝组框方向溢出一个 gap，与组框内线相接，
 *     双线轮廓在「header + body」上闭合成一整圈。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { NodeHeader } from '../nodes/shared/nodeHeader'
import { getKnowledgeCardStyles } from '../nodes/KnowledgeCard/utils/styles'
import { NODE_TITLE_HEADER_HEIGHT } from '../nodes/KnowledgeCard/model/cardSizeLimits'
import {
  NODE_GROUP_FRAME_DOUBLE_GAP,
  NODE_GROUP_FRAME_INNER_WIDTH,
  NODE_GROUP_FRAME_RADIUS_PX,
  planGroupHeaderPlacement,
  type GroupHeaderPlacement,
  type GroupPixelRect,
  type NodeGroup,
} from '../../../../domain/graph/nodeGroups'

/** header 高度与节点 header 同源（全局唯一），不另立常量。 */
export const GROUP_HEADER_HEIGHT = NODE_TITLE_HEADER_HEIGHT
/** header 的水平内边距：浮层标签条比节点 header（2px）略宽松。 */
const GROUP_HEADER_PADDING = 6

export interface GroupHeaderProps {
  group: NodeGroup
  /** 组框的世界像素矩形（与边框同源，含 resize 预览）。 */
  frame: GroupPixelRect
  /** 指针在组内 / 组已选中 / 按住层级键时为 true。 */
  visible: boolean
  /** 描边颜色：与组框外线 / 内线同一个值（编排层算好传入，header 不自己判断状态）。 */
  stroke: string
  /** 外线宽度：与组框外线**同一个数**（含 scoped / 拖入高亮的加粗），header 不自己算。 */
  lineWidth: number
  /** 边框样式：与组框同一份归一化结果（double 画内线，solid 不画）。 */
  frameStyle: string
  memberCount: number
  childGroupCount: number
  /**
   * 【2026-12-16】拖拽 / 拉框会话期间**冻结**的放置：手势层在会话开始时算一次传进来，
   * 会话期间不再随 frame.y 重新判定。缺省（null / undefined）才按当前矩形现算。
   * 见下方「为什么冻结」注释。
   */
  placementOverride?: GroupHeaderPlacement | null
  onRename: (groupId: string, name: string) => void
}

function GroupHeader({
  group,
  frame,
  visible,
  stroke,
  lineWidth,
  frameStyle,
  memberCount,
  childGroupCount,
  placementOverride,
  onRename,
}: GroupHeaderProps) {
  const [editing, setEditing] = useState(false)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const draftRef = useRef(group.name)

  // 徽章尺寸仍走 nodeDecorationScale 单一真源；组没有外观模板，只取派生尺寸。
  const { badgeStyle } = useMemo(
    () => getKnowledgeCardStyles({ headerFontSize: 11, borderRadius: 0 }),
    [],
  )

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

  /**
   * header 永远画在**框外**，绝不压住本组内容。
   *
   * 【2026-12-16 修】旧实现是「上方放不下就退回框内顶部」，于是把组拖到 row 0 / row 1
   * （缺省格 24px 高，header 28px ⇒ row 1 的 frame.y = 24 < 28）时，header 会跳进框内
   * 盖住本组内容第一行：用户看到「继续往上拖，header 不动、内容第一行消失；拖回第 2 行
   * 又回来」。现在改成两种放置：
   *   - above：frame.y ≥ header 高度 ⇒ 画在框外上方（缺省形态）；
   *   - below：上方没有画布空间（历史组 / 成员贴世界原点）⇒ 画在**框外下方**，
   *     描边改成下 / 左 / 右三边，组框外线的底边就是「内容 | header」的分界线。
   * 手势层同时保证用户拖不出 above 放不下的位置（见 planGroupHeaderMinRow）。
   *
   * 【为什么会话期间要冻结】放置只由 `frame.y` 派生，于是历史组（below）被往下拖到
   * row ≥ 2 的那一刻，header 会从框外下方「瞬移」到框外上方 —— 跳变正好是
   * `frame.height + header 高度`，用户看到的是「拖着拖着内容第一行突然消失」。
   * 手势层在会话开始时把本组与全部后代组的放置冻结下来（`placementOverride`），
   * 拖拽全程连续；松手落盘后才按最终矩形重新判定，header 这时归位到上方。
   * 判定本身仍只有 `planGroupHeaderPlacement` 这一个真源（渲染与 hover 共用）。
   */
  const placement = placementOverride ?? planGroupHeaderPlacement(frame.y, GROUP_HEADER_HEIGHT)
  const above = placement === 'above'
  const headerTop = above ? frame.y - GROUP_HEADER_HEIGHT : frame.y + frame.height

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
        top: headerTop,
        width: frame.width,
        height: GROUP_HEADER_HEIGHT,
        boxSizing: 'border-box',
        zIndex: 2,
        borderRadius: NODE_GROUP_FRAME_RADIUS_PX,
        background: 'var(--color-surface)',
        opacity: visible ? 1 : 0,
        visibility: visible ? 'visible' : 'hidden',
        pointerEvents: visible ? 'auto' : 'none',
        transition: 'opacity 75ms linear',
      }}
    >
      {/*
        外线：与组框外线同色同宽，只画三边，朝向随 placement 镜像。
        靠组框的那条边**故意不画** —— 组框外线就在那条线上，
        它就是「header | 组内容」的分界线，与组框完全同款。
      */}
      <div
        data-tm-group-header-frame=""
        style={{
          position: 'absolute',
          inset: 0,
          boxSizing: 'border-box',
          borderLeft: `${lineWidth}px solid ${stroke}`,
          borderRight: `${lineWidth}px solid ${stroke}`,
          ...(above
            ? { borderTop: `${lineWidth}px solid ${stroke}`, borderBottom: 'none' }
            : { borderTop: 'none', borderBottom: `${lineWidth}px solid ${stroke}` }),
          borderRadius: NODE_GROUP_FRAME_RADIUS_PX,
          pointerEvents: 'none',
        }}
      />
      {/* 内线：只有双线样式才画，向内留一个 gap；朝组框方向溢出一个 gap 与组框内线相接。 */}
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
                top: NODE_GROUP_FRAME_DOUBLE_GAP,
                bottom: -NODE_GROUP_FRAME_DOUBLE_GAP,
                borderTop: `${NODE_GROUP_FRAME_INNER_WIDTH}px solid ${stroke}`,
                borderBottom: 'none',
              }
              : {
                top: -NODE_GROUP_FRAME_DOUBLE_GAP,
                bottom: NODE_GROUP_FRAME_DOUBLE_GAP,
                borderTop: 'none',
                borderBottom: `${NODE_GROUP_FRAME_INNER_WIDTH}px solid ${stroke}`,
              }),
            borderLeft: `${NODE_GROUP_FRAME_INNER_WIDTH}px solid ${stroke}`,
            borderRight: `${NODE_GROUP_FRAME_INNER_WIDTH}px solid ${stroke}`,
            borderRadius: NODE_GROUP_FRAME_RADIUS_PX,
            pointerEvents: 'none',
          }}
        />
      )}
      <NodeHeader
        nodeId={group.id}
        label={group.name}
        titleLayout="horizontal"
        titleAlign="left"
        headerStyle={{ width: '100%' }}
        titleFieldStyle={{
          flex: '1 1 auto',
          minWidth: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'flex-start',
          textAlign: 'left',
          lineHeight: 1.3,
          fontSize: 'var(--font-size-xs)',
          color: 'var(--color-text-muted)',
        }}
        horizontalPadding={GROUP_HEADER_PADDING}
        height={GROUP_HEADER_HEIGHT}
        editing={editing}
        inputRef={inputRef}
        draftRef={draftRef}
        onDraftChange={(value) => { draftRef.current = value }}
        onStartEdit={startEdit}
        editTitleHint="双击重命名"
        onConfirmEdit={confirmEdit}
        onCancelEdit={cancelEdit}
        trailing={(
          <>
            <span
              data-tm-group-header-control=""
              data-tm-group-header-members=""
              title={`${memberCount} 个成员`}
              style={{
                ...badgeStyle,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                background: 'var(--color-accent)',
                color: 'var(--color-text-inverse)',
                fontWeight: 700,
                userSelect: 'none',
              }}
            >{memberCount}</span>
            {childGroupCount > 0 && (
              <span
                data-tm-group-header-control=""
                data-tm-group-header-children=""
                title={`${childGroupCount} 个子组`}
                style={{
                  ...badgeStyle,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  background: 'var(--color-hover-subtle)',
                  color: 'var(--color-text-muted)',
                  fontWeight: 700,
                  userSelect: 'none',
                }}
              >{childGroupCount}</span>
            )}
          </>
        )}
      />
    </div>
  )
}

export default memo(GroupHeader)
