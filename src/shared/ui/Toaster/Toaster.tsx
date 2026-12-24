import { useEffect } from 'react'
import { useToastStore, type ToastItem } from './toastStore'

const LEVEL_STYLES: Record<ToastItem['level'], { bar: string; label: string }> = {
  info: { bar: 'bg-[var(--color-accent)]', label: 'text-[color:var(--color-text-secondary)]' },
  // 不写 fallback：tokens.css 必然存在，写死一份 hex 只会形成与真源不一致的第二份定义。
  warn: { bar: 'bg-[var(--color-warning)]', label: 'text-[color:var(--color-warning)]' },
  error: { bar: 'bg-[var(--color-danger)]', label: 'text-[color:var(--color-danger)]' },
}

const LEVEL_LABEL: Record<ToastItem['level'], string> = {
  info: '提示',
  warn: '警告',
  error: '错误',
}

function ToastCard({ item }: { item: ToastItem }) {
  const dismiss = useToastStore((s) => s.dismissToast)

  useEffect(() => {
    if (item.duration <= 0) return
    const timer = window.setTimeout(() => dismiss(item.id), item.duration)
    return () => window.clearTimeout(timer)
  }, [item.id, item.duration, dismiss])

  const style = LEVEL_STYLES[item.level]
  return (
    <div
      role="alert"
      className="tm-fade-enter pointer-events-auto flex w-[320px] max-w-[90vw] gap-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3.5 py-3 shadow-lg"
    >
      <div className={`mt-0.5 h-full w-1 shrink-0 rounded-full ${style.bar}`} />
      <div className="min-w-0 flex-1">
        <div className={`text-[length:var(--font-size-md)] font-semibold ${style.label}`}>
          {LEVEL_LABEL[item.level]}：{item.title}
        </div>
        {item.message && (
          <div className="mt-1 whitespace-pre-line break-words text-[length:var(--font-size-base)] leading-snug text-[color:var(--color-text-secondary)]">
            {item.message}
          </div>
        )}
        {item.action && (
          <button
            type="button"
            onClick={() => {
              item.action?.onClick()
              dismiss(item.id)
            }}
            className="mt-2 rounded-md border border-[var(--color-border)] px-2.5 py-1 text-[length:var(--font-size-base)] font-medium text-[color:var(--color-accent)] transition-colors hover:bg-[var(--color-accent-soft)]"
          >
            {item.action.label}
          </button>
        )}
      </div>
      <button
        type="button"
        onClick={() => dismiss(item.id)}
        className="shrink-0 text-[color:var(--color-text-muted)] transition-colors hover:text-[color:var(--color-text)]"
        aria-label="关闭"
      >
        ✕
      </button>
    </div>
  )
}

export function Toaster() {
  const toasts = useToastStore((s) => s.toasts)
  return (
    // Toast 必须高于一切对话框，否则「已删除」这类提示会被触发它的对话框盖住。
    // 层级真源是 tokens.css 的对话框栈（--z-dialog < --z-dialog-nested <
    // --z-dialog-confirm < --z-toast），这里只引用，不维护第二份排序清单。
    <div
      className="pointer-events-none fixed z-[var(--z-toast)] flex flex-col gap-2"
      style={{
        right: 'calc(var(--window-inner-lining) + 8px)',
        bottom: 'calc(var(--window-inner-lining) + 8px)',
      }}
    >
      {toasts.map((item) => (
        <ToastCard key={item.id} item={item} />
      ))}
    </div>
  )
}
