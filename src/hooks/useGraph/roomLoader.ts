import type { GraphMeta } from '../../core/storage'
import type { KnowledgeEdge, KnowledgeNode } from '../../types'
import { resolveRoomChildRef } from '../../domain/graph/path-utils'
import { graphMetaToRoomGraph } from '../../domain/graph/graphMapper'
import { normalizeCanvasGridSize, rescaleNodesToGrid, type CanvasGridSize } from '../../domain/graph/canvasGrid'
import type { NodeGroup } from '../../domain/graph/nodeGroups'
import { buildEdges, buildNodes } from './graphBuilder'

export interface RoomLoaderStorage {
  readLayout: (dirPath: string) => Promise<GraphMeta>
  readRoomNodeSummaries: (roomPaths: string[]) => Promise<Record<string, {
    position?: { x: number; y: number }
    childCount: number
    hasDetail: boolean
  }>>
}

export interface LoadedRoomGraph {
  meta: GraphMeta
  nodes: KnowledgeNode[]
  edges: KnowledgeEdge[]
  savedPositions: Record<string, { x: number; y: number }>
  /** 房间自己的格子尺寸；旧档没有 grid 时按 30×24 解释 */
  grid: CanvasGridSize
  /** 本次打开是否把存量非整格节点对齐过（惰性迁移，幂等） */
  gridAligned: boolean
  /** 房间级组表；旧档没有该字段时为空表，行为与现状一致。 */
  groups: Record<string, NodeGroup>
}

/**
 * 惰性对齐：房间打开时按「该房间自己的格子尺寸」把节点吸附到整格。
 * 从 = 到 = 房间 grid，所以只做 round 取整，不改变格数含义；已经是整格的房间
 * 完全幂等。旧档没有 grid 字段时按缺省 30×24 解释，不做全库迁移。
 */
function alignMetaNodesToGrid(meta: GraphMeta, grid: CanvasGridSize): { meta: GraphMeta; aligned: boolean } {
  const entries = Object.entries(meta.nodes ?? {})
  if (entries.length === 0) return { meta: { ...meta, grid }, aligned: false }
  const alignedNodes = rescaleNodesToGrid(entries.map(([, node]) => node), grid, grid)
  let aligned = false
  const nodes: GraphMeta['nodes'] = {}
  entries.forEach(([id, node], index) => {
    const next = alignedNodes[index]
    nodes[id] = next
    if (
      next.width !== node.width
      || next.height !== node.height
      || next.position?.x !== node.position?.x
      || next.position?.y !== node.position?.y
    ) aligned = true
  })
  return { meta: { ...meta, grid, nodes }, aligned }
}

export async function loadRoomGraph(
  storage: RoomLoaderStorage,
  dirPath: string,
  kbPath: string
): Promise<LoadedRoomGraph> {
  const rawMeta = await storage.readLayout(dirPath)
  const grid = normalizeCanvasGridSize(rawMeta.grid)
  const { meta, aligned: gridAligned } = alignMetaNodesToGrid(rawMeta, grid)
  const roomPaths = Object.entries(meta.nodes ?? {}).map(([nodeId, node]) => (
    resolveRoomChildRef(dirPath, node.card?.ref || node.id || nodeId)
  ))
  const summaries = roomPaths.length > 0
    ? await storage.readRoomNodeSummaries(roomPaths)
    : {}
  const savedPositions = Object.fromEntries(
    Object.entries(meta.nodes ?? {}).flatMap(([nodeId, node]) => {
      const roomPath = resolveRoomChildRef(dirPath, node.card?.ref || node.id || nodeId)
      const position = summaries[roomPath]?.position
      return position ? [[nodeId, position]] : []
    })
  )

  // 一次转换同时喂给 buildNodes / buildEdges：旧实现各调一次，等于把
  // 1469 节点 + 1427 边的全量 GraphMeta→RoomGraph 转换白跑一遍。
  const roomGraph = graphMetaToRoomGraph(dirPath, meta)
  return {
    meta,
    grid,
    gridAligned,
    savedPositions,
    // 组表已在 normalizeGraphMeta 里归一化（矩形脏值 / 父子环 / 悬挂父引用）。
    // 留白老档的「收紧到成员包围盒」在 useGraphRoomLoader 应用最终节点布局时做。
    groups: meta.groups ?? {},
    nodes: buildNodes(dirPath, meta, summaries, kbPath, roomGraph),
    edges: buildEdges(meta, dirPath, roomGraph),
  }
}
