/**
 * 快捷键参考面板。
 *
 * 覆盖全项目 12 条快捷键。此前只有 Shift+拖拽 有画布提示条，其余全部无界面标注：
 * 用户要么在菜单里逐项找（只有 3 条标了 shortcut），要么无从得知。
 * 本面板是纯只读参考，不注册任何快捷键、不改动既有绑定。
 *
 * 快捷键真源仍分散在各自的 useShortcut 调用点；这里只做汇总展示，
 * 新增快捷键时需要同步本表（由 verify-critical 的存在性断言提醒）。
 */
import { memo, useEffect, useRef } from 'react'
import { useShortcutsDialogStore } from '../../stores/shortcutsDialogStore'
import { Button } from '../../shared/ui/button'
import { modalOverlayBaseClassName, modalOverlayEnterClassName, modalPanelEnterClassName } from '../../shared/ui/modal'
import { TM_UI, tmUI } from '../../shared/ui/controlStyles'

interface ShortcutRow {
  keys: string[]
  label: string
}

interface ShortcutGroup {
  title: string
  rows: ShortcutRow[]
}

const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: '画布',
    rows: [
      { keys: ['Ctrl', 'F'], label: '搜索节点' },
      { keys: ['Ctrl', 'Z'], label: '撤销' },
      { keys: ['Ctrl', 'Y'], label: '重做（也可用 Ctrl+Shift+Z）' },
      { keys: ['Enter'], label: '在选中节点下方新建节点' },
      { keys: ['Alt', 'Enter'], label: '在选中节点右侧新建兄弟节点并连线' },
      { keys: ['Shift', '拖拽'], label: '按格范围多选（起手位置不限，绝不移动节点）' },
      { keys: ['Ctrl', '拖拽'], label: '追加另一片不连续范围' },
      { keys: ['Shift', '方向键'], label: '按格扩展 / 缩回选区' },
      { keys: ['Esc'], label: '退出格式刷 / 关闭搜索' },
    ],
  },
  {
    title: '窗口与面板',
    rows: [
      { keys: ['Ctrl', 'Tab'], label: '显示 / 隐藏右侧面板' },
      { keys: ['Ctrl', 'Shift', 'A'], label: '打开 AI Agent' },
      { keys: ['Ctrl', 'Shift', 'D'], label: '开关 Debug 模式' },
      { keys: ['F12'], label: '开发者工具' },
    ],
  },
  {
    title: '导航',
    rows: [
      { keys: ['Ctrl', '1…9'], label: '切换左侧导航项' },
      { keys: ['Alt', '1…9'], label: '切换已打开的知识库' },
      { keys: ['Ctrl', 'PageUp'], label: '上一个知识库' },
      { keys: ['Ctrl', 'PageDown'], label: '下一个知识库' },
    ],
  },
]

export const ShortcutsDialog = memo(function ShortcutsDialog() {
  const visible = useShortcutsDialogStore((s) => s.visible)
  const close = useShortcutsDialogStore((s) => s.close)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!visible) return
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const timer = window.setTimeout(() => closeButtonRef.current?.focus(), 60)
    return () => {
      window.clearTimeout(timer)
      previousFocusRef.current?.focus()
    }
  }, [visible])

  useEffect(() => {
    if (!visible) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        close()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [visible, close])

  if (!visible) return null

  return (
    <div
      className={`${modalOverlayBaseClassName} ${modalOverlayEnterClassName} z-[var(--z-dialog)]`}
      onClick={close}
    >
      <div
        className={`tm-dialog tm-dialog--scroll w-full max-w-[560px] ${modalPanelEnterClassName}`}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcuts-dialog-title"
      >
        <div className="text-base font-semibold text-foreground" id="shortcuts-dialog-title">快捷键</div>

        <div className={`min-h-0 flex-1 overflow-y-auto pr-1 ${TM_UI.scroll}`}>
          <div className="flex flex-col gap-5">
            {SHORTCUT_GROUPS.map((group) => (
              <section key={group.title} className="flex flex-col gap-1.5">
                <div className={TM_UI.sectionHeader}>{group.title}</div>
                <div className="flex flex-col">
                  {group.rows.map((row) => (
                    <div
                      key={row.label}
                      className="flex items-center justify-between gap-4 rounded-md px-2 py-1.5"
                    >
                      <span className="text-[length:var(--font-size-base)] text-[color:var(--color-text-primary)]">
                        {row.label}
                      </span>
                      <span className="flex shrink-0 items-center gap-1">
                        {row.keys.map((key, index) => (
                          <span key={`${row.label}-${key}`} className="flex items-center gap-1">
                            {index > 0 && (
                              <span className="text-[length:var(--font-size-xs)] text-[color:var(--color-text-muted)]">+</span>
                            )}
                            <kbd
                              className={tmUI(
                                'inline-flex items-center rounded border px-1.5 py-0.5 font-mono',
                                TM_UI.badge,
                              )}
                            >
                              {key}
                            </kbd>
                          </span>
                        ))}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            ))}
          </div>
        </div>

        <div className="flex justify-end">
          <Button variant="outline" onClick={close} ref={closeButtonRef}>关闭</Button>
        </div>
      </div>
    </div>
  )
})

export default ShortcutsDialog
