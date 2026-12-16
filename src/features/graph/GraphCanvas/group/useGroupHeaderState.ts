/**
 * 组 header 的运行时派生量：hover 命中的组 + 成员数 / 子组数。
 *
 * 【为什么单独成模块】编排组件（CanvasGroupFrames）必须保持薄（门禁限 140 行）；
 * header 的 hover 订阅与派生量都属于「组的展示派生」，与手势 / 事务无关。
 *
 * 【hover 命中面】= 组框矩形 ∪ header 条。header 画在框**外**（缺省在上方，上方没有
 * 画布空间的历史组在下方），因此把落点分别下移 / 上移一个 header 高度再查一次即可
 * 复用 `resolveGroupAtPoint` 这个唯一几何真源，不另写一份「含 header 的命中判定」。
 *
 * 【为什么用 ref 存最新组表】拖组逐帧改组表；若订阅 effect 依赖 groups，
 * 每帧都会卸载 / 重装监听器并丢掉 hover 状态。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useReactFlow } from '@xyflow/react'
import type { KnowledgeNode } from '../../../../types'
import {
  buildGroupMemberIndex,
  collectDirectChildGroupIds,
  groupFramePixels,
  planGroupHeaderPlacement,
  resolveGroupAtPoint,
  type GridSizeLike,
  type GroupHeaderPlacement,
  type NodeGroup,
} from '../../../../domain/graph/nodeGroups'
import { toGroupNodes } from '../../../../domain/graph/nodeGroupMembers'
import { subscribeGroupHover } from './groupHoverTracker'
import { GROUP_HEADER_HEIGHT } from './GroupHeader'

export interface GroupHeaderState {
  /** 指针当前落在哪个组内（最内层）；null = 不在任何组内。 */
  hoveredGroupId: string | null
  /** groupId → 直接成员数（显式归属派生）。 */
  memberCounts: ReadonlyMap<string, number>
  /** groupId → 直接子组数（显式父子链派生）。 */
  childGroupCounts: ReadonlyMap<string, number>
}

export function useGroupHeaderState(options: {
  groups: Readonly<Record<string, NodeGroup>>
  nodes: readonly KnowledgeNode[]
  grid: GridSizeLike
  /**
   * 【2026-12-16】拖拽 / 拉框会话期间冻结的 header 放置（手势层传，null = 无会话）。
   * 命中面必须与渲染层用**同一个**放置，否则会话期间 header 画在下方、hover 却按上方探。
   */
  headerPlacements?: ReadonlyMap<string, GroupHeaderPlacement> | null
}): GroupHeaderState {
  const { groups, nodes, grid, headerPlacements } = options
  const reactFlow = useReactFlow()
  const latestRef = useRef({ groups, grid, reactFlow, headerPlacements })
  useEffect(() => {
    latestRef.current = { groups, grid, reactFlow, headerPlacements }
  }, [groups, grid, reactFlow, headerPlacements])

  const [hoveredGroupId, setHoveredGroupId] = useState<string | null>(null)
  useEffect(() => subscribeGroupHover((point) => {
    if (!point) return null
    const latest = latestRef.current
    const flow = latest.reactFlow.screenToFlowPosition(point)
    // 框外上方（缺省放置）：落点下移一个 header 高度即可复用唯一几何真源。
    const above = resolveGroupAtPoint(flow, latest.groups, latest.grid)
      ?? resolveGroupAtPoint(
        { x: flow.x, y: flow.y + GROUP_HEADER_HEIGHT },
        latest.groups,
        latest.grid,
      )
    if (above) return above
    // 框外下方只发生在「上方没有画布空间」的组上（frame.y < header 高度）。
    // 必须带上这个限定：否则指针落在任意组的下沿外 28px 内都会误判成 hover，
    // 隐藏态的 header 会被凭空浮出来。判定与渲染层共用 planGroupHeaderPlacement，
    // 并尊重会话期间冻结的放置。
    const below = resolveGroupAtPoint(
      { x: flow.x, y: flow.y - GROUP_HEADER_HEIGHT },
      latest.groups,
      latest.grid,
    )
    if (!below) return null
    const frame = latest.groups[below]?.frame
    if (!frame) return null
    const placement = latest.headerPlacements?.get(below)
      ?? planGroupHeaderPlacement(groupFramePixels(frame, latest.grid).y, GROUP_HEADER_HEIGHT)
    return placement === 'below' ? below : null
  }, setHoveredGroupId), [])

  const memberCounts = useMemo(() => {
    const index = buildGroupMemberIndex(groups, toGroupNodes(nodes))
    const counts = new Map<string, number>()
    for (const id of Object.keys(groups)) counts.set(id, index.get(id)?.length ?? 0)
    return counts
  }, [groups, nodes])

  const childGroupCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const id of Object.keys(groups)) counts.set(id, collectDirectChildGroupIds(groups, id).length)
    return counts
  }, [groups])

  return { hoveredGroupId, memberCounts, childGroupCounts }
}
