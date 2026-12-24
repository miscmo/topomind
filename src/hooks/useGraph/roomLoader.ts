import type { GraphMeta } from '../../core/storage'
import type { KnowledgeEdge, KnowledgeNode } from '../../types'
import { resolveRoomChildRef } from '../../domain/graph/path-utils'
import { normalizeCanvasGridSize, rescaleNodesToGrid, type CanvasGridSize } from '../../domain/graph/canvasGrid'
import { isGraphMetaNormalized, markGraphMetaNormalized } from '../../domain/graph/normalizeGraphMeta'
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

function pixelsAlignedToGrid(value: unknown, cell: number, minSteps: number): boolean {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false
  const steps = Math.max(minSteps, Math.round(value / cell))
  const expected = (steps === 0 ? 0 : steps) * cell
  return value === expected
}

/** 只读扫描：房间已经是整格时直接复用原 meta，避免每次打开都全量克隆/重算节点。 */
function metaNodesAlignedToGrid(meta: GraphMeta, grid: CanvasGridSize): boolean {
  for (const node of Object.values(meta.nodes ?? {})) {
    if (node.position) {
      if (!pixelsAlignedToGrid(node.position.x, grid.width, Number.NEGATIVE_INFINITY)) return false
      if (!pixelsAlignedToGrid(node.position.y, grid.height, Number.NEGATIVE_INFINITY)) return false
    }
    if (node.width !== (node.width ?? grid.width)) return false
    if (!pixelsAlignedToGrid(node.width, grid.width, 1)) return false
    if (!pixelsAlignedToGrid(node.height, grid.height, 1)) return false
  }
  return true
}

/**
 * 惰性对齐：房间打开时按「该房间自己的格子尺寸」把节点吸附到整格。
 * 从 = 到 = 房间 grid，所以只做 round 取整，不改变格数含义；已经是整格的房间
 * 完全幂等。旧档没有 grid 字段时按缺省 30×24 解释，不做全库迁移。
 */
function alignMetaNodesToGrid(meta: GraphMeta, grid: CanvasGridSize): { meta: GraphMeta; aligned: boolean } {
  const entries = Object.entries(meta.nodes ?? {})
  if (entries.length === 0) return { meta: { ...meta, grid }, aligned: false }
  if (metaNodesAlignedToGrid(meta, grid)) {
    const gridMatches = meta.grid?.width === grid.width && meta.grid?.height === grid.height
    if (gridMatches) return { meta, aligned: false }
    const nextMeta = { ...meta, grid }
    if (isGraphMetaNormalized(meta)) markGraphMetaNormalized(nextMeta)
    return { meta: nextMeta, aligned: false }
  }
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
  const nextMeta = { ...meta, grid, nodes }
  if (isGraphMetaNormalized(meta)) markGraphMetaNormalized(nextMeta)
  return { meta: nextMeta, aligned }
}

export async function loadRoomGraph(
  storage: RoomLoaderStorage,
  dirPath: string,
  kbPath: string
): Promise<LoadedRoomGraph> {
  const rawMeta = await storage.readLayout(dirPath)
  const grid = normalizeCanvasGridSize(rawMeta.grid)
  const { meta, aligned: gridAligned } = alignMetaNodesToGrid(rawMeta, grid)
  const nodeEntries = Object.entries(meta.nodes ?? {})
  const roomPaths = nodeEntries.map(([nodeId, node]) => (
    resolveRoomChildRef(dirPath, node.card?.ref || node.id || nodeId)
  ))
  const summaries = roomPaths.length > 0
    ? await storage.readRoomNodeSummaries(roomPaths)
    : {}
  const savedPositions: Record<string, { x: number; y: number }> = {}
  for (let i = 0; i < nodeEntries.length; i += 1) {
    const position = summaries[roomPaths[i]]?.position
    if (position) savedPositions[nodeEntries[i][0]] = position
  }

  // 归一化读盘产物直接进入 buildNodes / buildEdges（marker 快路径），不再先构造
  // 一份中间 RoomGraph；未归一化的调用方仍由两个构建函数内部回落旧转换路径。
  return {
    meta,
    grid,
    gridAligned,
    savedPositions,
    // 组表已在 normalizeGraphMeta 里归一化（矩形脏值 / 父子环 / 悬挂父引用）。
    // 留白老档的「收紧到成员包围盒」在 useGraphRoomLoader 应用最终节点布局时做。
    groups: meta.groups ?? {},
    nodes: buildNodes(dirPath, meta, summaries, kbPath),
    edges: buildEdges(meta, dirPath),
  }
}
