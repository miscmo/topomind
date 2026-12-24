/**
 * 任务进行中的实时状态行。
 *
 * 【为什么必须有】没有它，「模型慢」与「内部挂死」在 UI 上是同一个空转圈 —— 用户
 * 只能反复点发送，而 `sendText` 的 `status === 'streaming'` 守卫会把每次发送静默吞掉。
 * 成熟 Agent（Claude Code / Codex）的做法是把阶段 + 已用时 + 可中断一直摆在眼前，
 * 这里对齐同一套信息量：
 *
 *   - 阶段：等待模型响应 / 正在调用工具 X / 正在生成回答
 *   - 已用时：让「慢」变成可量化的事实，而不是无限等待
 *   - 静默时长：超过阈值就提示，超过硬上限由看门狗收敛
 *
 * 【渲染层兜底看门狗】主进程有 90s 静默看门狗，但它在 run 泄漏 / 事件通道断掉 /
 * 主进程已 dispose 时不会触发。渲染层必须自己能收敛，否则 status 永远停在 streaming。
 */
import { useEffect, useState } from 'react'
import { Loader2, Wrench, Sparkles, Clock } from 'lucide-react'
import { useAgentSessionStore } from '../model/agentSessionStore'

/** 渲染层兜底：超过它没有任何主进程事件就判挂死并中止。 */
export const AGENT_SILENCE_TIMEOUT_MS = 120_000
/** 超过它开始提示「响应较慢」（还没到失败，只是不再沉默）。 */
const SLOW_HINT_MS = 30_000

interface AgentActivityLineProps {
  /** 兜底看门狗触发：面板负责 abort 主进程 run 并把会话收敛成失败态。 */
  onTimeout: (taskId: string) => void
}

export default function AgentActivityLine({ onTimeout }: AgentActivityLineProps) {
  const status = useAgentSessionStore((state) => state.status)
  const activity = useAgentSessionStore((state) => state.activity)
  const taskId = useAgentSessionStore((state) => state.taskId)
  const [now, setNow] = useState(() => Date.now())

  // 每秒刷新一次计时；只在 streaming 期间跑，任务结束立刻停。
  useEffect(() => {
    if (status !== 'streaming') return undefined
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [status])

  // 看门狗放在渲染层：它只依赖 store 里的心跳时间戳，不依赖主进程是否还活着。
  useEffect(() => {
    if (status !== 'streaming' || !taskId) return
    if (now - activity.lastEventAt < AGENT_SILENCE_TIMEOUT_MS) return
    onTimeout(taskId)
  }, [activity.lastEventAt, now, onTimeout, status, taskId])

  if (status !== 'streaming') return null

  const elapsedSeconds = Math.max(0, Math.round((now - activity.startedAt) / 1000))
  const idleSeconds = Math.max(0, Math.round((now - activity.lastEventAt) / 1000))
  const isSlow = idleSeconds >= SLOW_HINT_MS / 1000
  const label = activity.phase === 'tool_running'
    ? `正在调用工具 ${activity.toolId ?? ''}`.trim()
    : activity.phase === 'writing'
      ? '正在生成回答'
      : '等待模型响应'
  const Icon = activity.phase === 'tool_running' ? Wrench : activity.phase === 'writing' ? Sparkles : Loader2

  return (
    <div
      className="mb-3 flex items-center gap-2 rounded-lg border border-[var(--color-border-light)] bg-[var(--color-surface)] px-3 py-2"
      data-tm-ai-activity={activity.phase}
      data-tm-ai-activity-tool={activity.toolId ?? undefined}
      aria-live="polite"
    >
      <Icon
        className={`h-3.5 w-3.5 shrink-0 text-[color:var(--color-text-muted)] ${activity.phase === 'waiting_model' ? 'animate-spin' : ''}`}
      />
      <span className="text-xs text-[color:var(--color-text-secondary)]">{label}</span>
      <span className="ml-auto flex items-center gap-1 text-xs tabular-nums text-[color:var(--color-text-muted)]">
        <Clock className="h-3 w-3" />
        {elapsedSeconds}s
      </span>
      {isSlow && (
        <span className="text-xs text-[color:var(--color-text-muted)]">
          · 已 {idleSeconds}s 无新响应
        </span>
      )}
    </div>
  )
}
