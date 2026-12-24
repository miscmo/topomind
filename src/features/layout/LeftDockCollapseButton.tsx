/**
 * 左栏页面标题栏的折叠入口。
 *
 * 两个 Dock 页各自把本按钮放在标题栏最右边：同一时刻只渲染一个按钮，
 * 共用同一份 collapsed 状态与同一个 localStorage key，不出现第二套开合状态。
 * 锁定时与右栏 pin 语义一致：按钮保留但禁用，折叠由 store 统一短路。
 */
import { PanelLeftClose } from 'lucide-react'
import { TM_UI } from '@/shared/ui/controlStyles'
import { useNodeTreePanelStore } from '@/stores/nodeTreePanelStore'

export default function LeftDockCollapseButton() {
  const collapseLeftDock = useNodeTreePanelStore((state) => state.collapseLeftDock)
  const locked = useNodeTreePanelStore((state) => state.leftDockLocked)
  return (
    <button
      type="button"
      data-tm-left-dock-collapse=""
      title={locked ? '已锁定左侧栏，先解锁再折叠' : '折叠左侧栏'}
      aria-label="折叠左侧栏"
      disabled={locked}
      onClick={collapseLeftDock}
      className={TM_UI.iconButton}
    >
      <PanelLeftClose className="h-4 w-4" />
    </button>
  )
}
