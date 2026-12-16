/**
 * S3 自动调度：子 Agent 独立调用运行器（渲染层模块级单例，阶段 2B 收口到 pi）。
 *
 * 设计依据：docs/design/native-ai-agent-design.md §11.2 / §15.9。
 * 只有 agent.delegate 的**真实 tool_call** 会进入这里；本文件不解析模型自由文本，
 * 也不 import AgentPanel / 任何 UI 组件。
 *
 * 阶段 2B 的变化：旧实现自己维护一轮 SSE 订阅 + 多轮 messages 回灌，是产品里
 * 最后一条自研 SSE 路径，也继承了「单点失败即终止」的老毛病。现在改为一次性
 * `pi:delegate:run`：主进程用 inMemory AgentSession 跑完整个子循环（不落盘、
 * 不发 UI 流式事件），工具仍经 `pi:tool:request` 反向打回本渲染层，但执行时
 * 用本文件注册的 per-task runtime / 白名单覆盖，安全边界不变。
 *
 * 硬约束：
 *  - 子调用沿用子 Agent 自己的 systemPrompt / model / reasoning，不继承主会话 system；
 *  - 子调用只开放「wired + read-only」工具子集，且强制剔除 agent.delegate，
 *    从根上杜绝递归委托；写工具不会出现在子调用里，因此不可能自动 commit；
 *  - 每轮子调用固定一份 tools 快照，中途配置变更不影响在途请求；
 *  - 白名单只允许 AgentConfigFile.allowedSubAgentIds 内、已启用、非 orchestrator 的 Agent；
 *  - 一次主任务最多 MAX_DELEGATIONS_PER_TASK 次委托，同时最多 MAX_PARALLEL_DELEGATIONS 个在途；
 *  - 主任务取消 / 新建会话时 abortAllDelegations() 级联 abort 全部在途子会话。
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
import { useAgentDefinitionStore } from './agentDefinitionStore'
import { useAiModelStore } from './aiModelStore'
import { useAgentPreferencesStore } from './agentPreferencesStore'

export const MAX_PARALLEL_DELEGATIONS = 3
export const MAX_DELEGATIONS_PER_TASK = 4
export const MAX_SUB_TOOL_ROUNDS = 2
const SUB_TIMEOUT_MS = 45_000
const MAX_SUMMARY_LENGTH = 6000

/** 子调用只开放目录派生出的读工具集合；agent.delegate 已被显式剔除防递归。 */
const SUB_TOOL_ALLOWLIST: ReadonlySet<string> = new Set(SUB_AGENT_TOOL_IDS)

const activeSubTasks = new Set<string>()
const waiters: Array<() => void> = []
let running = 0
let budget = 0
let sequence = 0

/** 每轮主任务开始时重置预算；由 AgentPanel.sendText 调用。 */
export function resetDelegationBudget(): void {
  budget = 0
}

/** 主任务取消 / 新建会话：级联 abort 所有在途子会话，避免孤儿请求继续烧 token。 */
export function abortAllDelegations(): void {
  for (const taskId of activeSubTasks) void abortPiRun(taskId)
  for (const taskId of activeSubTasks) clearPiToolOverride(taskId)
  activeSubTasks.clear()
}

async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= MAX_PARALLEL_DELEGATIONS) {
    await new Promise<void>((resolve) => { waiters.push(resolve) })
  }
  running += 1
  try {
    return await fn()
  } finally {
    running -= 1
    waiters.shift()?.()
  }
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
): AgentDelegateResult {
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
  }
}

/**
 * 执行一次委托。返回结构化结果：既作为 tool_result 回灌主会话，也驱动委托卡片。
 * 渲染层负责预算 / 并发 / 快照 / per-task 工具端口；主进程负责推理循环。
 */
export async function runAgentDelegation(
  request: AgentDelegateRequest,
  runtime: ToolRuntime,
): Promise<AgentDelegateResult> {
  const startedAt = Date.now()
  const resolved = resolveSubAgent(request.subAgentId)
  if ('error' in resolved) {
    return failure(request, {}, resolved.code, resolved.error, startedAt)
  }
  if (budget >= MAX_DELEGATIONS_PER_TASK) {
    return failure(request, { agentName: resolved.name }, 'delegate_budget_exceeded',
      `单次任务最多允许 ${MAX_DELEGATIONS_PER_TASK} 次子智能体委托`, startedAt)
  }
  budget += 1

  return withSlot(async () => {
    const toolIds = readOnlySubToolIds(resolved.toolIds)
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
    const taskId = `ai-sub-${Date.now().toString(36)}-${(sequence += 1).toString(36)}`
    activeSubTasks.add(taskId)
    // 注册 per-task 覆盖：piToolEndpoint 收到该 taskId 的工具请求时，
    // 只用只读 runtime + 只读白名单，绝不会退回主会话的可写 runtime。
    registerPiToolOverride(taskId, subRuntime, allowedIds)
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
      })
      const outcome = await Promise.race([call, timeout])
      if (outcome === 'timeout') {
        void abortPiRun(taskId)
        return failure(request, { agentName: resolved.name, systemPrompt, toolIds },
          'delegate_timeout', '子智能体响应超时', startedAt)
      }
      if (!outcome.ok) {
        return failure(request, { agentName: resolved.name, systemPrompt, toolIds },
          `delegate_${outcome.code ?? 'failed'}`, outcome.message ?? '子智能体会话启动失败', startedAt)
      }
      const summary = `${outcome.text.trim() || '（子智能体未返回正文）'}`.slice(0, MAX_SUMMARY_LENGTH)
      return {
        ok: true,
        agentId: resolved.id,
        agentName: resolved.name,
        systemPrompt,
        task: request.task,
        summary,
        elapsedMs: Date.now() - startedAt,
        rounds: outcome.rounds,
        toolIds: outcome.toolIds.length > 0 ? outcome.toolIds : toolIds,
        ...(resolved.modelId ? { modelId: resolved.modelId } : {}),
      }
    } catch (cause) {
      return failure(request, { agentName: resolved.name, systemPrompt, toolIds },
        'delegate_failed', cause instanceof Error ? cause.message : '子智能体调用失败', startedAt)
    } finally {
      if (timer) clearTimeout(timer)
      clearPiToolOverride(taskId)
      activeSubTasks.delete(taskId)
    }
  })
}

/** 注入 ToolRuntime 的端口：工具层只认这个纯接口，不认识本文件的实现。 */
export function createDelegatePort(runtime: ToolRuntime): AgentDelegatePort {
  return {
    run: (request) => runAgentDelegation(request, runtime),
  }
}
