/**
 * S3 自动调度：子 Agent 独立调用运行器（渲染层模块级单例，阶段 2B 收口到 pi）。
 *
 * 设计依据：docs/design/agent-runtime-v2.md §5.7（Task 服务 1:1 兼容承接委托语义）。
 * 只有 agent.delegate 的**真实 tool_call** 会进入这里；本文件不解析模型自由文本，
 * 也不 import AgentPanel / 任何 UI 组件。
 *
 * Phase 4 起，原本散落在本文件的模块级变量（并发计数、等待队列、预算、在途集合、
 * 编号序列）全部收口到 `model/agentTaskService.ts` 的 Task 服务：任务生命周期
 * （queued → running → succeeded / failed / cancelled）、并发槽、每主任务预算、
 * 取消级联与失败分类（§5.8）都由 Task 服务统一管理；本文件只保留 1:1 兼容的
 * 委托语义（白名单、只读工具子集、模型路由、45s 超时、结果摘要）。
 *
 * 硬约束：
 *  - 子调用沿用子 Agent 自己的 systemPrompt / model / reasoning，不继承主会话 system；
 *  - 子调用只开放「wired + read-only」工具子集，且强制剔除 agent.delegate，
 *    从根上杜绝递归委托；写工具不会出现在子调用里，因此不可能自动 commit；
 *  - 每轮子调用固定一份 tools 快照，中途配置变更不影响在途请求；
 *  - 白名单只允许 AgentConfigFile.allowedSubAgentIds 内、已启用、非 orchestrator 的 Agent；
 *  - 一次主任务最多 MAX_DELEGATIONS_PER_TASK 次委托，同时最多 MAX_PARALLEL_DELEGATIONS 个在途；
 *  - 主任务停止 / 超时 / 删除会话只按 parentRunId 级联取消该 run 的在途子任务；
 *    退出 / 工作区切换才走 abortAllDelegations()（Task 服务 cancelAll）。
 */
import { abortPiRun, runPiDelegate } from '@/core/pi-backend'
import type { AiChatAgentPayload } from '@/core/ai-types'
import { SUB_AGENT_TOOL_IDS } from '../config/toolCatalog'
import type { AgentDefinition } from '../config/agentTypes'
import { buildPromptValues } from '../config/promptValues'
import { renderPrompt } from '../config/renderPrompt'
import { exportToolSchemas } from '../tools/toolRegistry'
import type {
  AgentDelegatePort,
  AgentDelegateRequest,
  AgentDelegateResult,
  ToolRuntime,
} from '../tools/toolTypes'
import { clearPiToolOverride, registerPiToolOverride } from '../pi/piToolEndpoint'
import { readAgentToolRuntimeMode } from './toolRuntimeFlag'
import { useAgentDefinitionStore } from './agentDefinitionStore'
import { useAiModelStore } from './aiModelStore'
import { useAgentPreferencesStore } from './agentPreferencesStore'
import { createTaskService, type AgentTaskStatus } from './agentTaskService'
import { classifyFailure, type FailureClass } from './failureClass'

export const MAX_PARALLEL_DELEGATIONS = 3
export const MAX_DELEGATIONS_PER_TASK = 4
export const MAX_SUB_TOOL_ROUNDS = 2
const SUB_TIMEOUT_MS = 45_000
const MAX_SUMMARY_LENGTH = 6000

/** 子调用只开放目录派生出的读工具集合；agent.delegate 已被显式剔除防递归。 */
const SUB_TOOL_ALLOWLIST: ReadonlySet<string> = new Set(SUB_AGENT_TOOL_IDS)

/**
 * Phase 4（§5.7）：委托任务的唯一状态真源。
 * 并发槽 / 每主任务预算 / 取消树 / 终态记录归档（最近 20 条）全部在这里，
 * 不再有模块级散变量；任务生命周期事件由 `subscribe` 订阅（门禁与调试用）。
 */
const delegationTasks = createTaskService({
  maxParallel: MAX_PARALLEL_DELEGATIONS,
  maxPerParent: MAX_DELEGATIONS_PER_TASK,
  idPrefix: 'ai-sub-',
})

