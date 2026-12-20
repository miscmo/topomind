/**
 * pi-coding-agent 主进程宿主（阶段 2B：唯一 AI 引擎，旧自研 SSE 链路已删除）。
 *
 * 边界（见 docs/design/pi-coding-agent-integration.md）：
 *  - pi 只在主进程动态 import；renderer 是 sandbox:true + connect-src 'self'，绝不下放；
 *  - agentDir 固定为 app userData/pi-agent（只放 auth.json / models、用户级 AGENTS.md 与
 *    skills/，不放会话正文）；
 *  - 会话真源是 <workDir>/.topomind/ai/pi-sessions 下的 JSONL，由 pi-session-store 投影；
 *  - ResourceLoader 保持自动发现全关（不扫 ~/.pi/agent、~/.agents、项目 .pi/ 与祖先 AGENTS.md、
 *    不需要 project trust）；Phase 3 §5.6 的指令与技能只走受控路径：<workDir>/AGENTS.md、
 *    <agentDir>/AGENTS.md、<workDir>/.topomind/ai/skills、<agentDir>/skills，
 *    且只经官方 loadProjectContextFiles / loadSkills / format 组件读取（见 pi-context-assets.js）；
 *  - 内置工具全关（noTools:'all' + tools 显式白名单），只挂 renderer 下发的 customTools；
 *  - 密钥由 ai-key-store 解密后经 setRuntimeApiKey 注入内存，绝不写 pi 的明文 auth.json；
 *  - 写闸门：写工具产出 Patch ops 后，session.agent.finishTurn 返回 {action:'end'}，
 *    同批读工具照常执行、循环不再继续，ops 汇总推给 renderer 的 PatchPreview；
 *  - 采样 / 深度思考协议由 pi-request-builder.js 投影成 Model.samplingParams，
 *    避免删掉自研网关后多 provider 的 thinking 能力静默失效。
 *
 * 「选中信封只加本轮外发 user message、绝不写会话正文」用 pi 的 context 钩子表达：
 * session.prompt() 存用户原文，context 钩子在 LLM 调用前把最后一条 user message
 * 的 content 临时替换成含信封的 outboundText；钩子不改 JSONL，天然符合既有约定。
 *
 * 阶段 2B：pi 是唯一引擎，TOPOMIND_PI_AGENT 回退开关已随旧链路一同移除。
 * 子委托走 runPiDelegate() 的一次性 inMemory 会话：不落盘、不推 UI 流式事件、
 * 只挂只读工具白名单，彻底消除最后一条自研 SSE 路径。
 */
import { app } from 'electron'
import nodeFs from 'node:fs'
import nodePath from 'node:path'
import { buildPiModelOverrides, resolveOutputBudget } from './pi-request-builder.js'
import { estimateContextUsage } from './pi-context-usage.js'
import { resolveContextWindow } from './pi-context-window.js'
import {
  errorMessage,
  probeGatewayContextWindow,
  resolveWindowForConfig,
  shortText,
} from './pi-agent-host.parts/context-probe.js'
import { createPiSessionStore } from './pi-session-store.js'
import { createAiRunStore } from './ai-run-store.js'
import { parseImageAttachments } from './pi-image-input.js'
import { normalizeResourceRefs } from './pi-resource-input.js'
import {
  fingerprintText,
  loadInstructions,
  loadSkillRegistry,
  readSkillAsset,
  resolveAssetDirs,
  writeUserInstructions,
} from './pi-context-assets.js'
import { buildAllowedToolIdSet } from './pi-workspace-port.js'
import {
  buildApprovalKey,
  classifyFailure,
  decideCapabilityPolicy,
  decideProposalPolicy,
  isGrantableApprovalKey,
  normalizePermissionMode,
} from '../agent-runtime.generated.js'

/**
 * S3 子委托编排在渲染层（AgentDelegation port：预算 / 并发 / 委托卡片）。
 * `agent_delegate` 元工具必须回到渲染层串起这套编排，永远走 pi:tool:request。
 */
const DELEGATE_TOOL_NAMES = new Set(['agent_delegate'])

const TOOL_REQUEST_TIMEOUT_MS = 30000
const MAX_EVENT_TEXT = 4000
const MAX_OPS = 200
/** 工具结果累计回灌的软预算（字符）；到预算与到轮次上限一样走收尾请求，绝不硬掐断。 */
const MAX_TOOL_CONTEXT_CHARS = 120_000
/**
 * 主会话「静默看门狗」：pi 的 session.prompt() 在 provider 挂起时既不 reject 也不推事件，
 * 旧实现只能无限停在 streaming。任何 pi 事件都会刷新计时，只有连续无响应才触发。
 * 比工具超时宽得多，避免打断深度思考 / 多轮工具 / 自动重试退避。
 */
const MAIN_SILENCE_TIMEOUT_MS = 90_000
/**
 * pi-ai 的 clampMaxTokensToContext() 用 `contextWindow - estimatedInput - 4096`
 * 夹输出预算，且下限就是 1（MIN_MAX_TOKENS）。业务侧 contextBudget（默认 8000）
 * 是「历史裁剪预算」，不是模型真实上下文窗口；直接当 contextWindow 时，第二轮
 * 重放 transcript 的 system message 会带上 17 个 toolsAdded（估算约 4.5k tokens），
 * 输出预算被夹到 1 → 模型只吐 1 个 token 就 stopReason:'length'，UI 完全静默。
 * 实测 32k 窗口在 45k 字符上下文下仍能保留完整 maxTokens；用户显式配更大值时尊重配置。
 */
const PI_MIN_CONTEXT_WINDOW = 32768

/** 窗口探测超时：只读 GET /models / POST /api/show，15s 足够，超时即视为「网关不自报」。 */
const WINDOW_PROBE_TIMEOUT_MS = 15000
/** 装配会话时的探测超时更短：探测失败不该把用户的第一句话拖成「卡住」。 */
const WINDOW_PROBE_INLINE_TIMEOUT_MS = 5000

/**
 * 阶段 2B：旧 self-built 链路已物理删除，pi 是唯一引擎。
 * 保留此纯函数给 status / probe / 门禁脚本一个稳定的判断点；不再读环境变量，
 * 因为已经没有可回退的 native 实现（方案 §12 #6 的既定代价）。
 */
export function isPiAgentEnabled() {
  return true
}

function getAgentDir() {
  const dir = nodePath.join(app.getPath('userData'), 'pi-agent')
  nodeFs.mkdirSync(dir, { recursive: true })
  return dir
}

function newId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/** providerId 必须是 pi 可接受的标识：只用字母数字与连字符。 */
function providerIdFor(modelId) {
  const hashed = [...String(modelId)].reduce((acc, char) => Math.imul(acc ^ char.charCodeAt(0), 0x01000193) >>> 0, 0x811c9dc5)
  return `topomind-${hashed.toString(36)}`
}

let sdkPromise = null
/** 延迟加载：开关关闭时连模块都不解析，避免启动期任何打包 / 版本风险。 */
function loadSdk() {
  if (!sdkPromise) sdkPromise = import('@earendil-works/pi-coding-agent')
  return sdkPromise
}

/** 主进程装配后的依赖；initPiHost 之前所有入口都返回 disabled。 */
let host = null
/** taskId → Run；同一时刻只允许一个活跃 run（与现有 activeRun 单例语义一致）。 */
const runs = new Map()
/** 已做过「启动中断标记」的工作目录；每个工作区库在首次触达时只需一次。 */
const interruptedMarked = new Set()
/**
 * Phase 1：主进程待审批的变更建议（requestId → 记录）。
 * run 可能在用户点确认前就 dispose，所以记录不能挂在 run 上；审批提交后清理。
 */
const pendingPatches = new Map()

/**
 * Phase 2：读取 SQLite 里用户显式记住的工具授权键（tool:<capabilityId>）。
 * 判定时现读，保证同一会话里刚记住的授权对下一次写工具立即生效；
 * 存储不可用时降级为空数组（按「没有授权记忆」处理，绝不放宽权限）。
 * @returns {string[]}
 */
function readGrantedKeys() {
  try {
    const grants = host?.runStore?.listPolicyGrants?.()
    if (!Array.isArray(grants)) return []
    return grants
      .map((grant) => (grant && typeof grant.key === 'string' ? grant.key : ''))
      .filter((key) => key.length > 0)
  } catch {
    return []
  }
}

export function initPiHost(deps) {
  host = {
    ...deps,
    // Phase 0：应用运行事件真源（过程时间线 / 工具 / 审批 / 运行状态）落 SQLite，
    // 与 pi JSONL（消息正文真源）按 sessionId 拼出可 hydrate 的 SessionViewModel。
    runStore: createAiRunStore({ getWorkDir: deps.getWorkDir }),
    sessionStore: createPiSessionStore({
      getWorkDir: deps.getWorkDir,
      loadSdk,
    }),
  }
  interruptedMarked.clear()
  pendingPatches.clear()
  markInterruptedOnce()
  return host
}

/**
 * 当前工作目录的库首次触达时，把上次进程遗留的 running 行标记为中断。
 * 只做一次：并发 run 期间重复调用会把别的活跃 run 误标为 failed。
 */
function markInterruptedOnce() {
  if (!host?.runStore) return
  /** @type {string} */
  let workDir
  try {
    workDir = String(host.getWorkDir?.() ?? '')
  } catch {
    workDir = ''
  }
  if (!workDir || interruptedMarked.has(workDir)) return
  const result = host.runStore.markInterruptedRuns()
  if (result?.ok) interruptedMarked.add(workDir)
}

export function getPiSessionStore() {
  return host?.sessionStore ?? null
}

/**
 * 取一个会话的可 hydrate 投影：正文来自 pi JSONL，时间线 / 审批 / 运行状态来自 SQLite 事件表。
 * 渲染层切换 / 恢复会话时只消费这一份派生视图，不再把整篇正文回写会话真源。
 */
export async function getPiSessionView(sessionId) {
  const id = shortText(String(sessionId ?? ''), 100)
  if (!id || !host?.sessionStore || !host?.runStore) return null
  markInterruptedOnce()
  let record = null
  try {
    record = await host.sessionStore.get(id)
  } catch {
    // 读取失败按空会话处理，投影仍可从事件表重建过程时间线。
  }
  const messages = Array.isArray(record?.messages) ? record.messages : []
  const liveRunIds = new Set()
  for (const run of runs.values()) {
    if (run.mode !== 'main' || run.disposed) continue
    if (run.sessionId && run.sessionId === id) {
      liveRunIds.add(run.taskId)
      // 落库前把尚未达阈值的思考 / 正文缓冲先刷进事件表，切回在途会话时投影才完整。
      flushRunBuffers(run)
    }
  }
  return host.runStore.sessionView(id, messages, { liveRunIds })
}

/** renderer 上报过程事件（工具入参 / 结果 / 计划 / 委托 / 引用 / 审批决策）。 */
export function appendPiRunEvents(payload) {
  if (!host?.runStore) return { ok: false, appended: 0 }
  const data = payload && typeof payload === 'object' ? payload : {}
  const taskId = shortText(String(data.taskId ?? ''), 100)
  if (!taskId) return { ok: false, appended: 0 }
  return host.runStore.appendClientEvents({
    taskId,
    sessionId: shortText(String(data.sessionId ?? ''), 100) || undefined,
    events: Array.isArray(data.events) ? data.events : [],
  })
}

/** Phase 2：读取已记住的工具授权（AI 设置页展示 + 撤销）。 */
export function listPiPolicyGrants() {
  if (!host?.runStore) return { ok: false, grants: [] }
  try {
    return { ok: true, grants: host.runStore.listPolicyGrants() }
  } catch {
    return { ok: false, grants: [] }
  }
}

