/**
 * AgentPanel 的消息列表（从 AgentPanel.tsx 拆出的伴生模块）。
 *
 * 只负责气泡排版：用户气泡右对齐、助手按时间线渲染，以及「记住 / 反馈」入口。
 * 会话状态与动作全部由 AgentPanel 通过 props 传入，本组件不直接改任何状态。
 */
import { BookmarkPlus, RotateCcw, Sparkles, ThumbsDown, ThumbsUp, Wrench } from 'lucide-react'
import type { AiChatMessage, AiReference } from '@/core/ai-types'
import { EmptyState } from '@/shared/ui/EmptyState'
import { TM_UI, tmUI } from '@/shared/ui/controlStyles'
import AiMarkdown from '../AiMarkdown'
import AgentTimelineView from '../components/AgentTimelineView'
import type { AgentTimelineEntry } from '../model/agentSessionStore'
import type { DisplayLabelLookup } from '../model/displayLabels'
import type { FeedbackRating } from '../model/agentFeedback'

const BUBBLE_BASE = 'rounded-lg border px-3 py-2'

export interface AgentMessageListProps {
  messages: AiChatMessage[]
  timeline: AgentTimelineEntry[]
  timelines: Record<string, AgentTimelineEntry[]>
  timelineMessageId: string | null
  targetMessageId: string | null
  references: AiReference[]
  ratings: Map<string, FeedbackRating>
  /** 工具详情的内部 id → 业务名映射（未命中给类别兜底）。 */
  labelOf?: DisplayLabelLookup
  onReask: (messageId: string, text: string) => void
  onOpenRef: (ref: number) => void
  onRemember: (text: string) => void
  onFeedback: (messageId: string, rating: FeedbackRating) => void
}

export default function AgentMessageList({
  messages,
  timeline,
  timelines,
  timelineMessageId,
  targetMessageId,
  references,
  ratings,
  labelOf,
  onReask,
  onOpenRef,
  onRemember,
  onFeedback,
}: AgentMessageListProps) {
  if (messages.length === 0) {
    return (
      <EmptyState
        size="md"
        icon={<Sparkles className="h-6 w-6" strokeWidth={1.8} />}
        title="开始对话"
        description="AI 可调用只读工具检索工作区；写操作只会生成变更建议，默认需你预览确认后才会写入，写入权限可在 AI 设置中调整。"
        action={
          <span className={TM_UI.badgeAccent}>
            <Wrench className="mr-1 inline h-3 w-3" />工具 · 需确认
          </span>
        }
      />
    )
  }

  return (
    <>
      {messages.map((message) => {
        const isUser = message.role === 'user'
        // 有时间线的助手气泡按「思考 → 工具 → 回答」的真实时序渲染；
        // 历史会话（hydrate）没有时间线，回退为直接渲染正文。
        const entries = isUser
          ? null
          : message.id === timelineMessageId ? timeline : timelines[message.id]
        // 成熟 Agent 的对话排版：用户气泡右对齐且限宽，AI 回复左对齐占满阅读宽度。
        // 角色由位置与配色区分，不再在气泡里重复写「你 / AI 助手」。
        return (
          <div
            key={message.id}
            className={tmUI('mb-3 flex', isUser ? 'justify-end' : 'justify-start')}
            data-tm-ai-message-row={isUser ? 'user' : 'assistant'}
            data-tm-ai-message-id={message.id}
            data-tm-ai-message-target={targetMessageId === message.id ? 'true' : undefined}
          >
            <div
              className={tmUI(
                BUBBLE_BASE,
                'min-w-0',
                isUser ? 'max-w-[85%]' : 'group w-full',
                isUser
                  ? 'border-[var(--color-accent)] bg-[var(--color-accent-soft)]'
                  : 'border-[var(--color-border-light)] bg-[var(--color-surface)]',
              )}
            >
              {isUser ? (
                <div className="group flex items-start gap-1">
                  <div className="min-w-0 flex-1">
                    {message.content ? (
                      <div className="whitespace-pre-wrap break-words">{message.content}</div>
                    ) : null}
                    {message.images?.length ? (
                      <div className="mt-1 flex flex-wrap gap-1" data-tm-ai-message-images="">
                        {message.images.map((image, index) => (
                          <img
                            key={`${message.id}-${index}`}
                            src={image.dataUrl}
                            alt={image.name}
                            title={image.name}
                            className="max-h-32 max-w-full rounded border border-[var(--color-border-light)] object-contain"
                          />
                        ))}
                      </div>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    title="回到这条提问，改写后重新问（原回答仍保留在会话树里）"
                    aria-label="回到这条提问重新问"
                    onClick={() => onReask(message.id, message.content)}
                    className={tmUI(TM_UI.iconButton, 'shrink-0 opacity-0 focus:opacity-100 group-hover:opacity-100')}
                    data-tm-ai-reask={message.id}
                  >
                    <RotateCcw className="h-3 w-3" />
                  </button>
                </div>
              ) : entries && entries.length > 0 ? (
                <AgentTimelineView
                  entries={entries}
                  references={references}
                  onOpenRef={onOpenRef}
                  streaming={message.streaming === true}
                  labelOf={labelOf}
                />
              ) : (
                <AiMarkdown
                  content={message.content}
                  placeholder={message.streaming ? '正在生成…' : undefined}
                  references={references}
                  onOpenRef={onOpenRef}
                  labelOf={labelOf}
                />
              )}
              {/* P1-5：记忆只由用户显式触发；流式期间不给按钮，避免记住半截内容。 */}
              {!isUser && message.streaming !== true && message.content.trim() ? (
                <div className="mt-1 flex justify-end gap-1 opacity-0 focus-within:opacity-100 group-hover:opacity-100">
                  <button
                    type="button"
                    title="把这条回答记成跨会话记忆（可在「设置 → AI 助手」里查看或删除）"
                    aria-label="记住这条回答"
                    onClick={() => onRemember(message.content)}
                    className={tmUI(TM_UI.iconButton, 'shrink-0')}
                    data-tm-ai-remember={message.id}
                  >
                    <BookmarkPlus className="h-3 w-3" />
                  </button>
                  {/* P2-1：反馈只记问题与评分，不存回答正文。 */}
                  <button
                    type="button"
                    title="这条回答有用"
                    aria-label="这条回答有用"
                    aria-pressed={ratings.get(message.id) === 'up'}
                    onClick={() => onFeedback(message.id, 'up')}
                    className={tmUI(TM_UI.iconButton, 'shrink-0', ratings.get(message.id) === 'up' && 'text-[color:var(--color-success)]')}
                    data-tm-ai-feedback="up"
                    data-tm-ai-feedback-message={message.id}
                  >
                    <ThumbsUp className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    title="这条回答需要改进（会进入可导出的评测集）"
                    aria-label="这条回答需要改进"
                    aria-pressed={ratings.get(message.id) === 'down'}
                    onClick={() => onFeedback(message.id, 'down')}
                    className={tmUI(TM_UI.iconButton, 'shrink-0', ratings.get(message.id) === 'down' && 'text-[color:var(--color-warning)]')}
                    data-tm-ai-feedback="down"
                    data-tm-ai-feedback-message={message.id}
                  >
                    <ThumbsDown className="h-3 w-3" />
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        )
      })}
    </>
  )
}
