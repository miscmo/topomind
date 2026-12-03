/**
 * pi 引擎事件 → agentSessionStore 的映射（阶段 1）。
 *
 * 模块级一条全局管道，不随组件挂载反复订阅。
 * 事件带 (taskId, seq)，这里做幂等去重；工具明细由 piToolEndpoint 按 turn_start
 * 聚合成轮次，任务收敛时 flush。会话正文不进日志（C10 / C15）。
 */
import type { AiErrorCode } from '@/core/ai-types'
import { subscribePiEvent, type PiAgentEvent } from '@/core/pi-backend'
import { useAgentSessionStore } from '../model/agentSessionStore'
import { flushPiToolRound, notePiTurnStart } from './piToolEndpoint'

let registered = false
const lastSeq = new Map<string, number>()

function handle(event: PiAgentEvent): void {
  const taskId = event?.taskId
  if (!taskId || typeof event.seq !== 'number') return
  const previous = lastSeq.get(taskId) ?? 0
  if (event.seq <= previous) return
  lastSeq.set(taskId, event.seq)
  const store = useAgentSessionStore.getState()
  switch (event.type) {
    case 'delta':
      store.appendDelta(taskId, event.seq, event.delta ?? '')
      break
    case 'turn_start':
      notePiTurnStart(taskId, event.turnIndex ?? 0)
      break
    case 'notice':
      // 与「轮次上限收尾说明」同源：接在当前流式气泡里，不另起一条空洞。
      if (event.text) store.appendAssistantText(`\n\n${event.text}\n\n`)
      break
    case 'error':
      flushPiToolRound()
      store.fail((event.code ?? 'bad_response') as AiErrorCode, event.message ?? 'AI 会话失败', taskId)
      lastSeq.delete(taskId)
      break
    case 'settled':
      flushPiToolRound()
      store.finish(taskId, Boolean(event.aborted))
      lastSeq.delete(taskId)
      break
    default:
      // started / assistant_start / tool_start / tool_end / thinking 只作诊断，不改会话状态。
      break
  }
}

/** 模块加载时调用一次；重复调用无副作用。 */
export function ensurePiEventBridge(): void {
  if (registered) return
  registered = true
  subscribePiEvent(handle)
}