/** Phase 2：撤销一条工具授权（只删授权记忆，不改权限档位与审批历史）。 */
export function revokePiPolicyGrant(payload) {
  const data = payload && typeof payload === 'object' ? payload : {}
  const key = shortText(data.key, 120)
  if (!host?.runStore || !key) return { ok: false, removed: false, grants: [] }
  try {
    const result = host.runStore.revokePolicyGrant(key)
    return {
      ok: Boolean(result && result.ok),
      removed: Boolean(result && result.removed),
      grants: host.runStore.listPolicyGrants(),
    }
  } catch {
    return { ok: false, removed: false, grants: [] }
  }
}

/**
 * 删除会话：先中止该会话名下仍在后台运行的 run（Phase 0 允许多会话并行，
 * 用户可能切走后删除一个仍在跑的会话），再清掉它的事件 / 运行 / 审批行。
 * 否则 pi 会继续往已删除的 JSONL 追加（重建残文件），事件表也会重建占位 run。
 */
export async function deletePiRunSession(sessionId) {
  const id = shortText(String(sessionId ?? ''), 100)
  for (const run of [...runs.values()]) {
    if (!id || !run.sessionId || run.sessionId !== id) continue
    try { await abortPiRun(run.taskId) } catch { /* 已结束 */ }
  }
  // 会话删除时同步丢弃其待审批记录，避免残留 patch 之后被误提交。
  for (const [requestId, pending] of pendingPatches) {
    if (pending.sessionId === id) pendingPatches.delete(requestId)
  }
  if (!host?.runStore) return { ok: false }
  return host.runStore.deleteSession(id)
}

export function getPiAgentStatus() {
  return {
    enabled: true,
    engine: 'pi',
    initialized: Boolean(host),
  }
}

function emit(run, event) {
  // 子委托是一次性 inMemory 会话：不发 pi:agent:event，避免 settled/error
  // 被 renderer 的 piEventAdapter 当成主会话收尾，误把主气泡 finish 掉。
  if (!host || run.disposed || run.mode === 'delegate') return
  run.seq += 1
  try {
    host.send('pi:agent:event', { taskId: run.taskId, sessionId: run.sessionId || undefined, seq: run.seq, ...event })
  } catch {
    // 窗口销毁时不阻断主进程 loop；迟到的事件由 renderer 的 taskId 校验丢弃。
  }
}

/** 把宿主侧过程事件写进 SQLite（子委托 / 无会话 id / 已结束 run / 存储不可用时静默跳过）。 */
function appendRunEvent(run, type, payload, turnIndex) {
  // 中止 / 释放后的迟到事件（如工具刚返回）一律不落库，避免终态之后还追加
  // tool_result / notice 把中断记录写脏；收尾前的 flush 仍走这里（disposed 尚为 false）。
  if (!host?.runStore || run.disposed || run.mode === 'delegate' || !run.sessionId) return
  host.runStore.appendEvents({
    taskId: run.taskId,
    sessionId: run.sessionId,
    events: [{
      type,
      payload,
      at: Date.now(),
      ...(Number.isFinite(turnIndex) ? { turnIndex } : {}),
    }],
  })
}

const CONTEXT_MANIFEST_LAYER_IDS = new Set([
  'agent_prompt', 'workspace_instructions', 'skills_index', 'memory',
  'session_summary', 'turn_resources', 'retrieval', 'tool_schemas',
])

/**
 * Phase 3：收敛渲染层上报的上下文装配清单（只保留已知层、数值有限、字符串限长），
 * 结构不合法时返回 null 不落库。manifest 不含正文，只记来源 / token / 是否注入（C10）。
 * @param {unknown} raw
 * @returns {Record<string, unknown> | null}
 */
function normalizeContextManifest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const input = /** @type {Record<string, unknown>} */ (raw)
  const turnId = shortText(String(input.turnId ?? ''), 100)
  if (!turnId) return null
  const rawLayers = Array.isArray(input.layers) ? input.layers : []
  /** @type {Array<Record<string, unknown>>} */
  const layers = []
  for (const rawLayer of rawLayers.slice(0, 12)) {
    if (!rawLayer || typeof rawLayer !== 'object' || Array.isArray(rawLayer)) continue
    const layer = /** @type {Record<string, unknown>} */ (rawLayer)
    const id = shortText(String(layer.id ?? ''), 40)
    if (!CONTEXT_MANIFEST_LAYER_IDS.has(id)) continue
    const tokensRaw = Number(layer.tokens)
    const dropped = shortText(String(layer.droppedReason ?? ''), 60)
    layers.push({
      id,
      source: shortText(String(layer.source ?? ''), 120),
      tokens: Number.isFinite(tokensRaw) && tokensRaw >= 0 ? Math.round(tokensRaw) : 0,
      included: layer.included === true,
      ...(dropped ? { droppedReason: dropped } : {}),
    })
  }
  const budgetRaw = Number(input.budget)
  const totalRaw = Number(input.totalTokens)
  const createdAtRaw = Number(input.createdAt)
  return {
    turnId,
    layers,
    totalTokens: Number.isFinite(totalRaw) && totalRaw >= 0 ? Math.round(totalRaw) : 0,
    budget: Number.isFinite(budgetRaw) && budgetRaw >= 0 ? Math.round(budgetRaw) : 0,
    ...(Number.isFinite(createdAtRaw) && createdAtRaw > 0 ? { createdAt: Math.round(createdAtRaw) } : {}),
  }
}

/** 把攒着的思考增量落成一条事件；思考正文不进回答正文，但必须进时间线真源。 */
function flushRunThinking(run) {
  if (!run.thinkingBuffer) return
  const text = run.thinkingBuffer
  run.thinkingBuffer = ''
  appendRunEvent(run, 'thinking', { text }, run.currentTurnIndex)
}

/** 把攒着的正文增量落成一条事件；先刷思考再刷正文，保证时间线顺序。 */
function flushRunText(run) {
  if (!run.textBuffer) return
  flushRunThinking(run)
  const text = run.textBuffer
  run.textBuffer = ''
  appendRunEvent(run, 'text', { text }, run.currentTurnIndex)
}

function flushRunBuffers(run) {
  flushRunThinking(run)
  flushRunText(run)
}

/** 记录 run 终态（每个 run 只记一次）；落终态前把未刷盘的增量先写掉。 */
function finishRunRecord(run, status, payload, extra = {}) {
  if (!host?.runStore || run.mode === 'delegate' || !run.sessionId || run.finishRecorded) return
  run.finishRecorded = true
  flushRunBuffers(run)
  host.runStore.recordRunFinish({
    taskId: run.taskId,
    sessionId: run.sessionId,
    status,
    payload,
    errorCode: extra.errorCode,
    errorMessage: extra.errorMessage,
    // Phase 4（§5.8）：失败分类随终态落库（settled 为空，由 run store 按错误码兜底推导）。
    failureClass: extra.failureClass,
    usage: extra.usage,
  })
}

/**
 * 一次 run 只允许推一条 error：pi 请求失败后 loop 仍会正常返回，若收尾再推 settled
 * 会把 renderer 刚设好的 error 状态清掉，用户又回到「什么都没发生」。
 */
function emitError(run, code, message) {
  if (run.disposed || run.failureEmitted) return
  run.failureEmitted = true
  // Phase 4（§5.8）：主进程侧统一按 failureClass 单一真源归类，渲染层与恢复投影共用。
  const failureClass = classifyFailure(code)
  emit(run, { type: 'error', code, message, failureClass })
  finishRunRecord(run, 'failed', undefined, { errorCode: code, errorMessage: message, failureClass })
}

/**
 * 结构化诊断日志：只记元数据（轮次 / stopReason / 输出 token 数 / 正文字符数 / 错误码），
 * 绝不写会话正文、systemPrompt、工具参数或密钥。用户排查「发了没反应 / 回答半截」
 * 时，这些字段配合 pi JSONL 会话树里的 usage / stopReason 就能还原整轮链路。
 * 事件 id 复用目录里已有的 ai.chat / ai.chat_failed，不新增日志种类。
 */
function writeRunLog(run, phase, code = '') {
  if (run.mode === 'delegate' || !host?.log) return
  const params = {
    taskId: run.taskId,
    phase,
    rounds: run.turnCount,
    stopReason: run.lastStopReason,
    outputTokens: run.lastOutputTokens,
    textChars: run.accumulatedText.length,
    ...(code ? { code } : {}),
  }
  try {
    if (code) host.log.warn?.('app', 'AI 会话异常收尾', params, undefined, 'ai.chat_failed')
    else host.log.info?.('app', 'AI 会话', params, 'ai.chat')
  } catch {
    // 日志服务不可用不能阻断会话 loop。
  }
}

/**
 * Phase 1：主进程执行工具（默认路径）。
 * 写入事件表的字段与渲染层原 piToolEndpoint 完全一致（tool_call / tool_result /
 * references / plan_update），并经 pi:agent:event 实时镜像（callId/toolId/args…），
 * 让渲染层时间线不必依赖反向请求也能立即出现条目。
 */
async function executeMainTool(run, name, params, toolCallId) {
  const callId = shortText(toolCallId, 120) || newId('tc')
  const safeParams = params && typeof params === 'object' ? params : {}
  const args = JSON.stringify(safeParams)
  appendRunEvent(run, 'tool_call', { callId, toolId: name, args }, run.currentTurnIndex)
  emit(run, { type: 'tool_call', callId, toolId: name, args })
  let result
  try {
    result = await host.workspacePort.executeTool({
      runtime: run.toolRuntimeCtx.runtime,
      allowedIds: run.allowedToolIds,
      callId,
      name,
      params: safeParams,
    })
  } catch (error) {
    result = {
      callId,
      toolId: name,
      outcomeKind: 'error',
      content: shortText(errorMessage(error), MAX_EVENT_TEXT) || '工具执行失败',
      isError: true,
      ops: [],
      references: [],
      plan: undefined,
      durationMs: 0,
    }
  }
  // 中止语义对齐：工具 await 期间 run 可能已被 abort / dispose（abortPiRun 会先推
  // settled 再 disposeRun）。此时绝不能把迟到的 ops 塞进写闸门，也不能补写
  // tool_result / references / plan_update —— 直接按「任务已结束」回给 pi 收尾。
  if (run.disposed) return { isError: true, content: '任务已结束', ops: [] }
  // Phase 2：写闸门策略分流 —— deny（plan / never / 未知能力）丢弃 ops 并回结构化拒绝，
  // 模型可改写为回答或可审查提案；ask / auto 的 ops 照常进入写闸门，聚合决策随
  // pushPatchRequest 下发渲染层（auto 由渲染层在草稿闸门通过后自动提交）。
  const capabilityId = typeof result.toolId === 'string' && result.toolId ? result.toolId : name
  const policyDecision = decideCapabilityPolicy(capabilityId, { mode: run.permissionMode, grantedKeys: readGrantedKeys() })
  let ops = Array.isArray(result.ops) ? result.ops.slice(0, MAX_OPS) : []
  let isError = Boolean(result.isError)
  let outcome = result.outcomeKind || (result.isError ? 'error' : 'result')
  let content = shortText(result.content, MAX_EVENT_TEXT * 8) || ''
  if (ops.length > 0 && policyDecision.action === 'deny') {
    ops = []
    isError = true
    outcome = 'error'
    content = JSON.stringify({
      error: {
        code: 'policy_denied',
        capabilityId,
        mode: policyDecision.mode,
        reason: policyDecision.reason,
      },
      hint: policyDecision.mode === 'plan'
        ? '当前为计划模式（plan）：本次不执行写入。请把改动建议直接写在回答正文里，供用户查看。'
        : '该能力不可执行。请改写为可审查的提案，或直接用文字向用户说明。',
    })
  }
  if (ops.length > 0) {
    run.writeGateHit = true
    run.pendingOps.push(...ops)
    run.pendingPolicyIds.push(capabilityId)
  }
  // 工具结果累计字符是第二道闸：与轮次上限一样只触发收尾请求，不硬截断。
  run.contextChars += content.length
  appendRunEvent(run, 'tool_result', {
    callId,
    outcome,
    result: content,
    ops,
    durationMs: Number(result.durationMs) || 0,
  }, run.currentTurnIndex)
  emit(run, {
    type: 'tool_result',
    callId,
    outcome,
    result: content,
    ops,
    durationMs: Number(result.durationMs) || 0,
  })
  if (Array.isArray(result.references) && result.references.length > 0) {
    appendRunEvent(run, 'references', { references: result.references })
    emit(run, { type: 'references', references: result.references })
  }
  if (Array.isArray(result.plan) && result.plan.length > 0) {
    appendRunEvent(run, 'plan_update', { steps: result.plan, stepCount: result.plan.length }, run.currentTurnIndex)
    emit(run, { type: 'plan_update', plan: result.plan })
  }
  return { isError, content, ops }
}

