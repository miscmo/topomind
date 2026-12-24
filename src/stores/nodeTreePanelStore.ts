/**
 * 左侧 Dock 面板偏好（localStorage 持久化，全局一份）。
 *
 *  - collapsed：面板本体折叠态；
 *  - activePanelId：当前左栏页面（'agent' AI Agent / 'canvasSettings' 画布设置）。
 *    同一时刻只显示一个页面：点当前页 = 折叠，点别页 = 换页并展开。
 *    只在会话内有效、不落盘，刷新后回到 AI Agent 页；
 *  - leftDockWidth：用户拖出来的宽度偏好，两页完全共用一份（切页不跳变），
 *    实际显示宽度仍由 workspaceGeometry 按窗口 / 导航栏 / 右栏下限统一派生。
 *  - leftDockOpacity：画布设置页滑块调出的背板透明度百分比（40..100），两页共用、
 *    localStorage 持久化；NodeTreePanel 把它写成 --tm-left-dock-alpha 供 CSS 消费，
 *    只让背板半透明，内容文字 / 控件保持不透明。
 *
 * 左栏只有一份开合状态：NavRail 的竖 tab（点当前页折叠、点别页换页并展开）与
 * 两页标题栏最右边的折叠按钮共用 `collapsed`，后者只写「折叠」这一个方向，
 * 不引入第二套状态。面板本体不渲染任何其它显隐控件。
 *
 * 【2026-12-23 锁定】默认展开是覆盖画布的浮窗（leftDockLocked=false）；点标题栏
 * 锁定按钮后变为与画布并列的常驻栏，画布为其让位，同时 pin 住所有折叠入口
 * （空白画布自动折叠 / 竖 tab / 折叠按钮均不再收起）。锁定偏好本地持久化，
 * 解锁后回到浮窗，保持展开。
 *
 * 【命名说明】单一 Left Dock 之后本 store 仍叫 nodeTreePanelStore：它是左侧
 * 浮层偏好的唯一真源，历史文件名 / localStorage key / GUI 稳定选择器 /
 * verify-critical 静态锁都依赖它，重命名只会制造第二份状态。
 * 【2026-12-08】「节点结构」页下线，按房间记忆展开态、同级排序与树数据源
 * 相关状态已整体删除；这里只保留另外两页共用的开合与宽度偏好。
 */
import { create } from 'zustand'

/** 左侧 Dock 的页面标识；「节点结构」页已于 2026-12-08 下线。 */
export type LeftDockPanelId = 'agent' | 'canvasSettings'
export const LEFT_DOCK_DEFAULT_PANEL: LeftDockPanelId = 'agent'

/** 左侧 Dock 的默认 / 双击复位宽度。两页完全共用一个值：切页时左侧边界 B 不跳变，
 *  右栏不会因换页突然收窄。真正显示多宽由 computeGeometry() 派生。 */
export const NODE_TREE_PANEL_WIDTH = 280

const COLLAPSED_KEY = 'topomind_node_tree_panel_v1'
const LEFT_DOCK_LOCKED_KEY = 'topomind_left_dock_locked_v1'
const LEFT_DOCK_WIDTH_KEY = 'topomind_left_dock_width_v1'
const LEFT_DOCK_OPACITY_KEY = 'topomind_left_dock_opacity_v1'
/** 背板透明度下限：再低就会看不清左栏文字（只让背板半透明，内容保持不透明）。 */
export const LEFT_DOCK_MIN_OPACITY = 40
export const LEFT_DOCK_DEFAULT_OPACITY = 100

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(COLLAPSED_KEY) === 'collapsed'
  } catch {
    return false
  }
}

function writeCollapsed(collapsed: boolean): void {
  try {
    window.localStorage.setItem(COLLAPSED_KEY, collapsed ? 'collapsed' : 'expanded')
  } catch {
    // 隐私模式下不可写，保持本次会话状态即可
  }
}

function readLeftDockLocked(): boolean {
  try {
    return window.localStorage.getItem(LEFT_DOCK_LOCKED_KEY) === 'locked'
  } catch {
    return false
  }
}

function writeLeftDockLocked(locked: boolean): void {
  try {
    window.localStorage.setItem(LEFT_DOCK_LOCKED_KEY, locked ? 'locked' : 'floating')
  } catch {
    // 与 collapsed 同口径：写不进时至少本次会话有效
  }
}

/** 左栏宽度偏好：两页共用一份，非法 / 损坏存档一律回落默认值。 */
function readLeftDockWidth(): number {
  try {
    const raw = Number(window.localStorage.getItem(LEFT_DOCK_WIDTH_KEY))
    if (!Number.isFinite(raw) || raw <= 0) return NODE_TREE_PANEL_WIDTH
    return Math.round(raw)
  } catch {
    return NODE_TREE_PANEL_WIDTH
  }
}

