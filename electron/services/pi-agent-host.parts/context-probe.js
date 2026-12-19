/**
 * pi-agent-host 伴生模块 · 上下文窗口探测与窗口解析。
 *
 * 从 electron/services/pi-agent-host.js 拆出：只负责「向网关只读探测上下文窗口
 * + 进程内按 baseURL|model 缓存 + 最终窗口解析」，不接触会话 / 流式事件 / 写闸门。
 * 保留模块级 windowProbeCache：探测结果需要在设置页探测、建会话、状态查询之间共享。
 * 门禁读取宿主文件时由 scripts/lib/source-galaxy.mjs 自动拼接本目录。
 */
import {
  parseModelsResponse,
  parseOllamaShowResponse,
  resolveContextWindow,
} from '../pi-context-window.js'

export function shortText(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : ''
}

export function errorMessage(error) {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

/**
 * 探测结果缓存（进程内）：key = baseURL|model。
 * 窗口是模型的静态属性，同一次运行里反复探测纯属浪费；用户改配置后 key 变化自动失效。
 */
const windowProbeCache = new Map()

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
export async function resolveWindowForConfig(config, apiKey, timeoutMs) {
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
 * 设置页「自动探测」用：清掉缓存拿最新探测结果，并把结果写回缓存。
 * 只读、不写配置；调用方 probePiContextWindow 负责拼装返回体。
 */
export async function probeGatewayContextWindow(config, apiKey, timeoutMs) {
  const cacheKey = `${shortText(config?.baseURL, 300)}|${shortText(config?.model, 120)}`
  windowProbeCache.delete(cacheKey)
  const { window, tried } = await probeGatewayWindow(config, apiKey, timeoutMs)
  windowProbeCache.set(cacheKey, window)
  return { window, tried }
}
