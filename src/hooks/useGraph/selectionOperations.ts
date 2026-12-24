import { hasActiveTrace, recordStep } from '../../core/traceBuffer'
import { applyNodeSelection } from './selectionCore'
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
   * 真正的写入收敛在 selectionCore.applyNodeSelection —— 新建节点等其它路径
   * 也必须走同一个替换式实现，不允许任何地方再做「加法式」写 selected。
   */
  const applySelection = (shouldSelect: (node: KnowledgeNode) => boolean): boolean =>
    applyNodeSelection(storeApi, shouldSelect)

  /** 单选：替换式选中一个节点。多选一律走 cellRangeSelection → selectNodeIds，不再有第二套语义。 */
  const selectNode = (nodeId: string) => {
    const changed = applySelection((node) => node.id === nodeId)

    // P7：选中态是运行时视图字段（不落盘、不进 undo），不是一条需要落盘的事实。
    // 只记内存步骤，异常 / 诊断包导出时按需 dump，避免一次点击写 3 条 node.select。
    if (hasActiveTrace()) {
      recordStep({
        name: 'node.select',
        outcome: changed ? 'changed' : 'unchanged',
        params: { nodeId },
      })
    }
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
    if (hasActiveTrace()) {
      recordStep({
        name: 'node.select',
        outcome: changed ? 'changed' : 'unchanged',
        params: { nodeIds: [...ids] },
      })
    }
  }

  return {
    selectNode,
    deselectNode,
    selectNodeIds,
  }
}
