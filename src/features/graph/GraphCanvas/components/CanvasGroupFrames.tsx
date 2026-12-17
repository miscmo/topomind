/**
 * 画布编组覆盖层的编排入口（只做组装，不含判定 / 手势 / 视觉细节）。
 *
 * 【模型】矩形是落盘真源，成员与嵌套层级全部由矩形几何派生。
 * 【选择层级 2026-12-11】组不再靠「瞄准一条边框线」选中：
 *   normal  —— 组退场，节点 / 连线 / 空白与新建节点照常，组对内容布局和展示零影响；
 *   scoped  —— 按住 Space，任意落点解析成所属最内层组（与内容密度、缩放无关）；
 *   selected—— 组选中模态，浅色蒙版接管组内指针事件，单击退出。
 * 层级状态机 / 落点分发 / 手势事务 / 渲染分别在 group/ 下各自成模块。
 * 【挂载】ViewportPortal 挂在 .react-flow__viewport 上，画在世界坐标里，
 * 与固定 / 自由两种平移模式无关，也不读任何画布层几何变量。
 */
import { memo, useEffect, useMemo } from 'react'
import { useGraphStore } from '../../../../stores/graphStore'
import { useGraphContext } from '../../../../contexts/GraphContext'
import { useGraphUiStore } from '../../../../stores/graphUiStore'
import { DEFAULT_CANVAS_GRID_SIZE } from '../../../../domain/graph/canvasGrid'
import {
  buildGroupMemberIndex,
  collectGroupLineage,
  isGroupHeaderPinned,
  resolveGroupParentId,
} from '../../../../domain/graph/nodeGroups'
import { resolveGroupAppearance } from '../../../../domain/style/groupStyleTemplate'
import { toGroupNodes } from '../../../../domain/graph/nodeGroupMembers'
import { useGroupScopeKey } from '../group/useGroupScopeKey'
import { useGroupGesture } from '../group/useGroupGesture'
import { useGroupHeaderState } from '../group/useGroupHeaderState'
import GroupScopeTint from '../group/GroupScopeTint'
import GroupFrameVisuals from '../group/GroupFrameVisuals'
import GroupContextMenu from '../group/GroupContextMenu'

export default memo(function CanvasGroupFrames({
  roomPath,
  onGroupMoveToRoom,
}: {
  roomPath: string
  /** 组右键「移动到房间…」：整组（含后代子组与成员）跨房间移动；缺省则菜单不渲染该项。 */
  onGroupMoveToRoom?: (groupId: string) => void
}) {
  const groups = useGraphStore((state) => state.groups)
  const nodes = useGraphStore((state) => state.nodes)
  const graph = useGraphContext()
  const grid = useGraphUiStore((s) => s.roomGrids[roomPath] ?? DEFAULT_CANVAS_GRID_SIZE)
  const groupStyleTemplate = useGraphUiStore((s) => s.groupStyleTemplate)
  const hasGroups = Object.keys(groups).length > 0
  const controller = useGroupScopeKey(hasGroups)
  const { dispatch, selectedGroupId, scopeHeld } = controller
  const gesture = useGroupGesture({ grid, dispatch, scopeHeld, selectedGroupId })
  const { menu, setMenu, resizePreview, moving, headerPlacements, startResize } = gesture
  // header 的 hover 命中面（成员数 / 子组数只在组菜单里算，header 不再派生徽章）。
  const { hoveredGroupId } = useGroupHeaderState({
    groups, grid, headerPlacements,
  })

  // 层级光标反馈：只在 scoped 态开 / 关时写一次 DOM 属性，不在 pointermove 里做任何命中。
  useEffect(() => {
    if (!scopeHeld) return
    const host = document.querySelector('.react-flow') as HTMLElement | null
    if (!host) return
    host.setAttribute('data-tm-group-scope', 'true')
    return () => { host.removeAttribute('data-tm-group-scope') }
  }, [scopeHeld])

  // 选中组被解散 / 房间切换后，收掉残留的选中态与菜单。
  useEffect(() => {
    if (selectedGroupId && !groups[selectedGroupId]) dispatch({ kind: 'exit' })
    if (menu && !groups[menu.groupId]) setMenu(null)
  }, [dispatch, menu, selectedGroupId, setMenu, groups])

  /**
   * 选中蒙版的矩形由渲染层自己派生（选中组的显示框，含框内标题区，与边框 / 命中面
   * 严格同一份），编排层不再重复算一遍。
   */
  const parentId = useMemo(
    () => (selectedGroupId ? resolveGroupParentId(groups, selectedGroupId) : undefined),
    [selectedGroupId, groups],
  )
  // 菜单展示的派生量统一在编排层算：成员数读显式归属，子组数读显式父子链。
  const menuInfo = useMemo(() => {
    if (!menu || !groups[menu.groupId]) return null
    const parent = resolveGroupParentId(groups, menu.groupId)
    // 边框样式走模板解析：组表显式值优先，缺省 = 跟随全局「编组样式」模板。
    const appearance = resolveGroupAppearance(groupStyleTemplate, groups[menu.groupId])
    return {
      name: groups[menu.groupId].name,
      memberCount: buildGroupMemberIndex(groups, toGroupNodes(nodes)).get(menu.groupId)?.length ?? 0,
      childCount: Math.max(0, collectGroupLineage(groups, menu.groupId).length - 1),
      parentName: parent ? groups[parent]?.name : undefined,
      frameStyle: appearance.frameStyle,
      frameStyleExplicit: appearance.frameStyleExplicit,
      headerPinned: isGroupHeaderPinned(groups[menu.groupId]),
    }
  }, [menu, groups, nodes, groupStyleTemplate])

  if (!hasGroups) return null

  return (
    <>
      <GroupScopeTint groups={groups} grid={grid} active={scopeHeld} excludeGroupId={selectedGroupId} />
      <GroupFrameVisuals
        groups={groups}
        grid={grid}
        selectedGroupId={selectedGroupId}
        scopeActive={scopeHeld}
        moving={moving}
        resizePreview={resizePreview}
        hoveredGroupId={hoveredGroupId}
        headerPlacements={headerPlacements}
        onRenameGroup={(groupId, name) => { void graph.renameGroup(groupId, name) }}
        onStartResize={startResize}
      />
      {menu && menuInfo && (
        <GroupContextMenu
          menu={menu}
          info={menuInfo}
          onRename={(name) => { void graph.renameGroup(menu.groupId, name) }}
          onStyle={(style) => { void graph.updateGroupFrameStyle(menu.groupId, style) }}
          onFollowTemplate={() => { void graph.clearGroupFrameStyle(menu.groupId) }}
          onDissolve={() => {
            dispatch({ kind: 'exit' })
            void graph.dissolveGroup(menu.groupId)
          }}
          onSelectParent={parentId ? () => dispatch({ kind: 'select', groupId: parentId }) : null}
          onToggleHeader={() => { void graph.setGroupHeaderVisible(menu.groupId, !menuInfo.headerPinned) }}
          onMoveToRoom={onGroupMoveToRoom ? () => onGroupMoveToRoom(menu.groupId) : null}
          onClose={() => setMenu(null)}
        />
      )}
    </>
  )
})
