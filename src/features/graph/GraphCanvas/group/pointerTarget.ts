/**
 * 组选择层级的落点分发：唯一真源。
 *
 * 【为什么收敛成一个函数】旧实现里 hover 反馈用一套几何判定、点击命中等用另一套，
 * 还各自排除节点 / Handle，导致「看得见能点」和「真的能点」不一致。现在 pointerdown 与
 * contextmenu 都只调这里，判定规则一处写死、可测、可扩展。
 *
 * 【性能】只读 event.target 的祖先链与 O(组数) 的纯几何，不做 elementsFromPoint、
 * 不遍历节点 / 手柄；组数量级远小于节点数，且只在 pointerdown 这类低频事件上执行。
 */
import {
  isPointInsideGroup,
  resolveGroupAtPoint,
  type GridSizeLike,
  type NodeGroup,
} from '../../../../domain/graph/nodeGroups'

export type GroupPointerTarget =
  /** 放行：菜单 / 角手柄 / 连线手柄 / 组外空白，组层不接管。 */
  | { kind: 'passthrough' }
  /** 组层接管：选中该组，或开启「移动整组」会话。 */
  | { kind: 'group'; groupId: string }
  /** 点在选中组之外：退出模态并放行这一次点击。 */
  | { kind: 'exit' }

export interface GroupPointerContext {
  /** 屏幕坐标：仅供手柄几何判定（只在 pointerdown 低频调用）。 */
  clientX: number
  clientY: number
  /** 世界坐标（由 screenToFlowPosition 换算，随 zoom 自动一致）。 */
  flowPoint: { x: number; y: number }
  groups: Readonly<Record<string, NodeGroup>>
  grid: GridSizeLike
  /** 空格是否按住（scoped 态）。 */
  scopeHeld: boolean
  selectedGroupId: string | null
}

const PASSTHROUGH: GroupPointerTarget = { kind: 'passthrough' }
const EXIT: GroupPointerTarget = { kind: 'exit' }

/** DOM 适配层：这些控件自己的交互永远优先于组选择层级。 */
function isOverControl(target: Element | null): boolean {
  return !!target?.closest?.(
    '[data-tm-group-menu], [data-context-menu-item], [data-tm-group-resize-handle], .react-flow__handle',
  )
}

/**
 * 连线手柄的几何判定：手柄可能因 isConnectable 关闭而 pointer-events:none，
 * 那样的元素不会出现在 target 祖先链里，但用户看到的手柄仍然在边框带上。
 * 只在 scoped 态的 pointerdown 上跑一次（低频），不做 elementsFromPoint、不遍历节点。
 */
function isOverHandle(clientX: number, clientY: number): boolean {
  if (typeof document === 'undefined') return false
  for (const el of document.querySelectorAll('.react-flow__handle')) {
    const rect = el.getBoundingClientRect()
    if (rect.width === 0 || rect.height === 0) continue
    if (clientX >= rect.x && clientX <= rect.x + rect.width
      && clientY >= rect.y && clientY <= rect.y + rect.height) return true
  }
  return false
}

/**
 * 分发规则（唯一分支，按层级顺序）：
 *  1. 控件优先，任何层级都放行；
 *  2. scoped（空格按住）：忽略已有选中态，落点按面积最小取最内层组 —— 这一条同时
 *     覆盖了「组外空白」「内容密集」「嵌套层级导航」三种情况，几何靶子不再退化；
 *  3. selected（组模态）：落在选中组矩形内 = 拖整组 / 单击退出，组外 = 退出并放行；
 *  4. normal：完全放行，组对画布零影响。
 */
export function resolveGroupPointerTarget(
  target: Element | null,
  context: GroupPointerContext,
): GroupPointerTarget {
  if (isOverControl(target)) return PASSTHROUGH

  if (context.scopeHeld) {
    // 看得见的连线手柄优先：scoped 态也不能把「点手柄连线」变成「选中组」。
    if (isOverHandle(context.clientX, context.clientY)) return PASSTHROUGH
    const groupId = resolveGroupAtPoint(context.flowPoint, context.groups, context.grid)
    return groupId ? { kind: 'group', groupId } : PASSTHROUGH
  }

  const selected = context.selectedGroupId ? context.groups[context.selectedGroupId] : undefined
  if (!selected) return PASSTHROUGH
  if (!isPointInsideGroup(context.flowPoint, selected, context.grid)) return EXIT
  return { kind: 'group', groupId: selected.id }
}
