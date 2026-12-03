import { useEffect } from 'react'
import { useToastStore, type ToastItem } from './toastStore'

const LEVEL_STYLES: Record<ToastItem['level'], { bar: string; label: string }> = {
  info: { bar: 'bg-[var(--color-accent)]', label: 'text-[var(--color-text-secondary)]' },
  // 不写 fallback：tokens.css 必然存在，写死一份 hex 只会形成与真源不一致的第二份定义。
  warn: { bar: 'bg-[var(--color-warning)]', label: 'text-[var(--color-warning)]' },
  error: { bar: 'bg-[var(--color-danger)]', label: 'text-[var(--color-danger)]' },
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
        <div className={`text-[13px] font-semibold ${style.label}`}>
          {LEVEL_LABEL[item.level]}：{item.title}
        </div>
        {item.message && (
          <div className="mt-1 break-words text-[12px] leading-snug text-[var(--color-text-secondary)]">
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
            className="mt-2 rounded-md border border-[var(--color-border)] px-2.5 py-1 text-[12px] font-medium text-[var(--color-accent)] transition-colors hover:bg-[var(--color-accent-soft)]"
          >
            {item.action.label}
          </button>
        )}
      </div>
      <button
        type="button"
        onClick={() => dismiss(item.id)}
        className="shrink-0 text-[var(--color-text-muted)] transition-colors hover:text-[var(--color-text)]"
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
    // Toasts must sit ABOVE every dialog, otherwise e.g. a "deleted" toast is
    // hidden behind the still-open dialog that triggered it. Existing layers:
    // ConfirmModal 99999 > KB dialogs 10000 > PromptModal 9999 > BlockNote
    // popovers 4000/4001 > TabBar dropdown 3002 > titlebar menu 3000.
    // Keep this above the highest of them.
    <div
      className="pointer-events-none fixed z-[100000] flex flex-col gap-2"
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
