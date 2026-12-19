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
 * 采用模块级 globalThis 单例注册，不随组件挂载
 * 反复订阅；runtime 由 AgentPanel 在 useEffect 里注入一次。
 */
import {
  respondPiPatch,
  respondPiTool,
  subscribePiPatchRequest,
  subscribePiToolRequest,
  type PiPatchRequest,
  type PiToolRequest,
} from '@/core/pi-backend'
import { dryRunAgentPatch } from '@/application/ai/patch/dryRunAgentPatch'
import { normalizeAgentPatch } from '@/application/ai/patch/normalizeAgentPatch'
import { AGENT_PATCH_SCHEMA, AGENT_PATCH_VERSION, type AgentDocumentState, type AgentPatchOp } from '@/application/ai/patch/agentPatchTypes'
import { WIRED_TOOL_IDS, executeToolCall } from '../tools/toolRegistry'
import type { ToolRuntime } from '../tools/toolTypes'
import { useAgentSessionStore, type TimelineToolOutcome } from '../model/agentSessionStore'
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
  // 主会话的工具执行必须在面板上可见（「正在调用 document.read…」）；
  // 子委托的工具不改主会话状态，否则主气泡会被子任务的状态带偏。
  const sessionStore = useAgentSessionStore.getState()
  const tracked = isTracked(request)
  if (tracked) {
    sessionStore.setActivity('tool_running', request.name)
    // 开始即入时间线：跑工具期间面板不再空白，条目可展开看入参。
    sessionStore.startToolCall({
      callId: request.requestId,
      toolId: request.name,
      args: stringifyArgs(request.params),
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
      runtime,
      allowedIds,
    })
    const ops = result.outcome.kind === 'patch' ? result.outcome.ops : []
    const outcome: Exclude<TimelineToolOutcome, 'pending'> = result.outcome.kind === 'patch' ? 'patch'
      : result.outcome.kind === 'error' ? 'error'
        : result.outcome.kind === 'delegate' ? 'delegate' : 'result'
    if (tracked) {
      useAgentSessionStore.getState().finishToolCall(request.requestId, {
        outcome,
        result: result.content,
        ops: ops as unknown[],
        durationMs: Date.now() - startedAt,
      })
    }
    if (result.delegation) {
      useAgentSessionStore.getState().recordDelegation({
        ...result.delegation,
        id: `${request.taskId}-${request.requestId}`,
        parentTaskId: request.taskId,
        createdAt: Date.now(),
      })
    }
    if (result.references?.length) useAgentSessionStore.getState().recordReferences(result.references)
    // 任务计划只在主会话面板可见；子委托的计划不进主会话进度条。
    if (result.plan && tracked) useAgentSessionStore.getState().setTaskPlan(result.plan)
    await respondPiTool({
      requestId: request.requestId,
      content: result.content,
      isError: result.outcome.kind === 'error',
      ops: ops as unknown[],
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : '工具执行失败'
    if (tracked) {
      useAgentSessionStore.getState().finishToolCall(request.requestId, {
        outcome: 'error',
        result: message,
        ops: [],
        durationMs: Date.now() - startedAt,
      })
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
  if (!current.runtime) {
    useAgentSessionStore.getState().appendAssistantNote('变更建议未能校验：AI 面板尚未就绪，未写入任何数据。')
    await respondPiPatch({ requestId: request.requestId, approved: false })
    return
  }
  const snapshot = current.runtime.snapshot()
  const documentIds = ops
    .map((op) => ('documentId' in op && typeof op.documentId === 'string' ? op.documentId : ''))
    .filter(Boolean)
  let documentStates: Record<string, AgentDocumentState> | undefined
  if (current.runtime.describeDocuments) {
    try {
      documentStates = await current.runtime.describeDocuments(documentIds)
    } catch {
      documentStates = undefined
    }
  }
  try {
    const patch = normalizeAgentPatch({
      schema: AGENT_PATCH_SCHEMA,
      version: AGENT_PATCH_VERSION,
      taskId: request.taskId,
      baseRevision: { roomRev: snapshot.roomRev },
      ops,
    })
    // 模板化改造 P3：node.template 只能引用当前全局模板库里真实存在的 id。
    const templateIds = useGraphUiStore.getState().nodeStyleTemplates.templates.map((item) => item.id)
    const plan = dryRunAgentPatch(patch, snapshot, { documentStates, templateIds })
    useAgentSessionStore.getState().setPendingPatch(patch, plan)
  } catch (error) {
    const message = error instanceof Error ? error.message : '变更建议校验失败'
    useAgentSessionStore.getState().appendAssistantNote(`工具产出的变更未通过校验：${message}。未写入任何数据。`)
  }
  // 真正的「批准 / 勾选」在 PatchPreview + commitAgentPatch 完成，这里只是回执。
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
