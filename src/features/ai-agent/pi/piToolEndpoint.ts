/**
 * pi 引擎的渲染侧工具端点（阶段 1）。
 *
 * 主进程不执行任何业务工具：customTool.execute 会推 pi:tool:request，
 * 这里复用现有 useAgentToolRuntime 产出的 ToolRuntime 与 toolRegistry.executeToolCall，
 * 再把结果回传 pi:tool:response。写工具产出的 AgentPatch ops 随响应回主进程，
 * 由主进程置位写闸门；主进程在 loop 收敛后推 pi:patch:request，这里做
 * normalize → dryRun → setPendingPatch，用户勾选后仍由 AgentPanel.applyPatch
 * 走 commitAgentPatch —— 全仓唯一写执行点没有变化。
 *
 * Phase 2：请求携带策略决策（request.policy）且为 auto 时，meta 标 auto 以便
 * 面板暂不渲染预览；applyPatch 由 useAgentPanelActions 自动触发，仍经
 * commitAgentPatch 落库，草稿闸门命中时暂停自动并转人工确认。
 *
 * 采用模块级 globalThis 单例注册，不随组件挂载
 * 反复订阅；runtime 由 AgentPanel 在 useEffect 里注入一次。
 */
import {
  respondPiPatch,
  respondPiTool,
  subscribePiPatchRequest,
  subscribePiToolRequest,
  type AiRunEventInput,
  type PiPatchRequest,
  type PiToolRequest,
} from '@/core/pi-backend'
import { dryRunAgentPatch } from '@/application/ai/patch/dryRunAgentPatch'
import { normalizeAgentPatch } from '@/application/ai/patch/normalizeAgentPatch'
import { AGENT_PATCH_SCHEMA, AGENT_PATCH_VERSION, type AgentDocumentState, type AgentPatch, type AgentPatchOp, type PatchPlan } from '@/application/ai/patch/agentPatchTypes'
import { WIRED_TOOL_IDS, executeToolCall } from '../tools/toolRegistry'
import type { ToolRuntime } from '../tools/toolTypes'
import { getActiveSessionId, isActiveSession } from '../model/agentSessionContext'
import { useAgentSessionStore, type TimelineToolOutcome } from '../model/agentSessionStore'
import { sessionBackend } from './engineRouter'
import { useGraphUiStore } from '@/stores/graphUiStore'

interface ToolOverride {
  runtime: ToolRuntime
  allowedIds: ReadonlySet<string>
}

interface EndpointState {
  runtime: ToolRuntime | null
  allowedIds: ReadonlySet<string>
  /** S3 子委托：按 taskId 隔离的只读 runtime / 白名单，不污染主会话工具端点。 */
  overrides: Map<string, ToolOverride>
}

const GLOBAL_KEY = '__topomindPiToolEndpoint__'

function state(): EndpointState {
  const scope = globalThis as unknown as Record<string, EndpointState | undefined>
  if (!scope[GLOBAL_KEY]) {
    scope[GLOBAL_KEY] = {
      runtime: null,
      allowedIds: new Set(WIRED_TOOL_IDS),
      overrides: new Map<string, ToolOverride>(),
    }
  }
  return scope[GLOBAL_KEY] as EndpointState
}

/** AgentPanel 注入绑定了 store 的 runtime；同一次会话内不变。 */
export function registerPiToolRuntime(runtime: ToolRuntime): void {
  state().runtime = runtime
}

/** 本轮 Agent 的工具白名单快照（点号 id），主进程已做过一次校验，这里是第二道。 */
export function setPiToolAllowlist(ids: readonly string[]): void {
  state().allowedIds = new Set(ids)
}

/**
 * S3 子委托：为一次性 pi 子会话注册**只读且无 delegate 端口**的工具执行环境。
 * 主进程发来的 pi:tool:request 带 taskId，这里据此选 override，绝不回落到主会话
 * 的可写 runtime。委托结束（成功 / 超时 / 取消）必须 clearPiToolOverride。
 */
