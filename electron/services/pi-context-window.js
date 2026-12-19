/**
 * 真实上下文窗口的解析（纯函数，无 import / 无 IO，门禁可在 Node 里真跑）。
 *
 * 【为什么需要】历史实现把 ai-key-store 的 `contextBudget`（历史裁剪预算，默认 8000）
 * 直接当成 pi 的 `model.contextWindow`。两者语义完全不同：
 *   - contextBudget  = 我们自己愿意回放多少历史（裁剪阈值）
 *   - contextWindow  = 模型一次请求能吞多少 token（硬上限，provider 拒绝超限）
 * 用裁剪预算当窗口会让 pi 的 clampMaxTokensToContext() 把输出预算夹到 1，
 * 表现为「窗口显示还很空，模型却只吐 1 个 token 就 stopReason:'length'」。
 *
 * 【四层来源，按优先级从高到低】
 *   1. configured  用户在设置页显式填写（最权威：用户比任何探测都清楚）
 *   2. gateway     网关自报：GET {baseURL}/models 里的 context_length 等字段，
 *                  Ollama 另走 POST /api/show 的 model_info["<arch>.context_length"]
 *   3. known       内置已知模型表（离线 / 网关不自报时的兜底，按模型名匹配）
 *   4. fallback    保守默认值（不做假精度，明确标成「估算」）
 *
 * 【运行时反推不在本模块】provider 返回 context_length_exceeded 只能当提示，
 * 不能当配置写回 —— 一次超限不代表窗口就是当前已用量，改配置会越改越错。
 */

/** 窗口来源 id；渲染层按它显示「来自网关 / 来自内置表 / 手动配置 / 估算默认值」。 */
export const CONTEXT_WINDOW_SOURCES = ['configured', 'gateway', 'known', 'fallback']

export const CONTEXT_WINDOW_SOURCE_LABELS = {
  configured: '手动配置',
  gateway: '来自网关',
  known: '来自内置表',
  fallback: '估算默认值',
}

/** 兜底窗口：与 pi-agent-host 既有下限一致，避免「探测不到就退回 8k」把输出夹死。 */
export const FALLBACK_CONTEXT_WINDOW = 32768

/** 合理区间：低于 1k 一定是解析脏数据，高于 10M 一定是单位错误。 */
export const MIN_CONTEXT_WINDOW = 1024
export const MAX_CONTEXT_WINDOW = 10_000_000

/**
 * 各家网关在 /models 条目里用来声明窗口的字段名。
 * 同一个字段在不同网关里含义一致（token 数），所以可以统一尝试。
 */
const WINDOW_FIELDS = [
  'context_length', // OpenRouter / vLLM / 部分 OpenAI 兼容网关
  'context_window', // 部分自建网关
  'max_context_length', // 部分自建网关
  'max_input_tokens', // OpenAI 官方 / Azure
  'max_model_len', // vLLM
  'n_ctx', // llama.cpp server
]

/** 顶层嵌套里常见的「真正装着模型数组」的位置。 */
function collectEntries(payload) {
  if (Array.isArray(payload)) return payload
  if (!payload || typeof payload !== 'object') return []
  if (Array.isArray(payload.data)) return payload.data
  if (Array.isArray(payload.models)) return payload.models
  if (Array.isArray(payload.result)) return payload.result
  return []
}

/** 只接受落在合理区间内的正整数，其余一律当「该字段不可用」。 */
function normalizeWindow(value) {
  const num = Number(value)
  if (!Number.isFinite(num) || num <= 0) return null
  const rounded = Math.round(num)
  if (rounded < MIN_CONTEXT_WINDOW || rounded > MAX_CONTEXT_WINDOW) return null
  return rounded
}

/** 从一个条目里按字段优先级取窗口。 */
function readWindowFields(entry) {
  if (!entry || typeof entry !== 'object') return null
  for (const field of WINDOW_FIELDS) {
    const direct = normalizeWindow(entry[field])
    if (direct) return direct
    // 有些网关把元信息塞在 meta / capabilities / top_provider 里。
    for (const nestKey of ['meta', 'capabilities', 'top_provider', 'info', 'model_info']) {
      const nested = entry[nestKey]
      if (nested && typeof nested === 'object') {
        const value = normalizeWindow(nested[field])
        if (value) return value
      }
    }
  }
  return null
}

/** 模型名匹配：网关常带前缀（openai/gpt-4o）或版本后缀（-2024-08-06）。 */
function sameModel(entry, modelName) {
  if (!modelName) return true // 没指定模型名时，退化成「取唯一条目 / 第一个可读条目」
  const candidates = [entry?.id, entry?.name, entry?.model, entry?.model_name]
  return candidates.some((value) => typeof value === 'string' && value === modelName)
}

/**
 * 解析 GET {baseURL}/models 的响应，取指定模型的窗口。
 *
 * @param {unknown} payload fetch().json() 的结果
 * @param {string} [modelName] 目标模型名；为空时取第一个带窗口字段的条目
 * @returns {number | null} 窗口 token 数；网关不自报或模型不在列表里时返回 null
 */
export function parseModelsResponse(payload, modelName) {
  const entries = collectEntries(payload)
  if (entries.length === 0) return null
  const name = typeof modelName === 'string' ? modelName.trim() : ''
  // 先精确匹配，避免在多模型网关里拿到邻居模型的窗口。
  for (const entry of entries) {
    if (sameModel(entry, name)) {
      const value = readWindowFields(entry)
      if (value) return value
    }
  }
  if (name) return null
  // 未指定模型名：单模型网关直接取第一个能读到的。
  for (const entry of entries) {
    const value = readWindowFields(entry)
    if (value) return value
  }
  return null
}

