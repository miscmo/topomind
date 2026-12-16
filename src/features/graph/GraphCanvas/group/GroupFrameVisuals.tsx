/**
 * 组边框 / 角手柄 / 组选中蒙版的渲染层（只读派生，不含任何判定与事务）。
 *
 * 【模型】矩形是落盘真源，边框画的就是它；双线**全部向内**，组外一像素都不占，
 * 因此换样式、加粗高亮都不会改变「谁算成员」。
 * 【层级】整层 --z-group-frames: 1001 高于 xyflow 选中节点；边框 / 角手柄 zIndex 2
 * 在蒙版（1）之上，保证主题色描边不被浅底色稀释、拉框手势不被蒙版吃掉。
 * 【直角】所有组覆盖层的圆角统一取 NODE_GROUP_FRAME_RADIUS_PX = 0：零留白下边框压在
 * 成员最外侧格线上，圆角会让四角缩回去、与格线错位并露出方角底色。
 */
import { memo, useMemo, useSyncExternalStore } from 'react'
import { ViewportPortal } from '@xyflow/react'
import {
  getGroupDropTargets,
  subscribeGroupDropTargets,
} from '../../../../domain/graph/groupDropTargetRuntime'
import {
  groupFramePixels,
  isGroupHeaderPinned,
  NODE_GROUP_FRAME_DOUBLE_GAP,
  NODE_GROUP_FRAME_INNER_WIDTH,
  NODE_GROUP_FRAME_OUTER_WIDTH,
  NODE_GROUP_FRAME_RADIUS_PX,
  normalizeNodeGroupFrameStyle,
  type GridSizeLike,
  type GroupCellRect,
  type GroupHeaderPlacement,
  type GroupPixelRect,
  type NodeGroup,
} from '../../../../domain/graph/nodeGroups'
import { CORNERS, HANDLE_SIZE, cornerStyle, type ResizeCorner } from './resize'
import GroupHeader from './GroupHeader'
import type { ResizePreview } from './useGroupGesture'