export function registerPiToolOverride(
  taskId: string,
  runtime: ToolRuntime,
  allowedIds: ReadonlySet<string>,
): void {
  state().overrides.set(taskId, { runtime, allowedIds })
}

export function clearPiToolOverride(taskId: string): void {
  state().overrides.delete(taskId)
}

/**
 * 子委托的工具属于独立子会话，绝不能混进主会话的时间线 ——
 * 否则主气泡里会出现一堆与本轮回答无关的工具条目。委托卡片另有 recordDelegation。
 */
function isTracked(request: PiToolRequest): boolean {
  const current = state()
  if (current.overrides.has(request.taskId)) return false
  return true
}

/** 入参原样留档：展开详情要能看到模型到底传了什么，而不是只有一句摘要。 */
function stringifyArgs(params: unknown): string {
  try {
    return JSON.stringify(params ?? {}, null, 2)
  } catch {
    return '（入参无法序列化）'
  }
}

/** 请求归属的会话 id：新宿主随事件下发，旧宿主缺省时回落到当前活跃会话。 */
function requestSessionId(request: { sessionId?: string }): string {
  return String(request.sessionId ?? getActiveSessionId() ?? '')
}

/**
 * Phase 0：把渲染侧事实（工具入参 / 结果、提案、计划、委托、引用）追加到主进程事件表。
 * 失败静默降级：事件存储不可用绝不能阻断工具执行与回包。
 */
function reportRunEvents(taskId: string, sessionId: string, events: AiRunEventInput[]): void {
  if (!taskId || !sessionId || events.length === 0) return
  void sessionBackend.appendEvents({ taskId, sessionId, events }).catch(() => undefined)
}

