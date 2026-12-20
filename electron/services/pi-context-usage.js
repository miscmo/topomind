/**
 * 上下文窗口占用估算（纯函数，无 import / 无 IO，门禁可在 Node 里真跑）。
 *
 * 【口径】与 pi 官方 `estimateTokens()` 完全一致：按字符数 / 4 向上取整，
 * 图片按固定 4800 字符计。这样「用量条上的已用」与 pi 自己的压缩阈值判断
 * （`shouldCompact(contextTokens, contextWindow, settings)`）不会各说各话。
 *
 * 【为什么按分类】只给一个总数字，用户无法判断「为什么满了」—— 是提示词太长、
 * 工具声明太多，还是工具结果把窗口塞爆了。分类后才能对症处理（压缩 / 换模型 /
 * 减少工具）。旧分类维度（对外保持兼容，门禁锁定）：
 *
 *   system      系统提示词（含 ResourceLoader 注入的 sections）
 *   tools       工具声明（pi 1.7.0 把 toolsAdded 写进 transcript 的 system message）
 *   messages    用户提问 + 助手回答正文 + 压缩 / 分支摘要
 *   toolResults 工具调用入参 + 工具返回结果
 *   thinking    深度思考内容
 *
 * 【buckets：UI 固定 6 分项】上下文浮窗要按产品口径固定展示 6 类：
 *   system / history / documents / tools / thinking / output。
 *   它们在同一趟字符统计里产出（buckets 字符之和 === 旧分类字符之和），
 *   再按字符权重用最大余数法把 `used` 分摊下去，保证 sum(buckets.tokens) === used。
 *   其中 documents 额外从用户消息里识别渲染层注入的「附加文档 / 引用 / 附件」信封，
 *   以及图片块（按 pi 的固定字符数计）；模型输出单列为 assistant 的正文块。
 *
 * 空闲 = contextWindow - 已用；已用超过窗口时空闲夹到 0，占比按窗口归一。
 */

/** 旧分类顺序（保留给既有门禁 / 兼容投影）。 */
export const CONTEXT_CATEGORIES = ['system', 'tools', 'messages', 'toolResults', 'thinking']

export const CONTEXT_CATEGORY_LABELS = {
  system: '提示词',
  tools: '工具声明',
  messages: '对话消息',
  toolResults: '工具调用与结果',
  thinking: '深度思考',
}

/** UI 固定 6 分项顺序（环形浮窗明细行顺序）。 */
export const CONTEXT_BUCKETS = ['system', 'history', 'documents', 'tools', 'thinking', 'output']

export const CONTEXT_BUCKET_LABELS = {
  system: 'System Prompt',
  history: '对话历史',
  documents: '附加文档/RAG',
  tools: '工具定义 & 工具返回',
  thinking: '推理内容',
  output: '模型输出',
}

const CHARS_PER_TOKEN = 4
/** 与 pi 的 ESTIMATED_IMAGE_CHARS 保持一致。 */
const ESTIMATED_IMAGE_CHARS = 4800

/**
 * 渲染层外发用户消息时注入的信封头（与 aiSelectionSnapshot / selectionContent /
 * resourceRefs 的拼装格式一一对应）。只有以信封头开头的段落才计入「附加文档/RAG」，
 * 用户自己敲的正文与选中目标元信息仍属于「对话历史」。
 */
const DOCUMENT_ENVELOPE_MARKERS = [
  '[选中目标当前内容 · ',
  '[附加文件 · ',
  '[附加引用 · ',
]
const USER_ENVELOPE_MARKERS = [
  '[选中目标 · ',
  ...DOCUMENT_ENVELOPE_MARKERS,
]

function emptyChars() {
  return { system: 0, tools: 0, messages: 0, toolResults: 0, thinking: 0 }
}

function emptyBucketChars() {
  return { system: 0, history: 0, documents: 0, tools: 0, thinking: 0, output: 0 }
}

/** 与 pi 的 estimateTextAndImageContentChars 同口径。 */
function textAndImageChars(content) {
  if (typeof content === 'string') return content.length
  if (!Array.isArray(content)) return 0
  let chars = 0
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') chars += block.text.length
    else if (block?.type === 'image') chars += ESTIMATED_IMAGE_CHARS
  }
  return chars
}