/** 每轮主任务开始时重置该主任务自己的委托预算；由 AgentPanel.sendText 调用。 */
export function resetDelegationBudget(parentRunId?: string): void {
  delegationTasks.resetBudget(parentRunId)
}

/** 只取消指定主 run 名下的委托（主任务停止 / 超时 / 删除会话）；其它后台会话不受影响。 */
export function abortDelegationsForRun(parentRunId: string): void {
  delegationTasks.cancelByParent(parentRunId)
}

/** 全量取消（退出 / 工作区切换）：级联取消所有在途子任务，触发 abort 回调避免孤儿请求继续烧 token。 */
export function abortAllDelegations(): void {
  delegationTasks.cancelAll()
}

function readOnlySubToolIds(toolIds: readonly string[]): string[] {
  return [...new Set(toolIds.filter((id) => SUB_TOOL_ALLOWLIST.has(id)))].sort()
}

function resolveSubAgent(subAgentId: string): {
  id: string
  name: string
  systemPrompt: string
  promptVars: AgentDefinition['promptVars']
  model: AiChatAgentPayload['model']
  reasoning: AiChatAgentPayload['reasoning']
  toolIds: string[]
  /** P5：子 Agent 绑定的模型优先，否则跟随会话 / 全局默认。 */
  modelId: string
} | { code: string; error: string } {
  const config = useAgentDefinitionStore.getState().config
  if (!config) return { code: 'delegate_config_unavailable', error: '智能体配置尚未加载' }
  if (!config.allowedSubAgentIds.includes(subAgentId)) {
    return { code: 'delegate_not_allowed', error: `子智能体 ${subAgentId} 不在自动调度白名单内` }
  }
  const agent = config.agents.find((item) => item.id === subAgentId)
  if (!agent || !agent.enabled || agent.kind === 'orchestrator' || agent.id === config.orchestratorId) {
    return { code: 'delegate_target_invalid', error: `子智能体 ${subAgentId} 不可用或不是子 Agent` }
  }
  return {
    id: agent.id,
    name: agent.name,
    systemPrompt: agent.systemPrompt,
    promptVars: agent.promptVars,
    model: agent.model,
    reasoning: {
      mode: agent.model.reasoning.mode,
      protocol: agent.model.reasoning.protocol,
      effort: agent.model.reasoning.effort,
    },
    toolIds: agent.toolIds,
    modelId: resolveDelegateModelId(agent.modelId ?? null),
  }
}

/**
 * P1-4 模型路由：子委托优先走用户在设置里指定的「子委托模型」（通常更便宜更快）。
 *
 * 路由只在**确实可用**时生效：指定的模型必须存在且已配置 Key，否则回落到子 Agent 自己的
 * 绑定 —— 路由失败绝不能让委托整体失败。返回的 id 一定是一个真实存在的 profile id。
 */
function resolveDelegateModelId(agentModelId: string | null): string {
  const models = useAiModelStore.getState()
  const routedId = useAgentPreferencesStore.getState().delegateModelId
  if (routedId) {
    const routed = models.profiles.find((profile) => profile.id === routedId)
    if (routed?.hasKey) return routed.id
  }
  return models.resolveActive(agentModelId)?.id ?? ''
}

function failure(
  request: AgentDelegateRequest,
  partial: Partial<AgentDelegateResult>,
  code: string,
  error: string,
  startedAt: number,
  task?: { taskId: string; status: AgentTaskStatus },
): AgentDelegateResult {
  const failureClass: FailureClass = partial.failureClass ?? classifyFailure(code)
  return {
    ok: false,
    agentId: request.subAgentId,
    agentName: partial.agentName ?? request.subAgentId,
    systemPrompt: partial.systemPrompt ?? '',
    task: request.task,
    summary: `委托失败：${error}`,
    elapsedMs: Date.now() - startedAt,
    rounds: 0,
    toolIds: [],
    ...(partial.modelId ? { modelId: partial.modelId } : {}),
    code,
    error,
    failureClass,
    ...(task ? { taskId: task.taskId, status: task.status } : {}),
  }
}

