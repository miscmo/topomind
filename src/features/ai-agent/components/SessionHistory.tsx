/**
 * 历史会话浮窗（P4-S → P4-T）。
 *
 * 挂在标题栏下方的浮层，不占文档流、不挤压消息区：
 *  - 只消费 agentSessionListStore 的摘要，正文由主进程 JSONL 提供；
 *  - 点击条目统一走 switchSession，tab 栏由 agentSessionTabsStore 订阅 activeSessionId 自动补位：
 *    未打开过的会话会新增 tab，已打开过的只切激活态、不重复插入；
 *  - 「已在会话栏」用蓝色小圆点标记，浮窗不随点击自动关闭，方便连开多个会话；
 *    关闭入口：右上角 X / 再次点历史按钮 / 点击浮窗外 / Escape。
 *  - 删除用内联二次确认而不是 window.confirm；240px 窄栏下所有行 min-w-0。
 *
 * 稳定性契约：data-tm-ai-session-* 全套选择器保留，历史 GUI 冒烟无需改写。
 */
import { useEffect, useRef, useState, type RefObject } from 'react'
import { Clock3, MessageSquare, Plus, Trash2, X } from 'lucide-react'
import { subscribeInput } from '@/shared/input/inputBus.ts'
import { TM_UI, tmUI } from '@/shared/ui/controlStyles'
import { useAgentSessionListStore } from '../model/agentSessionListStore'
import { useAgentSessionTabsStore } from '../model/agentSessionTabsStore'

interface SessionHistoryProps {
  /** 历史按钮：定位锚点 + 「点击外部关闭」白名单。 */
  triggerRef: RefObject<HTMLButtonElement | null>
  onClose: () => void
}

function formatTime(ts: number): string {
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value: number) => String(value).padStart(2, '0')
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  const now = new Date()
  if (date.toDateString() === now.toDateString()) return `今天 ${time}`
  return `${date.getMonth() + 1}/${date.getDate()} ${time}`
}

