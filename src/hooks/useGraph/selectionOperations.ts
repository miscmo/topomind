import { recordStep } from '../../core/traceBuffer'
import { computeIncrementalNodes } from '../../domain/graph/incrementalNodes'
import { graphNodeIndexCache } from '../../stores/graphStore'
import type { GraphState } from '../../stores/graphStore'
import type { KnowledgeNode } from '../../types'
import type { StoreApi } from 'zustand'

export interface SelectionOpsDeps {
  tabId: string
  storeApi: StoreApi<GraphState>
}

export function buildSelectionOperations(deps: SelectionOpsDeps) {
  const {
    storeApi,
  } = deps

  /**
   * 选中态只改 nodes[].selected（运行时字段，不落盘、不进 undo）。
   * 走增量构造 + store 的选中态专用通道：全图 Map 双扫与 zundo 的 O(N)
   * 快照比较都省掉，拖拽框选 / 连续点选时不再每帧重建整份 nodes 派生。
   * 语义与旧的 map + setNodes 逐字一致，只是替换真正变化的 K 个节点引用。
   */
  const applySelection = (shouldSelect: (node: KnowledgeNode) => boolean): boolean => {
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

  /** 单选：替换式选中一个节点。多选一律走 cellRangeSelection → selectNodeIds，不再有第二套语义。 */
  const selectNode = (nodeId: string) => {
    const changed = applySelection((node) => node.id === nodeId)

    // P7：选中态是运行时视图字段（不落盘、不进 undo），不是一条需要落盘的事实。
    // 只记内存步骤，异常 / 诊断包导出时按需 dump，避免一次点击写 3 条 node.select。
    recordStep({
      name: 'node.select',
      outcome: changed ? 'changed' : 'unchanged',
      params: { nodeId },
    })
  }

  const deselectNode = () => {
    applySelection(() => false)
  }

  /**
   * 替换式批量选中：只有 ids 里的节点保持选中，其余一律取消。
   * 与 selectNode / selectSubtree 同源（只改运行时 selected 字段、不落盘、不进 undo），
   * 给「按区域标出命中节点」这类预览辅助用。
   */
  const selectNodeIds = (nodeIds: readonly string[]) => {
    const ids = new Set(nodeIds)
    const changed = applySelection((node) => ids.has(node.id))
    recordStep({
      name: 'node.select',
      outcome: changed ? 'changed' : 'unchanged',
      params: { nodeIds: [...ids] },
    })
  }

  return {
    selectNode,
    deselectNode,
    selectNodeIds,
  }
}
