/**
 * Patch 预览的人工闸门动作 + 空转声明判定（阶段 2B 从 agentToolLoop.ts 提取）。
 *
 * 自研 SSE 编排删除后，写工具的 ops 由 piToolEndpoint 负责 normalize → dryRun →
 * setPendingPatch；Phase 1 起这两步可能由主进程完成并随 pi:patch:request 下发
 * （meta.mode === 'runtime'），此时「应用 / 放弃」改为调用 pi:patch:commit 由主进程
 * 用 commitAgentPatch 落库；旧链路仍直接走渲染层 WorkspaceApi。
 *
 * 安全边界不变：全仓唯一写执行点仍是 commitAgentPatch；Phase 2 的策略档位
 * 只决定是否跳过人工点击，自动应用同样走 applyRuntimePendingPatch 这里，
 * 草稿闸门命中时自动应用会暂停并转为人工确认，绝不强写。
 */
import type { WorkspaceApi } from '@/application/workspace/workspaceApi'
import { commitAgentPatch } from '@/application/ai/patch/commitAgentPatch'
import { isDocumentDirty, publishDocumentExternalWrite } from '@/features/documents/public'
import { respondPiPatchCommit } from '@/core/pi-backend'
import { sessionBackend } from '../pi/engineRouter'
import { getActiveSessionId } from './agentSessionContext'
import { useAgentSessionStore } from './agentSessionStore'

type ApprovalDecision = 'approved' | 'failed' | 'discarded'

/** 应用结果：applied=true 表示确实写了数据，调用方据此刷新画布房间。 */
export interface PatchApplyOutcome {
  applied: boolean
}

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

/** 把审批结论回报给主进程事件表：按 run 归属 + requestId 解析 ai_approvals 行。 */
async function reportApprovalResolved(decision: ApprovalDecision, selectedOpIds: readonly string[]): Promise<void> {
  const state = useAgentSessionStore.getState()
  const meta = state.pendingPatchMeta
  const taskId = meta?.runId ?? state.pendingPatch?.taskId ?? ''
  const sessionId = meta?.sessionId ?? getActiveSessionId() ?? ''
  if (!taskId || !sessionId) return
  try {
    await sessionBackend.appendEvents({
      taskId,
      sessionId,
      events: [{
        type: 'approval_resolved',
        payload: {
          decision,
          selectedOpIds: [...selectedOpIds],
          ...(meta?.requestId ? { requestId: meta.requestId } : {}),
          ...(meta?.approvalId ? { approvalId: meta.approvalId } : {}),
        },
      }],
    })
  } catch {
    // 事件存储不可用不影响审批结果本身。
  }
}

/**
 * Phase 1 主进程提交路径：变更建议与快照冻结在主进程，审批结论经 pi:patch:commit
 * 发回去执行 commitAgentPatch（digest 校验 + 图/文档落库），渲染层只负责展示结果。
 */
