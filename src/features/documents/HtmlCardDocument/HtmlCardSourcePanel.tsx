/**
 * HTML 卡片源码面板 —— **只读**。
 *
 * 卡片源码只能由模型整篇写入（设计文档 §2 决策 #2 + 2026-12-15 用户决策：
 * 「只读查看 + 回滚，不给改」）。因此本面板**刻意不提供任何可编辑控件**：
 *
 *   - 源码用 `<pre>` 而不是 `<textarea>` —— 后者即使加了 `readOnly` 也会让人以为
 *     「这里可以改」，而改完之后 AI 通道的摘要、审计、回滚基线会全部失真。
 *   - 唯一会写盘的交互是「回滚到某个历史版本」，且回滚后的内容仍算模型产出
 *     （`metadata.generatedBy` 不变），只是把某一版重新写回当前。
 *
 * 面板按 `documentId` 订阅外部写：AI 写完卡片后这里会自动刷新，不需要关掉重开。
 */
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { X, RotateCcw, Lock, Copy } from 'lucide-react'
import { useStorage } from '../../../core/storage'
import { logAction } from '../../../core/log-backend'
import { useConfirmStore } from '../../../shared/ui/ConfirmModal/confirmStore'
import { toast } from '../../../shared/ui/Toaster/toastStore'
import { Button } from '../../../shared/ui/button'
import { modalOverlayBaseClassName, modalOverlayEnterClassName, modalPanelEnterClassName } from '../../../shared/ui/modal'
import { isActiveCanvasReadOnly } from '../../../stores/canvasReadOnlyStore'
import {
  publishDocumentExternalWrite,
  useDocumentExternalRevision,
} from '../services/documentExternalWriteBus'
import {
  htmlCardPlainText,
  normalizeHtmlCardDocumentContent,
  rollbackHtmlCardContent,
  type HtmlCardDocumentContent,
} from './htmlCardDocumentTypes'
import { useHtmlCardSourcePanelStore } from './htmlCardSourcePanelStore'

function formatSnapshotTime(at: number): string {
  if (!Number.isFinite(at) || at <= 0) return '未知时间'
  try {
    return new Date(at).toLocaleString('zh-CN', { hour12: false })
  } catch {
    return String(at)
  }
}

