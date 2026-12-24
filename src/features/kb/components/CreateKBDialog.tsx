
import { useEffect, useRef } from 'react'
import { X } from 'lucide-react'
import { modalOverlayBaseClassName, modalOverlayEnterClassName, modalPanelEnterClassName } from '../../../shared/ui/modal'
import { TM_UI } from '../../../shared/ui/controlStyles'

interface CreateKBDialogProps {
  visible: boolean
  name: string
  loading: boolean
  error: string
  onNameChange: (name: string) => void
  onErrorClear: () => void
  onClose: () => void
  onSubmit: () => void
}

export function CreateKBDialog(props: CreateKBDialogProps) {
  const { visible, name, loading, error, onNameChange, onErrorClear, onClose, onSubmit } = props
  const dialogRef = useRef<HTMLDivElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!visible) return
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const input = dialogRef.current?.querySelector<HTMLInputElement>('#kb-name')
    input?.focus()
    return () => previousFocusRef.current?.focus()
  }, [visible])

  if (!visible) return null

  return (
    <div
      className={`${modalOverlayBaseClassName} ${modalOverlayEnterClassName} z-[var(--z-dialog)]`}
      onKeyDown={(e) => { if (e.key === 'Escape' && !loading) onClose() }}
      onClick={(e) => { if (!loading && e.target === e.currentTarget) onClose() }}
    >
      <div ref={dialogRef} className={`tm-dialog tm-dialog--scroll tm-dialog--flush w-[440px] max-w-[90%] ${modalPanelEnterClassName}`} role="dialog" aria-modal="true" aria-labelledby="create-kb-title" aria-describedby={error ? 'create-kb-error' : undefined}>
        <div className="p-[18px_24px] border-b border-[var(--color-border-light)] flex justify-between items-center [&>h3]:text-[length:var(--font-size-xl)] [&>h3]:m-0 [&>h3]:font-bold">
          <h3 id="create-kb-title">新建知识库</h3>
          <button type="button" aria-label="关闭新建知识库弹窗" className={TM_UI.iconButton} onClick={onClose} disabled={loading}><X className="h-3.5 w-3.5" aria-hidden="true" /></button>
        </div>
        <div className="p-[20px_24px]">
          <div className="mb-4">
            <label htmlFor="kb-name" className="mb-1.5 block text-[length:var(--font-size-md)] font-medium text-[color:var(--color-text-secondary)]">知识库名称</label>
            <input
              id="kb-name"
              type="text"
              className={TM_UI.inputLg}
              value={name}
              onChange={(e) => { onNameChange(e.target.value); onErrorClear() }}
              onKeyDown={(e) => { if (e.key === 'Enter' && !loading) { e.preventDefault(); onSubmit() } }}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? 'create-kb-error' : undefined}
              placeholder="输入知识库名称"
              autoFocus
            />
            {error && <div id="create-kb-error" className="text-[color:var(--color-danger)] text-[length:var(--font-size-base)] mt-1.5" role="alert">{error}</div>}
          </div>
        </div>
        <div className="p-[14px_24px] border-t border-[var(--color-border-light)] flex justify-end gap-2.5">
          <button type="button" className={TM_UI.buttonXl} onClick={onClose} disabled={loading}>取消</button>
          <button type="button" className={TM_UI.buttonPrimaryXl} onClick={onSubmit} disabled={loading}>
            {loading ? '创建中...' : '创建'}
          </button>
        </div>
      </div>
    </div>
  )
}