async function handleToolRequest(request: PiToolRequest): Promise<void> {
  const current = state()
  if (!request?.requestId || !request?.name) return
  const override = current.overrides.get(request.taskId)
  const runtime = override?.runtime ?? current.runtime
  const allowedIds = override?.allowedIds ?? current.allowedIds
  if (!runtime) {
    await respondPiTool({ requestId: request.requestId, content: 'AI 面板尚未就绪，工具无法执行', isError: true })
    return
  }
  const sessionId = requestSessionId(request)
  const mainSession = isTracked(request)
  // 主会话的 agent.delegate 走渲染层执行：为本次调用绑定主 run id，
  // 让委托预算 / 取消范围按 run 隔离（多个后台会话并行时互不影响）。
  const callRuntime = mainSession && runtime.delegate?.withParentRun
    ? { ...runtime, delegate: runtime.delegate.withParentRun(request.taskId) }
    : runtime
  // 主会话的工具执行必须在面板上可见（「正在调用 document.read…」）；
  // 子委托的工具不改主会话状态，否则主气泡会被子任务的状态带偏。
  const sessionStore = useAgentSessionStore.getState()
  const tracked = mainSession && isActiveSession(sessionId)
  const round = tracked ? sessionStore.timelineRound : undefined
  const args = stringifyArgs(request.params)
  if (mainSession) {
    reportRunEvents(request.taskId, sessionId, [{
      type: 'tool_call',
      payload: { callId: request.requestId, toolId: request.name, args },
      ...(round !== undefined ? { turnIndex: round } : {}),
    }])
  }
  if (tracked) {
    sessionStore.setActivity('tool_running', request.name)
    // 开始即入时间线：跑工具期间面板不再空白，条目可展开看入参。
    sessionStore.startToolCall({
      callId: request.requestId,
      toolId: request.name,
      args,
    })
  }
  const startedAt = Date.now()
  try {
    const result = await executeToolCall({
      call: {
        id: request.requestId,
        name: request.name,
        arguments: JSON.stringify(request.params ?? {}),
      },
      runtime: callRuntime,
      allowedIds,
    })
    const ops = result.outcome.kind === 'patch' ? result.outcome.ops : []
    const outcome: Exclude<TimelineToolOutcome, 'pending'> = result.outcome.kind === 'patch' ? 'patch'
      : result.outcome.kind === 'error' ? 'error'
        : result.outcome.kind === 'delegate' ? 'delegate' : 'result'
    const durationMs = Date.now() - startedAt
    if (tracked) {
      useAgentSessionStore.getState().finishToolCall(request.requestId, {
        outcome,
        result: result.content,
        ops: ops as unknown[],
        durationMs,
      })
    }
    if (mainSession) {
      reportRunEvents(request.taskId, sessionId, [{
        type: 'tool_result',
        payload: { callId: request.requestId, outcome, result: result.content, ops: ops as unknown[], durationMs },
        ...(round !== undefined ? { turnIndex: round } : {}),
      }])
    }
    if (result.delegation) {
      const record = {
        ...result.delegation,
        id: `${request.taskId}-${request.requestId}`,
        parentTaskId: request.taskId,
        createdAt: Date.now(),
      }
      if (tracked) useAgentSessionStore.getState().recordDelegation(record)
      if (mainSession) {
        reportRunEvents(request.taskId, sessionId, [{
          type: 'delegation',
          payload: {
            agentId: record.agentId,
            agentName: record.agentName,
            ok: record.ok,
            rounds: record.rounds,
            elapsedMs: record.elapsedMs,
            // Phase 4（§5.7）：委托任务投影（Task 服务 id / 终态 / 失败分类），供时间线与恢复投影消费。
            ...(record.taskId ? { taskId: record.taskId } : {}),
            ...(record.status ? { status: record.status } : {}),
            ...(record.failureClass ? { failureClass: record.failureClass } : {}),
            ...(record.code ? { code: record.code } : {}),
            parentTaskId: record.parentTaskId,
          },
          ...(round !== undefined ? { turnIndex: round } : {}),
        }])
      }
    }
    if (result.references?.length) {
      if (tracked) useAgentSessionStore.getState().recordReferences(result.references)
      if (mainSession) {
        reportRunEvents(request.taskId, sessionId, [{
          type: 'references',
          payload: { references: result.references },
        }])
      }
    }
    // 任务计划只在主会话面板可见；子委托的计划不进主会话进度条。
    if (result.plan && tracked) useAgentSessionStore.getState().setTaskPlan(result.plan)
    if (result.plan && mainSession) {
      reportRunEvents(request.taskId, sessionId, [{
        type: 'plan_update',
        payload: { steps: result.plan, stepCount: result.plan.length },
        ...(round !== undefined ? { turnIndex: round } : {}),
      }])
    }
    await respondPiTool({
      requestId: request.requestId,
      content: result.content,
      isError: result.outcome.kind === 'error',
      ops: ops as unknown[],
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : '工具执行失败'
    const durationMs = Date.now() - startedAt
    if (tracked) {
      useAgentSessionStore.getState().finishToolCall(request.requestId, {
        outcome: 'error',
        result: message,
        ops: [],
        durationMs,
      })
    }
    if (mainSession) {
      reportRunEvents(request.taskId, sessionId, [{
        type: 'tool_result',
        payload: { callId: request.requestId, outcome: 'error', result: message, ops: [], durationMs },
        ...(round !== undefined ? { turnIndex: round } : {}),
      }])
    }
    await respondPiTool({ requestId: request.requestId, content: message, isError: true })
  } finally {
    // 工具跑完模型要接着思考，阶段回到「等模型」—— 绝不能停在一个已经结束的工具名上。
    if (tracked) useAgentSessionStore.getState().setActivity('waiting_model')
  }
}

async function handlePatchRequest(request: PiPatchRequest): Promise<void> {
  const current = state()
  const ops = (Array.isArray(request?.ops) ? request.ops : []) as AgentPatchOp[]
  if (!ops.length) return
  const sessionId = requestSessionId(request)
  const tracked = isActiveSession(sessionId)
  // Phase 1：主进程已完成 normalize + dryRun 并把结果随请求下发（patch / plan）。
  // 渲染层只负责展示与收集审批，不再重复计算，也不重复上报 proposal_created。
  const runtimeProvided = Boolean(request?.patch && request?.plan)
  if (!runtimeProvided && !current.runtime) {
    const text = '变更建议未能校验：AI 面板尚未就绪，未写入任何数据。'
    if (tracked) useAgentSessionStore.getState().appendAssistantNote(text)
    reportRunEvents(request.taskId, sessionId, [{ type: 'notice', payload: { text } }])
    await respondPiPatch({ requestId: request.requestId, approved: false })
    return
  }
  try {
    let patch: AgentPatch
    let plan: PatchPlan
    if (runtimeProvided) {
      patch = request.patch as AgentPatch
      plan = request.plan as PatchPlan
    } else {
      const runtime = current.runtime!
      const snapshot = runtime.snapshot()
      const documentIds = ops
        .map((op) => ('documentId' in op && typeof op.documentId === 'string' ? op.documentId : ''))
        .filter(Boolean)
      let documentStates: Record<string, AgentDocumentState> | undefined
      if (runtime.describeDocuments) {
        try {
          documentStates = await runtime.describeDocuments(documentIds)
        } catch {
          documentStates = undefined
        }
      }
      patch = normalizeAgentPatch({
        schema: AGENT_PATCH_SCHEMA,
        version: AGENT_PATCH_VERSION,
        taskId: request.taskId,
        baseRevision: { roomRev: snapshot.roomRev },
        ops,
      })
      // 模板化改造 P3：node.template 只能引用当前全局模板库里真实存在的 id。
      const templateIds = useGraphUiStore.getState().nodeStyleTemplates.templates.map((item) => item.id)
      plan = dryRunAgentPatch(patch, snapshot, { documentStates, templateIds })
    }
    const policy = request.policy
    // Phase 2：策略档位判定为 auto 且主进程已持有提案时，挂起自动提交（面板隐藏预览防闪烁）。
    const autoApply = runtimeProvided && tracked && policy?.action === 'auto'
    const approvalKeys = Array.isArray(policy?.approvalKeys) ? policy.approvalKeys : []
    if (tracked) {
      useAgentSessionStore.getState().setPendingPatch(patch, plan)
      useAgentSessionStore.getState().setPendingPatchMeta({
        sessionId,
        runId: request.taskId,
        requestId: request.requestId,
        ...(runtimeProvided ? { mode: 'runtime' as const } : {}),
        ...(autoApply ? { auto: true } : {}),
        ...(autoApply && policy?.reason ? { autoReason: policy.reason } : {}),
        ...(approvalKeys.length > 0 ? { approvalKeys } : {}),
      })
    }
    if (!runtimeProvided) {
      reportRunEvents(request.taskId, sessionId, [{
        type: 'proposal_created',
        payload: {
          requestId: request.requestId,
          opCount: ops.length,
          opKinds: [...new Set(ops.map((op) => op.op))],
          readyCount: plan.readyCount,
          blockedCount: plan.blockedCount,
          message: tracked ? '' : '变更建议属于其他会话，切回该会话后可在时间线查看。',
        },
      }])
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : '变更建议校验失败'
    const text = `工具产出的变更未通过校验：${message}。未写入任何数据。`
    if (tracked) useAgentSessionStore.getState().appendAssistantNote(text)
    reportRunEvents(request.taskId, sessionId, [{ type: 'notice', payload: { text } }])
  }
  // 真正的「批准 / 勾选」在 PatchPreview 后完成（主进程模式走 pi:patch:commit），这里只是回执。
  await respondPiPatch({ requestId: request.requestId, approved: false })
}

let registered = false

/** 模块加载时调用一次；重复调用无副作用。 */
export function ensurePiToolEndpoint(): void {
  if (registered) return
  registered = true
  subscribePiToolRequest((request) => { void handleToolRequest(request) })
  subscribePiPatchRequest((request) => { void handlePatchRequest(request) })
}