export default function SessionHistory({ triggerRef, onClose }: SessionHistoryProps) {
  const summaries = useAgentSessionListStore((state) => state.summaries)
  const activeId = useAgentSessionListStore((state) => state.activeSessionId)
  const loading = useAgentSessionListStore((state) => state.loading)
  const error = useAgentSessionListStore((state) => state.error)
  const openSessionIds = useAgentSessionTabsStore((state) => state.openSessionIds)
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)

  // 输入总线 overlay 档位：关闭判定永不被手势层的消费标记挡住。
  // trigger 与浮窗内部都算「内部点击」，避免点历史按钮时先关再开。
  useEffect(() => subscribeInput({
    id: 'ai-session-history',
    phase: 'overlay',
    types: ['pointerdown', 'keydown'],
    handle: (ctx) => {
      if (ctx.type === 'keydown') {
        if ((ctx.event as KeyboardEvent).key === 'Escape') onClose()
        return
      }
      const target = ctx.event.target
      if (target instanceof Node
        && (popoverRef.current?.contains(target) || triggerRef.current?.contains(target))) return
      onClose()
    },
  }), [onClose, triggerRef])

  const createNew = () => {
    void useAgentSessionListStore.getState().newSession()
    setConfirmId(null)
  }

  const open = (id: string) => {
    if (busyId === id || id === activeId) return
    setConfirmId(null)
    setBusyId(id)
    void useAgentSessionListStore.getState().switchSession(id).finally(() => setBusyId(null))
  }

  const remove = (id: string) => {
    if (busyId === id) return
    setBusyId(id)
    void useAgentSessionListStore.getState().deleteSession(id).finally(() => {
      setBusyId(null)
      setConfirmId(null)
    })
  }

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label="历史会话"
      className={tmUI(
        TM_UI.aiSessionPopover,
        'tm-popover-enter absolute left-1 right-1 top-full z-[var(--z-popover)] mt-1.5 flex max-h-[min(440px,62vh)] min-w-0 flex-col',
      )}
      data-tm-ai-session-history=""
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--color-border-light)] bg-[var(--color-bg-muted)] px-2.5 py-2">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[var(--color-accent-soft)] text-[color:var(--color-accent)]">
          <Clock3 className="h-3.5 w-3.5" strokeWidth={2} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="tm-label block truncate">历史会话</span>
          <span className="tm-hint block truncate">{summaries.length} 个会话 · 点击切换</span>
        </span>
        <button
          type="button"
          title="新建会话"
          onClick={createNew}
          className={tmUI(TM_UI.buttonGhost, 'h-6 shrink-0 px-2 text-[length:var(--font-size-xs)]')}
          data-tm-ai-session-new=""
        >
          <Plus className="h-3 w-3" />新建
        </button>
        <button
          type="button"
          title="关闭历史会话"
          aria-label="关闭历史会话"
          onClick={onClose}
          className={tmUI(TM_UI.iconButton, 'shrink-0')}
          data-tm-ai-session-close=""
        >
          <X className={TM_UI.iconSm} />
        </button>
      </div>

      {error && (
        <div
          className="mx-2 mt-2 shrink-0 break-words rounded-md border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-2 py-1.5 text-[length:var(--font-size-xs)] text-[color:var(--color-danger)]"
          data-tm-ai-session-error=""
        >
          {error}
        </div>
      )}
      {loading && summaries.length === 0 && (
        <div className="tm-hint flex shrink-0 items-center gap-1.5 px-3 py-3">
          <span className="h-3 w-3 shrink-0 animate-spin rounded-full border border-[var(--color-border-strong)] border-t-[var(--color-accent)]" />
          正在载入历史会话…
        </div>
      )}
      {!loading && summaries.length === 0 && !error && (
        <div className="flex flex-col items-center gap-1 px-3 py-6 text-center" data-tm-ai-session-empty="">
          <MessageSquare className="h-5 w-5 text-[color:var(--color-text-muted)] opacity-40" />
          <span className="tm-hint">暂无历史会话</span>
          <span className="tm-hint text-[length:var(--font-size-xs)] opacity-70">点击右上角「新建」开始一段对话</span>
        </div>
      )}

      <div
        className={tmUI(TM_UI.scroll, 'min-h-0 flex-1 overflow-y-auto p-1.5')}
        data-tm-ai-session-list=""
      >
        {summaries.map((item) => {
          const isActive = item.id === activeId
          const isOpened = openSessionIds.includes(item.id)
          if (confirmId === item.id) {
            return (
              <div
                key={item.id}
                className="mb-1 flex min-w-0 flex-col gap-2 rounded-lg border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-2.5 py-2 last:mb-0"
                data-tm-ai-session-confirm={item.id}
              >
                <span className="min-w-0 break-words text-[length:var(--font-size-sm)] leading-snug text-[color:var(--color-text-primary)]">
                  删除会话「<span className="font-medium">{item.title}</span>」？
                </span>
                <span className="flex items-center justify-end gap-1">
                  <button
                    type="button"
                    onClick={() => setConfirmId(null)}
                    className={tmUI(TM_UI.buttonGhost, 'h-6 px-2 text-[length:var(--font-size-xs)]')}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={busyId === item.id}
                    onClick={() => remove(item.id)}
                    className={tmUI(TM_UI.buttonDanger, 'h-6 px-2 text-[length:var(--font-size-xs)]')}
                    data-tm-ai-session-confirm-delete=""
                  >
                    删除
                  </button>
                </span>
              </div>
            )
          }
          return (
            <div key={item.id} className="group mb-0.5 flex min-w-0 items-center gap-0.5 last:mb-0">
              <button
                type="button"
                disabled={busyId === item.id}
                aria-current={isActive ? 'true' : undefined}
                title={isOpened ? `已在会话栏打开：${item.title}` : `打开会话：${item.title}`}
                onClick={() => open(item.id)}
                data-tm-ai-session-item={item.id}
                className={tmUI(
                  TM_UI.aiSessionItem,
                  isActive && TM_UI.aiSessionItemActive,
                  'min-w-0 flex-1',
                )}
              >
                <span
                  className={tmUI(
                    'flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors',
                    isActive
                      ? 'bg-[var(--color-accent-soft)] text-[color:var(--color-accent)]'
                      : 'bg-[var(--color-bg-muted)] text-[color:var(--color-text-muted)] group-hover:text-[color:var(--color-accent)]',
                  )}
                >
                  <MessageSquare className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden="true" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className={tmUI(TM_UI.aiSessionItemTitle, 'min-w-0 flex-1')}>{item.title}</span>
                    {isOpened ? <span className={TM_UI.aiSessionOpenDot} aria-hidden="true" /> : null}
                    {isActive ? (
                      <span className="shrink-0 rounded-full bg-[var(--color-accent)] px-1.5 py-px text-[length:var(--font-size-xs)] font-medium leading-none text-[color:var(--color-text-inverse)]">
                        当前
                      </span>
                    ) : null}
                  </span>
                  <span className={TM_UI.aiSessionItemMeta}>
                    {formatTime(item.updatedAt)} · {item.messageCount} 条消息
                  </span>
                </span>
              </button>
              <button
                type="button"
                disabled={busyId === item.id}
                title="删除会话"
                aria-label={`删除会话：${item.title}`}
                onClick={() => setConfirmId(item.id)}
                className={tmUI(TM_UI.iconButton, 'shrink-0 opacity-60 transition-opacity group-hover:opacity-100 focus-visible:opacity-100')}
                data-tm-ai-session-delete={item.id}
              >
                <Trash2 className={TM_UI.iconSm} />
              </button>
            </div>
          )
        })}
      </div>

      <div className="tm-hint flex shrink-0 items-center gap-1.5 border-t border-[var(--color-border-light)] bg-[var(--color-bg-muted)] px-2.5 py-1.5">
        <span className={TM_UI.aiSessionOpenDot} aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">蓝点 = 已在会话栏打开 · 会话随工作目录保存</span>
        <kbd className="ml-auto shrink-0 rounded border border-[var(--color-border-light)] bg-[var(--color-surface)] px-1 text-[length:var(--font-size-xs)] text-[color:var(--color-text-muted)]">Esc</kbd>
      </div>
    </div>
  )
}
