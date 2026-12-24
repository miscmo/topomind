/**
 * 本轮任务计划卡片（模型通过 plan.update 提交）。
 *
 * 【为什么需要】多步任务里，用户只看到一串工具调用，看不出「它到底打算做几件事、
 * 现在做到第几件」。计划卡片把模型的待办摊开：做完了打勾、正在做的高亮、
 * 放弃的划掉，并给一个进度数字。
 *
 * 【边界】计划只是模型自己的待办，不写入任何业务数据、不需要用户确认、
 * 也不影响工具白名单；它与 Patch 预览（真正要用户拍板的写操作）完全无关。
 */
import { CheckCircle2, Circle, CircleSlash, Loader2 } from 'lucide-react'
import { tmUI } from '@/shared/ui/controlStyles'
import { humanizeDisplayText, type DisplayLabelLookup } from '../model/displayLabels'
import { planProgress, type TaskPlanStep } from '../plan/taskPlan'

interface AgentPlanCardProps {
  steps: readonly TaskPlanStep[]
  /** 计划标题里的内部 id → 业务名兜底。 */
  labelOf?: DisplayLabelLookup
}

function StatusIcon({ status }: { status: TaskPlanStep['status'] }) {
  if (status === 'done') return <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[color:var(--color-success)]" />
  if (status === 'in_progress') return <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[color:var(--color-accent)]" />
  if (status === 'skipped') return <CircleSlash className="h-3.5 w-3.5 shrink-0 text-[color:var(--color-text-muted)]" />
  return <Circle className="h-3.5 w-3.5 shrink-0 text-[color:var(--color-text-muted)]" />
}

export default function AgentPlanCard({ steps, labelOf }: AgentPlanCardProps) {
  if (steps.length === 0) return null
  const progress = planProgress(steps)
  return (
    <div
      className="flex shrink-0 flex-col gap-1 border-t border-[var(--color-border-light)] px-3 py-2"
      data-tm-ai-plan=""
    >
      <div className="flex items-center gap-2">
        <span className="text-[length:var(--font-size-xs)] text-[color:var(--color-text-muted)]">
          任务计划 {progress.done}/{progress.total}
        </span>
        <span className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--color-bg-muted)]">
          <span
            className="block h-full rounded-full bg-[var(--color-accent)] transition-[width] motion-reduce:transition-none"
            style={{ width: `${progress.percent}%` }}
          />
        </span>
      </div>
      <ol className="flex flex-col gap-0.5">
        {steps.map((step) => (
          <li
            key={step.id}
            className={tmUI(
              'flex items-start gap-1.5 text-[length:var(--font-size-xs)]',
              step.status === 'done' || step.status === 'skipped'
                ? 'text-[color:var(--color-text-muted)]'
                : 'text-[color:var(--color-text)]',
            )}
            data-tm-ai-plan-step={step.status}
          >
            <StatusIcon status={step.status} />
            <span className={step.status === 'skipped' ? 'line-through' : undefined}>{humanizeDisplayText(step.title, labelOf)}</span>
          </li>
        ))}
      </ol>
    </div>
  )
}
