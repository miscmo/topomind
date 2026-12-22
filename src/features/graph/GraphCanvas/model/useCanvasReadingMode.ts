/**
 * 画布「阅读模式」按键层：按住 Space 临时进入，松开 / 失焦 / 切 tab 退出。
 *
 * 【为什么不设 React state】模式只影响高频事件里的判定与 CSS 语义属性，
 * 写一次宿主属性 + 模块级布尔即可；任何 React 重渲染都会白白把整张画布拖下水。
 *
 * 【与空格旧用途】空格原先是编组「组感知态（scoped）」的层级键，已整体下线：
 * 组选中改为 header 显式入口（normal 态也生效）+ selected 模态，空格让给阅读模式。
 *
 * 【闸门顺序】输入态 → 修饰键 / 输入法 → 活跃标签页 → 全屏容器 → 已有拖拽会话：
 *  - 输入态里空格是打字（文档编辑器 / 节点标题 / 侧栏输入框等）；
 *  - Ctrl/⌘/Alt+空格是输入法切换等系统组合，不抢；
 *  - 多标签页常驻挂载：只有活跃标签页的画布响应 window 级 keydown；
 *  - 全屏白板（Excalidraw）自带空格拖拽平移，存在活跃容器面时让位；
 *  - 节点 / 组拖拽事务进行中不进入，避免打断正在写回的会话。
 *
 * 【输入总线契约】消费用 ctx.consume 标记位 + 总线统一 preventDefault / stopPropagation：
 * 空格不再激活焦点按钮、不再滚动页面，也不会被 xyflow 的 elementSelectionKeys 当成选中键。
 */
import { useEffect, type RefObject } from 'react'
import { subscribeInput } from '../../../../shared/input/inputBus.ts'
import { useTabStore } from '../../../../stores/tabs/tabStore'
import { getCanvasDragSessionSnapshot } from './canvasDragSession'
import {
  READING_MODE_ATTR,
  READING_MODE_KEY_CODE,
  isCanvasReadingModeActive,
  setCanvasReadingModeActive,
} from './canvasReadingMode'

/** 与旧组层级键同口径：输入态 / 可编辑区里的空格是打字，绝不切模式。 */
function isTypingTarget(target: EventTarget | null): boolean {
  const el = target instanceof HTMLElement ? target : document.activeElement
  if (!(el instanceof HTMLElement)) return false
  if (el.isContentEditable || el.closest('[contenteditable="true"]')) return true
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.getAttribute('role') === 'textbox'
}

/**
 * 只负责「键盘 → 模式状态」：不碰几何、不写视口。
 * 手柄/滚轮/组 hover 一律在事件发生时读 `isCanvasReadingModeActive()`，不订阅重渲染。
 */
export function useCanvasReadingMode(
  tabId: string,
  hostRef: RefObject<HTMLDivElement | null>,
): void {
  useEffect(() => {
    const host = hostRef.current
    /** 本挂载实例是否持有当前模式：失焦 / 切 tab / 卸载只清自己持有的那一次。 */
    let owned = false

    const apply = (next: boolean) => {
      if (owned === next) return
      owned = next
      const currentHost = hostRef.current
      if (currentHost) {
        if (next) currentHost.setAttribute(READING_MODE_ATTR, 'true')
        else currentHost.removeAttribute(READING_MODE_ATTR)
      }
      // 只有本实例持有或正在释放时才动全局布尔，避免非活跃画布误清活跃画布的模式。
      if (next) setCanvasReadingModeActive(true)
      else if (isCanvasReadingModeActive()) setCanvasReadingModeActive(false)
    }

    const isActiveTab = () => useTabStore.getState().activeTabId === tabId

    const unsubscribe = subscribeInput<KeyboardEvent>({
      id: 'canvas-reading-mode',
      phase: 'gesture',
      priority: 96,
      types: ['keydown', 'keyup', 'windowblur'],
      handle: (ctx) => {
        if (ctx.type === 'windowblur') {
          apply(false)
          return
        }
        const event = ctx.event as KeyboardEvent
        if (event.code !== READING_MODE_KEY_CODE) return
        if (ctx.type === 'keyup') {
          if (!owned) return
          ctx.consume('canvas-reading-mode:space-up')
          ctx.requestNativeStop()
          ctx.requestPreventDefault()
          apply(false)
          return
        }
        // keydown
        if (event.ctrlKey || event.metaKey || event.altKey) return
        if (event.isComposing || event.keyCode === 229) return
        if (isTypingTarget(event.target)) return
        if (!isActiveTab()) return
        if (document.querySelector('[data-tm-container-surface="active"]')) return
        ctx.consume('canvas-reading-mode:space')
        ctx.requestNativeStop()
        ctx.requestPreventDefault()
        // 节点 / 组拖拽事务进行中：只拦截空格默认行为，不切模式，避免打断写回会话。
        if (getCanvasDragSessionSnapshot().active) return
        apply(true)
      },
    })

    // 切 tab：离开本画布时若仍按住空格，立即退出模式，避免回来时残留。
    const unsubscribeTab = useTabStore.subscribe((state) => {
      if (state.activeTabId !== tabId) apply(false)
    })

    return () => {
      unsubscribe()
      unsubscribeTab()
      apply(false)
      // host 可能已从 DOM 摘下（卸载时 ref 仍指向旧节点），无条件清掉属性。
      host?.removeAttribute(READING_MODE_ATTR)
    }
  }, [hostRef, tabId])
}
