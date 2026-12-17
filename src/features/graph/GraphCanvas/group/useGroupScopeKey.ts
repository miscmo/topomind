/**
 * 层级切换键（Space）的按住监听。只管键盘 → 状态，不碰几何、不碰事务。
 *
 * 【为什么单独成模块】空格状态是全局输入层，命中分发是画布手势层，两者生命周期不同：
 * 前者跟随键盘焦点与窗口失焦，后者跟随指针手势。拆开后手势 effect 不需要因空格状态
 * 反复重建（拖组途中松空格也不会打断事务）。
 */
import { useCallback, useEffect, useState } from 'react'
import { subscribeInput } from '../../../../shared/input/inputBus.ts'
import {
  INITIAL_GROUP_SCOPE,
  reduceGroupScope,
  resolveGroupScope,
  type GroupScopeEvent,
  type GroupSelectionScope,
} from './scope'

export const GROUP_SCOPE_KEY_CODE = 'Space'

/** 输入态 / 可编辑区里的空格是打字，绝不能切层级。 */
function isTypingTarget(target: EventTarget | null): boolean {
  const el = target instanceof HTMLElement ? target : document.activeElement
  if (!(el instanceof HTMLElement)) return false
  if (el.isContentEditable || el.closest('[contenteditable="true"]')) return true
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

export interface GroupScopeController {
  scopeHeld: boolean
  selectedGroupId: string | null
  scope: GroupSelectionScope
  dispatch: (event: GroupScopeEvent) => void
}

export function useGroupScopeKey(enabled: boolean): GroupScopeController {
  const [state, setState] = useState(INITIAL_GROUP_SCOPE)
  const dispatch = useCallback((event: GroupScopeEvent) => {
    setState((previous) => reduceGroupScope(previous, event))
  }, [])

  useEffect(() => {
    if (!enabled) return
    /**
     * 【2026-12-16 输入总线】空格是全局输入层的按键，订阅总线而不是自己挂 window 捕获监听：
     * 消费只置标记位，原生传播由总线统一掐一次，浮层栈与其它手势层都不会因此收不到事件。
     */
    return subscribeInput<KeyboardEvent>({
      id: 'group-scope-key',
      phase: 'gesture',
      priority: 90,
      types: ['keydown', 'keyup', 'windowblur'],
      handle: (ctx) => {
        if (ctx.type === 'windowblur') {
          dispatch({ kind: 'blur' })
          return
        }
        const event = ctx.event as KeyboardEvent
        if (event.code !== GROUP_SCOPE_KEY_CODE) return
        if (ctx.type === 'keyup') {
          dispatch({ kind: 'scopeUp' })
          return
        }
        if (isTypingTarget(event.target)) return
        // preventDefault：空格不再激活焦点按钮、不再滚动页面。
        // 同时必须掐住下游：xyflow 的 elementSelectionKeys = ['Enter',' ','Escape']，
        // 焦点落在节点上时它的 React onKeyDown 会把空格当「选中节点」，与层级切换冲突。
        // repeat 交给 reducer 的幂等处理，按住期间不会反复重渲染。
        ctx.consume('group-scope-key:space')
        ctx.requestNativeStop()
        ctx.requestPreventDefault()
        dispatch({ kind: 'scopeDown' })
      },
    })
  }, [dispatch, enabled])

  return {
    scopeHeld: state.scopeHeld,
    selectedGroupId: state.selectedGroupId,
    scope: resolveGroupScope(state),
    dispatch,
  }
}
