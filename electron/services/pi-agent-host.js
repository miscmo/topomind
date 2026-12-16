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
import { buildPiModelOverrides, resolveOutputBudget } from './pi-request-builder.js'
import { estimateContextUsage } from './pi-context-usage.js'
import {
  parseModelsResponse,
  parseOllamaShowResponse,
  resolveContextWindow,
} from './pi-context-window.js'
import { createPiSessionStore } from './pi-session-store.js'
import { parseImageAttachments } from './pi-image-input.js'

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
 * 探测结果缓存（进程内）：key = baseURL|model。
 * 窗口是模型的静态属性，同一次运行里反复探测纯属浪费；用户改配置后 key 变化自动失效。
 */
const windowProbeCache = new Map()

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

/** 带超时的 JSON 请求；失败一律归一成 { ok:false }，探测绝不能抛给业务流程。 */
async function fetchJsonWithTimeout(url, init, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { ...init, signal: controller.signal })
    if (!response.ok) return { ok: false, status: response.status }
    return { ok: true, data: await response.json() }
  } catch (error) {
    return { ok: false, error: errorMessage(error) }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 向网关要模型真实上下文窗口。
 *
 * 依次尝试：
 *   1. GET {baseURL}/models          —— OpenAI 兼容网关的通用入口
 *   2. POST {origin}/api/show        —— 仅 Ollama：它的 /v1/models 兼容层不带窗口，
 *                                        必须走原生接口读 model_info["<arch>.context_length"]
 *
 * 只读、不写日志、不记 Key、不落盘 —— 探测结果只进内存缓存与返回值。
 *
 * @returns {Promise<{ window: number|null, tried: string[] }>}
 */
async function probeGatewayWindow(config, apiKey, timeoutMs) {
  const baseUrl = shortText(config.baseURL, 300).replace(/\/+$/, '')
  const modelName = shortText(config.model, 120) || 'gpt-4o-mini'
  const tried = []
  if (!baseUrl) return { window: null, tried }

  tried.push('GET /models')
  const models = await fetchJsonWithTimeout(`${baseUrl}/models`, {
    method: 'GET',
    headers: { authorization: `Bearer ${apiKey}` },
  }, timeoutMs)
  if (models.ok) {
    const value = parseModelsResponse(models.data, modelName)
    if (value) return { window: value, tried }
  }

  // Ollama 原生接口挂在 origin 上（baseURL 通常带 /v1 后缀）。
  const origin = baseUrl.replace(/\/v\d+(?:beta\d*)?$/i, '')
  tried.push('POST /api/show')
  const show = await fetchJsonWithTimeout(`${origin}/api/show`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: modelName, name: modelName }),
  }, timeoutMs)
  if (show.ok) {
    const value = parseOllamaShowResponse(show.data)
    if (value) return { window: value, tried }
  }

  return { window: null, tried }
}

/**
 * 解析一次会话真正该用的上下文窗口，并记住来源。
 * 优先级：用户手填 > 网关自报（带缓存）> 内置表 > 兜底。
 *
 * 刻意**不再统一抬到 32k 下限**：那个下限是旧实现拿裁剪预算当窗口时的止血措施。
 * 现在手填 / 网关 / 内置表给出的都是模型的真实上限，如实采用才能让
 * pi 的 clampMaxTokensToContext 与自动压缩阈值对着真实边界工作；
 * 抬到 32k 只会让「用量条显示还很空」而模型早已拒绝请求。
 * 兜底值本身就是 32k，且纯函数已把脏值夹在 [1024, 10_000_000]。
 */
async function resolveWindowForConfig(config, apiKey, timeoutMs) {
  const configured = Number(config?.contextWindow)
  if (Number.isFinite(configured) && configured > 0) {
    return resolveContextWindow({ configured, modelName: config?.model })
  }
  const cacheKey = `${shortText(config?.baseURL, 300)}|${shortText(config?.model, 120)}`
  if (!windowProbeCache.has(cacheKey)) {
    // 缓存「探测结果」，不缓存「最终窗口」：内置表可能随版本更新。
    const { window } = await probeGatewayWindow(config, apiKey, timeoutMs)
    windowProbeCache.set(cacheKey, window)
  }
  const probed = windowProbeCache.get(cacheKey) ?? null
  return resolveContextWindow({ probed, modelName: config?.model })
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
  const cacheKey = `${shortText(config.baseURL, 300)}|${shortText(config.model, 120)}`
  windowProbeCache.delete(cacheKey)
  const { window, tried } = await probeGatewayWindow(config, apiKey, WINDOW_PROBE_TIMEOUT_MS)
  windowProbeCache.set(cacheKey, window)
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

function buildResourceLoader(sdk, settings, run, payload, deferHeavyTools) {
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
      emit(run, { type: 'delta', delta: streamEvent.delta })
    } else if (streamEvent?.type === 'thinking_delta' && typeof streamEvent.delta === 'string' && streamEvent.delta) {
      // 深度思考正文不写入会话正文（气泡），但必须完整推给渲染层：面板要把
      // 「思考过程」与「最终回答」分开呈现，思考块要能展开复盘。
      emit(run, { type: 'thinking', delta: shortText(streamEvent.delta, 500) })
    } else if (streamEvent?.type === 'thinking_start') {
      // 定界事件：渲染层靠它把连续 delta 归到同一个思考块，跨轮次不串。
      emit(run, { type: 'thinking_start' })
    } else if (streamEvent?.type === 'thinking_end') {
      emit(run, { type: 'thinking_end' })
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
  if (type === 'compaction_start') {
    emit(run, { type: 'compaction_start' })
    return
  }
  if (type === 'compaction_end') {
    emit(run, {
      type: 'compaction_end',
      text: shortText(String(event.result?.summary ?? ''), 200),
      tokensBefore: Number(event.result?.tokensBefore) || 0,
      tokensAfter: Number(event.result?.estimatedTokensAfter) || 0,
    })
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
    disposed: false,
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
      if (run.mode === 'main') {
        pushPatchRequest(run)
        // 收尾时顺手推一份占用快照：面板不必再为「刷新用量条」单独装配一次会话。
        const usage = readContextUsage(session, run)
        // 有正文被截断时旧实现照样 ok:true 静默收尾，用户只看到「回答一半突然没了」。
        // 现在把截断事实与输出预算诊断一起推给渲染层，由面板明确提示并提供「继续生成」。
        const budget = resolveOutputBudget({
          requested: run.outputBudget,
          contextWindow: usage.contextWindow,
          estimatedInput: usage.used,
        })
        emit(run, {
          type: 'settled',
          aborted: false,
          writeGate: run.writeGateHit,
          usage,
          truncated: run.lastStopReason === 'length',
          outputTokens: run.lastOutputTokens,
          outputBudget: run.outputBudget,
          outputHeadroom: budget.headroom,
          outputStarved: budget.starved,
        })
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
  const run = createRun(taskId, data, 'main')
  runs.set(taskId, run)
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
  disposeRun(run)
  return { ok: true, restored }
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
