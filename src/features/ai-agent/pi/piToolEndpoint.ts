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
import { dryRunAgentPatch } from '../patch/dryRunAgentPatch'
import { normalizeAgentPatch } from '../patch/normalizeAgentPatch'
import { AGENT_PATCH_SCHEMA, AGENT_PATCH_VERSION, type AgentDocumentState, type AgentPatchOp } from '../patch/agentPatchTypes'
import { WIRED_TOOL_IDS, executeToolCall } from '../tools/toolRegistry'
import type { ToolRuntime } from '../tools/toolTypes'
import { useAgentSessionStore, type ToolCallRecord } from '../model/agentSessionStore'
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
  round: number
  calls: ToolCallRecord[]
  taskId: string
}

const GLOBAL_KEY = '__topomindPiToolEndpoint__'

function state(): EndpointState {
  const scope = globalThis as unknown as Record<string, EndpointState | undefined>
  if (!scope[GLOBAL_KEY]) {
    scope[GLOBAL_KEY] = {
      runtime: null,
      allowedIds: new Set(WIRED_TOOL_IDS),
      overrides: new Map<string, ToolOverride>(),
      round: 0,
      calls: [],
      taskId: '',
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

/** pi 的 turn_start 事件：把上一轮的工具明细收口，UI 的轮次序号用 turnIndex。 */
export function notePiTurnStart(taskId: string, turnIndex: number): void {
  const current = state()
  flushPiToolRound()
  current.taskId = taskId
  current.round = Math.max(0, Math.floor(turnIndex))
}

/** 任务收敛时把最后一轮明细写进 store；工具明细只在内存，不落盘（C10 / C15）。 */
export function flushPiToolRound(): void {
  const current = state()
  if (current.calls.length === 0) return
  useAgentSessionStore.getState().recordToolRound({ round: current.round, calls: [...current.calls] })
  current.calls = []
}

function recordCall(request: PiToolRequest, kind: ToolCallRecord['kind'], toolId: string, summary: string): void {
  const current = state()
  // 子委托的工具明细属于独立子会话，不混进主会话的 UI 工具轮次；
  // 委托卡片由主会话的 tool_result 单独 recordDelegation。
  if (current.overrides.has(request.taskId)) return
  if (current.taskId && current.taskId !== request.taskId) flushPiToolRound()
  current.taskId = request.taskId
  current.calls.push({ callId: request.requestId, toolId, kind, summary: summary.slice(0, 160) })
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
    const kind: ToolCallRecord['kind'] = result.outcome.kind === 'patch' ? 'patch'
      : result.outcome.kind === 'error' ? 'error'
        : result.outcome.kind === 'delegate' ? 'delegate' : 'result'
    recordCall(request, kind, result.toolId, result.content)
    if (result.delegation) {
      useAgentSessionStore.getState().recordDelegation({
        ...result.delegation,
        id: `${request.taskId}-${request.requestId}`,
        parentTaskId: request.taskId,
        createdAt: Date.now(),
      })
    }
    if (result.references?.length) useAgentSessionStore.getState().recordReferences(result.references)
    await respondPiTool({
      requestId: request.requestId,
      content: result.content,
      isError: result.outcome.kind === 'error',
      ops: ops as unknown[],
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : '工具执行失败'
    recordCall(request, 'error', request.name, message)
    await respondPiTool({ requestId: request.requestId, content: message, isError: true })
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
