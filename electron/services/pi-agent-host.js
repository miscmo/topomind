/**
 * pi-coding-agent 主进程宿主（阶段 2B：唯一 AI 引擎，旧自研 SSE 链路已删除）。
 *
 * 边界（见 docs/design/pi-coding-agent-integration.md）：
 *  - pi 只在主进程动态 import；renderer 是 sandbox:true + connect-src 'self'，绝不下放；
 *  - agentDir 固定为 app userData/pi-agent（只放 auth.json / models，不放会话正文）；
 *  - 会话真源是 <workDir>/.topomind/ai/pi-sessions 下的 JSONL，由 pi-session-store 投影；
 *  - ResourceLoader 全关自动发现，杜绝扫描 ~/.pi/agent、项目 .pi/、AGENTS.md 与 project trust；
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
import { buildPiModelOverrides } from './pi-request-builder.js'
import { createPiSessionStore } from './pi-session-store.js'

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

function shortText(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : ''
}

function errorMessage(error) {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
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

export function initPiHost(deps) {
  host = {
    ...deps,
    sessionStore: createPiSessionStore({
      getWorkDir: deps.getWorkDir,
      loadSdk,
    }),
  }
  return host
}

export function getPiSessionStore() {
  return host?.sessionStore ?? null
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
    host.send('pi:agent:event', { taskId: run.taskId, seq: run.seq, ...event })
  } catch {
    // 窗口销毁时不阻断主进程 loop；迟到的事件由 renderer 的 taskId 校验丢弃。
  }
}

/**
 * 一次 run 只允许推一条 error：pi 请求失败后 loop 仍会正常返回，若收尾再推 settled
 * 会把 renderer 刚设好的 error 状态清掉，用户又回到「什么都没发生」。
 */
