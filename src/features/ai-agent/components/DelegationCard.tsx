/**
 * S3 委托卡片：一次 agent.delegate 的可复盘视图。
 *
 * 只消费内存里的 DelegationRecord，不落盘、不进日志（C10 / C15）；
 * systemPrompt 折叠展示，避免 240 窄栏被长提示词撑出横向滚动。
 */
import { TM_UI } from '@/shared/ui/controlStyles'
import { failureClassLabel } from '../model/failureClass'
import type { DelegationRecord } from '../model/agentSessionStore'

interface DelegationCardProps {
  record: DelegationRecord
}

/** Phase 4（§5.7）：卡片只读 Task 服务投影的状态字段（旧结果无 status 时按 ok 回退）。 */
function statusLabel(record: DelegationRecord): string {
  if (record.status === 'cancelled') return '已取消'
  if (record.status === 'queued' || record.status === 'running') return '运行中'
  return record.ok ? '已完成' : '失败'
}

export default function DelegationCard({ record }: DelegationCardProps) {
  const cancelled = record.status === 'cancelled'
  const badgeClass = record.ok ? TM_UI.badge : TM_UI.badgeDanger
  return (
    <div
      className="mb-3 rounded-lg border border-[var(--color-border-light)] bg-[var(--color-surface)] px-3 py-2"
      data-tm-ai-delegation={record.id}
    >
      <div className="flex flex-wrap items-center gap-1">
        <span className={TM_UI.badgeAccent}>子智能体委托</span>
        <span className="tm-label break-words" data-tm-ai-delegation-agent="">
          {record.agentName || record.agentId}
        </span>
        <span className={badgeClass} data-tm-ai-delegation-status={record.status ?? (record.ok ? 'succeeded' : 'failed')}>
          {statusLabel(record)}
        </span>
      </div>
      <div className="tm-hint mt-1 break-words" data-tm-ai-delegation-meta="">
        耗时 {record.elapsedMs}ms · 工具轮次 {record.rounds} · 只读工具 {record.toolIds.length} 项
        {record.modelId ? ` · 模型 ${record.modelId}` : ''}
        {record.taskId ? ` · 任务 ${record.taskId}` : ''}
        {record.failureClass ? ` · ${failureClassLabel(record.failureClass)}` : ''}
        {record.code ? ` · ${record.code}` : ''}
      </div>
      {cancelled ? (
        <div className="tm-hint mt-1 break-words" data-tm-ai-delegation-cancelled="">
          子任务已被取消（耗时 {record.elapsedMs}ms）
        </div>
      ) : null}
      <div className="tm-hint mt-1 break-words" data-tm-ai-delegation-task="">
        任务：{record.task}
      </div>
      <details className="mt-1">
        <summary className={`${TM_UI.hint} cursor-pointer`}>生效 system prompt</summary>
        <pre
          className="tm-hint mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-words"
          data-tm-ai-delegation-prompt=""
        >{record.systemPrompt || '（未生成）'}</pre>
      </details>
      <div className="tm-hint mt-1 max-h-28 overflow-auto whitespace-pre-wrap break-words" data-tm-ai-delegation-summary="">
        结果摘要：{record.summary}
      </div>
    </div>
  )
}
