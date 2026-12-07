/**
 * 全局快捷键参考面板状态。
 *
 * 组件 `ShortcutsDialog` 挂在 App 根（与 ConfirmModal / PromptModal 同级），
 * 由命令 `help.shortcuts` 打开。此前应用菜单的「快捷键」项跳的是设置页，
 * 与「关于 TopoMind」指向同一目的地，用户点它期望看到快捷键列表却落到设置。
 */
import { create } from 'zustand'

interface ShortcutsDialogState {
  visible: boolean
}

interface ShortcutsDialogActions {
  open: () => void
  close: () => void
}

type ShortcutsDialogStore = ShortcutsDialogState & ShortcutsDialogActions

export const useShortcutsDialogStore = create<ShortcutsDialogStore>((set) => ({
  visible: false,
  open: () => set({ visible: true }),
  close: () => set({ visible: false }),
}))
