/**
 * Patch 预览的人工闸门动作 + 空转声明判定（阶段 2B 从 agentToolLoop.ts 提取）。
 *
 * 自研 SSE 编排删除后，写工具的 ops 由 piToolEndpoint 负责 normalize → dryRun →
 * setPendingPatch，但「用户勾选后应用 / 放弃」与「历史消息里剔除无效开场白」
 * 仍是同一套产品语义，且完全不依赖网络层。这里保留为纯模块，避免旧循环文件
 * 因三个无关函数而无法删除。
 *
 * 安全边界不变：全仓唯一写执行点仍是 commitAgentPatch，没有 auto 档。
 */
import type { WorkspaceApi } from '@/application/workspace/workspaceApi'
import { commitAgentPatch } from '@/application/ai/patch/commitAgentPatch'
import { useAgentSessionStore } from './agentSessionStore'

/**
 * 模型只吐一句「我先读取这篇文档…：」且没有任何 toolCalls 时，判定为空转声明。
 * 条件刻意收紧：短句 + 以冒号收尾或明确的「我先…」意图，避免误伤正常短答案。
 * 该函数同时被 AgentPanel 用来从历史消息里剔除这类无效回答，必须保持纯函数。
 */
export function looksLikeUnfinishedPreamble(text: string): boolean {
  const value = text.trim()
  if (!value || value.length > 160) return false
  if (/[：:]\s*$/.test(value)) return true
  return /^(我先|我先来|接下来|首先|让我|我会|需要|为了|下面)/.test(value)
    && /(读取|查看|检查|分析|定位|获取|确认|梳理)/.test(value)
}

/** 用户勾选后应用：全仓唯一写执行点，仍由 commitAgentPatch 做 digest 与事务校验。 */
export async function applyPendingPatch(api: WorkspaceApi): Promise<void> {
  const state = useAgentSessionStore.getState()
  const { pendingPatch, pendingPlan, selectedOpIds } = state
  if (!pendingPatch || !pendingPlan) return
  try {
    const result = await commitAgentPatch(pendingPatch, pendingPlan, selectedOpIds, api)
    const text = result.ok
      ? `已应用 ${result.appliedOpIds.length} 项变更，整次任务合并为 ${result.undoSteps} 步撤销。${result.warnings.join(' ')}`
      : `变更未应用：${result.issues.map((issue) => issue.message).join('；') || '提交失败'}。未写入任何数据。`
    useAgentSessionStore.getState().appendAssistantNote(text.trim())
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : '提交失败'
    useAgentSessionStore.getState().appendAssistantNote(`变更未应用：${message}。未写入任何数据。`)
  } finally {
    useAgentSessionStore.getState().clearPendingPatch()
  }
}

export function rejectPendingPatch(): void {
  useAgentSessionStore.getState().appendAssistantNote('已放弃本次变更建议，未写入任何数据。')
  useAgentSessionStore.getState().clearPendingPatch()
}