function emitTool(run, name, params, toolCallId) {
  if (!host || run.disposed) return Promise.resolve({ isError: true, content: 'AI 宿主未就绪', ops: [] })
  run.toolNames.add(name)
  // Phase 1：主进程可直接执行的工具不再跨进程往返渲染层；
  // 委托元工具（S3 编排仍由渲染层负责）与显式 renderer 开关继续走旧通道。
  if (run.toolRuntimeCtx && !DELEGATE_TOOL_NAMES.has(name)) {
    return executeMainTool(run, name, params, toolCallId)
  }
  return new Promise((resolve) => {
    const requestId = newId('treq')
    const timer = setTimeout(() => {
      run.pendingTools.delete(requestId)
      resolve({ isError: true, content: '工具执行超时（30s），已跳过本次调用', ops: [] })
    }, TOOL_REQUEST_TIMEOUT_MS)
    run.pendingTools.set(requestId, { resolve, timer })
    try {
      host.send('pi:tool:request', {
        requestId,
        taskId: run.taskId,
        sessionId: run.sessionId || undefined,
        name,
        params,
      })
    } catch {
      clearTimeout(timer)
      run.pendingTools.delete(requestId)
      resolve({ isError: true, content: 'AI 面板不可用，工具无法执行', ops: [] })
    }
  })
}

/** renderer 侧 piToolEndpoint 执行完工具后回传结果。 */
export function resolveToolResponse(payload) {
  const data = payload && typeof payload === 'object' ? payload : {}
  const requestId = shortText(data.requestId, 120)
  for (const run of runs.values()) {
    const pending = run.pendingTools.get(requestId)
    if (!pending) continue
    clearTimeout(pending.timer)
    run.pendingTools.delete(requestId)
    const ops = Array.isArray(data.ops) ? data.ops.slice(0, MAX_OPS) : []
    if (ops.length > 0) {
      run.writeGateHit = true
      run.pendingOps.push(...ops)
    }
    const content = shortText(data.content, MAX_EVENT_TEXT * 8) || ''
    // 工具结果累计字符是第二道闸：与轮次上限一样只触发收尾请求，不硬截断。
    run.contextChars += content.length
    pending.resolve({
      isError: Boolean(data.isError),
      content,
      ops,
    })
    return { ok: true }
  }
  return { ok: false, reason: 'request_not_found' }
}

/**
 * Phase 1：真正的审批结论提交入口（新通道 pi:patch:commit）。
 * 用主进程 propose 时冻结的 patch / plan 与当前 SQLite 快照再次校验 digest，
 * 通过后由 commitAgentPatch 直接落库（图 + 文档）；成功后把最新文档内容带回渲染层广播。
 */
export async function commitPiPatch(payload) {
  const data = payload && typeof payload === 'object' ? payload : {}
  const requestId = shortText(data.requestId, 120)
  let pending = pendingPatches.get(requestId)
  if (!pending) pending = restorePendingPatch(requestId)
  if (!pending) {
    return { ok: false, requestId, applied: false, code: 'request_not_found', message: '变更建议已过期或不存在，请重新生成' }
  }
  const approved = data.approved !== false
  const selectedOpIds = Array.isArray(data.selectedOpIds) ? data.selectedOpIds.map((id) => String(id)) : []
  if (!approved) {
    pendingPatches.delete(requestId)
    resolveStoredProposal(requestId, 'discarded')
    appendPendingEvent(pending, 'approval_resolved', { decision: 'discarded', selectedOpIds: [], requestId })
    return { ok: true, requestId, applied: false, code: 'discarded' }
  }
  if (!host?.workspacePort?.commitPatch) {
    pendingPatches.delete(requestId)
    resolveStoredProposal(requestId, 'discarded')
    return { ok: false, requestId, applied: false, code: 'workspace_unavailable', message: '工作区端口未就绪' }
  }
  let result
  try {
    result = await host.workspacePort.commitPatch(pending.runCtx, {
      patch: pending.patch,
      plan: pending.plan,
      selectedOpIds,
    })
  } catch (error) {
    result = {
      ok: false,
      appliedOpIds: [],
      skippedOpIds: [],
      issues: [{ code: 'commit_failed', message: errorMessage(error) }],
      undoSteps: 0,
      warnings: [],
    }
  }
  pendingPatches.delete(requestId)
  if (!result.ok) {
    const message = (Array.isArray(result.issues) ? result.issues.map((issue) => issue.message).join('；') : '') || '提交失败'
    resolveStoredProposal(requestId, 'failed')
    appendPendingEvent(pending, 'notice', { text: `变更未应用：${message}。未写入任何数据。` })
    appendPendingEvent(pending, 'approval_resolved', { decision: 'failed', selectedOpIds, requestId })
    return {
      ok: false,
      requestId,
      applied: false,
      code: 'commit_failed',
      message,
      appliedOpIds: result.appliedOpIds,
      skippedOpIds: result.skippedOpIds,
      issues: result.issues,
      undoSteps: result.undoSteps,
      warnings: result.warnings,
    }
  }
  resolveStoredProposal(requestId, 'approved')
  appendPendingEvent(pending, 'approval_resolved', {
    decision: 'approved', selectedOpIds, requestId,
    ...(pending.policyAction === 'auto' ? { auto: true } : {}),
  })
  const rememberedKeys = rememberPendingGrants(pending, data.rememberKeys)
  const appliedOpIds = Array.isArray(result.appliedOpIds) ? result.appliedOpIds : []
  const documents = await collectWrittenDocuments(pending, appliedOpIds)
  return {
    ok: true,
    requestId,
    applied: appliedOpIds.length > 0,
    appliedOpIds,
    skippedOpIds: result.skippedOpIds,
    issues: result.issues,
    undoSteps: result.undoSteps,
    warnings: result.warnings,
    documents,
    ...(rememberedKeys.length > 0 ? { rememberedKeys } : {}),
  }
}

/**
 * 把用户显式勾选「记住授权」的审批键写入 SQLite 审批记忆。
 * 安全约束：只接受本次提案（pending.approvalKeys）声明过的可授予键 —— 渲染层无法借此
 * 授予 never / 只读 / 未知能力或别的工具的授权。失败静默（授权记忆是锦上添花，不影响提交结果）。
 * @param {any} pending
 * @param {unknown} rawKeys
 * @returns {string[]}
 */
function rememberPendingGrants(pending, rawKeys) {
  const requested = Array.isArray(rawKeys) ? rawKeys.map((key) => String(key)) : []
  const allowed = Array.isArray(pending?.approvalKeys) ? pending.approvalKeys : []
  const valid = [...new Set(requested.filter((key) => allowed.includes(key) && isGrantableApprovalKey(key)))]
  if (valid.length === 0) return []
  try {
    const result = host?.runStore?.grantPolicyKeys?.(valid, { sessionId: pending.sessionId, runId: pending.taskId })
    if (!result || !result.ok) return []
  } catch {
    return []
  }
  appendPendingEvent(pending, 'notice', { text: `已记住 ${valid.length} 项工具授权，可在 AI 设置中撤销。` })
  return valid
}

/** 审批 / 通知事件直接写 runStore：run 可能已 dispose，record 里存了 taskId / sessionId。 */
function appendPendingEvent(pending, type, payload) {
  if (!host?.runStore || !pending?.sessionId || !pending?.taskId) return
  try {
    host.runStore.appendEvents({
      taskId: pending.taskId,
      sessionId: pending.sessionId,
      events: [{
        type,
        payload,
        at: Date.now(),
        ...(Number.isFinite(pending.turnIndex) ? { turnIndex: pending.turnIndex } : {}),
      }],
    })
  } catch {
    // 事件表不可用不影响审批结果本身。
  }
}

/**
 * Phase 2（②）：内存未命中时从 SQLite 恢复上次进程遗留的待审提案。
 * 恢复出的提案一律按人工确认处理（policyAction 固定 'ask'，绝不继承原 auto 档位）：
 * 即使原提案按策略可自动应用，重启后也必须由用户在预览里显式确认才会提交。
 * runCtx 用持久化的 roomPath 重建（commitPatch 只消费 roomPath，snapshot 仍现读校验）。
 * @param {string} requestId
 */
function restorePendingPatch(requestId) {
  try {
    const stored = host?.runStore?.getPatchProposal?.(requestId)
    if (!stored || stored.status !== 'pending') return null
    if (!stored.patch || typeof stored.patch !== 'object' || !stored.plan || typeof stored.plan !== 'object') return null
    const roomPath = typeof stored.roomPath === 'string' ? stored.roomPath : ''
    let runCtx = null
    if (roomPath && host?.workspacePort?.createRuntime) {
      runCtx = host.workspacePort.createRuntime({ roomPath })
    }
    const pending = {
      requestId: stored.requestId,
      taskId: stored.runId,
      sessionId: stored.sessionId,
      turnIndex: stored.turnIndex,
      runCtx,
      patch: stored.patch,
      plan: stored.plan,
      policyAction: 'ask',
      policyMode: stored.policyMode || 'ask',
      approvalKeys: Array.isArray(stored.approvalKeys) ? stored.approvalKeys : [],
      createdAt: Number(stored.createdAt) || Date.now(),
      restored: true,
    }
    pendingPatches.set(requestId, pending)
    return pending
  } catch {
    return null
  }
}

/** Phase 2（②）：把 SQLite 提案行同步落到终态（存储不可用时静默跳过，不影响提交结果）。 */
function resolveStoredProposal(requestId, status) {
  try {
    host?.runStore?.resolvePatchProposal?.(requestId, status)
  } catch {
    // 提案行解析失败不影响提交结果本身。
  }
}

/** 已提交的文档写入：回读最新内容供渲染层广播外部写入（刷新右栏编辑器 / 画布预览）。 */
async function collectWrittenDocuments(pending, appliedOpIds) {
  if (!Array.isArray(appliedOpIds) || appliedOpIds.length === 0) return []
  const applied = new Set(appliedOpIds)
  const ids = []
  const ops = Array.isArray(pending?.patch?.ops) ? pending.patch.ops : []
  ops.forEach((op, index) => {
    const opId = `${index}:${op?.op}`
    if (!applied.has(opId)) return
    if (op && typeof op === 'object' && typeof op.documentId === 'string' && op.documentId) ids.push(op.documentId)
  })
  const unique = [...new Set(ids)]
  if (unique.length === 0) return []
  try {
    const described = await host.workspacePort.describeDocuments(unique)
    return unique
      .map((documentId) => described?.[documentId])
      .filter(Boolean)
      .map((doc) => ({ documentId: doc.documentId, cardPath: doc.cardPath, content: doc.content }))
  } catch {
    return []
  }
}

/** 旧通道 pi:patch:decision：渲染层展示完 PatchPreview 后的回执（不执行提交）。 */
export function resolvePatchDecision(payload) {
  const data = payload && typeof payload === 'object' ? payload : {}
  return { ok: true, requestId: shortText(data.requestId, 120) }
}

/**
 * 用 ai-key-store 的解析结果注册一个 OpenAI-compatible provider。
 * Key 只经 setRuntimeApiKey 进内存；baseURL / model 来自用户配置，不进日志。
 *
 * @param {object} [run] 传入时把窗口来源记在 run 上，供用量条展示「这个数字哪来的」。
 */
