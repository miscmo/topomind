/**
 * 一次任务的时序过程视图（参考 Claude Code / Codex / DeepSeek harness 的回复形态）。
 *
 * 【为什么不是「一段正文 + 结束后一堆摘要」】
 * 旧实现把工具明细按轮次聚合，等任务收敛才 flush，跑工具期间面板完全空白；
 * 深度思考要么被丢掉、要么混进回答正文，用户既看不到时序，也无法复盘模型到底
 * 调了什么、传了什么参数、拿回什么结果、改了哪些内容。
 *
 * 这里按 timeline 的**到达顺序**逐条渲染，四类条目各归各位：
 *
 *   - thinking：深度思考，折叠块，与最终回答彻底分开
 *   - tool    ：工具调用，一行摘要 + 可展开的「入参 / 返回结果 / 变更内容」
 *   - text    ：回答正文，走 AiMarkdown
 *   - note    ：过程备注（审批状态 / 计划更新 / 委托 / 提示），单行轻量提示
 *
 * 轮次序号变化时插入分隔线，内部多轮对话的先后关系因此一目了然。
 * 时间线来自运行时事件（当前轮在内存、历史会话由主进程投影重建）。
 */
import { Bot, Brain, ChevronRight, CircleAlert, Info, ListChecks, Loader2, ShieldCheck, Wrench } from 'lucide-react'
import { TM_UI, tmUI } from '@/shared/ui/controlStyles'
import type { AiReference } from '@/core/ai-types'
import AiMarkdown from '../AiMarkdown'
import { humanizeDisplayText, type DisplayLabelLookup } from '../model/displayLabels'
import type { AgentTimelineEntry, TimelineNoteEntry, TimelineToolEntry } from '../model/agentSessionStore'

interface AgentTimelineViewProps {
  entries: readonly AgentTimelineEntry[]
  references: readonly AiReference[]
  onOpenRef: (ref: number) => void
  /** 任务是否仍在进行：用于区分「思考中」与「已思考完」。 */
  streaming: boolean
  /** 当前工作区的 id → 业务名映射；未命中时按实体类别给可读兜底。 */
  labelOf?: DisplayLabelLookup
}

const OUTCOME_LABEL: Record<TimelineToolEntry['outcome'], string> = {
  pending: '执行中',
  result: '只读',
  patch: '变更建议',
  error: '失败',
  delegate: '子智能体委托',
}

