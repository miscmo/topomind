/**
 * 右键节点时的选中态决策（唯一真源）。
 *
 * 旧实现在 onNodeContextMenu 里无条件 selectNode(node.id)，会把 nodes[].selected
 * 重置成单选 —— 框选 / 选中子树 / Shift 点选之后一右键，「多选模式」就没了，
 * 批量移动只剩一个节点。
 *
 * 语义：右键落在已有选中集合内 → 保留整批；落在集合外 → 切到单选该节点。
 * 抽成纯函数是为了让专项验证能直接真跑这条分支，而不是只靠源码字符串断言。
 */
export function shouldResetSelectionOnContextMenu(
  selectedIds: readonly string[],
  nodeId: string,
): boolean {
  return !selectedIds.includes(nodeId)
}

/** 节点右键菜单里「编组」项的作用域：整批冻结选区，还是只编右键那一个节点。 */
export type ContextMenuGroupScope = 'selection' | 'node'

/**
 * 编组动作取哪一份集合的唯一真源（与上一条决策配套）。
 *
 * 旧实现在节点菜单里恒传 `onGroupSelection([targetId])`，而文案却按
 * `selectedCount` 显示「编组选中 N 个节点」：Shift 多选后右键其中一个节点，
 * 界面承诺编组整批，落盘却只有一个节点（还恰好是右键那个）。
 *
 * 语义：右键落在多选集合内 → 用打开菜单时冻结的 selectedIds 编组整批；
 * 落在集合外 / 只有单选 → 只编右键这一个节点（此时节点可能根本没进 selectedIds）。
 * 抽成纯函数是为了让专项验证真跑这条分支，而不是只靠源码字符串断言。
 */
export function resolveContextMenuGroupScope(
  selectedCount: number,
  targetInSelection: boolean,
): ContextMenuGroupScope {
  return targetInSelection && selectedCount > 1 ? 'selection' : 'node'
}