function jsonLength(value) {
  try {
    return JSON.stringify(value ?? null).length
  } catch {
    return 0
  }
}

/**
 * 把一段用户文本按信封头切成「对话历史」与「附加文档/RAG」两段字符数。
 * 字符总数严格守恒（history + documents === text.length）。
 */
function splitEnvelopeChars(text) {
  if (typeof text !== 'string' || text.length === 0) return { history: 0, documents: 0 }
  const marks = []
  for (const marker of USER_ENVELOPE_MARKERS) {
    let from = 0
    while (from < text.length) {
      const at = text.indexOf(marker, from)
      if (at === -1) break
      marks.push({ at, documents: DOCUMENT_ENVELOPE_MARKERS.includes(marker) })
      from = at + marker.length
    }
  }
  if (marks.length === 0) return { history: text.length, documents: 0 }
  marks.sort((a, b) => a.at - b.at)
  let history = 0
  let documents = 0
  let cursor = 0
  let inDocuments = false
  for (const mark of marks) {
    if (mark.at < cursor) continue
    const span = mark.at - cursor
    if (inDocuments) documents += span
    else history += span
    cursor = mark.at
    inDocuments = mark.documents
  }
  const tail = text.length - cursor
  if (inDocuments) documents += tail
  else history += tail
  return { history, documents }
}

/**
 * 把一条消息的字符数分到旧分类与 6 分项。未知 role 一律归入「对话消息 / 对话历史」，
 * 宁可高估也不漏算 —— 漏算会让用量显示「还很空」而实际已经逼近上限。
 */
function classifyMessage(message) {
  const chars = emptyChars()
  const buckets = emptyBucketChars()
  if (!message || typeof message !== 'object') return { chars, buckets }
  switch (message.role) {
    case 'system': {
      let systemChars = textAndImageChars(message.content)
      if (message.sections && typeof message.sections === 'object') {
        for (const section of Object.values(message.sections)) {
          if (typeof section === 'string') systemChars += section.length
        }
      }
      chars.system += systemChars
      buckets.system += systemChars
      if (message.toolsAdded) {
        const toolsChars = jsonLength(message.toolsAdded)
        chars.tools += toolsChars
        buckets.tools += toolsChars
      }
      return { chars, buckets }
    }
    case 'assistant': {
      const content = Array.isArray(message.content) ? message.content : []
      for (const block of content) {
        if (block?.type === 'text' && typeof block.text === 'string') {
          chars.messages += block.text.length
          buckets.output += block.text.length
        } else if (block?.type === 'thinking' && typeof block.thinking === 'string') {
          chars.thinking += block.thinking.length
          buckets.thinking += block.thinking.length
        } else if (block?.type === 'toolCall') {
          const toolChars = (typeof block.name === 'string' ? block.name.length : 0) + jsonLength(block.arguments)
          chars.toolResults += toolChars
          buckets.tools += toolChars
        }
      }
      return { chars, buckets }
    }
    case 'toolResult':
    case 'custom': {
      const toolChars = textAndImageChars(message.content)
      chars.toolResults += toolChars
      buckets.tools += toolChars
      return { chars, buckets }
    }
    case 'bashExecution': {
      // pi 的 convertToLlm 会把 excludeFromContext 的输出排除，这里必须跟着排除。
      if (message.excludeFromContext) return { chars, buckets }
      const toolChars = (message.command?.length ?? 0) + (message.output?.length ?? 0)
      chars.toolResults += toolChars
      buckets.tools += toolChars
      return { chars, buckets }
    }
    case 'branchSummary':
    case 'compactionSummary': {
      const summaryChars = typeof message.summary === 'string' ? message.summary.length : 0
      chars.messages += summaryChars
      buckets.history += summaryChars
      return { chars, buckets }
    }
    case 'user': {
      const content = message.content
      if (typeof content === 'string') {
        const split = splitEnvelopeChars(content)
        chars.messages += content.length
        buckets.history += split.history
        buckets.documents += split.documents
        return { chars, buckets }
      }
      if (!Array.isArray(content)) return { chars, buckets }
      for (const block of content) {
        if (block?.type === 'text' && typeof block.text === 'string') {
          const split = splitEnvelopeChars(block.text)
          chars.messages += block.text.length
          buckets.history += split.history
          buckets.documents += split.documents
        } else if (block?.type === 'image') {
          chars.messages += ESTIMATED_IMAGE_CHARS
          buckets.documents += ESTIMATED_IMAGE_CHARS
        }
      }
      return { chars, buckets }
    }
    default: {
      const otherChars = textAndImageChars(message.content)
      chars.messages += otherChars
      buckets.history += otherChars
      return { chars, buckets }
    }
  }
}

