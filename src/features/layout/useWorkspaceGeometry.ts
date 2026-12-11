/**
 * 左右两栏几何的 React / DOM 桥接层。
 *
 * 唯一真源是 domain/layout/workspaceGeometry.ts 的纯函数；本模块只负责三件事：
 *  1) 订阅 leftDock / rightPanel 两个既有 store，不复制任何状态；
 *  2) 用 ResizeObserver 实测**活跃知识库标签页自己的** #app-layout 宽度，
 *     把几何结果写成该容器上的 CSS 变量（绝不能写 :root：多标签页常驻挂载会串库）；
 *  3) 提供 applyGeometryPatch()，让拖拽期间只改这些 CSS 变量、不写 store、不触发
 *     右栏编辑器整树重渲染；mouseup 才由面板把 desired 提交回各自的 store。
 *
 * 「desired / effective 分离」的关键：snapshot 里保存的是用户偏好，布局事件只会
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

/** 每个 #app-layout 各自保存一份输入，供拖拽时的瞬时 patch 复用。 */
const SNAPSHOT = new WeakMap<HTMLElement, GeometryInput>()
/** 最近一次有效的实测宽度：0 宽（后台标签页 / 布局未生成）绝不写入，供兜底与 patch 复用。 */
const LAST_VALID_WIDTH = new WeakMap<HTMLElement, number>()

/** 从边栏内的任意元素找到当前标签页的几何容器（不能用 getElementById，标签页有多个）。 */
export function resolveWorkspaceContainer(element: Element | null): HTMLElement | null {
  const found = element?.closest('#app-layout')
  return found instanceof HTMLElement ? found : null
}

/** 把几何结果一次性发布到容器上；所有边栏只消费这些变量，不再各自算宽。 */
export function writeGeometryVars(container: HTMLElement, input: GeometryInput): WorkspaceGeometry {
  const geometry = computeGeometry(input)
  const { style } = container
  style.setProperty('--tm-left-dock-width', `${geometry.leftWidth}px`)
  style.setProperty('--tm-workspace-left-boundary', `${geometry.boundary}px`)
  style.setProperty('--tm-right-panel-width', `${geometry.rightWidth}px`)
  style.setProperty('--tm-right-panel-left', `${geometry.rightLeft}px`)
  // 兼容既有状态抽屉让位规则；值就是左边界 B（导航栏在容器之外，不再计入）。
  style.setProperty('--tm-node-tree-offset', `${geometry.boundary}px`)
  SNAPSHOT.set(container, input)
  if (input.viewportWidth > 0) LAST_VALID_WIDTH.set(container, input.viewportWidth)
  return geometry
}

/**
 * 拖拽期间的瞬时改宽：只重算并重写 CSS 变量，不写 store。
 * 返回新几何供手柄显示边界提示；容器尚无 snapshot 时返回 null（此时不拖也无害）。
 */
export function applyGeometryPatch(
  container: HTMLElement | null,
  patch: Partial<GeometryInput>,
): WorkspaceGeometry | null {
  if (!container) return null
  const base = SNAPSHOT.get(container)
  if (!base) return null
  // 拖拽期间容器宽度可能已经变化（窗口 resize / 后台标签页从 content-visibility:hidden
  // 恢复），而 SNAPSHOT 还停在旧值甚至 0：直接拿它重算会把右栏钳进
  // rightMin == rightMax 的死区。以当前实测宽度为准，测不到才退回最近一次有效值。
  const measured = Math.round(container.getBoundingClientRect().width)
  const viewportWidth = measured > 0 ? measured : (LAST_VALID_WIDTH.get(container) ?? base.viewportWidth)
  return writeGeometryVars(container, { ...base, viewportWidth, ...patch })
}

interface UseWorkspaceGeometryOptions {
  containerRef: { current: HTMLElement | null }
  /** 只有活跃标签页写 CSS 变量，避免常驻挂载的其它知识库互相覆盖。 */
  isActive: boolean
}

export function useWorkspaceGeometry({ containerRef, isActive }: UseWorkspaceGeometryOptions): WorkspaceGeometry {
  const leftCollapsed = useNodeTreePanelStore((state) => state.collapsed)
  const leftDesiredWidth = useNodeTreePanelStore((state) => state.leftDockWidth)
  const rightDesiredWidth = useRightPanelStore((state) => state.rightPanelWidth)
  const rightCollapsed = useRightPanelStore((state) => state.rightPanelCollapsed)
  const maximized = useRightPanelStore((state) => state.rightPanelMaximized)
  const [viewportWidth, setViewportWidth] = useState(0)

  useLayoutEffect(() => {
    const container = containerRef.current
    if (!container) return
    const measure = () => {
      const width = Math.round(container.getBoundingClientRect().width)
      // 0 宽只来自 App 层 content-visibility:hidden 的后台标签页或布局尚未生成的中间帧，
      // 不是真实视口宽度。发布它会让 computeGeometry 得到 rightMin=rightMax=rightWidth=0：
      // 此时右栏仍按旧变量显示正常宽度，一拖手柄就被钳到下限、两个方向都撞边界。
      // 保留上一次有效宽度即可，等恢复可见时 ResizeObserver 会回调真实值。
      if (width <= 0) return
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
  }), [viewportWidth, leftCollapsed, leftDesiredWidth, rightDesiredWidth, rightCollapsed, maximized])

  useLayoutEffect(() => {
    if (!isActive) return
    const container = containerRef.current
    if (!container) return
    // 首帧 ResizeObserver 还没回调时用实测宽度兜底，避免右栏宽度为 0 闪一下。
    // 兜底值必须同步回 state：返回的 geometry、写进 CSS 变量的输入与 SNAPSHOT
    // 三者一旦分叉，拖拽就会按塌陷的边界去钳制仍显示正常宽度的面板。
    const measured = Math.round(container.getBoundingClientRect().width)
    const resolvedWidth = input.viewportWidth > 0
      ? input.viewportWidth
      : (measured > 0 ? measured : (LAST_VALID_WIDTH.get(container) ?? input.viewportWidth))
    if (resolvedWidth > 0 && resolvedWidth !== input.viewportWidth) setViewportWidth(resolvedWidth)
    writeGeometryVars(container, { ...input, viewportWidth: resolvedWidth })
  }, [containerRef, input, isActive])

  return useMemo(() => computeGeometry(input), [input])
}