async function resolveModel(modelRuntime, modelId, agentSnapshot, run) {
  if (!host?.keyStore?.resolveModel) throw new Error('AI 配置未就绪')
  const resolved = host.keyStore.resolveModel(modelId)
  const config = resolved?.config ?? {}
  const apiKey = resolved?.apiKey
  if (!apiKey) throw new Error('尚未配置 API Key')
  const modelName = shortText(config.model, 120) || 'gpt-4o-mini'
  const providerId = providerIdFor(modelId || modelName)
  // 旧 ai-request-builder 的能力位协商已迁到 pi-request-builder：采样参数与
  // 各家 thinking 协议经 samplingParams 合并进 pi-ai 的请求体（同名 key 优先），
  // 深度思考 / top_k 不会因删除自研网关而静默失效。
  const overrides = buildPiModelOverrides(config, agentSnapshot)
  const window = await resolveWindowForConfig(config, apiKey, WINDOW_PROBE_INLINE_TIMEOUT_MS)
  if (run) run.contextWindowSource = window.source
  // 输出预算与窗口一起记在 run 上：收尾时用它判定「是被 max_tokens 截断」还是
  // 「输入把窗口挤没了」，面板才能给出对症的提示（调大输出 / 先压缩上下文）。
  if (run) {
    run.outputBudget = Number(overrides.maxTokens) || 0
    run.baseOutputBudget = Number(overrides.meta?.baseMaxTokens) || run.outputBudget
    run.reasoningBudgetBoost = Boolean(overrides.meta?.reasoningBudgetBoost)
  }
  const model = {
    id: modelName,
    name: modelName,
    api: 'openai-completions',
    // 声明图片输入：pi 在 model.input 不含 image 时会**静默丢掉**图片（openai-completions 路径），
    // 用户以为图发出去了、模型其实没看到。这里如实声明，模型不支持时由网关报错而不是悄悄吞掉。
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: Boolean(agentSnapshot?.reasoning?.mode && agentSnapshot.reasoning.mode !== 'off'),
    // 绝不能把 contextBudget（历史裁剪预算）当 contextWindow：见 PI_MIN_CONTEXT_WINDOW 注释。
    // 真实窗口来自 用户手填 > 网关自报 > 内置表 > 兜底，来源记在 run.contextWindowSource。
    contextWindow: window.value,
    temperature: overrides.temperature,
    maxTokens: overrides.maxTokens,
    samplingParams: overrides.samplingParams,
    ...(Object.keys(overrides.compat).length > 0 ? { compat: overrides.compat } : {}),
    baseUrl: shortText(config.baseURL, 300),
  }
  modelRuntime.registerProvider(providerId, {
    name: `TopoMind ${modelName}`,
    baseUrl: model.baseUrl,
    api: 'openai-completions',
    authHeader: true,
    models: [model],
  })
  await modelRuntime.setRuntimeApiKey(providerId, apiKey)
  const resolvedModel = modelRuntime.getModel(providerId, modelName)
  if (!resolvedModel) throw new Error('pi 未解析出模型，请检查 AI 设置里的服务地址与模型名')
  return resolvedModel
}

/**
 * 设置页「自动探测」：只读探测 + 返回解析结果，**不写任何配置**。
 * 用户看到结果后自行决定是否保存；这样探测永远不会悄悄改掉他的手填值。
 */
export async function probePiContextWindow(modelId) {
  if (!host?.keyStore?.resolveModel) return { ok: false, message: 'AI 配置尚未加载' }
  const resolved = host.keyStore.resolveModel(shortText(modelId, 80))
  const config = resolved?.config ?? {}
  const apiKey = resolved?.apiKey
  if (!apiKey) return { ok: false, message: '尚未配置 API Key' }
  if (!shortText(config.baseURL, 300)) return { ok: false, message: '尚未配置服务地址' }
  // 手动探测必须拿最新结果：清掉缓存再探。
  const { window, tried } = await probeGatewayContextWindow(config, apiKey, WINDOW_PROBE_TIMEOUT_MS)
  const final = resolveContextWindow({ configured: config.contextWindow, probed: window, modelName: config.model })
  return {
    ok: true,
    probed: window,
    contextWindow: final.value,
    source: final.source,
    tried,
    message: window
      ? `网关返回上下文窗口 ${window} tokens`
      : '网关未返回上下文窗口，将使用内置表 / 默认值',
  }
}

/** 只注册 renderer 白名单里、且 function name 与 allowedToolIds 对应的工具。 */
/**
 * 「重工具」名单：声明体积最大、但只在特定请求下才用得到的生成类工具。
 *
 * 实测（20 个工具合计约 3.7k token）：sketch_generate ≈ 704、card_html ≈ 423、
 * cardspec_generate ≈ 286 —— 这三个就占了近四成，却不是每轮都要用。
 * 开启延迟暴露后它们不再随每轮请求声明，模型需要时先用 pi 官方的 tool_search 加载。
 */
const DEFERRED_TOOL_NAMES = new Set(['sketch_generate', 'card_html', 'cardspec_generate'])

function buildCustomTools(sdk, run, payload) {
  const definitions = Array.isArray(payload.toolDefinitions) ? payload.toolDefinitions : []
  const allowed = new Set(
    (Array.isArray(payload.allowedToolIds) ? payload.allowedToolIds : [])
      .map((id) => String(id).replace(/\./g, '_')),
  )
  const deferHeavy = payload?.deferHeavyTools === true
  const tools = []
  const names = []
  for (const entry of definitions) {
    const fn = entry?.function
    const name = shortText(fn?.name, 80)
    if (!name || !allowed.has(name) || names.includes(name)) continue
    const parameters = fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} }
    tools.push(sdk.defineTool({
      name,
      label: name,
      description: shortText(fn.description, 2000) || name,
      parameters,
      // 延迟暴露：仍然注册、仍然可被 tool_search 找到并加载，只是不随每轮请求声明。
      ...(deferHeavy && DEFERRED_TOOL_NAMES.has(name) ? { exposure: 'deferred' } : {}),
      execute: async (toolCallId, params) => {
        const result = await emitTool(run, name, params && typeof params === 'object' ? params : {}, toolCallId)
        return {
          content: [{ type: 'text', text: result.content || (result.isError ? '工具执行失败' : '') }],
          details: { toolCallId, isError: result.isError, ops: result.ops },
        }
      },
    }))
    names.push(name)
  }
  return { tools, names }
}

function buildResourceLoader(sdk, settings, run, payload, deferHeavyTools) {
  const assetDirs = resolveAssetDirs(host.getWorkDir(), run.agentDir)
  return new sdk.DefaultResourceLoader({
    cwd: host.getWorkDir(),
    agentDir: run.agentDir,
    settingsManager: settings,
    noExtensions: true,
    // 官方自动发现保持全关；只用 additionalSkillPaths 传入两个受控技能目录
    // （工作区级在前 → 官方 loadSkills 的同名先发现者胜即「工作区覆盖用户级」），
    // 同时让 pi 官方 `/skill:<name>` 显式调用能解析到同一份技能正文。
    noSkills: true,
    additionalSkillPaths: [assetDirs.workspaceSkillsDir, assetDirs.userSkillsDir],
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPromptOverride: () => shortText(payload.agentSnapshot?.systemPrompt, 24000) || 'You are TopoMind AI assistant.',
    extensionFactories: [(pi) => {
      // 信封只在外发请求里注入一次；prompt() 写进 JSONL 的仍是用户原文。
      pi.on('context', (event) => {
        if (!run.envelope || !Array.isArray(event.messages)) return undefined
        const outbound = run.envelope
        run.envelope = ''
        const messages = [...event.messages]
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (messages[i]?.role !== 'user') continue
          messages[i] = { ...messages[i], content: outbound }
          break
        }
        return { messages }
      })
      // 延迟暴露需要 pi 官方的 tool_search 扩展：模型靠它按需加载重工具。
      if (deferHeavyTools && typeof sdk.createToolSearchExtension === 'function') {
        sdk.createToolSearchExtension()(pi)
      }
    }],
  })
}

function installWriteGate(session, run) {
  // pi 1.7.0 实测：tool_call.terminate 只在 block:true 时生效、tool_result 不透传
  // terminate、turn_end 的 continue:false 不能覆盖 previousDecision。唯一干净的
  // 正规终止口是 Agent.finishTurn 返回 {action:'end'}（agent-core 的 AgentTurnDecision）。
  const previous = session.agent.finishTurn
  session.agent.finishTurn = async (turn, signal) => {
    // 写工具出现即停：同批读工具照常执行，ops 汇总后由 pushPatchRequest 推预览。
    if (run.writeGateHit) return { action: 'end' }
    // 收尾轮已作答：不再接受任何幻觉 toolCalls 把循环重新拉起来。
    if (run.finalizing) return { action: 'end' }
    run.turnCount += 1
    const reachedRoundLimit = run.turnCount >= run.maxToolRounds
    const reachedContextBudget = run.contextChars >= MAX_TOOL_CONTEXT_CHARS
    if (reachedRoundLimit || reachedContextBudget) {
      // 绝不硬截断：回灌最后一轮工具结果后，再发一次收尾请求，让模型基于已有
      // 信息给出最终答复（旧 loop 的同一产品语义）。pi 1.7.0 的工具声明锁在
      // transcript 的 system message，收尾请求仍带 tools；真正「不再执行工具」
      // 由下面的 beforeToolCall 在 finalizing 轮 block + terminate 保证。
      run.finalizing = true
      const reason = reachedContextBudget
        ? `工具结果累计已达上下文预算（约 ${Math.round(MAX_TOOL_CONTEXT_CHARS / 1000)}k 字符）`
        : `已达到工具调用轮次上限（${run.maxToolRounds} 轮）`
      const noticeText = `${reason}。已让 AI 基于现有结果作答；如需继续，直接追问即可，也可在「AI 设置 → AI 助手」里调高轮次上限。\n\n`
      emit(run, { type: 'notice', text: noticeText })
      appendRunEvent(run, 'notice', { text: noticeText }, run.currentTurnIndex)
      return { action: 'continue' }
    }
    return previous ? previous(turn, signal) : undefined
  }
  // pi 1.7.0 把工具声明写进 transcript 的 system message，prepareRequest 的
  // context.tools / Agent.tools setter 都改不动已生成的声明（实测收尾请求仍带 tools）。
  // 因此收尾轮改用 beforeToolCall 正规拦截：任何幻觉工具都被 block + terminate，
  // 既保证「最后一轮结果已回灌且模型作答」，也保证不会再把工具循环拉起来。
  const previousBefore = session.agent.beforeToolCall
  session.agent.beforeToolCall = async (context, signal) => {
    if (run.finalizing) {
      return { block: true, terminate: true, reason: '已达工具轮次 / 上下文预算上限，本次为收尾作答，不再执行工具' }
    }
    return previousBefore ? previousBefore(context, signal) : undefined
  }
}

