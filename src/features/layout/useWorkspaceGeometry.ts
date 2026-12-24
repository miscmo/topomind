/**
 * 左右两栏几何的 React / DOM 桥接层。
 *
 * 唯一真源是 domain/layout/workspaceGeometry.ts 的纯函数；本模块只负责：
 *  1) 订阅 leftDock / rightPanel 两个既有 store，不复制任何状态；
 *  2) 用 ResizeObserver 实测**活跃知识库标签页自己的** #app-layout 宽度，产出几何快照。
 *
 * 【2026-12-24 去继承型 CSS 变量】左右栏宽度 / 画布内缩不再写到 #app-layout 的
 * 自定义属性上：自定义属性会继承，哪怕只改一个宽度也会让整棵工作区子树（含右栏
 * 4800 节点的文档编辑器）重算样式（实测约 60–120ms/帧）。现在所有消费者直接消费
 * React 数值属性，拖拽期由各自面板直写非继承 width / left / right，mouseup 后才提交
 * store 并由新的 geometry 快照接管。
 *
 * 「desired / effective 分离」的关键：store 里保存的是用户偏好，布局事件只会
 * 重新 computeGeometry，不回写偏好，因此左栏收起 / 窗口放大后右栏会恢复原宽度。
 *
 * 【2026-12-10】本层不再订阅 layoutStore.railVisible：全局导航栏在 App 层挤压内容区，
 * 它开合只会让 #app-layout 的实测宽度变化，由下面的 ResizeObserver 统一吸收。
 */
import { useLayoutEffect, useMemo, useState } from 'react'
import { useNodeTreePanelStore } from '@/stores/nodeTreePanelStore'
import { useRightPanelStore } from '@/stores/rightPanelStore'
import {
  computeGeometry,
  type GeometryInput,
  type WorkspaceGeometry,
} from '@/domain/layout/workspaceGeometry'

/** 最近一次有效的实测宽度：0 宽（后台标签页 / 布局未生成）绝不写入。 */
const LAST_VALID_WIDTH = new WeakMap<HTMLElement, number>()

/** 从边栏内的任意元素找到当前标签页的几何容器（不能用 getElementById，标签页有多个）。 */
export function resolveWorkspaceContainer(element: Element | null): HTMLElement | null {
  const found = element?.closest('#app-layout')
  return found instanceof HTMLElement ? found : null
}

interface UseWorkspaceGeometryOptions {
  containerRef: { current: HTMLElement | null }
  /** 只有活跃标签页解析首帧兜底宽度，避免常驻挂载的其它知识库互相影响。 */
  isActive: boolean
}

export function useWorkspaceGeometry({ containerRef, isActive }: UseWorkspaceGeometryOptions): WorkspaceGeometry {
  const leftCollapsed = useNodeTreePanelStore((state) => state.collapsed)
  const leftDesiredWidth = useNodeTreePanelStore((state) => state.leftDockWidth)
  const leftLocked = useNodeTreePanelStore((state) => state.leftDockLocked)
  const rightDesiredWidth = useRightPanelStore((state) => state.rightPanelWidth)
  const rightCollapsed = useRightPanelStore((state) => state.rightPanelCollapsed)
  const maximized = useRightPanelStore((state) => state.rightPanelMaximized)
  const rightLocked = useRightPanelStore((state) => state.rightPanelLocked)
  const [viewportWidth, setViewportWidth] = useState(0)

  useLayoutEffect(() => {
    const container = containerRef.current
    if (!container) return
    const measure = () => {
      const width = Math.round(container.getBoundingClientRect().width)
      // 0 宽只来自 App 层 content-visibility:hidden 的后台标签页或布局尚未生成的中间帧，
      // 不是真实视口宽度：保留上一次有效宽度，等恢复可见时 ResizeObserver 会回调真实值。
      if (width <= 0) return
      LAST_VALID_WIDTH.set(container, width)
      setViewportWidth((previous) => (previous === width ? previous : width))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    return () => observer.disconnect()
  }, [containerRef])

  const input = useMemo<GeometryInput>(() => ({
    viewportWidth,
    leftOpen: !leftCollapsed,
    leftDesiredWidth,
    rightDesiredWidth,
    rightCollapsed,
    maximized,
    leftLocked,
    rightLocked,
  }), [viewportWidth, leftCollapsed, leftDesiredWidth, leftLocked, rightDesiredWidth, rightCollapsed, maximized, rightLocked])

  useLayoutEffect(() => {
    if (!isActive) return
    const container = containerRef.current
    if (!container) return
    // 首帧 ResizeObserver 还没回调时用实测宽度兜底，避免侧栏宽度为 0 闪一下。
    const measured = Math.round(container.getBoundingClientRect().width)
    const resolvedWidth = input.viewportWidth > 0
      ? input.viewportWidth
      : (measured > 0 ? measured : (LAST_VALID_WIDTH.get(container) ?? input.viewportWidth))
    if (resolvedWidth > 0 && resolvedWidth !== input.viewportWidth) setViewportWidth(resolvedWidth)
  }, [containerRef, input, isActive])

  return useMemo(() => computeGeometry(input), [input])
}
