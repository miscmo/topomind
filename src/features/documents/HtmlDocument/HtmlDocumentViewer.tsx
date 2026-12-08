import { useEffect, useState } from 'react'
import { FileWarning } from 'lucide-react'
import { useStorage } from '../../../core/storage'
import type { ImportedDocumentView } from '../../../core/storage'

interface HtmlDocumentViewerProps {
  /** 文档实际所属节点路径（关联视图下与当前选中节点不同，不能用选中节点） */
  cardPath: string | null
  documentId: string | null
  title: string
}

/**
 * 导入型 HTML 的只读阅读器，占据原编辑器内容区域。
 *
 * 正文不进 IPC、不进 JS 内存：主进程校验引用 JSON 后只回一个 local-file:// URL，
 * iframe 直接按字节加载 _docs/_files/<id>.html。sandbox 只开脚本与表单，
 * 不给 same-origin / top-navigation / popups / downloads：
 *   - 页面内的按钮、动画、脚本交互照常工作；
 *   - 外链导航由主进程 will-frame-navigate 拦截，改用系统浏览器打开；
 *   - 远程 CDN 资源是子资源请求，不受该拦截影响，照常联网加载。
 * 组件从不接入写入回调或保存链路：这篇文档在右栏只有阅读能力。
 */
export function HtmlDocumentViewer({ cardPath, documentId, title }: HtmlDocumentViewerProps) {
  const storage = useStorage()
  const [view, setView] = useState<ImportedDocumentView | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    setView(null)
    if (!cardPath || !documentId) {
      setLoading(false)
      setError('文档所在节点或文档 id 缺失')
      return
    }
    storage.readImportedDocument(cardPath, documentId)
      .then((next) => {
        if (cancelled) return
        setView(next)
        setLoading(false)
      })
      .catch((e: unknown) => {
        if (cancelled) return
        setError(e instanceof Error ? e.message : String(e))
        setLoading(false)
      })
    return () => { cancelled = true }
  }, [storage, cardPath, documentId])

  const placeholder = (message: string, detail: string) => (
    <div className="h-full min-h-0 w-full flex flex-col items-center justify-center gap-2 p-6 text-center">
      <FileWarning className="h-6 w-6 text-[var(--color-text-muted)]" />
      <div className="text-[length:var(--font-size-md)] font-semibold text-[var(--color-text-primary)]">{message}</div>
      <div className="max-w-[420px] text-[length:var(--font-size-base)] leading-5 text-[var(--color-text-muted)]">{detail}</div>
    </div>
  )

  return (
    <div
      data-tm-html-document-viewer={documentId ?? ''}
      className="h-full min-h-0 w-full flex flex-col bg-[var(--color-surface)]"
    >
      {loading
        ? placeholder('正在加载文档…', '')
        : error
          ? placeholder('无法打开该文档', error)
          : view?.missing
            ? placeholder('源文件缺失', '文档记录仍在列表中，但对应的源文件已丢失。可从回收站恢复，或重新导入。')
            : (
              <iframe
                key={view?.url}
                data-tm-html-document-frame={view?.documentId}
                title={title || view?.sourceName || 'HTML 文档'}
                src={view?.url}
                sandbox="allow-scripts allow-forms"
                referrerPolicy="no-referrer"
                className="h-full min-h-0 w-full flex-1 border-0 bg-[var(--color-surface)]"
              />
            )}
    </div>
  )
}