function forwardEvent(run, event) {
  const type = event?.type
  // 看门狗以「pi 侧仍有活动」为准，任何事件都刷新静默计时。
  run.lastActivity = Date.now()
  // pi 官方的队列事件：插话 / 排队消息被消费时也会推（列表变短），
  // 渲染层靠它实时维护「待发队列」气泡，不需要自己猜何时送达。
  if (type === 'queue_update') {
    emit(run, {
      type: 'queue_update',
      steering: (Array.isArray(event.steering) ? event.steering : []).map((item) => shortText(String(item), 2000)),
      followUp: (Array.isArray(event.followUp) ? event.followUp : []).map((item) => shortText(String(item), 2000)),
    })
    return
  }
  if (type === 'message_update') {
    const streamEvent = event.assistantMessageEvent
    if (streamEvent?.type === 'text_delta' && typeof streamEvent.delta === 'string' && streamEvent.delta) {
      // 子委托不推流式事件，但仍需把正文攒下来作为 tool result 回灌主会话。
      run.accumulatedText += streamEvent.delta
      // 正文增量先进内存缓冲：攒到阈值或消息边界再落一条 text 事件，避免每个 token 一行库。
      run.textBuffer += streamEvent.delta
      if (run.textBuffer.length >= 600) flushRunText(run)
      emit(run, { type: 'delta', delta: streamEvent.delta })
    } else if (streamEvent?.type === 'thinking_delta' && typeof streamEvent.delta === 'string' && streamEvent.delta) {
      // 深度思考正文不写入会话正文（气泡），但必须完整推给渲染层：面板要把
      // 「思考过程」与「最终回答」分开呈现，思考块要能展开复盘。
      run.thinkingBuffer += streamEvent.delta
      if (run.thinkingBuffer.length >= 600) flushRunThinking(run)
      emit(run, { type: 'thinking', delta: shortText(streamEvent.delta, 500) })
    } else if (streamEvent?.type === 'thinking_start') {
      // 定界事件：渲染层靠它把连续 delta 归到同一个思考块，跨轮次不串。
      flushRunBuffers(run)
      emit(run, { type: 'thinking_start' })
    } else if (streamEvent?.type === 'thinking_end') {
      flushRunThinking(run)
      emit(run, { type: 'thinking_end' })
    }
    return
  }
  if (type === 'message_start' && event.message?.role === 'assistant') {
    flushRunBuffers(run)
    emit(run, { type: 'assistant_start' })
    return
  }
  // pi 1.7.0 的 provider 失败**不会**让 session.prompt() reject：它把错误写成
  // assistant message 的 stopReason:'error' + errorMessage，并推 auto_retry_* 事件。
  // 不在这里留痕的话，executeRun 会当成正常收尾（空正文 + settled），表现为
  // 「发了消息完全没反应、也没有报错」。
  if (type === 'message_end' && event.message?.role === 'assistant') {
    const message = event.message
    run.lastStopReason = shortText(String(message.stopReason ?? ''), 40)
    const output = Number(message.usage?.output)
    if (Number.isFinite(output)) run.lastOutputTokens = output
    if (message.stopReason === 'error' && message.errorMessage) {
      run.lastError = shortText(String(message.errorMessage), 500)
    }
    flushRunBuffers(run)
    return
  }
  if (type === 'auto_retry_start') {
    run.lastError = shortText(String(event.errorMessage || '模型请求失败'), 500)
    const text = `模型请求失败，正在自动重试（${Number(event.attempt) || 1}/${Number(event.maxAttempts) || 1}）…`
    emit(run, { type: 'notice', text })
    appendRunEvent(run, 'notice', { text }, run.currentTurnIndex)
    return
  }
  if (type === 'auto_retry_end' && event.success === false) {
    if (event.finalError) run.lastError = shortText(String(event.finalError), 500)
    return
  }
  if (type === 'turn_start') {
    flushRunBuffers(run)
    const turnIndex = Number(event.turnIndex) || 0
    run.currentTurnIndex = turnIndex
    emit(run, { type: 'turn_start', turnIndex })
    return
  }
  if (type === 'tool_execution_start') {
    // 工具条目由 renderer 的 piToolEndpoint 上报（它才拿得到入参 / 返回 / ops），
    // 宿主这里只负责在进入工具前把已经吐出的正文落盘。
    flushRunBuffers(run)
    emit(run, { type: 'tool_start', toolName: shortText(event.toolName, 80), toolCallId: shortText(event.toolCallId, 120) })
    return
  }
  if (type === 'tool_execution_end') {
    emit(run, { type: 'tool_end', toolName: shortText(event.toolName, 80), isError: Boolean(event.isError) })
    return
  }
  if (type === 'compaction_start') {
    emit(run, { type: 'compaction_start' })
    return
  }
  if (type === 'compaction_end') {
    const tokensBefore = Number(event.result?.tokensBefore) || 0
    const tokensAfter = Number(event.result?.estimatedTokensAfter) || 0
    appendRunEvent(run, 'compaction', { tokensBefore, tokensAfter }, run.currentTurnIndex)
    emit(run, {
      type: 'compaction_end',
      text: shortText(String(event.result?.summary ?? ''), 200),
      tokensBefore,
      tokensAfter,
    })
    return
  }
  if (type === 'compaction') {
    emit(run, { type: 'notice', text: '上下文过长，已自动压缩历史。' })
    appendRunEvent(run, 'notice', { text: '上下文过长，已自动压缩历史。' }, run.currentTurnIndex)
  }
}

function disposeRun(run) {
  if (run.disposed) return
  run.disposed = true
  if (run.watchdog) clearTimeout(run.watchdog)
  run.watchdog = null
  for (const pending of run.pendingTools.values()) {
    clearTimeout(pending.timer)
    pending.resolve({ isError: true, content: '任务已结束', ops: [] })
  }
  run.pendingTools.clear()
  run.unsubscribe?.()
  try { run.session?.dispose() } catch { /* 会话已释放 */ }
  runs.delete(run.taskId)
}

async function pushPatchRequest(run) {
  if (!run.pendingOps.length) return
  const capabilityIds = Array.isArray(run.pendingPolicyIds) ? run.pendingPolicyIds.splice(0) : []
  if (run.permissionMode === 'plan') {
    // 渲染层回退链路（toolRuntime: 'renderer'）产出的 ops 也必须在计划模式下拦下：
    // plan 模式的承诺是「不产生可提交 Patch」，绝不只靠 executeMainTool 单点拦截。
    run.pendingOps = []
    const text = '当前为计划模式（plan）：本次不执行写入，变更未生成。请把建议写在回答正文里。'
    emit(run, { type: 'notice', text })
    appendRunEvent(run, 'notice', { text }, run.currentTurnIndex)
    return
  }
  const ops = run.pendingOps.slice(0, MAX_OPS)
  run.pendingOps = []
  const requestId = newId('patch')
  const grantedKeys = readGrantedKeys()
  const proposalPolicy = decideProposalPolicy(capabilityIds, { mode: run.permissionMode, grantedKeys })
  if (proposalPolicy.action === 'deny') {
    const text = `变更未生成：${proposalPolicy.reason}。未写入任何数据。`
    emit(run, { type: 'notice', text })
    appendRunEvent(run, 'notice', { text }, run.currentTurnIndex)
    return
  }
  // 只有「询问」档位需要把可记住的工具级授权键下发给渲染层（用户勾选「记住授权」）；
  // deny 已提前返回；auto（full_auto / accept_edits 低风险 / 授权记忆命中）无需再记。
  const approvalKeys = proposalPolicy.action === 'ask'
    ? [...new Set(capabilityIds.map((id) => buildApprovalKey(id)).filter((key) => isGrantableApprovalKey(key)))]
    : []
  const policyPayload = {
    action: proposalPolicy.action,
    mode: proposalPolicy.mode,
    reason: proposalPolicy.reason,
    ...(proposalPolicy.approvalKey ? { approvalKey: proposalPolicy.approvalKey } : {}),
    ...(approvalKeys.length > 0 ? { approvalKeys } : {}),
  }
  /** @type {Record<string, any>} */
  let payload = {
    requestId,
    taskId: run.taskId,
    sessionId: run.sessionId || undefined,
    ops,
    policy: policyPayload,
  }
  // Phase 1：主进程自己 normalize + dryRun，并把结果随请求下发（渲染层只展示与审批）。
  // 失败时不写任何数据，与渲染层旧路径保持同一句提示口径。
  if (run.toolRuntimeCtx && host?.workspacePort?.proposePatch) {
    try {
      const proposal = await host.workspacePort.proposePatch(run.toolRuntimeCtx, {
        taskId: run.taskId,
        ops,
      })
      pendingPatches.set(requestId, {
        requestId,
        taskId: run.taskId,
        sessionId: run.sessionId || '',
        turnIndex: run.currentTurnIndex,
        runCtx: run.toolRuntimeCtx,
        patch: proposal.patch,
        plan: proposal.plan,
        policyAction: policyPayload.action,
        policyMode: policyPayload.mode,
        approvalKeys,
        createdAt: Date.now(),
      })
      appendRunEvent(run, 'proposal_created', {
        requestId,
        opCount: ops.length,
        opKinds: [...new Set(ops.map((op) => (op && typeof op === 'object' ? op.op : '')))].filter(Boolean),
        readyCount: proposal.plan.readyCount,
        blockedCount: proposal.plan.blockedCount,
        message: '',
        policy: {
          action: policyPayload.action,
          mode: policyPayload.mode,
          reason: policyPayload.reason,
        },
      }, run.currentTurnIndex)
      // Phase 2（②）：提案载荷（patch / plan）落 SQLite，让未决提案跨 run dispose 与
      // 进程重启保留；落库失败只降级为内存待审，不阻断本次下发。
      // 与 appendRunEvent 同口径：已释放 / 委托 / 无会话的 run 不落库（否则会留下没有审批行的孤儿提案）。
      if (host?.runStore && !run.disposed && run.mode !== 'delegate' && run.sessionId) {
        try {
          host.runStore.savePatchProposal?.({
            requestId,
            sessionId: run.sessionId,
            runId: run.taskId,
            roomPath: typeof run.toolRuntimeCtx?.roomPath === 'string' ? run.toolRuntimeCtx.roomPath : '',
            policyAction: policyPayload.action,
            policyMode: policyPayload.mode,
            approvalKeys,
            turnIndex: run.currentTurnIndex,
            patch: proposal.patch,
            plan: proposal.plan,
          })
        } catch {
          // 存储不可用时静默降级：内存 pendingPatches 仍可完成本轮审批。
        }
      }
      payload = { ...payload, patch: proposal.patch, plan: proposal.plan }
    } catch (error) {
      const text = `工具产出的变更未通过校验：${shortText(errorMessage(error), 200)}。未写入任何数据。`
      emit(run, { type: 'notice', text })
      appendRunEvent(run, 'notice', { text }, run.currentTurnIndex)
      return
    }
  }
  try {
    host.send('pi:patch:request', payload)
  } catch {
    pendingPatches.delete(requestId)
    resolveStoredProposal(requestId, 'discarded')
    const noticeText = '变更建议未能展示，AI 面板可能已关闭。'
    emit(run, { type: 'notice', text: noticeText })
    appendRunEvent(run, 'notice', { text: noticeText }, run.currentTurnIndex)
  }
}

/**
 * 主会话静默看门狗：连续 MAIN_SILENCE_TIMEOUT_MS 收不到任何 pi 事件时，
 * 主动推 error 并 abort，避免 renderer 永远停在 streaming、之后每次发送都被
 * sendText 的 `status === 'streaming'` 守卫静默吞掉。子委托由渲染层 45s 预算覆盖。
 */
function armWatchdog(run) {
  if (run.mode !== 'main') return
  const check = () => {
    if (run.disposed || run.failureEmitted) return
    const idle = Date.now() - run.lastActivity
    if (idle < MAIN_SILENCE_TIMEOUT_MS) {
      run.watchdog = setTimeout(check, MAIN_SILENCE_TIMEOUT_MS - idle)
      return
    }
    run.timedOut = true
    emitError(run, 'timeout',
      `模型 ${Math.round(MAIN_SILENCE_TIMEOUT_MS / 1000)} 秒未返回任何响应，请检查服务地址、密钥与网络后重试`)
    try { run.session?.abort() } catch { /* loop 已结束 */ }
  }
  run.lastActivity = Date.now()
  run.watchdog = setTimeout(check, MAIN_SILENCE_TIMEOUT_MS)
}

