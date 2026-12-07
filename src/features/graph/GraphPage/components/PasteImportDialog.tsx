/**
 * 粘贴文本导入对话框。
 *
 * 流程：画布空白处右键 → 本弹窗 → 粘贴（或读取剪贴板）→ 实时预览每个单元格
 * 将落到哪个格位 → 确认后由 useGraphPageActions 建到右键点击的位置。
 *
 * 设计取舍：纯文本已经丢掉了合并单元格信息，所以不追求「自动猜准」，而是把
 * 推断过的行显式标出来，并让源文本始终可编辑 —— 给某行开头补一个 Tab 就能
 * 修正一列，比在预览里拖格子直观得多。源文本与预览共用同一份解析结果，
 * 实际导入也复用 planToGridPlacements，避免「预览一套、落盘另一套」。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ClipboardPaste } from 'lucide-react'
import { Button } from '../../../../shared/ui/button'
import {
  modalOverlayBaseClassName,
  modalOverlayEnterClassName,
  modalPanelEnterClassName,
} from '../../../../shared/ui/modal'
import { TM_UI } from '../../../../shared/ui/controlStyles'
import {
  parsePastedTable,
  planToGridPlacements,
  type PasteImportPlan,
} from '../model/pasteImportParser'

interface PasteImportDialogProps {
  onConfirm: (plan: PasteImportPlan) => void | Promise<void>
  onClose: () => void
}

export const PasteImportDialog = memo(function PasteImportDialog({
  onConfirm,
  onClose,
}: PasteImportDialogProps) {
  const [text, setText] = useState('')
  const [padCategoryColumns, setPadCategoryColumns] = useState(true)
  const [clipboardHint, setClipboardHint] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  const plan = useMemo(
    () => parsePastedTable(text, { padCategoryColumns }),
    [text, padCategoryColumns],
  )
  const placements = useMemo(() => planToGridPlacements(plan), [plan])
  const cellByKey = useMemo(
    () => new Map(plan.cells.map((cell) => [`${cell.row}:${cell.col}`, cell])),
    [plan],
  )
  const previewCols = Math.max(1, plan.cols)

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    textareaRef.current?.focus()
    return () => { previous?.focus() }
  }, [])

  const readClipboard = useCallback(async () => {
    try {
      const value = await navigator.clipboard.readText()
      if (!value.trim()) {
        setClipboardHint('剪贴板里没有文本内容，请直接粘贴')
        return
      }
      setText(value)
      setClipboardHint('')
      textareaRef.current?.focus()
    } catch {
      setClipboardHint('读取剪贴板失败，请在左侧文本框里按 Ctrl+V 粘贴')
    }
  }, [])

  const handleConfirm = useCallback(async () => {
    if (plan.cells.length === 0 || submitting) return
    setSubmitting(true)
    try {
      await onConfirm(plan)
    } finally {
      setSubmitting(false)
    }
  }, [plan, submitting, onConfirm])

  const handleKeyDown = useCallback((event: React.KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      onClose()
      return
    }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault()
      void handleConfirm()
    }
  }, [onClose, handleConfirm])

  return (
    <div
      className={`${modalOverlayBaseClassName} ${modalOverlayEnterClassName} z-[var(--z-global)]`}
      onClick={onClose}
      onKeyDown={handleKeyDown}
      data-tm-paste-import-dialog
    >
      <div
        className={`flex w-full max-w-[880px] flex-col gap-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-5 shadow-popover ${modalPanelEnterClassName}`}
        style={{ maxHeight: 'calc(100vh - 80px)' }}
        onClick={(event) => event.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="paste-import-title"
      >
        <div className="flex items-center justify-between gap-3">
          <div>
            <div id="paste-import-title" className="text-sm font-medium text-[var(--color-text-primary)]">
              从粘贴文本导入节点
            </div>
            <div className="text-xs text-[var(--color-text-muted)]">
              粘贴从表格复制的纯文本，确认预览后导入到右键点击的位置
            </div>
          </div>
          <span className="text-xs text-[var(--color-text-muted)]" data-tm-paste-import-count>
            {placements.length} 个节点 · {plan.rows} 行 × {plan.cols} 列
          </span>
        </div>

        <div className="grid min-h-0 flex-1 grid-cols-2 gap-4">
          <div className="flex min-h-0 flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-[var(--color-text-primary)]">源文本</span>
              <Button variant="outline" onClick={() => void readClipboard()}>
                <ClipboardPaste className="mr-1 h-3.5 w-3.5" />
                读取剪贴板
              </Button>
            </div>
            <textarea
              ref={textareaRef}
              className={`${TM_UI.input} w-full flex-1 resize-none font-mono text-xs leading-relaxed`}
              style={{ minHeight: 240 }}
              value={text}
              onChange={(event) => setText(event.target.value)}
              placeholder={'在这里粘贴表格文本，Tab 分隔列，换行分隔行\n\n可直接编辑：给某行开头补一个 Tab，就能把整行右移一列'}
              spellCheck={false}
              data-tm-paste-import-textarea
            />
            {clipboardHint && (
              <div className="text-xs text-[var(--color-text-muted)]">{clipboardHint}</div>
            )}
            <label className="flex items-center gap-2 text-xs text-[var(--color-text-primary)]">
              <input
                type="checkbox"
                checked={padCategoryColumns}
                onChange={(event) => setPadCategoryColumns(event.target.checked)}
                data-tm-paste-import-pad-toggle
              />
              自动补齐被复制吃掉的分类列
            </label>
          </div>

          <div className="flex min-h-0 flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-[var(--color-text-primary)]">导入后效果</span>
              <span className="text-xs text-[var(--color-text-muted)]">
                每格占 {plan.cellColumns} × {plan.cellRows} 格
              </span>
            </div>
            <div
              className="min-h-0 flex-1 overflow-auto rounded-lg border border-[var(--color-border)] bg-[var(--color-canvas-bg)] p-2"
              data-tm-paste-import-preview
            >
              {placements.length === 0 ? (
                <div className="flex h-full min-h-[200px] items-center justify-center text-xs text-[var(--color-text-muted)]">
                  粘贴文本后这里会显示节点将落在的格位
                </div>
              ) : (
                <div
                  className="grid gap-1"
                  style={{ gridTemplateColumns: `repeat(${previewCols}, minmax(88px, 1fr))` }}
                >
                  {Array.from({ length: plan.rows * previewCols }, (_, index) => {
                    const row = Math.floor(index / previewCols)
                    const col = index % previewCols
                    const cell = cellByKey.get(`${row}:${col}`)
                    if (!cell) {
                      return <div key={index} className="h-8 rounded border border-transparent" />
                    }
                    const background = cell.inferred
                      ? 'var(--color-accent-soft)'
                      : cell.longText
                        ? 'var(--color-danger-soft)'
                        : 'var(--color-surface)'
                    return (
                      <div
                        key={index}
                        className="flex h-8 items-center overflow-hidden rounded border border-[var(--color-border)] px-1.5 text-xs"
                        style={{ background }}
                        title={cell.text}
                        data-tm-paste-import-node
                        data-tm-paste-import-row={cell.row}
                        data-tm-paste-import-col={cell.col}
                        data-tm-paste-import-inferred={cell.inferred ? 'true' : 'false'}
                      >
                        <span className="truncate text-[var(--color-text-primary)]">{cell.text}</span>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
            <div className="text-xs text-[var(--color-text-muted)]">
              蓝色 = 推断补齐的行；红色 = 文字较长，建议导入后挂节点正文
            </div>
          </div>
        </div>

        {plan.warnings.length > 0 && (
          <div className="flex flex-col gap-1 rounded-lg bg-[var(--color-hover-bg)] p-2 text-xs text-[var(--color-text-muted)]">
            {plan.warnings.map((warning) => <div key={warning}>{warning}</div>)}
          </div>
        )}

        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>取消</Button>
          <Button
            variant="default"
            onClick={() => void handleConfirm()}
            disabled={plan.cells.length === 0 || submitting}
            data-tm-paste-import-confirm
          >
            {submitting ? '导入中…' : `导入 ${placements.length} 个节点`}
          </Button>
        </div>
      </div>
    </div>
  )
})