/**
 * 解析 Ollama 原生 POST /api/show 的响应。
 * Ollama 的 /v1/models 兼容层不带窗口，必须走原生接口，
 * 窗口藏在 model_info["<arch>.context_length"]，arch 前缀随模型而变。
 *
 * @param {unknown} payload /api/show 的 JSON
 * @returns {number | null}
 */
export function parseOllamaShowResponse(payload) {
  if (!payload || typeof payload !== 'object') return null
  const info = /** @type {Record<string, unknown>} */ (payload).model_info
  if (info && typeof info === 'object') {
    for (const [key, value] of Object.entries(info)) {
      if (!key.endsWith('.context_length') && key !== 'context_length') continue
      const window = normalizeWindow(value)
      if (window) return window
    }
  }
  // 个别版本把窗口平铺在顶层。
  return readWindowFields(payload)
}

/**
 * 内置已知模型表：网关不自报（自建 OpenAI 兼容网关、离线、Ollama 兼容层）时的兜底。
 * 只放「窗口广为人知且稳定」的条目；不确定的一律不写，交给 fallback 诚实标注。
 *
 * 匹配规则：去掉厂商前缀（openai/、qwen/）后做前缀匹配，
 * 这样 gpt-4o-2024-08-06、qwen3-32b-instruct-q4 都能落到同一档。
 */
/** @type {Array<[string, number]>} */
const KNOWN_CONTEXT_WINDOWS = [
  // OpenAI
  ['gpt-3.5-turbo', 16385],
  ['gpt-4-turbo', 128000],
  ['gpt-4o', 128000],
  ['gpt-4.1', 1047576],
  ['gpt-5', 400000],
  ['o1', 200000],
  ['o3', 200000],
  ['o4-mini', 200000],
  // Anthropic
  ['claude-3', 200000],
  ['claude-sonnet', 200000],
  ['claude-opus', 200000],
  ['claude-haiku', 200000],
  // Google
  ['gemini-1.5-pro', 2097152],
  ['gemini-2.5-pro', 1048576],
  ['gemini-2.5-flash', 1048576],
  ['gemini-2.0-flash', 1048576],
  // DeepSeek
  ['deepseek-chat', 65536],
  ['deepseek-reasoner', 65536],
  // 通义 / Qwen
  ['qwen-max', 32768],
  ['qwen-plus', 131072],
  ['qwen-turbo', 1000000],
  ['qwen3', 131072],
  ['qwen2.5', 32768],
  // 智谱 GLM
  ['glm-4-plus', 128000],
  ['glm-4.6', 200000],
  ['glm-4', 128000],
  // 月之暗面 Kimi
  ['moonshot-v1-128k', 128000],
  ['moonshot-v1-32k', 32768],
  ['kimi-k2', 256000],
  ['kimi', 128000],
  // 豆包 / 混元 / 百川 / MiniMax
  ['doubao-pro', 128000],
  ['hunyuan-turbo', 32768],
  ['ernie-4', 128000],
  ['minimax-m1', 1000000],
  // 本地常用
  ['llama-3.1', 131072],
  ['llama-3.2', 131072],
  ['llama-3.3', 131072],
  ['llama3', 8192],
  ['mistral', 32768],
  ['mixtral', 32768],
  ['gemma-3', 131072],
  ['phi-4', 16384],
]

/**
 * 按模型名查内置表。
 *
 * @param {unknown} modelName 模型名（可带厂商前缀 / 版本后缀）
 * @returns {number | null}
 */
export function lookupKnownContextWindow(modelName) {
  if (typeof modelName !== 'string') return null
  const raw = modelName.trim().toLowerCase()
  if (!raw) return null
  // 去掉厂商前缀：openai/gpt-4o → gpt-4o
  const bare = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw
  // 长 key 优先，避免 'gpt-4' 之类短前缀误吃 'gpt-4o'。
  const table = [...KNOWN_CONTEXT_WINDOWS].sort((a, b) => b[0].length - a[0].length)
  for (const [prefix, value] of table) {
    if (bare === prefix || bare.startsWith(`${prefix}-`) || bare.startsWith(`${prefix}.`)) return value
  }
  return null
}

/**
 * 合并四层来源，得出最终窗口。
 *
 * 优先级：configured > gateway > known > fallback。
 * configured / gateway / known 任一非空即采纳；全部落空才用 fallback，
 * 并在 source 上如实标注 —— UI 必须让用户知道「这个数字是估的」。
 *
 * @param {object} input
 * @param {number|string|null} [input.configured] 设置页手填值（空串 / 0 / null = 自动）
 * @param {number|null} [input.probed] 网关探测结果
 * @param {string} [input.modelName] 模型名，用于查内置表
 * @returns {{ value: number, source: 'configured'|'gateway'|'known'|'fallback' }}
 */
export function resolveContextWindow(input) {
  const configured = normalizeWindow(input?.configured)
  if (configured) return { value: configured, source: 'configured' }

  const probed = normalizeWindow(input?.probed)
  if (probed) return { value: probed, source: 'gateway' }

  const known = lookupKnownContextWindow(input?.modelName)
  if (known) return { value: known, source: 'known' }

  return { value: FALLBACK_CONTEXT_WINDOW, source: 'fallback' }
}