export async function applyRuntimePendingPatch(): Promise<PatchApplyOutcome> {
  const state = useAgentSessionStore.getState()
  const meta = state.pendingPatchMeta
  const { pendingPatch, selectedOpIds } = state
  const requestId = meta?.requestId ?? ''
  if (!requestId) {
    useAgentSessionStore.getState().appendAssistantNote('变更未应用：缺少待提交的请求标识。未写入任何数据。')
    useAgentSessionStore.getState().clearPendingPatch()
    return { applied: false }
  }
  // 安全闸门：主进程读不到渲染层的未保存草稿状态，整篇覆盖前必须由渲染层拦住，
  // 否则右栏 1500ms debounce 的旧 draft 会把主进程刚写入的内容再覆盖回去。
  const ops = Array.isArray(pendingPatch?.ops) ? pendingPatch.ops : []
  const documentIds = [...new Set(ops
    .map((op) => ('documentId' in op && typeof (op as { documentId?: unknown }).documentId === 'string'
      ? (op as { documentId: string }).documentId
      : ''))
    .filter(Boolean))]
  const dirtyDocumentId = documentIds.find((documentId) => isDocumentDirty(documentId))
  if (dirtyDocumentId) {
    if (meta?.auto) {
      // Phase 2：自动应用遇到未保存草稿 —— 不放弃、不清主进程待提交记录，
      // 暂停自动并保留预览转人工确认（用户保存草稿后再点「应用」即可）。
      const sessionStore = useAgentSessionStore.getState()
      sessionStore.setPendingPatchMeta({ ...meta, auto: false, autoPaused: true })
      sessionStore.appendAssistantNote('自动应用已暂停：文档存在未保存草稿，请先保存后再确认应用。未写入任何数据。')
      return { applied: false }
    }
    useAgentSessionStore.getState().appendAssistantNote('变更未应用：文档存在未保存草稿，请先保存后再让 AI 写入。未写入任何数据。')
    try {
      await respondPiPatchCommit({ requestId, approved: false })
    } catch {
      // 清理主进程待提交记录失败不阻断提示。
    }
    useAgentSessionStore.getState().clearPendingPatch()
    return { applied: false }
  }
  let applied = false
  try {
    // Phase 2：只有用户显式勾选「记住授权」且不是自动应用时，才把本次提案的授权键回传主进程；
    // 主进程还会与 pending.approvalKeys 求交集并校验可授予性，渲染层无法借此伪造授权。
    const rememberKeys = !meta?.auto && state.rememberApproval && Array.isArray(meta?.approvalKeys)
      ? meta.approvalKeys
      : []
    const result = rememberKeys.length > 0
      ? await respondPiPatchCommit({ requestId, approved: true, selectedOpIds: [...selectedOpIds], rememberKeys })
      : await respondPiPatchCommit({ requestId, approved: true, selectedOpIds: [...selectedOpIds] })
    if (result.ok) {
      applied = Boolean(result.applied)
      const warnings = Array.isArray(result.warnings) ? result.warnings : []
      const prefix = meta?.auto ? '已自动应用' : '已应用'
      const text = `${prefix} ${result.appliedOpIds?.length ?? 0} 项变更，整次任务合并为 ${result.undoSteps ?? 0} 步撤销。${warnings.join(' ')}`
      useAgentSessionStore.getState().appendAssistantNote(text.trim())
      if (Array.isArray(result.rememberedKeys) && result.rememberedKeys.length > 0) {
        useAgentSessionStore.getState().appendAssistantNote(
          `已记住 ${result.rememberedKeys.length} 项工具授权，可在 AI 设置 → AI 助手中撤销。`,
        )
      }
      // 文档已由主进程落库：广播新内容给右栏编辑器 / 画布预览，避免陈旧 draft 覆盖。
      if (Array.isArray(result.documents)) {
        for (const doc of result.documents) {
          publishDocumentExternalWrite({
            documentId: doc.documentId,
            cardPath: doc.cardPath,
            content: doc.content,
          })
        }
      }
    } else {
      const message = (Array.isArray(result.issues) ? result.issues.map((issue) => issue.message).join('；') : '')
        || result.message
        || '提交失败'
      useAgentSessionStore.getState().appendAssistantNote(`变更未应用：${message}。未写入任何数据。`)
    }
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : '提交失败'
    useAgentSessionStore.getState().appendAssistantNote(`变更未应用：${message}。未写入任何数据。`)
  } finally {
    useAgentSessionStore.getState().clearPendingPatch()
  }
  return { applied }
}

/** 用户勾选后应用：全仓唯一写执行点，仍由 commitAgentPatch 做 digest 与事务校验。 */
export async function applyPendingPatch(api: WorkspaceApi): Promise<PatchApplyOutcome> {
  const state = useAgentSessionStore.getState()
  const { pendingPatch, pendingPlan, selectedOpIds } = state
  if (!pendingPatch || !pendingPlan) return { applied: false }
  if (state.pendingPatchMeta?.mode === 'runtime') return applyRuntimePendingPatch()
  let decision: ApprovalDecision = 'failed'
  let applied = false
  try {
    const result = await commitAgentPatch(pendingPatch, pendingPlan, selectedOpIds, api)
    decision = result.ok ? 'approved' : 'failed'
    applied = result.ok && result.appliedOpIds.length > 0
    const text = result.ok
      ? `已应用 ${result.appliedOpIds.length} 项变更，整次任务合并为 ${result.undoSteps} 步撤销。${result.warnings.join(' ')}`
      : `变更未应用：${result.issues.map((issue) => issue.message).join('；') || '提交失败'}。未写入任何数据。`
    useAgentSessionStore.getState().appendAssistantNote(text.trim())
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : '提交失败'
    useAgentSessionStore.getState().appendAssistantNote(`变更未应用：${message}。未写入任何数据。`)
  } finally {
    await reportApprovalResolved(decision, selectedOpIds)
    useAgentSessionStore.getState().clearPendingPatch()
  }
  return { applied }
}

export function rejectPendingPatch(): void {
  const state = useAgentSessionStore.getState()
  const meta = state.pendingPatchMeta
  if (meta?.mode === 'runtime' && meta.requestId) {
    // 主进程持有待审批记录：显式告知放弃，清理 pendingPatches 并留痕 approval_resolved。
    void respondPiPatchCommit({ requestId: meta.requestId, approved: false }).catch(() => { /* 清理失败不阻断提示 */ })
  } else {
    void reportApprovalResolved('discarded', [])
  }
  useAgentSessionStore.getState().appendAssistantNote('已放弃本次变更建议，未写入任何数据。')
  useAgentSessionStore.getState().clearPendingPatch()
}
