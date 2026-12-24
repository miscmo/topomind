import { useEffect, useRef } from 'react'
import { RotateCcw, Trash2, Book, FileText, Paperclip, AppWindow, X } from 'lucide-react'
import type { DBTrashItem } from '../../../core/db-backend'
import { modalOverlayBaseClassName, modalOverlayEnterClassName, modalPanelEnterClassName } from '../../../shared/ui/modal'
import { TM_UI, tmUI } from '../../../shared/ui/controlStyles'
import { useTrashDialogModel } from './TrashDialog/model/useTrashDialogModel'

interface TrashDialogProps {
  visible: boolean
  onClose: () => void
  refreshKBList: () => Promise<void>
}

function formatDeletedAt(value: number) {
  if (!Number.isFinite(value)) return '未知时间'
  return new Date(value).toLocaleString('zh-CN')
}

function getItemIcon(item: DBTrashItem) {
  // 类型图标一律走设计 token：原先的 sky-500 是与品牌蓝不同源的另一支蓝，
  // 换主题色后会成为界面上唯一不跟随的蓝色；其余三支 Tailwind 调色板色同样
  // 绕过了深浅主题变量，一并收敛为语义色（仍保留类型间的明暗 / 冷暖区分）。
  if (item.category === 'kbs') {
    if (item.meta?.kind === 'card') return <AppWindow className="h-4 w-4 text-[color:var(--color-text-secondary)]" />
    return <Book className="h-4 w-4 text-[color:var(--color-primary)]" />
  }
  if (item.category === 'topo-documents') return <FileText className="h-4 w-4 text-[color:var(--color-accent)]" />
  if (item.category === 'attachments') return <Paperclip className="h-4 w-4 text-[color:var(--color-warning)]" />
  return <FileText className="h-4 w-4 text-[color:var(--color-text-muted)]" />
}

function getItemTypeName(item: DBTrashItem) {
  if (item.category === 'kbs') {
    if (item.meta?.kind === 'card') return '节点'
    return '知识库'
  }
  if (item.category === 'topo-documents') return '文档'
  if (item.category === 'attachments') return '附件'
  return '未知'
}