function emitError(run, code, message) {
  if (run.disposed || run.failureEmitted) return
  run.failureEmitted = true
  emit(run, { type: 'error', code, message })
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

function emitTool(run, name, params) {
  if (!host || run.disposed) return Promise.resolve({ isError: true, content: 'AI 宿主未就绪', ops: [] })
  run.toolNames.add(name)
  return new Promise((resolve) => {
    const requestId = newId('treq')
    const timer = setTimeout(() => {
      run.pendingTools.delete(requestId)
      resolve({ isError: true, content: '工具执行超时（30s），已跳过本次调用', ops: [] })
    }, TOOL_REQUEST_TIMEOUT_MS)
    run.pendingTools.set(requestId, { resolve, timer })
    try {
      host.send('pi:tool:request', { requestId, taskId: run.taskId, name, params })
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

/** 目前 Patch 决策完全在 renderer 的 PatchPreview / commitAgentPatch 完成，此入口只作留痕。 */
export function resolvePatchDecision(payload) {
  const data = payload && typeof payload === 'object' ? payload : {}
  return { ok: true, requestId: shortText(data.requestId, 120) }
}

/**
 * 用 ai-key-store 的解析结果注册一个 OpenAI-compatible provider。
 * Key 只经 setRuntimeApiKey 进内存；baseURL / model 来自用户配置，不进日志。
 */
async function resolveModel(modelRuntime, modelId, agentSnapshot) {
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
  const model = {
    id: modelName,
    name: modelName,
    api: 'openai-completions',
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: Boolean(agentSnapshot?.reasoning?.mode && agentSnapshot.reasoning.mode !== 'off'),
    // 绝不能把 contextBudget 直接当 contextWindow：见 PI_MIN_CONTEXT_WINDOW 注释。
    contextWindow: Math.max(PI_MIN_CONTEXT_WINDOW, Number(config.contextBudget) || PI_MIN_CONTEXT_WINDOW),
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

/** 只注册 renderer 白名单里、且 function name 与 allowedToolIds 对应的工具。 */
function buildCustomTools(sdk, run, payload) {
  const definitions = Array.isArray(payload.toolDefinitions) ? payload.toolDefinitions : []
  const allowed = new Set(
    (Array.isArray(payload.allowedToolIds) ? payload.allowedToolIds : [])
      .map((id) => String(id).replace(/\./g, '_')),
  )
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
      execute: async (toolCallId, params) => {
        const result = await emitTool(run, name, params && typeof params === 'object' ? params : {})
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

function buildResourceLoader(sdk, settings, run, payload) {
  return new sdk.DefaultResourceLoader({
    cwd: host.getWorkDir(),
    agentDir: run.agentDir,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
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
      emit(run, {
        type: 'notice',
        text: `${reason}。已让 AI 基于现有结果作答；如需继续，直接追问即可，也可在「AI 设置 → AI 助手」里调高轮次上限。\n\n`,
      })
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
  if (type === 'message_update') {
    const streamEvent = event.assistantMessageEvent
    if (streamEvent?.type === 'text_delta' && typeof streamEvent.delta === 'string' && streamEvent.delta) {
      // 子委托不推流式事件，但仍需把正文攒下来作为 tool result 回灌主会话。
      run.accumulatedText += streamEvent.delta
      emit(run, { type: 'delta', delta: streamEvent.delta })
    } else if (streamEvent?.type === 'thinking_delta' && typeof streamEvent.delta === 'string' && streamEvent.delta) {
      // 深度思考正文不写入会话气泡，只推一条轻量提示，避免用户以为卡住。
      emit(run, { type: 'thinking', delta: shortText(streamEvent.delta, 500) })
    }
    return
  }
  if (type === 'message_start' && event.message?.role === 'assistant') {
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
    return
  }
  if (type === 'auto_retry_start') {
    run.lastError = shortText(String(event.errorMessage || '模型请求失败'), 500)
    emit(run, {
      type: 'notice',
      text: `模型请求失败，正在自动重试（${Number(event.attempt) || 1}/${Number(event.maxAttempts) || 1}）…`,
    })
    return
  }
  if (type === 'auto_retry_end' && event.success === false) {
    if (event.finalError) run.lastError = shortText(String(event.finalError), 500)
    return
  }
  if (type === 'turn_start') {
    emit(run, { type: 'turn_start', turnIndex: Number(event.turnIndex) || 0 })
    return
  }
  if (type === 'tool_execution_start') {
    emit(run, { type: 'tool_start', toolName: shortText(event.toolName, 80), toolCallId: shortText(event.toolCallId, 120) })
    return
  }
  if (type === 'tool_execution_end') {
    emit(run, { type: 'tool_end', toolName: shortText(event.toolName, 80), isError: Boolean(event.isError) })
    return
  }
  if (type === 'compaction') {
    emit(run, { type: 'notice', text: '上下文过长，已自动压缩历史。' })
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

function pushPatchRequest(run) {
  if (!run.pendingOps.length) return
  const ops = run.pendingOps.slice(0, MAX_OPS)
  run.pendingOps = []
  try {
    host.send('pi:patch:request', { requestId: newId('patch'), taskId: run.taskId, ops })
  } catch {
    emit(run, { type: 'notice', text: '变更建议未能展示，AI 面板可能已关闭。' })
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
    agentDir: getAgentDir(),
    session: null,
    unsubscribe: null,
    seq: 0,
    turnCount: 0,
    maxToolRounds: Math.min(50, Math.max(1, Number(data.maxToolRounds) || 20)),
    contextChars: 0,
    finalizing: false,
    writeGateHit: false,
    pendingOps: [],
    pendingTools: new Map(),
    toolNames: new Set(),
    accumulatedText: '',
    lastError: '',
    /** 最近一条 assistant message 的 stopReason / output tokens，供收尾判定与诊断日志。 */
    lastStopReason: '',
    lastOutputTokens: 0,
    timedOut: false,
    failureEmitted: false,
    lastActivity: Date.now(),
    watchdog: null,
    envelope: shortText(data.outboundText, 48000) === shortText(data.text, 24000)
      ? '' : shortText(data.outboundText, 48000),
    disposed: false,
  }
}

/**
 * 主会话与子委托共用装配。子委托用 SessionManager.inMemory，绝不在磁盘上
 * 留下 JSONL；也不发 pi:agent:event / 不推 Patch，避免污染主会话 UI 状态。
 */
async function executeRun(run, payload) {
  const result = { ok: false, text: '', rounds: 0, toolIds: [], code: '', message: '' }
  writeRunLog(run, 'start')
  try {
    const sdk = await loadSdk()
    if (run.disposed) return result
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
    const model = await resolveModel(modelRuntime, payload.modelId, payload.agentSnapshot)
    const settings = sdk.SettingsManager.inMemory({}, { projectTrusted: true })
    const resourceLoader = buildResourceLoader(sdk, settings, run, payload)
    await resourceLoader.reload()
    const { tools, names } = buildCustomTools(sdk, run, payload)
    const created = await sdk.createAgentSession({
      cwd: host.getWorkDir(),
      agentDir: run.agentDir,
      modelRuntime,
      model,
      noTools: 'all',
      tools: names,
      customTools: tools,
      resourceLoader,
      sessionManager,
      settingsManager: settings,
    })
    if (run.disposed) {
      created.session.dispose()
      return result
    }
    run.session = created.session
    run.unsubscribe = created.session.subscribe((event) => forwardEvent(run, event))
    installWriteGate(created.session, run)
    emit(run, { type: 'started', toolCount: names.length })
    armWatchdog(run)
    await created.session.prompt(shortText(payload.text, 24000))
    await created.session.waitForIdle()
    const text = shortText(created.session.getLastAssistantText?.() || run.accumulatedText, MAX_EVENT_TEXT * 8)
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
        result.message = '模型输出被长度限制截断，未生成任何正文。请在「AI 设置 → AI 助手」里调大上下文预算 / 最大输出，或关闭深度思考后重试'
      }
      result.message = shortText(result.message, 500)
      emitError(run, result.code, result.message)
    } else {
      result.ok = true
      result.text = text
      result.rounds = run.turnCount
      result.toolIds = [...run.toolNames].sort()
      if (run.mode === 'main') {
        pushPatchRequest(run)
        emit(run, { type: 'settled', aborted: false, writeGate: run.writeGateHit })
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
  const run = createRun(taskId, data, 'main')
  runs.set(taskId, run)
  void executeRun(run, data)
  return { ok: true, taskId, engine: 'pi' }
}

/**
 * S3 子委托：一次性 pi 子会话，IPC 直接 await 完整 loop 后返回结构化结论。
 *
 * 渲染层 agentDelegation.ts 仍负责预算 / 并发 / 白名单 / 委托卡片，本函数只
 * 提供「自己的 systemPrompt + 只读工具子集 + 有限轮次」的一次性推理，取代旧的
 * ai:chat:* 多轮子循环。inMemory 会话不落盘，工具依旧经 pi:tool:request 反向
 * 打回 renderer 的同一个 ToolRuntime，安全边界不变。
 */
export async function runPiDelegate(payload) {
  if (!host) return { ok: false, code: 'delegate_unavailable', message: 'AI 引擎未就绪' }
  const data = payload && typeof payload === 'object' ? payload : {}
  const taskId = shortText(data.taskId, 80) || newId('delegate')
  if (runs.has(taskId)) return { ok: false, code: 'busy', message: '同一委托已在运行' }
  const run = createRun(taskId, { ...data, maxToolRounds: data.maxToolRounds || 2 }, 'delegate')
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
  // 已推过 error 的 run 不能再补 settled，否则会把 renderer 的错误状态冲掉。
  if (!run.failureEmitted) emit(run, { type: 'settled', aborted: true, writeGate: run.writeGateHit })
  disposeRun(run)
  return { ok: true }
}

export function disposePiHost() {
  for (const run of runs.values()) disposeRun(run)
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
