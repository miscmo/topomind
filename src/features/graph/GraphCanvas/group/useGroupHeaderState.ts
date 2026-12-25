/**
 * 组 header 的运行时派生量：hover 命中的组。
 *
 * 【为什么单独成模块】编排组件（CanvasGroupFrames）必须保持薄（门禁限 140 行）；
 * header 的 hover 订阅属于「组的展示派生」，与手势 / 事务无关。
 *
 * 【2026-12-17】标题里的成员数 / 子组数徽章已按需求移除：header 只渲染组名，
 * 计数派生整体删除（成员数仍由编排层在组右键菜单里按显式归属算）。
 *
 * 【hover 命中面】= **显示框**（落盘 frame 向上扩标题行，`planGroupDisplayFrame`）。
 * 标题区在框内，因此一次 `resolveGroupAtPoint(..., headerRows)` 就覆盖「标题区 + 组内容」；
 * 只有「上方放不下整条标题」的组（标题退到框外下方）才需要额外的上移探查兜底。
 * 命中判定始终复用 `resolveGroupAtPoint` 这个唯一几何真源，不另写一份含 header 的判定。
 *
 * 【为什么用 ref 存最新组表】拖组逐帧改组表；若订阅 effect 依赖 groups，
 * 每帧都会卸载 / 重装监听器并丢掉 hover 状态。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useReactFlow } from '../native/nativeFlow'
import {
  groupFramePixels,
  planGroupHeaderBandRows,
  planGroupHeaderBandHeight,
  planGroupHeaderPlacement,
  resolveGroupAtPoint,
  type GridSizeLike,
  type GroupHeaderPlacement,
  type NodeGroup,
} from '../../../../domain/graph/nodeGroups'
import { subscribeGroupHover } from './groupHoverTracker'
import { GROUP_HEADER_HEIGHT } from './GroupHeader'
import { addCanvasReadingModeListener, isCanvasReadingModeActive } from '../model/canvasReadingMode'

export interface GroupHeaderState {
  /** 指针当前落在哪个组内（最内层）；null = 不在任何组内。 */
  hoveredGroupId: string | null
}

export function useGroupHeaderState(options: {
  groups: Readonly<Record<string, NodeGroup>>
  grid: GridSizeLike
  /**
   * 【2026-12-16】拖拽 / 拉框会话期间冻结的 header 放置（手势层传，null = 无会话）。
   * 命中面必须与渲染层用**同一个**放置，否则会话期间 header 画在下方、hover 却按上方探。
   */
  headerPlacements?: ReadonlyMap<string, GroupHeaderPlacement> | null
}): GroupHeaderState {
  const { groups, grid, headerPlacements } = options
  const reactFlow = useReactFlow()
  // 房间一个组都没有时，hover 判定恒为 miss：不必每帧做屏幕→世界换算。
  const hasGroups = useMemo(() => Object.keys(groups).length > 0, [groups])
  const latestRef = useRef({ groups, grid, reactFlow, headerPlacements, hasGroups })
  useEffect(() => {
    latestRef.current = { groups, grid, reactFlow, headerPlacements, hasGroups }
  }, [groups, grid, reactFlow, headerPlacements, hasGroups])

  const [hoveredGroupId, setHoveredGroupId] = useState<string | null>(null)
  useEffect(() => subscribeGroupHover((point) => {
    if (!point) return null
    // 阅读模式：节点 / 组覆盖层整层不接指针（CSS pointer-events:none），
    // 隐藏态 header 不参与 hover 浮出，避免读取期间视觉闪动。
    if (isCanvasReadingModeActive()) return null
    const latest = latestRef.current
    // 【2026-12-19 热帧降本】screenToFlowPosition 每次都要读画布包围盒，而 hover
    // 跟踪器在拖节点 / 平移期间每帧 rAF 都会调用一次；空组房间直接判不命中。
    if (!latest.hasGroups) return null
    const flow = latest.reactFlow.screenToFlowPosition(point)
    /**
     * 【2026-12-17 方案 3】主命中面 = **显示框**（落盘 frame 向上扩标题行）：
     * 标题区在框内，一次探查即可覆盖「标题区 + 组内容」，不再需要「落点下移一个
     * header 高度」的二次探查。
     * （会话期间被冻结成 below 的组，其上方扩出的那一行此时并没有画标题 —— 但那只
     * 发生在拖拽会话内，hover 反馈本就不参与事务，判定放宽不影响落盘与选中。）
     */
    const headerRows = planGroupHeaderBandRows(latest.grid)
    const hit = resolveGroupAtPoint(flow, latest.groups, latest.grid, headerRows)
    if (hit) return hit
    // 框外下方只发生在「上方没有画布空间」的组上（frame.row < headerRows）。
    // 必须带上这个限定：否则指针落在任意组的下沿外一个 header 高度内都会误判成 hover，
    // 隐藏态的 header 会被凭空浮出来。判定与渲染层共用 planGroupHeaderPlacement
    // （分界用标题区高度 = 1 行），并尊重会话期间冻结的放置。
    const below = resolveGroupAtPoint(
      { x: flow.x, y: flow.y - GROUP_HEADER_HEIGHT },
      latest.groups,
      latest.grid,
    )
    if (!below) return null
    const frame = latest.groups[below]?.frame
    if (!frame) return null
    const placement = latest.headerPlacements?.get(below)
      ?? planGroupHeaderPlacement(
        groupFramePixels(frame, latest.grid).y,
        planGroupHeaderBandHeight(latest.grid),
      )
    return placement === 'below' ? below : null
  }, setHoveredGroupId), [])

  // 进入阅读模式时指针直接停止命中覆盖层：无需等下一次 pointermove，立即清掉
  // 已悬停组的 header，避免隐藏态 header 在阅读模式下残留可见。
  useEffect(() => addCanvasReadingModeListener((activeReading) => {
    if (activeReading) setHoveredGroupId(null)
  }), [])

  return { hoveredGroupId }
}