function createRun(taskId, data, mode) {
  return {
    taskId,
    mode,
    /** 主会话归属的会话 id（delegate 不落事件表，恒为空串）。 */
    sessionId: mode === 'delegate' ? '' : shortText(String(data.sessionId ?? ''), 100),
    agentDir: getAgentDir(),
    session: null,
    unsubscribe: null,
    seq: 0,
    /** 当前 turnIndex（pi turn_start 推进）；过程事件按它归轮，与渲染层 timelineRound 同口径。 */
    currentTurnIndex: 0,
    /** 正文 / 思考增量缓冲：攒批落库，避免每个 token 一行事件。 */
    textBuffer: '',
    thinkingBuffer: '',
    /** 终态是否已写入事件表（failed / settled / aborted 只记一次）。 */
    finishRecorded: false,
    turnCount: 0,
    maxToolRounds: Math.min(50, Math.max(1, Number(data.maxToolRounds) || 20)),
    contextChars: 0,
    finalizing: false,
    writeGateHit: false,
    pendingOps: [],
    /** 与 pendingOps 同步登记产出该批 ops 的能力 id，pushPatchRequest 聚合策略用。 */
    pendingPolicyIds: [],
    pendingTools: new Map(),
    toolNames: new Set(),
    accumulatedText: '',
    lastError: '',
    /** 最近一条 assistant message 的 stopReason / output tokens，供收尾判定与诊断日志。 */
    lastStopReason: '',
    lastOutputTokens: 0,
    /** 本轮下发的输出预算（max_tokens）与用户配置的原始预算；收尾诊断用。 */
    outputBudget: 0,
    baseOutputBudget: 0,
    reasoningBudgetBoost: false,
    /** 本轮采用的上下文窗口来源（configured/gateway/known/fallback），随用量快照回传。 */
    contextWindowSource: 'fallback',
    /** 本轮开跑时的 pi 官方 token 统计基线；收尾时用它算本轮增量。 */
    statsBaseline: null,
    timedOut: false,
    failureEmitted: false,
    lastActivity: Date.now(),
    watchdog: null,
    envelope: shortText(data.outboundText, 48000) === shortText(data.text, 24000)
      ? '' : shortText(data.outboundText, 48000),
    /**
     * Phase 1：工具执行位置。主会话缺省主进程执行；显式 `toolRuntime: 'renderer'`
     * 回退旧的反向请求链路（过渡期双绑定开关）。子委托由渲染层显式下发
     * `toolRuntime`（Phase 1.5 起缺省 'main'），缺字段时才回退渲染层保留 override；
     * `agent_delegate` 元工具永远走渲染层，见 DELEGATE_TOOL_NAMES。
     */
    toolRuntimeMode: mode === 'delegate'
      ? (data.toolRuntime === 'main' ? 'main' : 'renderer')
      : (data.toolRuntime === 'renderer' ? 'renderer' : 'main'),
    /** 主进程工具运行时（createRuntime 返回的 { roomPath, runtime }）；null 表示走渲染层。 */
    toolRuntimeCtx: null,
    /** Phase 2：写入权限档位（非法 / 缺省一律回落 ask）。 */
    permissionMode: normalizePermissionMode(data.permissionMode),
    /** 本次 run 允许的工具 id 集合（dot 形式，executeToolCall 校验用）。 */
    allowedToolIds: buildAllowedToolIdSet(data),
    /** Phase 3：本轮统一资源引用元数据（startPiRun 已校验归一；delegate 恒空，只含定位字段）。 */
    resources: Array.isArray(data.resources) ? data.resources : [],
    disposed: false,
  }
}

/**
 * 为 run 装配主进程工具运行时（Phase 1）。
 * host 未注入 workspacePort 时保持 null → emitTool 自动退回渲染层反向通道，不会硬失败。
 */
function attachToolRuntime(run, data) {
  if (run.toolRuntimeMode !== 'main' || !host?.workspacePort?.createRuntime) return
  try {
    run.toolRuntimeCtx = host.workspacePort.createRuntime({
      roomPath: typeof data?.roomPath === 'string' ? data.roomPath : '',
      workspaceContext: data?.workspaceContext,
      // §5.6：skill.read 只在受控技能目录内读正文 / 附属资源（官方 loadSkills 发现 + stripFrontmatter）。
      readSkill: (name, resourcePath) => readSkillForRun(run, name, resourcePath),
    })
  } catch {
    run.toolRuntimeCtx = null
  }
}

/**
 * 为 skill.read 现读受控技能注册表并返回正文 / 资源。
 * 每次调用重新扫描（技能文件很小），保证会话中途改 SKILL.md 立即生效；
 * 失败一律收敛为结构化错误，不抛到工具循环。
 */
async function readSkillForRun(run, name, resourcePath) {
  try {
    const sdk = await loadSdk()
    const assetDirs = resolveAssetDirs(host.getWorkDir(), run.agentDir)
    const registry = loadSkillRegistry(sdk, { workDir: host.getWorkDir(), agentDir: run.agentDir })
    return readSkillAsset(sdk, registry.skills, name, resourcePath, [assetDirs.workspaceSkillsDir, assetDirs.userSkillsDir])
  } catch (error) {
    return { ok: false, code: 'skill_read_failed', message: shortText(errorMessage(error), 300) }
  }
}

/**
 * 装配一个 pi 会话（主会话 / 子委托 / 只读检视 / 手动压缩共用）。
 *
 * 抽出来的原因：上下文占用检视与手动压缩都必须在**不发起对话**的前提下
 * 拿到一个能读 / 能写同一份 JSONL 的 session，而 executeRun 原先把装配
 * 和「立刻 prompt」写在了一起。
 */
async function assembleSession(run, payload) {
  const sdk = await loadSdk()
  let sessionManager
  if (run.mode === 'delegate') {
    sessionManager = sdk.SessionManager.inMemory(host.getWorkDir())
  } else {
    await host.sessionStore.migrateFromLegacy()
    // 空会话由索引分配 id；pi 在第一次 prompt() 写 user message 时才真正落盘。
    sessionManager = await host.sessionStore.getSessionManager(payload.sessionId)
  }
  const modelRuntime = await sdk.ModelRuntime.create({
    authPath: nodePath.join(run.agentDir, 'auth.json'),
    modelsPath: null,
    modelsStorePath: nodePath.join(run.agentDir, 'models'),
    allowModelNetwork: false,
    refreshOnCreate: false,
  })
  const model = await resolveModel(modelRuntime, payload.modelId, payload.agentSnapshot, run)
  const settings = sdk.SettingsManager.inMemory({}, { projectTrusted: true })
  const deferHeavyTools = payload?.deferHeavyTools === true
  const resourceLoader = buildResourceLoader(sdk, settings, run, payload, deferHeavyTools)
  await resourceLoader.reload()
  const { tools, names } = buildCustomTools(sdk, run, payload)
  const created = await sdk.createAgentSession({
    cwd: host.getWorkDir(),
    agentDir: run.agentDir,
    modelRuntime,
    model,
    noTools: 'all',
    // tool_search 必须显式进白名单才会被激活（它注册时 defaultActive: false）。
    tools: deferHeavyTools ? [...names, 'tool_search'] : names,
    customTools: tools,
    resourceLoader,
    sessionManager,
    settingsManager: settings,
  })
  // pi 官方 prompt 缓存预热：system prompt + 工具声明每轮完全固定，是缓存收益最高的场景。
  // 只透传档位，是否真的发预热请求由 pi 按 warmCost / missCost / 续聊概率自己判断。
  const warming = payload?.cacheWarming
  if (warming === 'off' || warming === 'streaming' || warming === 'idle') {
    try { created.session.setCacheWarmingMode(warming) } catch { /* 旧 SDK 无此能力时静默跳过 */ }
  }
  // 本轮用量基线：必须在 prompt 之前取，收尾时才能算出「这一轮花了多少」。
  try {
    run.statsBaseline = created.session?.getSessionStats?.()?.tokens ?? null
  } catch {
    run.statsBaseline = null
  }
  return { sdk, session: created.session, names, model }
}

/** 读一次会话的上下文占用快照（分类 token + 空闲 + 窗口来源 + 用量统计）。 */
function readContextUsage(session, run) {
  const contextWindow = Number(session?.model?.contextWindow) || PI_MIN_CONTEXT_WINDOW
  return {
    ...estimateContextUsage({
      messages: session?.messages ?? [],
      systemPrompt: session?.systemPrompt ?? '',
      contextWindow,
    }),
    // 窗口来源必须随快照一起给 UI：只显示数字不显示来源，用户无法判断该不该信。
    contextWindowSource: run?.contextWindowSource ?? 'fallback',
    stats: readSessionStats(session, run),
  }
}

/**
 * 用量与成本统计：完全取 pi 官方的 `AgentSession.getSessionStats()`。
 *
 * pi 的统计覆盖**整个会话**（含已被压缩掉的历史），因此能回答「这个会话一共花了多少」，
 * 这正是我们自己的估算做不到的。`run` 传入时再给出本轮增量（收尾值 − 开跑时的基线），
 * 让用户既能看到单轮开销，也能看到累计。
 */
function readSessionStats(session, run) {
  let stats
  try {
    stats = session?.getSessionStats?.()
  } catch {
    return undefined
  }
  if (!stats) return undefined
  const tokens = stats.tokens ?? {}
  const baseline = run?.statsBaseline
  const delta = (key) => Math.max(0, (Number(tokens[key]) || 0) - (Number(baseline?.[key]) || 0))
  return {
    session: {
      input: Number(tokens.input) || 0,
      output: Number(tokens.output) || 0,
      cacheRead: Number(tokens.cacheRead) || 0,
      cacheWrite: Number(tokens.cacheWrite) || 0,
      total: Number(tokens.total) || 0,
      cost: Number(stats.cost) || 0,
      toolCalls: Number(stats.toolCalls) || 0,
      userMessages: Number(stats.userMessages) || 0,
      assistantMessages: Number(stats.assistantMessages) || 0,
    },
    run: baseline ? {
      input: delta('input'),
      output: delta('output'),
      cacheRead: delta('cacheRead'),
      cacheWrite: delta('cacheWrite'),
      total: delta('total'),
    } : undefined,
  }
}

/**
 * 主会话与子委托共用装配。子委托用 SessionManager.inMemory，绝不在磁盘上
 * 留下 JSONL；也不发 pi:agent:event / 不推 Patch，避免污染主会话 UI 状态。
 */
