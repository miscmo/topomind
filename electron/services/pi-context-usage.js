/**
 * 上下文窗口占用估算（纯函数，无 import / 无 IO，门禁可在 Node 里真跑）。
 *
 * 【口径】与 pi 官方 `estimateTokens()` 完全一致：按字符数 / 4 向上取整，
 * 图片按固定 4800 字符计。这样「用量条上的已用」与 pi 自己的压缩阈值判断
 * （`shouldCompact(contextTokens, contextWindow, settings)`）不会各说各话。
 *
 * 【为什么按分类】只给一个总数字，用户无法判断「为什么满了」—— 是提示词太长、
 * 工具声明太多，还是工具结果把窗口塞爆了。分类后才能对症处理（压缩 / 换模型 /
 * 减少工具）。分类维度：
 *
 *   system      系统提示词（含 ResourceLoader 注入的 sections）
 *   tools       工具声明（pi 1.7.0 把 toolsAdded 写进 transcript 的 system message）
 *   messages    用户提问 + 助手回答正文 + 压缩 / 分支摘要
 *   toolResults 工具调用入参 + 工具返回结果
 *   thinking    深度思考内容
 *
 * 空闲 = contextWindow - 已用；已用超过窗口时空闲夹到 0，占比按窗口归一。
 */

/** 分类顺序即用量条的堆叠顺序。 */
export const CONTEXT_CATEGORIES = ['system', 'tools', 'messages', 'toolResults', 'thinking']

export const CONTEXT_CATEGORY_LABELS = {
  system: '提示词',
  tools: '工具声明',
  messages: '对话消息',
  toolResults: '工具调用与结果',
  thinking: '深度思考',
}

const CHARS_PER_TOKEN = 4
/** 与 pi 的 ESTIMATED_IMAGE_CHARS 保持一致。 */
const ESTIMATED_IMAGE_CHARS = 4800

function emptyChars() {
  return { system: 0, tools: 0, messages: 0, toolResults: 0, thinking: 0 }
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
 * 把一条消息的字符数分到各分类。未知 role 一律归入「对话消息」，
 * 宁可高估也不漏算 —— 漏算会让用量条显示「还很空」而实际已经逼近上限。
 */
export function classifyMessageChars(message) {
  const out = emptyChars()
  if (!message || typeof message !== 'object') return out
  switch (message.role) {
    case 'system': {
      out.system += textAndImageChars(message.content)
      if (message.sections && typeof message.sections === 'object') {
        for (const section of Object.values(message.sections)) {
          if (typeof section === 'string') out.system += section.length
        }
      }
      if (message.toolsAdded) out.tools += jsonLength(message.toolsAdded)
      return out
    }
    case 'assistant': {
      const content = Array.isArray(message.content) ? message.content : []
      for (const block of content) {
        if (block?.type === 'text' && typeof block.text === 'string') out.messages += block.text.length
        else if (block?.type === 'thinking' && typeof block.thinking === 'string') out.thinking += block.thinking.length
        else if (block?.type === 'toolCall') {
          out.toolResults += (typeof block.name === 'string' ? block.name.length : 0) + jsonLength(block.arguments)
        }
      }
      return out
    }
    case 'toolResult':
    case 'custom': {
      out.toolResults += textAndImageChars(message.content)
      return out
    }
    case 'bashExecution': {
      // pi 的 convertToLlm 会把 excludeFromContext 的输出排除，这里必须跟着排除。
      if (message.excludeFromContext) return out
      out.toolResults += (message.command?.length ?? 0) + (message.output?.length ?? 0)
      return out
    }
    case 'branchSummary':
    case 'compactionSummary': {
      out.messages += typeof message.summary === 'string' ? message.summary.length : 0
      return out
    }
    case 'user': {
      out.messages += textAndImageChars(message.content)
      return out
    }
    default: {
      out.messages += textAndImageChars(message.content)
      return out
    }
  }
}

/**
 * 汇总一次会话的上下文占用。
 *
 * @param {object} input
 * @param {Array<object>} input.messages 会话消息（pi 的 session.messages）
 * @param {string} [input.systemPrompt] 会话当前 systemPrompt；messages 里已有 system 消息时忽略，避免重复计
 * @param {number} input.contextWindow 模型上下文窗口（token）
 * @returns {{ contextWindow: number, used: number, free: number, categories: Array<{ id: string, label: string, tokens: number, ratio: number }> }}
 */
export function estimateContextUsage(input) {
  const contextWindow = Math.max(1, Math.floor(Number(input?.contextWindow) || 0))
  const messages = Array.isArray(input?.messages) ? input.messages : []
  const chars = emptyChars()
  let hasSystemMessage = false
  for (const message of messages) {
    if (message?.role === 'system') hasSystemMessage = true
    const part = classifyMessageChars(message)
    for (const key of CONTEXT_CATEGORIES) chars[key] += part[key]
  }
  if (!hasSystemMessage && typeof input?.systemPrompt === 'string') {
    chars.system += input.systemPrompt.length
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
  return {
    contextWindow,
    used,
    free: Math.max(0, contextWindow - used),
    categories,
  }
}