export function TrashDialog({ visible, onClose, refreshKBList }: TrashDialogProps) {
  const { items, loading, error, handleRestore, handleClear } = useTrashDialogModel(visible, refreshKBList)
  const dialogRef = useRef<HTMLDivElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!visible) return
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    dialogRef.current?.focus()
    return () => previousFocusRef.current?.focus()
  }, [visible])

  // 初次加载期间关闭按钮被禁用，focus() 会静默失败；加载完成后焦点仍在对话框本体/
  // 已失效的禁用按钮上时，把焦点交给关闭按钮，保证键盘与 Esc 可达。
  useEffect(() => {
    if (!visible || loading) return
    const dialog = dialogRef.current
    if (!dialog) return
    const active = document.activeElement
    if (
      !(active instanceof HTMLElement)
      || active === dialog
      || active === document.body
      || active.matches(':disabled')
      || !dialog.contains(active)
    ) {
      dialog.querySelector<HTMLButtonElement>('button[aria-label="关闭回收站弹窗"]')?.focus()
    }
  }, [visible, loading])

  if (!visible) return null

  return (
    <div
      className={`${modalOverlayBaseClassName} ${modalOverlayEnterClassName} z-[var(--z-dialog)]`}
      onKeyDown={(e) => { if (e.key === 'Escape' && !loading) onClose() }}
      onClick={(e) => { if (!loading && e.target === e.currentTarget) onClose() }}
    >
      <div ref={dialogRef} tabIndex={-1} className={`tm-dialog tm-dialog--scroll tm-dialog--flush w-[560px] max-w-[92%] ${modalPanelEnterClassName}`} role="dialog" aria-modal="true" aria-labelledby="trash-title" aria-describedby={error ? 'trash-error' : undefined}>
        <div className="p-[18px_24px] border-b border-[var(--color-border-light)] flex justify-between items-center [&>h3]:text-[length:var(--font-size-xl)] [&>h3]:m-0 [&>h3]:font-bold">
          <h3 id="trash-title">全局回收站</h3>
          <button type="button" aria-label="关闭回收站弹窗" className={TM_UI.iconButton} onClick={onClose} disabled={loading}><X className="h-3.5 w-3.5" aria-hidden="true" /></button>
        </div>
        <div className="p-[20px_24px]">
          {error && <div id="trash-error" className="mb-3 rounded-lg bg-[var(--color-danger-soft)] px-3 py-2 text-[length:var(--font-size-md)] text-[color:var(--color-danger)]" role="alert">{error}</div>}
          <div className="mb-4 text-[length:var(--font-size-md)] text-[color:var(--color-text-secondary)]">这里显示所有已删除的知识库、节点、文档和附件。清空操作不可恢复。恢复时如果原名称已存在，会自动添加后缀避免覆盖。</div>
          <div className="max-h-[360px] overflow-y-auto rounded-xl border border-[var(--color-border-light)]">
            {loading && items.length === 0 ? (
              <div className="p-8 text-center text-[length:var(--font-size-md)] text-[color:var(--color-text-muted)]">加载中...</div>
            ) : items.length === 0 ? (
              <div className="p-8 text-center text-[length:var(--font-size-md)] text-[color:var(--color-text-muted)]">回收站为空</div>
            ) : (
              items.map((item) => (
                <div key={`${item.category}:${item.trashName}`} className="flex items-center justify-between gap-4 border-b border-[var(--color-border-light)] p-3 last:border-b-0">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="flex-shrink-0 flex items-center justify-center w-8 h-8 rounded-lg bg-[var(--color-bg-muted)]">
                      {getItemIcon(item)}
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-[length:var(--font-size-lg)] font-medium text-[color:var(--color-text-primary)]" title={item.businessName || item.originalName}>{item.businessName || item.originalName}</span>
                        <span className="flex-shrink-0 rounded bg-[var(--color-border)] px-1.5 py-0.5 text-[length:var(--font-size-xs)] text-[color:var(--color-text-secondary)]">{getItemTypeName(item)}</span>
                      </div>
                      <div className="mt-1 flex items-center gap-3 truncate text-[length:var(--font-size-base)] text-[color:var(--color-text-muted)]">
                        <span title={item.originalPath}>路径：{item.originalPath || item.trashName}</span>
                        <span>时间：{formatDeletedAt(item.deletedAt)}</span>
                        {item.isImage && item.previewUrl && (
                          <div className="group relative flex items-center">
                            <button type="button" className="cursor-pointer border-none bg-transparent p-0 text-[color:var(--color-primary)] hover:underline " aria-label={`预览 ${item.businessName || item.originalName}`} onClick={(event) => {
                              const preview = event.currentTarget.nextElementSibling
                              preview?.classList.toggle('hidden')
                            }}>预览图片</button>
                            <div className="absolute bottom-full left-0 z-50 mb-2 hidden w-48 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-1 shadow-lg group-focus-within:block group-hover:block">
                              <img src={item.previewUrl} alt={`${item.businessName || item.originalName}预览`} className="h-auto w-full rounded object-contain" />
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    className={TM_UI.buttonLg}
                    onClick={() => void handleRestore(item)}
                    disabled={loading}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    恢复
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
        <div className="p-[14px_24px] border-t border-[var(--color-border-light)] flex justify-between gap-2.5">
          <button type="button" className={tmUI(TM_UI.buttonDanger, "tm-btn--xl")} onClick={() => void handleClear()} disabled={loading || items.length === 0}>
            <Trash2 className="h-3.5 w-3.5" />
            清空回收站
          </button>
          <button type="button" className={TM_UI.buttonXl} onClick={onClose} disabled={loading}>关闭</button>
        </div>
      </div>
    </div>
  )
}