/**
 * 把失败结果写入 Task 服务终态并回填任务投影字段。
 * 已被 cancel 的任务保持 cancelled 终态（finish 不覆盖），失败分类以任务记录为准。
 */
function settleFailure(
  taskId: string,
  result: AgentDelegateResult,
  partial: { toolIds?: string[] } = {},
): AgentDelegateResult {
  const finished = delegationTasks.finish(taskId, {
    status: 'failed',
    ...(result.code ? { code: result.code } : {}),
    ...(result.error ? { error: result.error } : {}),
    ...(result.failureClass ? { failureClass: result.failureClass } : {}),
    ...(partial.toolIds ? { toolIds: partial.toolIds } : {}),
  })
  return {
    ...result,
    taskId,
    status: finished?.status ?? 'failed',
    ...(finished?.failureClass ? { failureClass: finished.failureClass } : {}),
  }
}

/**
 * 执行一次委托。返回结构化结果：既作为 tool_result 回灌主会话，也驱动委托卡片。
 * 渲染层负责白名单 / 快照 / 模型路由；Task 服务负责并发 / 预算 / 取消 / 归档；
 * 主进程负责推理循环。
 */
export async function runAgentDelegation(
  request: AgentDelegateRequest,
  runtime: ToolRuntime,
  parentRunId?: string,
): Promise<AgentDelegateResult> {
  const startedAt = Date.now()
  const resolved = resolveSubAgent(request.subAgentId)
  if ('error' in resolved) {
    return failure(request, {}, resolved.code, resolved.error, startedAt)
  }
  if (!delegationTasks.consumeBudget(parentRunId)) {
    return failure(request, { agentName: resolved.name }, 'delegate_budget_exceeded',
      `单次任务最多允许 ${MAX_DELEGATIONS_PER_TASK} 次子智能体委托`, startedAt)
  }

  const toolIds = readOnlySubToolIds(resolved.toolIds)
  const task = delegationTasks.create({
    ...(parentRunId ? { parentRunId } : {}),
    agentId: resolved.id,
    goal: request.task,
    tools: toolIds,
    modelId: resolved.modelId,
    maxRounds: MAX_SUB_TOOL_ROUNDS,
    budget: { ms: SUB_TIMEOUT_MS },
    isolation: 'in_memory',
  })
  const taskId = task.id
  if (!(await delegationTasks.acquireSlot(taskId))) {
    // 排队期间被取消：直接以 cancelled 终态返回，不再启动子会话。
    return failure(request, { agentName: resolved.name, toolIds }, 'delegate_cancelled',
      '子智能体任务已取消', startedAt, { taskId, status: 'cancelled' })
  }

  const systemPrompt = renderPrompt(resolved.systemPrompt, buildPromptValues(toolIds), resolved.promptVars).prompt
  const chatAgent: AiChatAgentPayload = {
    agentId: resolved.id,
    systemPrompt,
    modelId: resolved.modelId || undefined,
    model: resolved.model,
    reasoning: resolved.reasoning,
  }
  // 会话开始即固定：后续配置变更不会改变本轮子调用的工具集合。
  const tools = exportToolSchemas(toolIds)
  const allowedIds = new Set(toolIds)
  // 子调用拿到的是「无 delegate 端口」的 runtime：即使模型伪造 agent.delegate，
  // 白名单与端口两道闸都过不去，递归委托没有代码路径。
  // P3：只读本地检索端口仍可注入，子 Agent 也能用 kb.ask 做知识库问答，
  // 但它拿不到任何写端口，且工具白名单由 SUB_AGENT_TOOL_IDS 固定。
  const subRuntime: ToolRuntime = {
    snapshot: runtime.snapshot,
    getContext: runtime.getContext,
    read: runtime.read,
    ...(runtime.describeDocuments ? { describeDocuments: runtime.describeDocuments } : {}),
    ...(runtime.index ? { index: runtime.index } : {}),
  }
  // 取消级联：Task 服务被 cancel / cancelAll 时同步 abort 在途子会话并清掉工具覆盖。
  delegationTasks.onCancel(taskId, (id) => {
    void abortPiRun(id)
    clearPiToolOverride(id)
  })
  // 注册 per-task 覆盖：显式 renderer 回退模式下，piToolEndpoint 收到该 taskId
  // 的工具请求时只用只读 runtime + 只读白名单，绝不会退回主会话的可写 runtime。
  registerPiToolOverride(taskId, subRuntime, allowedIds)
  // Phase 1.5：子调用工具默认也走主进程（只读白名单 + 主进程只读端口），
  // 与主会话同一套运行环境；显式 renderer 开关时主进程仍按 override 回退。
  const delegateContext = runtime.getContext()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), SUB_TIMEOUT_MS)
    })
    const call = runPiDelegate({
      taskId,
      text: request.task,
      agentSnapshot: chatAgent,
      modelId: resolved.modelId,
      toolDefinitions: tools,
      allowedToolIds: toolIds,
      maxToolRounds: MAX_SUB_TOOL_ROUNDS,
      toolRuntime: readAgentToolRuntimeMode(),
      workspaceContext: {
        activeTabId: delegateContext.activeTabId,
        roomPath: delegateContext.roomPath,
        selectedNodeIds: delegateContext.selectedNodeIds,
        activeDocumentId: delegateContext.activeDocumentId,
        ...(delegateContext.selection ? { selection: delegateContext.selection } : {}),
        ...(delegateContext.viewport ? { viewport: delegateContext.viewport } : {}),
      },
    })
    const outcome = await Promise.race([call, timeout])
    if (outcome === 'timeout') {
      void abortPiRun(taskId)
      return settleFailure(taskId, failure(request, { agentName: resolved.name, systemPrompt, toolIds },
        'delegate_timeout', '子智能体响应超时', startedAt), { toolIds })
    }
    if (!outcome.ok) {
      return settleFailure(taskId, failure(request, { agentName: resolved.name, systemPrompt, toolIds },
        `delegate_${outcome.code ?? 'failed'}`, outcome.message ?? '子智能体会话启动失败', startedAt), { toolIds })
    }
    if (delegationTasks.get(taskId)?.status === 'cancelled') {
      return settleFailure(taskId, failure(request, { agentName: resolved.name, systemPrompt, toolIds },
        'delegate_cancelled', '子智能体任务已取消', startedAt, { taskId, status: 'cancelled' }), { toolIds })
    }
    const summary = `${outcome.text.trim() || '（子智能体未返回正文）'}`.slice(0, MAX_SUMMARY_LENGTH)
    const resolvedToolIds = outcome.toolIds.length > 0 ? outcome.toolIds : toolIds
    const finished = delegationTasks.finish(taskId, {
      status: 'succeeded',
      summary,
      rounds: outcome.rounds,
      toolIds: resolvedToolIds,
    })
    return {
      ok: true,
      agentId: resolved.id,
      agentName: resolved.name,
      systemPrompt,
      task: request.task,
      summary,
      elapsedMs: Date.now() - startedAt,
      rounds: outcome.rounds,
      toolIds: resolvedToolIds,
      ...(resolved.modelId ? { modelId: resolved.modelId } : {}),
      taskId,
      status: finished?.status ?? 'succeeded',
    }
  } catch (cause) {
    return settleFailure(taskId, failure(request, { agentName: resolved.name, systemPrompt, toolIds },
      'delegate_failed', cause instanceof Error ? cause.message : '子智能体调用失败', startedAt), { toolIds })
  } finally {
    if (timer) clearTimeout(timer)
    clearPiToolOverride(taskId)
    delegationTasks.releaseSlot(taskId)
  }
}

/** 注入 ToolRuntime 的端口：工具层只认这个纯接口，不认识本文件的实现。 */
export function createDelegatePort(runtime: ToolRuntime, parentRunId?: string): AgentDelegatePort {
  const bound = typeof parentRunId === 'string' && parentRunId ? parentRunId : undefined
  return {
    ...(bound ? { parentRunId: bound } : {}),
    withParentRun: (runId) => createDelegatePort(runtime, runId),
    run: (request) => runAgentDelegation(request, runtime, bound),
  }
}
