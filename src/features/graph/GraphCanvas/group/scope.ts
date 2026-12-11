/**
 * 组选择层级状态机（零 import 纯函数，可被静态门禁直接打包真跑）。
 *
 * 【心智模型】画布有三种选择层级，切换靠「模式」而不是「瞄准某个几何部位」：
 *   normal   —— 组完全退场，节点 / 连线 / 空白照常；
 *   scoped   —— 空格按住，任意落点都解析成「所属最内层组」；
 *   selected —— 组选中模态，浅色蒙版接管组内一切指针事件，单击退出。
 * 组不再需要标题条 / 边框热区 / 组内空白：有效选择面恒为组矩形，与内容密度无关。
 *
 * scopeHeld 与 selectedGroupId 分开存：松开空格时若已进入模态，应留在模态；
 * 模态退出时若空格仍按着，应回到 scoped 而不是 normal。
 */
export type GroupSelectionScope = 'normal' | 'scoped' | 'selected'

export interface GroupScopeState {
  /** 层级切换键（Space）是否按住。 */
  scopeHeld: boolean
  /** 组选中模态当前选中的组；null = 不在模态。 */
  selectedGroupId: string | null
}

export type GroupScopeEvent =
  | { kind: 'scopeDown' }
  | { kind: 'scopeUp' }
  | { kind: 'blur' }
  | { kind: 'select'; groupId: string }
  | { kind: 'exit' }

export const INITIAL_GROUP_SCOPE: GroupScopeState = {
  scopeHeld: false,
  selectedGroupId: null,
}

/** 层级是纯派生量，不落第二份状态。 */
export function resolveGroupScope(state: GroupScopeState): GroupSelectionScope {
  if (state.selectedGroupId) return 'selected'
  return state.scopeHeld ? 'scoped' : 'normal'
}

/** 幂等：已处于目标状态的事件返回同一个对象引用，避免高频重复 keydown 触发重渲染。 */
export function reduceGroupScope(state: GroupScopeState, event: GroupScopeEvent): GroupScopeState {
  switch (event.kind) {
    case 'scopeDown':
      return state.scopeHeld ? state : { ...state, scopeHeld: true }
    case 'scopeUp':
    case 'blur':
      return state.scopeHeld ? { ...state, scopeHeld: false } : state
    case 'select':
      return state.selectedGroupId === event.groupId
        ? state
        : { ...state, selectedGroupId: event.groupId }
    case 'exit':
      return state.selectedGroupId ? { ...state, selectedGroupId: null } : state
    default:
      return state
  }
}
