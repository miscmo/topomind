/**
 * 组感知态（scoped 层级）的淡色面：让「组是一块二维容器」看得见。
 *
 * 【层级契约】必须是**独立 ViewportPortal + 负 z-index**（--z-group-scope-tint）。
 * 边框层 --z-group-frames: 1001 高于 xyflow 选中节点（1000），它自己创建了
 * stacking context，子元素跑不到节点之下；因此淡色面单独成层，用负值稳定落在
 * .react-flow__nodes（z-index:auto）与节点之下，不受 portal 的 DOM 顺序影响。
 *
 * 【零影响】不接指针事件、不占布局、不遮节点内容；只在按住层级键时出现，
 * 底色与选中蒙版同为 --color-accent-soft，靠 opacity 由淡到浓，语义连续。
 */
import { memo } from 'react'
import { CanvasViewportPortal } from '../components/CanvasLayerPortals'
import {
  groupFramePixels,
  NODE_GROUP_FRAME_RADIUS_PX,
  type GridSizeLike,
  type NodeGroup,
} from '../../../../domain/graph/nodeGroups'

export default memo(function GroupScopeTint({
  groups,
  grid,
  active,
  excludeGroupId,
}: {
  groups: Readonly<Record<string, NodeGroup>>
  grid: GridSizeLike
  active: boolean
  excludeGroupId: string | null
}) {
  if (!active) return null
  return (
    <CanvasViewportPortal>
      <div
        data-tm-group-scope-tint=""
        className="pointer-events-none"
        style={{ position: 'absolute', left: 0, top: 0, width: 0, height: 0, zIndex: 'var(--z-group-scope-tint)' }}
      >
        {Object.values(groups).map((group) => {
          if (group.id === excludeGroupId) return null
          const frame = groupFramePixels(group.frame, grid)
          return (
            <div
              key={group.id}
              data-tm-group-tint={group.id}
              style={{
                position: 'absolute',
                left: frame.x,
                top: frame.y,
                width: frame.width,
                height: frame.height,
                background: 'var(--color-accent-soft)',
                opacity: 0.45,
                borderRadius: NODE_GROUP_FRAME_RADIUS_PX,
                pointerEvents: 'none',
              }}
            />
          )
        })}
      </div>
    </CanvasViewportPortal>
  )
})
