/**
 * pi 引擎事件 → agentSessionStore 的映射（阶段 1）。
 *
 * 模块级一条全局管道，不随组件挂载反复订阅。
 * 事件带 (taskId, seq)，这里做幂等去重。过程条目（深度思考 / 工具调用 / 回答正文）
 * 按到达顺序写进 store 的 timeline，轮次由 turn_start 推进 —— 面板据此还原
 * 「先思考、再调工具、再作答」的真实时序，而不是任务结束后才聚合出一堆摘要。
 * 会话正文不进日志（C10 / C15）。
 */
import type { AiErrorCode, AiReference } from '@/core/ai-types'
import type { TaskPlanStep } from '../plan/taskPlan'
import { subscribePiEvent, type PiAgentEvent } from '@/core/pi-backend'
import { useAgentSessionListStore } from '../model/agentSessionListStore'
import { useAgentSessionStore, type TimelineToolOutcome } from '../model/agentSessionStore'

let registered = false
const lastSeq = new Map<string, number>()

function handle(event: PiAgentEvent): void {
  const taskId = event?.taskId
  if (!taskId || typeof event.seq !== 'number') return
  const previous = lastSeq.get(taskId) ?? 0
  if (event.seq <= previous) return
  lastSeq.set(taskId, event.seq)
  // Phase 0：事件按 sessionId 路由。非当前活跃会话的事件不写投影缓存
  //（主进程已把过程事件落 SQLite，切回该会话时由 session_view 投影重建）。
  const activeSessionId = useAgentSessionListStore.getState().activeSessionId
  if (event.sessionId && activeSessionId && event.sessionId !== activeSessionId) {
    if (event.type === 'error' || event.type === 'settled') {
      lastSeq.delete(taskId)
      void useAgentSessionListStore.getState().refreshSummaries()
    }
    return
  }
  const store = useAgentSessionStore.getState()
  // 同一时间只有一个 run 能驱动当前会话投影：别的 run 的迟到事件不得污染当前气泡。
  if (store.status === 'streaming' && store.taskId && store.taskId !== taskId) {
    if (event.type === 'error' || event.type === 'settled') {
      lastSeq.delete(taskId)
      void useAgentSessionListStore.getState().refreshSummaries()
    }
    return
  }
  // 任何事件都刷新心跳：看门狗靠它区分「模型慢」与「内部挂死」。
  store.noteActivityEvent()
  switch (event.type) {
    case 'delta':
      store.setActivity('writing')
      store.appendDelta(taskId, event.seq, event.delta ?? '')
      break
    case 'thinking_start':
      // 深度思考与最终回答必须分开呈现：这里只开一个思考块，正文仍走 delta。
      store.setActivity('waiting_model')
      store.beginThinking()
      break
    case 'thinking':
      store.setActivity('waiting_model')
      store.appendThinking(event.delta ?? '')
      break
    case 'thinking_end':
      store.endThinking()
      break
    case 'turn_start':
      // 新一轮开始：模型又要重新思考，阶段回到「等模型」，轮次序号推进。
      store.setActivity('waiting_model')
      store.beginRound(event.turnIndex ?? 0)
      break
    case 'compaction_start':
      store.setActivity('waiting_model')
      break
    case 'queue_update':
      // pi 官方队列事件：插话被消费后列表会变短，面板据此实时更新「待发」气泡。
      store.setQueue(event.steering ?? [], event.followUp ?? [])
      break
    case 'compaction_end':
      // pi 官方压缩完成（自动阈值触发或手动）：只提示，不改会话正文。
      if (event.text) {
        store.appendAssistantText(`\n\n（上下文已压缩：${Math.round((event.tokensBefore ?? 0) / 1000)}k → ${Math.round((event.tokensAfter ?? 0) / 1000)}k tokens）\n\n`)
      }
      break
    case 'notice':
      // 与「轮次上限收尾说明」同源：接在当前流式气泡里，不另起一条空洞。
      if (event.text) store.appendAssistantText(`\n\n${event.text}\n\n`)
      break
    case 'tool_call':
      // Phase 1：工具在主进程执行时的实时镜像（事件表真源仍由主进程写；
      // 这里只把 callId / 入参同步进面板时间线，避免条目要等切会话才出现）。
      store.setActivity('tool_running', event.toolId ?? '')
      store.startToolCall({ callId: event.callId ?? '', toolId: event.toolId ?? '', args: event.args ?? '' })
      break
    case 'tool_result': {
      const rawOutcome = event.outcome
      const outcome: Exclude<TimelineToolOutcome, 'pending'> = rawOutcome === 'patch' || rawOutcome === 'error' || rawOutcome === 'delegate'
        ? rawOutcome
        : 'result'
      store.finishToolCall(event.callId ?? '', {
        outcome,
        result: event.result ?? '',
        ops: Array.isArray(event.ops) ? event.ops : [],
        durationMs: Number(event.durationMs) || 0,
      })
      store.setActivity('waiting_model')
      break
    }
    case 'references':
      if (Array.isArray(event.references) && event.references.length > 0) {
        store.recordReferences(event.references as AiReference[])
      }
      break
    case 'plan_update':
      if (Array.isArray(event.plan)) store.setTaskPlan(event.plan as TaskPlanStep[])
      break
    case 'error':
      // Phase 4（§5.8）：宿主已按单一真源归类并随 error 事件下发；缺省由 store.fail 用 code 推导。
      store.fail((event.code ?? 'bad_response') as AiErrorCode, event.message ?? 'AI 会话失败', taskId, event.failureClass)
      lastSeq.delete(taskId)
      void useAgentSessionListStore.getState().refreshSummaries()
      break
    case 'settled':
      if (event.usage) store.setContextUsage(event.usage)
      store.finish(taskId, Boolean(event.aborted), {
        truncated: Boolean(event.truncated),
        outputTokens: Number(event.outputTokens) || 0,
        outputBudget: Number(event.outputBudget) || 0,
        outputHeadroom: typeof event.outputHeadroom === 'number' ? event.outputHeadroom : null,
        outputStarved: Boolean(event.outputStarved),
      })
      lastSeq.delete(taskId)
      void useAgentSessionListStore.getState().refreshSummaries()
      break
    default:
      // started / assistant_start / tool_start / tool_end 只作诊断：
      // 工具条目的权威来源是渲染层 piToolEndpoint（它才拿得到入参、返回与 ops）。
      break
  }
}

/** 模块加载时调用一次；重复调用无副作用。 */
export function ensurePiEventBridge(): void {
  if (registered) return
  registered = true
  subscribePiEvent(handle)
}