async function executeRun(run, payload) {
  /** @type {{ ok: boolean, text: string, rounds: number, toolIds: string[], code: string, message: string }} */
  const result = { ok: false, text: '', rounds: 0, toolIds: [], code: '', message: '' }
  writeRunLog(run, 'start')
  try {
    const { session, names } = await assembleSession(run, payload)
    if (run.disposed) {
      session.dispose()
      return result
    }
    run.session = session
    run.unsubscribe = session.subscribe((event) => forwardEvent(run, event))
    installWriteGate(session, run)
    // 自动压缩走 pi 官方阈值策略（shouldCompact + DEFAULT_COMPACTION_SETTINGS），
    // 这里只负责把开关透传给 session，不自造第二套判断。
    session.setAutoCompactionEnabled(payload.autoCompact !== false)
    emit(run, { type: 'started', toolCount: names.length })
    armWatchdog(run)
    const parsed = parseImageAttachments(payload.images)
    if (!parsed.ok) {
      result.code = 'invalid_config'
      result.message = shortText(parsed.message, 500)
      emitError(run, result.code, result.message)
      return result
    }
    await session.prompt(shortText(payload.text, 24000), parsed.images.length ? { images: parsed.images } : undefined)
    await session.waitForIdle()
    const text = shortText(session.getLastAssistantText?.() || run.accumulatedText, MAX_EVENT_TEXT * 8)
    // pi 的 provider 失败只留 stopReason:'error' 的 assistant message，不抛异常；
    // 若此时照常 settled，renderer 会删掉空的流式气泡并把状态置回 idle —— 用户看到
    // 的就是「发了消息没回答、也没报错」。无正文且有失败记录/静默超时一律走 error。
    // stopReason:'length' 且零正文：pi-ai 的上下文夹取把 max_tokens 压到 1 时，
    // 模型只吐得出 1 个思考 token。此时既没有 errorMessage 也不算请求失败，
    // 旧实现照样 settled，用户看到「回答一半就没了 / 第二句完全没反应」。
    const lengthTruncated = !text && run.lastStopReason === 'length'
    if (!text && (run.lastError || run.timedOut || lengthTruncated)) {
      if (run.timedOut) {
        result.code = 'timeout'
        result.message = `模型 ${Math.round(MAIN_SILENCE_TIMEOUT_MS / 1000)} 秒未返回任何响应，请检查服务地址、密钥与网络后重试`
      } else if (run.lastError) {
        result.code = 'bad_response'
        result.message = `模型请求失败：${run.lastError}`
      } else {
        result.code = 'length_truncated'
        result.message = '模型输出被长度限制截断，未生成任何正文。请在「AI 设置 → AI 助手」里调大最大输出（max_tokens），或关闭深度思考后重试'
      }
      result.message = shortText(result.message, 500)
      emitError(run, result.code, result.message)
    } else {
      result.ok = true
      result.text = text
      result.rounds = run.turnCount
      result.toolIds = [...run.toolNames].sort()
      if (run.mode === 'main' && !run.disposed) {
        await pushPatchRequest(run)
        // 收尾时顺手推一份占用快照：面板不必再为「刷新用量条」单独装配一次会话。
        const usage = readContextUsage(session, run)
        // 有正文被截断时旧实现照样 ok:true 静默收尾，用户只看到「回答一半突然没了」。
        // 现在把截断事实与输出预算诊断一起推给渲染层，由面板明确提示并提供「继续生成」。
        const budget = resolveOutputBudget({
          requested: run.outputBudget,
          contextWindow: usage.contextWindow,
          estimatedInput: usage.used,
        })
        const settledPayload = {
          aborted: false,
          writeGate: run.writeGateHit,
          truncated: run.lastStopReason === 'length',
          outputTokens: run.lastOutputTokens,
          outputBudget: run.outputBudget,
          outputHeadroom: budget.headroom,
          outputStarved: budget.starved,
        }
        emit(run, { type: 'settled', usage, ...settledPayload })
        finishRunRecord(run, 'settled', settledPayload, { usage })
      }
    }
  } catch (error) {
    result.code = 'bad_response'
    result.message = shortText(errorMessage(error), 500)
    emitError(run, result.code, result.message)
  } finally {
    writeRunLog(run, 'end', result.ok ? '' : (result.code || 'unknown'))
    disposeRun(run)
  }
  return result
}

/**
 * 启动一次 pi 主会话。IPC 立即返回，实际 loop 在后台跑，事件经 pi:agent:event 推送。
 */
export async function startPiRun(payload) {
  if (!host) return { ok: false, code: 'engine_unavailable', message: 'AI 引擎未就绪' }
  const data = payload && typeof payload === 'object' ? payload : {}
  const taskId = shortText(data.taskId, 80)
  if (!taskId) return { ok: false, code: 'invalid_config', message: '缺少会话标识' }
  if (runs.has(taskId)) return { ok: false, code: 'busy', message: '同一任务已在运行' }
  // 图片附件必须在建 run 之前校验：不合法就直接拒绝，绝不留下一个空跑的任务。
  const parsedImages = parseImageAttachments(data.images)
  if (!parsedImages.ok) return { ok: false, code: 'invalid_config', message: parsedImages.message }
  // Phase 3：统一资源引用同样只含元数据（不含正文），按白名单收敛校验后挂到 run 上；
  // 不合法与图片一致直接拒绝，dataUrl / text 等载荷永远不会经此进入主进程。
  const parsedResources = normalizeResourceRefs(data.resources)
  if (!parsedResources.ok) return { ok: false, code: 'invalid_config', message: parsedResources.message }
  data.resources = parsedResources.resources
  const run = createRun(taskId, data, 'main')
  attachToolRuntime(run, data)
  runs.set(taskId, run)
  // 先把上次进程遗留的 running 行标记为中断，再写入本次 run 的起始行。
  markInterruptedOnce()
  host.runStore?.recordRunStart({
    sessionId: run.sessionId,
    taskId,
    agentId: shortText(String(data.agentSnapshot?.agentId ?? ''), 80),
    modelId: shortText(String(data.modelId ?? data.agentSnapshot?.modelId ?? ''), 120),
    userText: data.text,
  })
  // Phase 3：每轮把渲染层 ContextAssembler 产出的注入清单落成宿主 RunEvent
  // （不走 renderer 事件白名单，防止伪造；面板占用条 / 漂移条与 hydrate 直接读它）。
  const manifest = normalizeContextManifest(data.contextManifest)
  if (manifest) appendRunEvent(run, 'context_manifest', { manifest }, 0)
  void executeRun(run, data)
  return { ok: true, taskId, engine: 'pi' }
}

/**
 * 运行中插话 / 排队：完全走 pi 官方的 `AgentSession.steer()` / `followUp()`。
 *
 * - steer    ：当前 assistant 轮的工具跑完、下一次 LLM 调用之前送达 —— 用来纠偏
 *              （「别改那个文档」「先给我大纲」），不必掐掉重来。
 * - followUp ：等 agent 彻底收尾后再作为新一轮提问处理 —— 用来追加任务。
 *
 * 两条都不新建 run、不动会话真源；队列状态由 pi 的 `queue_update` 事件回推。
 */
export async function steerPiRun(payload) {
  if (!host) return { ok: false, code: 'engine_unavailable', message: 'AI 引擎未就绪' }
  const data = payload && typeof payload === 'object' ? payload : {}
  const run = runs.get(shortText(data.taskId, 80))
  if (!run) return { ok: false, code: 'task_not_found', message: '当前没有进行中的任务' }
  const session = run.session
  if (!session) return { ok: false, code: 'busy', message: '任务正在启动，请稍后再试' }
  const text = shortText(data.text, 8000)
  if (!text) return { ok: false, code: 'invalid_config', message: '缺少内容' }
  const mode = data.mode === 'followUp' ? 'followUp' : 'steer'
  const parsed = parseImageAttachments(data.images)
  if (!parsed.ok) return { ok: false, code: 'invalid_config', message: parsed.message }
  const images = parsed.images.length ? parsed.images : undefined
  try {
    const disposition = mode === 'followUp'
      ? await session.followUp(text, images)
      : await session.steer(text, images)
    return {
      ok: true,
      disposition,
      mode,
      pending: Number(session.pendingMessageCount) || 0,
    }
  } catch (error) {
    return { ok: false, code: 'bad_response', message: shortText(errorMessage(error), 300) || '插话失败' }
  }
}

/**
 * 撤回全部待发消息并把原文交还渲染层（pi 官方 `clearQueue()`）。
 * 用户点「停止」或反悔时用；返回的文本由输入框回填，不丢字。
 */
export async function clearPiQueue(taskId) {
  if (!host) return { ok: false, code: 'engine_unavailable', message: 'AI 引擎未就绪' }
  const run = runs.get(shortText(taskId, 80))
  if (!run?.session) return { ok: true, steering: [], followUp: [] }
  try {
    const cleared = run.session.clearQueue()
    return {
      ok: true,
      steering: (cleared?.steering ?? []).map((item) => shortText(String(item), 2000)),
      followUp: (cleared?.followUp ?? []).map((item) => shortText(String(item), 2000)),
    }
  } catch {
    return { ok: true, steering: [], followUp: [] }
  }
}

/**
 * 列出当前分支上可回溯的提问点（pi 官方 `SessionManager.getBranch()`）。
 *
 * 只取**当前分支**而不是文件里的全部 user message：会话可能有多条旁路，
 * 按文件顺序匹配会把「另一条分支上的同名提问」当成当前这条，回溯到错误位置。
 */
export async function listPiForkPoints(payload) {
  if (!host) return { ok: false, code: 'engine_unavailable', message: 'AI 引擎未就绪' }
  const data = payload && typeof payload === 'object' ? payload : {}
  if (!shortText(data.sessionId, 120)) {
    return { ok: false, code: 'invalid_config', message: '缺少会话标识' }
  }
  if (runs.size > 0) return { ok: false, code: 'busy', message: '有任务正在进行，请等它结束后再试' }
  const run = createRun(newId('fork-points'), data, 'main')
  try {
    const { session } = await assembleSession(run, data)
    try {
      const branch = session.sessionManager?.getBranch?.() ?? []
      const points = []
      for (const entry of branch) {
        if (entry?.type !== 'message' || entry.message?.role !== 'user') continue
        const content = entry.message.content
        const text = typeof content === 'string'
          ? content
          : (Array.isArray(content)
            ? content.filter((block) => block?.type === 'text').map((block) => block.text).join('')
            : '')
        if (text) points.push({ entryId: entry.id, text: shortText(text, 4000) })
      }
      return { ok: true, points }
    } finally {
      try { session.dispose() } catch { /* 已释放 */ }
    }
  } catch (error) {
    return { ok: false, code: 'bad_response', message: shortText(errorMessage(error), 300) }
  }
}

/**
 * 回到某个提问点重新提问（pi 官方 `AgentSession.navigateTree()`）。
 *
 * 不新建会话文件、不删历史：pi 只是把叶子指针移回该提问的父节点，
 * 被放弃的那条分支仍留在 JSONL 里，会话树窗口照样能看到。
 * 目标提问的原文由 pi 以 `editorText` 返回，渲染层回填输入框供用户改写后再发。
 */
export async function forkPiSession(payload) {
  if (!host) return { ok: false, code: 'engine_unavailable', message: 'AI 引擎未就绪' }
  const data = payload && typeof payload === 'object' ? payload : {}
  const sessionId = shortText(data.sessionId, 120)
  const entryId = shortText(data.entryId, 120)
  if (!sessionId || !entryId) {
    return { ok: false, code: 'invalid_config', message: '缺少会话标识或目标条目' }
  }
  if (runs.size > 0) return { ok: false, code: 'busy', message: '有任务正在进行，请等它结束后再试' }
  const run = createRun(newId('fork'), data, 'main')
  try {
    const { session } = await assembleSession(run, data)
    try {
      const result = await session.navigateTree(entryId, { summarize: Boolean(data.summarize) })
      if (result?.cancelled) return { ok: false, code: 'cancelled', message: '已取消' }
      return { ok: true, editorText: shortText(String(result?.editorText ?? ''), 8000) }
    } finally {
      try { session.dispose() } catch { /* 已释放 */ }
    }
  } catch (error) {
    return { ok: false, code: 'bad_response', message: shortText(errorMessage(error), 300) }
  }
}

/**
 * 只读检视一次会话的上下文占用：装配 session → 读 messages / systemPrompt /
 * contextWindow → 立刻 dispose。**不 prompt、不发事件、不写盘**，因此可以随时调用。
 */
export async function inspectPiContext(payload) {
  if (!host) return { ok: false, code: 'engine_unavailable', message: 'AI 引擎未就绪' }
  const data = payload && typeof payload === 'object' ? payload : {}
  if (!shortText(data.sessionId, 120)) {
    return { ok: false, code: 'invalid_config', message: '缺少会话标识' }
  }
  const run = createRun(newId('inspect'), data, 'main')
  try {
    const { session } = await assembleSession(run, data)
    try {
      return {
        ok: true,
        usage: readContextUsage(session, run),
        autoCompactionEnabled: Boolean(session.autoCompactionEnabled),
        isCompacting: Boolean(session.isCompacting),
        cacheWarming: session.cacheWarmingStatus?.state ?? 'inactive',
      }
    } finally {
      try { session.dispose() } catch { /* 已释放 */ }
    }
  } catch (error) {
    return { ok: false, code: 'bad_response', message: shortText(errorMessage(error), 500) }
  }
}