export default memo(function GroupFrameVisuals({
  groups,
  grid,
  selectedGroupId,
  scopeActive,
  overlayFrame,
  moving,
  resizePreview,
  hoveredGroupId,
  memberCounts,
  childGroupCounts,
  headerPlacements,
  onRenameGroup,
  onStartResize,
}: {
  groups: Readonly<Record<string, NodeGroup>>
  grid: GridSizeLike
  selectedGroupId: string | null
  /** 层级选择态：所有组边框主题色高亮加粗，明确「现在按下就能选组」。 */
  scopeActive: boolean
  overlayFrame: GroupPixelRect | null
  moving: boolean
  resizePreview: ResizePreview | null
  /** 指针当前落在哪个组内（宿主几何 hover，最内层）；null = 不在任何组内。 */
  hoveredGroupId: string | null
  /** groupId → 直接成员数（显式归属派生）。 */
  memberCounts: ReadonlyMap<string, number>
  /** groupId → 直接子组数（显式父子链派生）。 */
  childGroupCounts: ReadonlyMap<string, number>
  /**
   * 【2026-12-16】拖拽 / 拉框会话期间冻结的 header 放置（手势层传，null = 按矩形现算）。
   * 会话期间 header 不会在「框外下方 / 框外上方」之间瞬移。
   */
  headerPlacements?: ReadonlyMap<string, GroupHeaderPlacement> | null
  onRenameGroup: (groupId: string, name: string) => void
  onStartResize: (
    event: React.PointerEvent<HTMLElement>,
    groupId: string,
    corner: ResizeCorner,
    baseFrame: GroupCellRect,
  ) => void
}) {
  // 拖入高亮：订阅轻量运行时，只在目标组集合变化时重渲染，拖动逐帧零开销。
  const dropTargets = useSyncExternalStore(subscribeGroupDropTargets, getGroupDropTargets)
  const dropTargetSet = useMemo(() => new Set(dropTargets), [dropTargets])
  return (
    <ViewportPortal>
      {/*
        整层 pointer-events: none：正常模式下节点点击 / 拖拽零损伤；
        唯一例外是组选中后挂的逻辑蒙版，它自己开 pointer-events: auto。
      */}
      <div
        data-tm-group-frames=""
        className="pointer-events-none"
        style={{
          // z-index 只对定位元素生效：必须是 absolute，否则整层仍被选中节点盖住。
          // 零尺寸 + 原点对齐：子元素的绝对定位坐标系仍是 viewport 世界原点。
          position: 'absolute',
          left: 0,
          top: 0,
          width: 0,
          height: 0,
          zIndex: 'var(--z-group-frames)',
        }}
      >
        {Object.values(groups).map((group) => {
          const preview = resizePreview?.groupId === group.id ? resizePreview.frame : null
          const frame = groupFramePixels(preview ?? group.frame, grid)
          const isSelected = selectedGroupId === group.id
          const isDropTarget = dropTargetSet.has(group.id)
          const stroke = isSelected || scopeActive || isDropTarget
            ? 'var(--color-accent)'
            : 'var(--color-border-strong)'
          const frameStyle = normalizeNodeGroupFrameStyle(group.frameStyle)
          const outerWidth = frameStyle === 'solid'
            ? NODE_GROUP_FRAME_INNER_WIDTH
            : NODE_GROUP_FRAME_OUTER_WIDTH
          // header 外线与组框外线共用同一个数（含 scoped / 拖入高亮的加粗），不各算各的。
          const lineWidth = scopeActive || isDropTarget ? outerWidth + 1 : outerWidth
          return (
            <div key={group.id}>
              {/* 拖入提示：目标组整块泛起浅主题色 + 外线加粗，与松手落盘共用同一判定。
                  pointer-events:none，绝不遮挡正在拖动的节点手势。 */}
              {isDropTarget && (
                <div
                  data-tm-group-drop-target={group.id}
                  style={{
                    position: 'absolute',
                    left: frame.x,
                    top: frame.y,
                    width: frame.width,
                    height: frame.height,
                    background: 'var(--color-accent-soft)',
                    borderRadius: NODE_GROUP_FRAME_RADIUS_PX,
                    pointerEvents: 'none',
                    zIndex: 1,
                  }}
                />
              )}
              {/* 外线：贴框外沿，线宽向内（box-sizing: border-box），组外一像素都不占。 */}
              <div
                data-tm-group-frame=""
                data-tm-group-id={group.id}
                data-tm-group-style={frameStyle}
                style={{
                  position: 'absolute',
                  left: frame.x,
                  top: frame.y,
                  width: frame.width,
                  height: frame.height,
                  boxSizing: 'border-box',
                  border: `${lineWidth}px solid ${stroke}`,
                  borderRadius: NODE_GROUP_FRAME_RADIUS_PX,
                  // 描边要画在浅色蒙版之上：否则那 10% 的底色会把主题色边框稀释一层。
                  zIndex: 2,
                }}
              />
              {/* 内线：只有双线样式才画，向内留出间隙后再画一条。 */}
              {frameStyle === 'double' && (
                <div
                  data-tm-group-frame-inner=""
                  data-tm-group-id={group.id}
                  style={{
                    position: 'absolute',
                    left: frame.x + NODE_GROUP_FRAME_DOUBLE_GAP,
                    top: frame.y + NODE_GROUP_FRAME_DOUBLE_GAP,
                    width: Math.max(0, frame.width - NODE_GROUP_FRAME_DOUBLE_GAP * 2),
                    height: Math.max(0, frame.height - NODE_GROUP_FRAME_DOUBLE_GAP * 2),
                    boxSizing: 'border-box',
                    border: `${NODE_GROUP_FRAME_INNER_WIDTH}px solid ${stroke}`,
                    borderRadius: NODE_GROUP_FRAME_RADIUS_PX,
                    zIndex: 2,
                  }}
                />
              )}
              {isSelected && CORNERS.map((corner) => (
                <div
                  key={corner}
                  data-tm-group-resize-handle=""
                  data-tm-group-id={group.id}
                  className="nodrag"
                  style={{
                    position: 'absolute',
                    width: HANDLE_SIZE,
                    height: HANDLE_SIZE,
                    borderRadius: NODE_GROUP_FRAME_RADIUS_PX,
                    background: 'var(--color-accent)',
                    pointerEvents: 'auto',
                    touchAction: 'none',
                    // 高于 header（2）：nw / ne 手柄的上半格正好落在 header 带里，
                    // 同层级会被后绘制的 header 盖住、把「拉框」变成「拖整组」。
                    zIndex: 3,
                    ...cornerStyle(corner, frame),
                  }}
                  onPointerDownCapture={(event) => onStartResize(event, group.id, corner, preview ?? group.frame)}
                />
              ))}
              {/*
                统一 header：组的「选中 / 拖动整组 / 改名」显式入口。
                画在框外上方（不占 frame、不参与归属判定）。
                缺省**常驻**（与节点 header 一致）；只有组表里显式 showHeader === false
                才回到「指针进组 / 已选中 / 按住层级键才浮出」的临时态。
              */}
              <GroupHeader
                group={group}
                frame={frame}
                visible={isGroupHeaderPinned(group) || isSelected || scopeActive || hoveredGroupId === group.id}
                stroke={stroke}
                lineWidth={lineWidth}
                frameStyle={frameStyle}
                memberCount={memberCounts.get(group.id) ?? 0}
                childGroupCount={childGroupCounts.get(group.id) ?? 0}
                placementOverride={headerPlacements?.get(group.id) ?? null}
                onRename={onRenameGroup}
              />
            </div>
          )
        })}
        {/* 组选中 = 极浅主题色的逻辑蒙版：接指针事件、给整组染一层 --color-accent-soft，
            统一 grab/grabbing 光标。组内节点因此收不到 hover / click / drag。
            直角与外线一致；zIndex 1 < 边框线 / 角手柄 2。 */}
        {selectedGroupId && overlayFrame && (
          <div
            data-tm-group-selection-overlay=""
            data-tm-group-id={selectedGroupId}
            data-tm-group-overlay-cursor={moving ? 'grabbing' : 'grab'}
            className="nodrag nopan"
            style={{
              position: 'absolute',
              left: overlayFrame.x,
              top: overlayFrame.y,
              width: overlayFrame.width,
              height: overlayFrame.height,
              background: 'var(--color-accent-soft)',
              borderRadius: NODE_GROUP_FRAME_RADIUS_PX,
              pointerEvents: 'auto',
              cursor: moving ? 'grabbing' : 'grab',
              touchAction: 'none',
              zIndex: 1,
            }}
          />
        )}
      </div>
    </ViewportPortal>
  )
})