function writeLeftDockWidth(width: number): void {
  try {
    window.localStorage.setItem(LEFT_DOCK_WIDTH_KEY, String(width))
  } catch {
    // 与 collapsed 同口径：写不进时至少本次会话有效
  }
}

/** 左栏背板透明度偏好：40..100，按 5 取整；非法 / 损坏存档一律回落 100%。 */
function normalizeLeftDockOpacity(raw: unknown): number {
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) return LEFT_DOCK_DEFAULT_OPACITY
  return Math.min(LEFT_DOCK_DEFAULT_OPACITY,
    Math.max(LEFT_DOCK_MIN_OPACITY, Math.round(value / 5) * 5))
}

function readLeftDockOpacity(): number {
  try {
    return normalizeLeftDockOpacity(window.localStorage.getItem(LEFT_DOCK_OPACITY_KEY))
  } catch {
    return LEFT_DOCK_DEFAULT_OPACITY
  }
}

function writeLeftDockOpacity(opacity: number): void {
  try {
    window.localStorage.setItem(LEFT_DOCK_OPACITY_KEY, String(opacity))
  } catch {
    // 隐私模式下不可写，保持本次会话状态即可
  }
}

interface NodeTreePanelState {
  collapsed: boolean
  /** 锁定后与画布并列展示并阻挡所有折叠入口；默认 false（浮窗） */
  leftDockLocked: boolean
  /** 当前左栏页面（会话态，不持久化）；同一时刻只有一个页面可见 */
  activePanelId: LeftDockPanelId
  /** 用户拖出来的左栏宽度偏好（两页共用，localStorage 持久化） */
  leftDockWidth: number
  /** 左栏背板透明度百分比（40..100，两页共用，localStorage 持久化） */
  leftDockOpacity: number
  setLeftDockWidth: (width: number) => void
  setLeftDockOpacity: (opacity: number) => void
  /** 双击手柄复位到默认宽度 */
  resetLeftDockWidth: () => void
  /** 点击竖向 tab：点当前页折叠，点其它页换页并展开 */
  setActivePanel: (id: LeftDockPanelId) => void
  /** 两页标题栏共用的折叠入口：与「再点当前页 tab」写同一份 collapsed + localStorage */
  collapseLeftDock: () => void
  /** 切换左栏锁定（与画布并列 / pin）；开启时确保展开 */
  toggleLeftDockLocked: () => void
}

export const useNodeTreePanelStore = create<NodeTreePanelState>((set, get) => {
  const initiallyLocked = readLeftDockLocked()
  return {
    collapsed: initiallyLocked ? false : readCollapsed(),
    leftDockLocked: initiallyLocked,
    activePanelId: LEFT_DOCK_DEFAULT_PANEL,
    leftDockWidth: readLeftDockWidth(),
    leftDockOpacity: readLeftDockOpacity(),
    setLeftDockWidth: (width) => {
      const next = Math.round(width)
      if (!Number.isFinite(next) || next <= 0) return
      writeLeftDockWidth(next)
      set({ leftDockWidth: next })
    },
    setLeftDockOpacity: (opacity) => {
      const next = normalizeLeftDockOpacity(opacity)
      writeLeftDockOpacity(next)
      set({ leftDockOpacity: next })
    },
    resetLeftDockWidth: () => {
      writeLeftDockWidth(NODE_TREE_PANEL_WIDTH)
      set({ leftDockWidth: NODE_TREE_PANEL_WIDTH })
    },
    setActivePanel: (id) => set((state) => {
      // 单一 Left Dock：永远只有一个页面可见。
      // 锁定态下点当前页保持展开（锁定包含 pin 语义），点其它页仍直接换页。
      const collapsed = state.activePanelId === id && !state.collapsed && !state.leftDockLocked
      writeCollapsed(collapsed)
      return collapsed ? { collapsed: true } : { activePanelId: id, collapsed: false }
    }),
    collapseLeftDock: () => {
      if (get().collapsed || get().leftDockLocked) return
      writeCollapsed(true)
      set({ collapsed: true })
    },
    toggleLeftDockLocked: () => set((state) => {
      const leftDockLocked = !state.leftDockLocked
      writeLeftDockLocked(leftDockLocked)
      // 锁定即展开（与右栏 pin 语义一致），解锁保持当前展开态回到浮窗。
      if (leftDockLocked && state.collapsed) {
        writeCollapsed(false)
        return { leftDockLocked, collapsed: false }
      }
      return { leftDockLocked }
    }),
  }
})