/**
 * 手动压缩一次会话的上下文。
 *
 * 完全走 pi 官方的 `AgentSession.compact()`：由它自己找切点（findCutPoint）、
 * 保留最近 keepRecentTokens、调用 LLM 生成结构化摘要并写 compaction entry。
 * 本项目**不自造第二套压缩策略**，否则摘要质量与 pi 的自动压缩会互相打架。
 */
export async function compactPiContext(payload) {
  if (!host) return { ok: false, code: 'engine_unavailable', message: 'AI 引擎未就绪' }
  const data = payload && typeof payload === 'object' ? payload : {}
  if (!shortText(data.sessionId, 120)) {
    return { ok: false, code: 'invalid_config', message: '缺少会话标识' }
  }
  // 压缩期间不允许与在途 run 抢同一份 JSONL。
  if (runs.size > 0) {
    return { ok: false, code: 'busy', message: '有任务正在进行，请等它结束后再压缩' }
  }
  const run = createRun(newId('compact'), data, 'main')
  try {
    const { session } = await assembleSession(run, data)
    try {
      const result = await session.compact(shortText(data.instructions, 2000) || undefined)
      return {
        ok: true,
        summary: shortText(String(result?.summary ?? ''), 4000),
        tokensBefore: Number(result?.tokensBefore) || 0,
        tokensAfter: Number(result?.estimatedTokensAfter) || 0,
        usage: readContextUsage(session, run),
      }
    } finally {
      try { session.dispose() } catch { /* 已释放 */ }
    }
  } catch (error) {
    return { ok: false, code: 'bad_response', message: shortText(errorMessage(error), 500) }
  }
}

/** 空指令快照：host 未就绪 / SDK 不可用时的降级形状（与 PiContextInstructionsSnapshot 对齐）。 */
function emptyInstructionsSnapshot() {
  return { text: '', hash: '', workspaceText: '', userText: '', files: [], truncated: false }
}

/**
 * 取某会话最新的压缩摘要（§5.6 session_summary 层的真实来源）。
 *
 * 只读官方 compaction entry（getLatestCompactionEntry(manager.getEntries())）：
 * 注意 pi 的 buildSessionProjection 已把该摘要作为 checkpoint 投进 LLM 上下文，
 * 所以渲染层只把它记进 manifest（session_summaryInPrompt:false），不重复拼进 systemPrompt。
 */
async function readSessionSummary(sdk, sessionId) {
  const id = shortText(String(sessionId ?? ''), 100)
  if (!id || !host?.sessionStore?.getSessionManager) return null
  if (typeof sdk?.getLatestCompactionEntry !== 'function') return null
  try {
    const manager = await host.sessionStore.getSessionManager(id)
    const entries = typeof manager?.getEntries === 'function' ? manager.getEntries() : []
    const entry = sdk.getLatestCompactionEntry(entries)
    if (!entry || typeof entry.summary !== 'string') return null
    const text = entry.summary.trim()
    if (!text) return null
    const tokensBefore = Math.max(0, Math.round(Number(entry.tokensBefore) || 0))
    return { text, hash: fingerprintText(text), ...(tokensBefore > 0 ? { tokensBefore } : {}) }
  } catch {
    return null
  }
}

/**
 * Phase 3 §5.6：本轮上下文资产（Instructions / Skills 索引 / 压缩摘要）。
 *
 * 渲染层在 assembleContext 前调用（每轮装配时读取，带版本哈希进 manifest）；
 * 指令与技能只走受控路径 + 官方组件解析，绝不把正文写日志或落 manifest（C10）。
 */
export async function getPiContextAssets(sessionId) {
  if (!host) {
    return {
      ok: false,
      code: 'engine_unavailable',
      message: 'AI 引擎未就绪',
      instructions: emptyInstructionsSnapshot(),
      skills: [],
      sessionSummary: null,
    }
  }
  try {
    const sdk = await loadSdk()
    const dirs = { workDir: host.getWorkDir(), agentDir: getAgentDir() }
    const instructions = loadInstructions(sdk, dirs)
    const registry = loadSkillRegistry(sdk, dirs)
    const skills = registry.skills.map((skill) => ({
      name: skill.name,
      description: skill.description,
      ...(skill.trigger ? { trigger: skill.trigger } : {}),
      scope: skill.scope,
      disableModelInvocation: skill.disableModelInvocation === true,
    }))
    return {
      ok: true,
      instructions,
      skills,
      sessionSummary: await readSessionSummary(sdk, sessionId),
    }
  } catch (error) {
    return {
      ok: false,
      code: 'assets_unavailable',
      message: shortText(errorMessage(error), 300),
      instructions: emptyInstructionsSnapshot(),
      skills: [],
      sessionSummary: null,
    }
  }
}

/**
 * Phase 3 §5.6：保存用户级全局指令（写入 <agentDir>/AGENTS.md 并返回最新快照）。
 * 只影响用户级补充；工作区级指令仍由 <workDir>/AGENTS.md 文件本身维护。
 */
export async function setPiUserInstructions(text) {
  if (!host) return { ok: false, code: 'engine_unavailable', message: 'AI 引擎未就绪' }
  try {
    const written = writeUserInstructions(getAgentDir(), typeof text === 'string' ? text.slice(0, 8000) : '')
    if (!written.ok) {
      return { ok: false, code: written.code || 'instructions_write_failed', message: shortText(written.message || '保存失败', 300) }
    }
    const sdk = await loadSdk()
    const instructions = loadInstructions(sdk, { workDir: host.getWorkDir(), agentDir: getAgentDir() })
    return { ok: true, instructions, truncated: written.truncated === true }
  } catch (error) {
    return { ok: false, code: 'instructions_write_failed', message: shortText(errorMessage(error), 300) }
  }
}

/**
 * S3 子委托：一次性 pi 子会话，IPC 直接 await 完整 loop 后返回结构化结论。
 *
 * 渲染层 agentDelegation.ts 仍负责预算 / 并发 / 白名单 / 委托卡片，本函数只
 * 提供「自己的 systemPrompt + 只读工具子集 + 有限轮次」的一次性推理，取代旧的
 * ai:chat:* 多轮子循环。inMemory 会话不落盘。Phase 1.5 起工具默认也由主进程
 * 执行（`toolRuntime: 'main'` + 只读白名单 + workspaceContext 只读端口）；
 * 显式 `toolRuntime: 'renderer'` 时仍经 pi:tool:request 反向打回 renderer。
 */
export async function runPiDelegate(payload) {
  if (!host) return { ok: false, code: 'delegate_unavailable', message: 'AI 引擎未就绪' }
  const data = payload && typeof payload === 'object' ? payload : {}
  const taskId = shortText(data.taskId, 80) || newId('delegate')
  if (runs.has(taskId)) return { ok: false, code: 'busy', message: '同一委托已在运行' }
  const run = createRun(taskId, { ...data, maxToolRounds: data.maxToolRounds || 2 }, 'delegate')
  attachToolRuntime(run, data)
  runs.set(taskId, run)
  const result = await executeRun(run, data)
  return {
    ok: result.ok,
    text: result.text,
    rounds: result.rounds,
    toolIds: result.toolIds,
    code: result.code,
    message: result.message,
  }
}

/**
 * AI 设置页的「测试连接」：自研网关删除后改用一次真实的非流式探测。
 * 只走用户配置的 baseURL，不发业务正文、不写日志、不记 Key。
 */
export async function testPiConnection(modelId) {
  if (!host?.keyStore?.resolveModel) return { ok: false, message: 'AI 配置尚未加载' }
  const resolved = host.keyStore.resolveModel(shortText(modelId, 80))
  const config = resolved?.config ?? {}
  const apiKey = resolved?.apiKey
  if (!apiKey) return { ok: false, message: '尚未配置 API Key' }
  const baseUrl = shortText(config.baseURL, 300).replace(/\/+$/, '')
  if (!baseUrl) return { ok: false, message: '尚未配置服务地址' }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15000)
  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: shortText(config.model, 120) || 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 16,
        stream: false,
      }),
      signal: controller.signal,
    })
    if (!response.ok) return { ok: false, message: `连接失败（HTTP ${response.status}）` }
    return { ok: true, message: '连接成功' }
  } catch (error) {
    return { ok: false, message: shortText(errorMessage(error), 200) || '连接失败' }
  } finally {
    clearTimeout(timer)
  }
}

export async function abortPiRun(taskId) {
  const run = runs.get(shortText(taskId, 80))
  if (!run) return { ok: false, reason: 'task_not_found' }
  try { await run.session?.abort() } catch { /* 已结束 */ }
  // 中止时把还没送达的插话原文取回来，渲染层回填输入框 —— 用户敲的字不能凭空消失。
  let restored = { steering: [], followUp: [] }
  try {
    const cleared = run.session?.clearQueue?.()
    if (cleared) {
      restored = {
        steering: (cleared.steering ?? []).map((item) => shortText(String(item), 2000)),
        followUp: (cleared.followUp ?? []).map((item) => shortText(String(item), 2000)),
      }
    }
  } catch { /* 队列已空 */ }
  // 已推过 error 的 run 不能再补 settled，否则会把 renderer 的错误状态冲掉。
  if (!run.failureEmitted) emit(run, { type: 'settled', aborted: true, writeGate: run.writeGateHit })
  if (!run.failureEmitted) finishRunRecord(run, 'aborted', { aborted: true, writeGate: run.writeGateHit })
  disposeRun(run)
  return { ok: true, restored }
}

export function disposePiHost() {
  for (const run of runs.values()) disposeRun(run)
  pendingPatches.clear()
}

/**
 * 阶段 0 保留：一次完整装配 + 一轮对话的离线探针。
 * 用 pi-ai 的 fauxProvider 脚本化回复，零网络、零 Key、零业务工具。
 * 返回结构化元数据，不含会话正文；失败不抛给 IPC。
 */
export async function probePiAgent() {
  let session = null
  try {
    const [sdk, piAi] = await Promise.all([loadSdk(), import('@earendil-works/pi-ai')])
    const agentDir = getAgentDir()
    const cwd = agentDir
    const modelRuntime = await sdk.ModelRuntime.create({
      authPath: nodePath.join(agentDir, 'auth.json'),
      modelsPath: null,
      modelsStorePath: nodePath.join(agentDir, 'models'),
      allowModelNetwork: false,
      refreshOnCreate: false,
    })
    const faux = piAi.fauxProvider({ provider: 'topomind-pi-host-probe' })
    modelRuntime.registerNativeProvider(faux.provider)
    faux.setResponses([piAi.fauxAssistantMessage('PI_HOST_OK', { stopReason: 'stop' })])
    const settingsManager = sdk.SettingsManager.inMemory({}, { projectTrusted: true })
    const resourceLoader = new sdk.DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPromptOverride: () => 'TopoMind pi host probe. Reply with PI_HOST_OK.',
    })
    await resourceLoader.reload()
    const created = await sdk.createAgentSession({
      cwd,
      agentDir,
      modelRuntime,
      model: faux.getModel(),
      noTools: 'all',
      tools: [],
      customTools: [],
      resourceLoader,
      sessionManager: sdk.SessionManager.inMemory(cwd),
      settingsManager,
    })
    session = created.session
    const eventTypes = []
    const unsubscribe = session.subscribe((event) => {
      if (!eventTypes.includes(event.type)) eventTypes.push(event.type)
    })
    await session.prompt('ping')
    await session.waitForIdle()
    unsubscribe()
    const text = session.getLastAssistantText() ?? ''
    const callableTools = session.getCallableToolNames()
    return {
      ok: text.includes('PI_HOST_OK') && callableTools.length === 0 && eventTypes.includes('agent_settled'),
      engine: 'pi',
      piVersion: sdk.VERSION,
      node: process.versions.node,
      electron: process.versions.electron,
      callableTools,
      eventTypes,
      reply: text.slice(0, 80),
      agentDir,
    }
  } catch (error) {
    return { ok: false, engine: 'pi', error: errorMessage(error) }
  } finally {
    session?.dispose()
  }
}
