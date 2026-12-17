/**
 * 选中态写入的**唯一真源**：给定「谁该被选中」的判定函数，把整份选中集合
 * 替换成判定结果（增量写回，未变更节点保持原引用）。
 *
 * 【为什么抽出来】此前只有 selectionOperations 里的 applySelection 一份实现，
 * 于是「写选中态」事实上分成了两类调用者：
 *  - 点选 / 取消 / 选中子树 / 批量选中 → 走替换式（正确）；
 *  - 新建节点 → 绕开它，直接在 buildCreatedKnowledgeNode 里硬编码 `selected: true`
 *    再 append 进 nodes，是**加法**（别人的 selected 留着）。
 * 同一个「选中」语义出现两套口径，结果就是「选中 A → 右键空白新建 → A 与新节点同时选中」。
 * 现在任何写选中态的路径都必须经过这里，没有第二个入口。
 *
 * 只改运行时字段 `nodes[].selected`：不落盘、不进 undo、不记日志（调用方按需记内存步骤）。
 */
import { computeIncrementalNodes } from '../../domain/graph/incrementalNodes'
import { graphNodeIndexCache } from '../../stores/graphStore'
import type { GraphState } from '../../stores/graphStore'
import type { KnowledgeNode } from '../../types'

export function applyNodeSelection(
  storeApi: { getState: () => GraphState },
  shouldSelect: (node: KnowledgeNode) => boolean,
): boolean {
  const store = storeApi.getState()
  const changesById = new Map<string, boolean>()
  for (const node of store.nodes) {
    const selected = shouldSelect(node)
    if ((node.selected ?? false) !== selected) changesById.set(node.id, selected)
  }
  if (changesById.size === 0) return false
  const result = computeIncrementalNodes(store.nodes, changesById, (node, selected) => {
    if ((node.selected ?? false) === selected) return { changed: false, node }
    return { changed: true, node: { ...node, selected } }
  }, graphNodeIndexCache)
  if (!result) return false
  store.applySelectionChanges(result.nextNodes, result.changedNodes)
  return true
}
