/**
 * 左栏页面标题栏的锁定入口。
 *
 * 默认展开态是覆盖画布的浮窗；锁定后与画布并列展示（画布左侧让位），
 * 同时包含右栏原有 pin 的语义：阻挡空白画布自动折叠与所有手动折叠入口。
 */
import { Lock, LockOpen } from 'lucide-react'
import { TM_UI } from '@/shared/ui/controlStyles'
import { useNodeTreePanelStore } from '@/stores/nodeTreePanelStore'

export default function LeftDockLockButton() {
  const locked = useNodeTreePanelStore((state) => state.leftDockLocked)
  const toggleLeftDockLocked = useNodeTreePanelStore((state) => state.toggleLeftDockLocked)
  return (
    <button
      type="button"
      data-tm-left-dock-lock=""
      data-tm-left-dock-lock-state={locked ? 'locked' : 'floating'}
      aria-pressed={locked}
      title={locked ? '已锁定左侧栏（与画布并列，点击解锁）' : '锁定左侧栏（与画布并列展示，不自动折叠）'}
      aria-label={locked ? '解锁左侧栏' : '锁定左侧栏'}
      onClick={toggleLeftDockLocked}
      className={locked ? TM_UI.iconButtonActive : TM_UI.iconButton}
    >
      {locked ? <Lock className="h-4 w-4" /> : <LockOpen className="h-4 w-4" />}
    </button>
  )
}
