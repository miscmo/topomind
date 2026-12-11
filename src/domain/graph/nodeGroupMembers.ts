/**
 * xyflow 运行时节点 → 领域层 GroupNodeLike 的唯一适配点。
 *
 * 归属落盘在 `node.data.groupId`，领域层刻意不认识 xyflow 的 data 结构；
 * 这里只做一次显式字段投影（类型导入，运行时零依赖），避免每个消费方各写一份
 * `{...node, groupId: node.data.groupId}` 而复制整份节点对象。
 */
import type { KnowledgeNode } from '../../types'
import type { GroupNodeLike } from './nodeGroups'

export function toGroupNodes(nodes: readonly KnowledgeNode[]): GroupNodeLike[] {
  return nodes.map((node) => ({
    id: node.id,
    position: node.position,
    groupId: typeof node.data.groupId === 'string' ? node.data.groupId : undefined,
    width: node.width ?? null,
    height: node.height ?? null,
    measured: node.measured ?? null,
    initialWidth: node.initialWidth ?? null,
    initialHeight: node.initialHeight ?? null,
  }))
}
