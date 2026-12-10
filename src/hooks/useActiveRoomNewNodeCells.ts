/**
 * 当前活动房间的「新建节点默认占格」（React 侧唯一读取入口）。
 *
 * 真源是 `_config.json` 的 `roomNewNodeSizes`（roomKey → {columns, rows}），
 * 房间键与 `roomProfiles` / `roomCanvasPanModes` / `roomCanvasRulers` 严格同源。
 * 房间没有独立设置时返回 null，调用方回落到全局 `defaultNodeSize`。
 *
 * resolveRoomNewNodeCells 每次都会重建对象，这里用 useMemo 稳住引用，
 * 否则下游 useMemo([cells, …]) 每渲染都失效。
 */
import { useMemo } from 'react'
import { useTabStore } from '../stores/tabs/tabStore'
import { useGraphUiStore } from '../stores/graphUiStore'
import { resolveRoomNewNodeCells, type NewNodeCells } from '../domain/graph/roomNodeSize'

export function useActiveRoomNewNodeCells(): NewNodeCells | null {
  const roomPath = useTabStore((s) => s.getGraphSession(s.activeTabId ?? '')?.roomPath ?? '')
  const map = useGraphUiStore((s) => s.roomNewNodeSizes)
  return useMemo(() => resolveRoomNewNodeCells(map, roomPath), [map, roomPath])
}
