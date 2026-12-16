/**
 * AI 引擎门面（阶段 2B：唯一引擎 = pi-coding-agent）。
 *
 * 旧 native / pi 双栈查询已删除：渲染层不再查 `pi:agent:status` 决定走哪条链路，
 * 会话读写固定走 pi JSONL，停止生成固定走 `AgentSession.abort()`。
 * 保留这个薄门面是为了让 `agentSessionListStore` / `AgentPanel` 的调用点稳定，
 * 未来若换引擎只需替换这一个文件。
 */
import { abortPiRun, piSessions } from '@/core/pi-backend'
import type {
  AiSessionDeleteResult,
  AiSessionListResult,
  AiSessionRecord,
  AiSessionSummary,
} from '@/core/ai-types'

export type AiEngine = 'pi'

/** 与旧 getEngine() 同签名，语义固定为 pi；保留给既有调用点，避免逐处改名。 */
export function getEngine(): Promise<AiEngine> {
  return Promise.resolve('pi' as AiEngine)
}

/** 与旧 ai-backend 的四个会话函数同签名：agentSessionListStore 只换 import。 */
export const sessionBackend = {
  list: (): Promise<AiSessionListResult> => piSessions.list(),
  get: (id: string): Promise<AiSessionRecord | null> => piSessions.get(id),
  upsert: (record: AiSessionRecord): Promise<AiSessionSummary> => piSessions.upsert(record),
  delete: (id: string): Promise<AiSessionDeleteResult> => piSessions.delete(id),
}

/** 停止生成：走 pi 的 AgentSession.abort()，主进程会清掉在途工具请求。 */
export async function cancelRun(
  taskId: string,
): Promise<{ ok: boolean; restored?: { steering: string[]; followUp: string[] } }> {
  return abortPiRun(taskId)
}