/** 旧分类字符统计（兼容导出；内部与 buckets 共用同一趟分类）。 */
export function classifyMessageChars(message) {
  return classifyMessage(message).chars
}

/**
 * 按字符权重把总 token 分摊到 6 个分项（最大余数法）。
 * 分摊结果是非负整数且求和严格等于 totalTokens —— UI 上 6 行明细加起来必须等于已用。
 */
function allocateBucketTokens(bucketChars, totalTokens) {
  const out = emptyBucketChars()
  if (!(totalTokens > 0)) return out
  let totalChars = 0
  for (const id of CONTEXT_BUCKETS) totalChars += bucketChars[id]
  if (!(totalChars > 0)) return out
  const remainders = []
  let assigned = 0
  for (const id of CONTEXT_BUCKETS) {
    const exact = (bucketChars[id] / totalChars) * totalTokens
    const floor = Math.floor(exact)
    out[id] = floor
    assigned += floor
    remainders.push({ id, fraction: exact - floor })
  }
  remainders.sort((a, b) => b.fraction - a.fraction
    || CONTEXT_BUCKETS.indexOf(a.id) - CONTEXT_BUCKETS.indexOf(b.id))
  let left = totalTokens - assigned
  for (let i = 0; i < remainders.length && left > 0; i += 1, left -= 1) {
    out[remainders[i].id] += 1
  }
  return out
}

/**
 * 汇总一次会话的上下文占用。
 *
 * @param {object} input
 * @param {Array<object>} input.messages 会话消息（pi 的 session.messages）
 * @param {string} [input.systemPrompt] 会话当前 systemPrompt；messages 里已有 system 消息时忽略，避免重复计
 * @param {number} input.contextWindow 模型上下文窗口（token）
 * @returns {{ contextWindow: number, used: number, free: number, categories: Array<{ id: string, label: string, tokens: number, ratio: number }>, buckets: Array<{ id: string, label: string, tokens: number }> }}
 */
export function estimateContextUsage(input) {
  const contextWindow = Math.max(1, Math.floor(Number(input?.contextWindow) || 0))
  const messages = Array.isArray(input?.messages) ? input.messages : []
  const chars = emptyChars()
  const bucketChars = emptyBucketChars()
  let hasSystemMessage = false
  for (const message of messages) {
    if (message?.role === 'system') hasSystemMessage = true
    const part = classifyMessage(message)
    for (const key of CONTEXT_CATEGORIES) chars[key] += part.chars[key]
    for (const key of CONTEXT_BUCKETS) bucketChars[key] += part.buckets[key]
  }
  if (!hasSystemMessage && typeof input?.systemPrompt === 'string') {
    chars.system += input.systemPrompt.length
    bucketChars.system += input.systemPrompt.length
  }

  const categories = CONTEXT_CATEGORIES.map((id) => ({
    id,
    label: CONTEXT_CATEGORY_LABELS[id],
    tokens: Math.ceil(chars[id] / CHARS_PER_TOKEN),
    ratio: 0,
  }))
  const used = categories.reduce((sum, item) => sum + item.tokens, 0)
  for (const item of categories) {
    item.ratio = used > 0 ? item.tokens / contextWindow : 0
  }
  const bucketTokens = allocateBucketTokens(bucketChars, used)
  const buckets = CONTEXT_BUCKETS.map((id) => ({
    id,
    label: CONTEXT_BUCKET_LABELS[id],
    tokens: bucketTokens[id],
  }))
  return {
    contextWindow,
    used,
    free: Math.max(0, contextWindow - used),
    categories,
    buckets,
  }
}