function formatDuration(ms: number): string {
  if (!ms || ms < 0) return ''
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

/** 详情区里的等宽代码块：长内容限高滚动，绝不撑爆 240px 窄栏。 */
function DetailBlock({ label, content }: { label: string; content: string }) {
  if (!content) return null
  return (
    <div className="mt-2">
      <div className="text-[length:var(--font-size-xs)] text-[color:var(--color-text-muted)]">{label}</div>
      <pre
        className={tmUI(
          TM_UI.scroll,
          'mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--color-border-light)] bg-[var(--color-bg-muted)] px-2 py-1 text-[length:var(--font-size-xs)] leading-relaxed text-[color:var(--color-text-secondary)]',
        )}
      >
        {content}
      </pre>
    </div>
  )
}

function ToolEntry({ entry, labelOf }: { entry: TimelineToolEntry; labelOf?: DisplayLabelLookup }) {
  const running = entry.status === 'running'
  const failed = entry.status === 'error'
  const Icon = running ? Loader2 : failed ? CircleAlert : Wrench
  const duration = formatDuration(entry.durationMs)
  const opsText = entry.ops.length > 0
    ? (() => {
      try {
        return JSON.stringify(entry.ops, null, 2)
      } catch {
        return '（变更内容无法序列化）'
      }
    })()
    : ''
  return (
    <details
      className="rounded border border-[var(--color-border-light)] bg-[var(--color-surface)] px-2 py-1.5"
      data-tm-ai-timeline-tool={entry.toolId}
      data-tm-ai-timeline-status={entry.status}
    >
      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs text-[color:var(--color-text-secondary)]">
        <ChevronRight className="h-3 w-3 shrink-0 text-[color:var(--color-text-muted)]" />
        <Icon
          className={tmUI(
            'h-3.5 w-3.5 shrink-0',
            failed ? 'text-[color:var(--color-danger)]' : 'text-[color:var(--color-text-muted)]',
            running && 'animate-spin',
          )}
        />
        <span className={`${TM_UI.badge} shrink-0`}>{entry.toolId}</span>
        <span className="truncate">{OUTCOME_LABEL[entry.outcome]}</span>
        {duration && <span className="ml-auto shrink-0 tabular-nums text-[color:var(--color-text-muted)]">{duration}</span>}
      </summary>
      <DetailBlock label="入参" content={humanizeDisplayText(entry.args, labelOf)} />
      <DetailBlock label="返回结果" content={humanizeDisplayText(entry.result, labelOf)} />
      <DetailBlock label="变更内容" content={humanizeDisplayText(opsText, labelOf)} />
    </details>
  )
}

function NoteEntry({ entry }: { entry: TimelineNoteEntry }) {
  const Icon = entry.tone === 'approval' ? ShieldCheck
    : entry.tone === 'plan' ? ListChecks
      : entry.tone === 'delegation' ? Bot : Info
  return (
    <div
      className="flex items-start gap-1.5 rounded border border-dashed border-[var(--color-border-light)] px-2 py-1 text-xs text-[color:var(--color-text-muted)]"
      data-tm-ai-timeline-note={entry.tone}
    >
      <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{entry.text}</span>
    </div>
  )
}

function ThinkingEntry({ text, done }: { text: string; done: boolean }) {
  return (
    <details
      className="rounded border border-dashed border-[var(--color-border-light)] px-2 py-1.5"
      data-tm-ai-timeline-thinking={done ? 'done' : 'running'}
    >
      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs text-[color:var(--color-text-muted)]">
        <ChevronRight className="h-3 w-3 shrink-0" />
        <Brain className={tmUI('h-3.5 w-3.5 shrink-0', !done && 'animate-pulse')} />
        <span>{done ? '深度思考' : '深度思考中…'}</span>
        <span className="ml-auto shrink-0 tabular-nums">{text.length} 字</span>
      </summary>
      <div className="mt-1.5 whitespace-pre-wrap break-words text-xs leading-relaxed text-[color:var(--color-text-muted)]">
        {text || '（模型未返回可展示的思考内容）'}
      </div>
    </details>
  )
}

export default function AgentTimelineView({
  entries,
  references,
  onOpenRef,
  streaming,
  labelOf,
}: AgentTimelineViewProps) {
  const rounds = new Set(entries.map((item) => item.round))
  const showRoundDividers = rounds.size > 1

  return (
    <div className="flex flex-col gap-2" data-tm-ai-timeline="">
      {entries.map((entry, index) => {
        const previous = entries[index - 1]
        const divider = showRoundDividers && (!previous || previous.round !== entry.round)
        return (
          <div key={entry.id} className="flex flex-col gap-2" data-tm-ai-timeline-entry={entry.kind}>
            {divider && (
              <div
                className="flex items-center gap-2 text-[length:var(--font-size-xs)] text-[color:var(--color-text-muted)]"
                data-tm-ai-timeline-round={entry.round}
              >
                <span className="h-px flex-1 bg-[var(--color-border-light)]" />
                <span>第 {entry.round + 1} 轮</span>
                <span className="h-px flex-1 bg-[var(--color-border-light)]" />
              </div>
            )}
            {entry.kind === 'thinking' && (
              <ThinkingEntry text={entry.text} done={entry.done || !streaming} />
            )}
            {entry.kind === 'tool' && <ToolEntry entry={entry} labelOf={labelOf} />}
            {entry.kind === 'note' && <NoteEntry entry={entry} />}
            {entry.kind === 'text' && (
              <AiMarkdown
                content={entry.text}
                references={references as AiReference[]}
                onOpenRef={onOpenRef}
                labelOf={labelOf}
              />
            )}
          </div>
        )
      })}
    </div>
  )
}
