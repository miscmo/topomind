/**
 * 节点边框（画布格线状描边）重合边融合。
 *
 * 节点卡片按整格摆放时，相邻两个节点的公共边端点完全相同：
 * 左节点的右边与右节点的左边、上节点的下边与下节点的上边会各自画一遍。
 * 这里按「无序端点对」把所有节点的四条边分组：
 *  - 同一端点对只保留一个绘制者（胜出节点），其余节点的该边在描边层裁掉；
 *  - 胜出优先级遵循画布叠放顺序：选中节点抬层（zIndex 1000）优先，其余按
 *    节点数组靠后的（后设置 / 后挂载）生效；
 *  - 只处理水平 / 垂直的节点边框；节点是轴对齐矩形，不引入曲线。
 */
import type { Node } from '@xyflow/react'

export type NodeBorderSide = 'top' | 'right' | 'bottom' | 'left'

const SIDES: readonly NodeBorderSide[] = ['top', 'right', 'bottom', 'left']
const SELECTED_PRIORITY = 1_000_000_000
const round = (value: number) => Math.round(value * 1000) / 1000

function readNodeBoxSize(node: Node): { width: number; height: number } {
  const width = Number(node.width ?? node.measured?.width ?? node.initialWidth ?? 120)
  const height = Number(node.height ?? node.measured?.height ?? node.initialHeight ?? 48)
  return {
    width: Number.isFinite(width) && width > 0 ? width : 120,
    height: Number.isFinite(height) && height > 0 ? height : 48,
  }
}

function endpointKey(x1: number, y1: number, x2: number, y2: number): string {
  const ax = round(x1)
  const ay = round(y1)
  const bx = round(x2)
  const by = round(y2)
  const forward = ax < bx || (ax === bx && ay <= by)
  return forward ? `${ax},${ay}|${bx},${by}` : `${bx},${by}|${ax},${ay}`
}

/**
 * 计算每个节点需要裁掉的共享边框方向（逗号分隔，如 `right,bottom`）。
 * 没有共享侧的节点不出现在返回 Map 中。
 */
export function computeHiddenNodeBorderSides(nodes: readonly Node[]): Map<string, string> {
  const groups = new Map<string, {
    winnerId: string
    winnerScore: number
    members: Array<{ id: string; side: NodeBorderSide }>
  }>()
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index]
    if (node.hidden) continue
    const position = node.position
    if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) continue
    const { width, height } = readNodeBoxSize(node)
    const x = position.x
    const y = position.y
    const score = (node.selected === true ? SELECTED_PRIORITY : 0) + index
    const sides: Array<[NodeBorderSide, number, number, number, number]> = [
      ['top', x, y, x + width, y],
      ['right', x + width, y, x + width, y + height],
      ['bottom', x, y + height, x + width, y + height],
      ['left', x, y, x, y + height],
    ]
    for (const [side, x1, y1, x2, y2] of sides) {
      if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) continue
      if (Math.abs(x2 - x1) < 0.001 && Math.abs(y2 - y1) < 0.001) continue
      const key = endpointKey(x1, y1, x2, y2)
      const group = groups.get(key)
      if (!group) {
        groups.set(key, { winnerId: node.id, winnerScore: score, members: [{ id: node.id, side }] })
        continue
      }
      group.members.push({ id: node.id, side })
      if (score > group.winnerScore) {
        group.winnerScore = score
        group.winnerId = node.id
      }
    }
  }
  const hiddenByNode = new Map<string, Set<NodeBorderSide>>()
  for (const group of groups.values()) {
    if (group.members.length <= 1) continue
    for (const member of group.members) {
      if (member.id === group.winnerId) continue
      let set = hiddenByNode.get(member.id)
      if (!set) {
        set = new Set<NodeBorderSide>()
        hiddenByNode.set(member.id, set)
      }
      set.add(member.side)
    }
  }
  const result = new Map<string, string>()
  for (const [id, set] of hiddenByNode) {
    const hidden = SIDES.filter((side) => set.has(side))
    if (hidden.length > 0) result.set(id, hidden.join(','))
  }
  return result
}
