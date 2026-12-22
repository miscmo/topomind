/**
 * 画布删除快捷键（Backspace / Delete）的纯决策真源。
 *
 * 【为什么单独拆出来】焦点守卫与目标解析本身与 React / DOM 无关，独立成零依赖模块，
 * 门禁脚本可以在 Node 里直接跑用例；hook 只负责从 DOM / store 读取事实并转发动作。
 */

/** 决定「这次 Backspace / Delete 是否必须让位」的事实快照。 */
export interface CanvasDeleteGuardFacts {
  /** 焦点落在输入类控件（input / textarea / select / contenteditable） */
  editableTarget: boolean
  /** 焦点在画布 shortcut scope 之外（左右栏 / 对话框 / 其它视图） */
  outsideCanvasScope: boolean
  /** 有活跃的白板容器表面（Excalidraw 等），键盘归容器自己 */
  activeContainerSurface: boolean
  /** 浮层栈非空（右键菜单 / 下拉 / 浮窗） */
  overlayOpen: boolean
  /** 确认对话框可见 */
  confirmDialogOpen: boolean
}

/**
 * 任一让位条件成立即拦截，绝不在这些状态下删节点 / 删连线：
 * 输入框里按退格不能变成删画布对象；菜单打开时 Backspace 不能穿透到下层。
 */
export function shouldBlockCanvasDeleteShortcut(facts: CanvasDeleteGuardFacts): boolean {
  return facts.editableTarget
    || facts.outsideCanvasScope
    || facts.activeContainerSurface
    || facts.overlayOpen
    || facts.confirmDialogOpen
}

/** 删除快捷键要作用的目标。 */
export type CanvasDeleteTarget =
  | { kind: 'edge'; edgeId: string }
  | { kind: 'nodes'; nodeIds: string[] }
  | { kind: 'none' }

export interface CanvasDeleteTargetInput {
  /** 当前高亮的连线（useGraphUiStore.selectedEdgeId） */
  selectedEdgeId: string | null
  /** 该 id 是否仍在当前房间的连线表里（防已删 / 跨房间的陈旧选中） */
  edgeExists: (edgeId: string) => boolean
  /** 当前选中节点集合（graphStore.selectedNodeIds） */
  selectedNodeIds: readonly string[]
}

/**
 * 目标解析：
 *  - 连接选中优先：点连线时 onEdgeClick 已清空节点选中，两者正常不会共存；
 *    若因竞态并存，以当前高亮且仍存在的连线为准；
 *  - 其次节点选中集合：去重后空 → none，1 个走单删确认，多个走批量确认。
 */
export function resolveCanvasDeleteTarget(input: CanvasDeleteTargetInput): CanvasDeleteTarget {
  if (input.selectedEdgeId && input.edgeExists(input.selectedEdgeId)) {
    return { kind: 'edge', edgeId: input.selectedEdgeId }
  }
  const nodeIds = [...new Set(input.selectedNodeIds.filter((id) => id.length > 0))]
  if (nodeIds.length === 0) return { kind: 'none' }
  return { kind: 'nodes', nodeIds }
}