export const HtmlCardSourcePanel = memo(function HtmlCardSourcePanel() {
  const target = useHtmlCardSourcePanelStore((state) => state.target)
  const close = useHtmlCardSourcePanelStore((state) => state.close)
  const storage = useStorage()
  const confirm = useConfirmStore((state) => state.open)
  const revision = useDocumentExternalRevision(target?.documentId ?? null)

  const [content, setContent] = useState<HtmlCardDocumentContent | null>(null)
  const [loadError, setLoadError] = useState(false)
  const [rollingBack, setRollingBack] = useState(false)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  const documentId = target?.documentId ?? ''
  const cardPath = target?.cardPath ?? ''
  const title = target?.title ?? ''

  // 读盘：按 documentId 定向订阅，AI 写完卡片后这里自动刷新。
  useEffect(() => {
    if (!documentId || !cardPath) return undefined
    let cancelled = false
    void storage.readTopoDocument(cardPath, documentId).then((raw) => {
      if (cancelled) return
      try {
        setContent(normalizeHtmlCardDocumentContent(raw, title))
        setLoadError(false)
      } catch {
        // 未知 version：绝不回写覆盖原始数据，只提示。
        setLoadError(true)
      }
    }).catch(() => { if (!cancelled) setLoadError(true) })
    return () => { cancelled = true }
  }, [cardPath, documentId, revision, storage, title])

  // 关闭时把焦点还给打开面板的元素，键盘用户不会丢位置。
  useEffect(() => {
    if (!target) return undefined
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const timer = window.setTimeout(() => closeButtonRef.current?.focus(), 0)
    return () => {
      window.clearTimeout(timer)
      previousFocusRef.current?.focus()
    }
  }, [target])

  const handleRollback = useCallback(async (index: number) => {
    if (!content || !documentId || !cardPath || rollingBack) return
    if (isActiveCanvasReadOnly()) {
      toast({ level: 'warn', title: '画布只读', message: '当前画布为只读状态，无法回滚卡片。' })
      return
    }
    const confirmed = await confirm({
      title: '回滚卡片版本',
      message: '将把卡片恢复为该历史版本。当前版本会同时被压入历史，因此回滚本身也可以再被回滚。',
      confirmText: '回滚',
      confirmVariant: 'default',
    })
    if (!confirmed) return
    const next = rollbackHtmlCardContent(content, index, Date.now())
    if (!next) {
      toast({ level: 'error', title: '回滚失败', message: '该快照不可用（空内容或已被淘汰），卡片保持原状。' })
      return
    }
    setRollingBack(true)
    try {
      await storage.writeTopoDocument(cardPath, documentId, next)
      publishDocumentExternalWrite({ documentId, cardPath, content: next })
      setContent(next)
      // 回滚是一次真实写盘（历史只追加），必须留痕：否则「卡片为什么变了」无据可查。
      void logAction('htmlcard.rollback', 'HtmlCardSourcePanel', {
        documentId,
        index,
        historySize: next.metadata?.history?.length ?? 0,
      })
      toast({ level: 'info', title: '已回滚', message: '卡片已恢复为所选版本。' })
    } catch (error) {
      toast({ level: 'error', title: '回滚失败', message: '写入失败，卡片保持原状。' })
      void logAction('htmlcard.rollback_failed', 'HtmlCardSourcePanel', {
        documentId,
        error: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setRollingBack(false)
    }
  }, [cardPath, confirm, content, documentId, rollingBack, storage])

  /**
   * 复制摘要：卡片在跨源 iframe 里，宿主拿不到 DOM，复制富文本只能退化成纯文本
   * （设计文档 §12）。文案与导出共用 `htmlCardPlainText`，两处口径不会漂移。
   */
  const handleCopySummary = useCallback(async () => {
    if (!content) return
    try {
      await navigator.clipboard.writeText(htmlCardPlainText(content))
      toast({ level: 'info', title: '已复制', message: '卡片摘要已复制为纯文本。' })
    } catch {
      toast({ level: 'error', title: '复制失败', message: '剪贴板不可用，摘要未复制。' })
    }
  }, [content])

  const handleKeyDown = useCallback((event: React.KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      close()
    }
  }, [close])

  if (!target) return null

  const history = content?.metadata?.history ?? []
  // 展示顺序：最新在上。index 仍指向原数组，回滚时按原下标取。
  const historyEntries = history
    .map((entry, index) => ({ entry, index }))
    .reverse()

  return (
    <div
      className={`${modalOverlayBaseClassName} ${modalOverlayEnterClassName} z-[var(--z-dialog)]`}
      onClick={close}
      onKeyDown={handleKeyDown}
    >
      <div
        className={`tm-dialog tm-dialog--scroll w-full max-w-[880px] ${modalPanelEnterClassName}`}
        onClick={(event) => event.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="htmlcard-source-title"
        data-tm-htmlcard-source-panel={documentId}
      >
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="truncate text-base font-semibold" id="htmlcard-source-title">
                {title || 'HTML 卡片'}
              </span>
              <span className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--color-border)] px-1.5 py-0.5 text-[length:var(--font-size-xs)] leading-4 text-[color:var(--color-text-muted)]">
                <Lock className="h-3 w-3" />
                只读
              </span>
            </div>
            <p className="mt-1 text-[length:var(--font-size-sm)] leading-5 text-[color:var(--color-text-muted)]">
              卡片源码由模型整篇编写，不能手动编辑。让 AI 修改请右键节点选「让 AI 修改此节点」。
            </p>
          </div>
          <Button
            variant="ghost"
            size="icon"
            onClick={close}
            ref={closeButtonRef}
            aria-label="关闭源码面板"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="tm-dialog-body flex flex-col gap-3">
          {loadError && (
            <div className="rounded-md border border-[var(--color-border)] px-3 py-2 text-[length:var(--font-size-sm)] text-[color:var(--color-text-muted)]">
              载荷读取失败或版本不受支持，原始数据已保留。
            </div>
          )}
          {!loadError && !content && (
            <div className="px-3 py-2 text-[length:var(--font-size-sm)] text-[color:var(--color-text-muted)]">
              正在加载卡片内容…
            </div>
          )}
          {content && (
            <>
              <section className="flex flex-col gap-1">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-[length:var(--font-size-sm)] font-medium">摘要</h3>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => { void handleCopySummary() }}
                  >
                    <Copy className="mr-1 h-3 w-3" />
                    复制摘要
                  </Button>
                </div>
                <div
                  className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg-muted)] px-3 py-2 text-[length:var(--font-size-sm)] leading-5"
                  data-tm-htmlcard-source-summary="true"
                >
                  {content.summary || '（该卡片没有摘要）'}
                </div>
              </section>

              <section className="flex flex-col gap-1">
                <h3 className="text-[length:var(--font-size-sm)] font-medium">
                  源码
                  <span className="ml-2 text-[length:var(--font-size-xs)] font-normal text-[color:var(--color-text-muted)]">
                    {content.html.length} 字
                  </span>
                </h3>
                <pre
                  className="max-h-[320px] overflow-auto rounded-md border border-[var(--color-border)] bg-[var(--color-bg-muted)] px-3 py-2 font-mono text-[length:var(--font-size-xs)] leading-5 whitespace-pre-wrap break-words"
                  data-tm-htmlcard-source-html="true"
                >
                  {content.html || '（空白卡片 · 内容由 AI 编写）'}
                </pre>
              </section>

              <section className="flex flex-col gap-1">
                <h3 className="text-[length:var(--font-size-sm)] font-medium">
                  历史版本
                  <span className="ml-2 text-[length:var(--font-size-xs)] font-normal text-[color:var(--color-text-muted)]">
                    {historyEntries.length} / 5
                  </span>
                </h3>
                {historyEntries.length === 0 ? (
                  <div className="px-3 py-2 text-[length:var(--font-size-sm)] text-[color:var(--color-text-muted)]">
                    还没有历史版本。AI 每次改写卡片都会在这里留下一份快照。
                  </div>
                ) : (
                  <ul className="flex flex-col gap-1" data-tm-htmlcard-source-history="true">
                    {historyEntries.map(({ entry, index }) => (
                      <li
                        key={`${entry.at}-${index}`}
                        className="flex items-center gap-3 rounded-md border border-[var(--color-border)] px-3 py-2"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="text-[length:var(--font-size-xs)] text-[color:var(--color-text-muted)]">
                            {formatSnapshotTime(entry.at)} · {entry.html.length} 字
                          </div>
                          <div className="truncate text-[length:var(--font-size-sm)] leading-5">
                            {entry.summary || '（该版本没有摘要）'}
                          </div>
                        </div>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={rollingBack}
                          onClick={() => { void handleRollback(index) }}
                        >
                          <RotateCcw className="mr-1 h-3 w-3" />
                          回滚
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          )}
        </div>

        <div className="flex justify-end">
          <Button variant="outline" onClick={close}>关闭</Button>
        </div>
      </div>
    </div>
  )
})

export default HtmlCardSourcePanel
