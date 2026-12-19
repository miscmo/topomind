/**
 * AI 通道（ai:* / pi:*）的共享 DTO —— 单一真源。
 *
 * 放置约定：主进程与渲染层都只认这里的形状；`src/core/ai-types.ts` 原样重导出
 * 既有 AI 类型并保留 `AI_ERROR_LABELS` 运行时表，features 侧的历史 import 路径不变。
 * 主进程侧字段名必须与此文件一一对应，变更时同步 electron/services/ai-key-store.js
 * 与 pi-agent-host.js 的 IPC 载荷。
 *
 * 本文件只允许出现可擦除的 TS 语法（type / interface），供 `node --experimental-strip-types`
 * 下的生成器与门禁直接 import。
 */

export type AiProviderType = 'openai-compatible' | 'ollama' | 'hosted'

/**
 * 一条可选大模型配置（P5）。顶层 7 个连接字段是默认模型的镜像，
 * `models[]` 才是多模型的真源；hasKey 只由主进程按 keyring 计算，不落盘。
 */
export interface AiModelProfile {
  id: string
  /** 界面上展示的名称；默认取 model 字段。 */
  name: string
  providerType: AiProviderType
  baseURL: string
  model: string
  temperature: number
  maxTokens: number
  timeoutMs: number
  contextBudget: number
  /**
   * 模型真实上下文窗口（token）。null = 「自动」，由主进程按
   * 网关探测 → 内置表 → 兜底 的顺序解析，并把来源随用量快照回传。
   * 与 contextBudget 语义不同：后者是历史裁剪预算，不是模型硬上限。
   */
  contextWindow: number | null
  hasKey: boolean
}

export type AiModelProfileInput = Omit<AiModelProfile, 'hasKey'>

/** 从主进程返回的配置：绝不包含明文 API Key，只有每项的 hasKey。 */
export interface AiPublicConfig {
  /** 以下 7 项恒等于 defaultModelId 指向的模型，供旧调用方读取。 */
  providerType: AiProviderType
  baseURL: string
  model: string
  temperature: number
  maxTokens: number
  timeoutMs: number
  contextBudget: number
  contextWindow: number | null
  hasKey: boolean
  models: AiModelProfile[]
  defaultModelId: string
}

/** 保存配置时的可选附加字段：apiKey 为空表示「不修改现有密钥」。 */
export interface AiConfigPatch extends Partial<Omit<AiPublicConfig, 'hasKey' | 'models'>> {
  apiKey?: string
  clearKey?: boolean
  /** 整份模型列表提交；主进程会归一化 id / 字段并把默认模型镜像回顶层。 */
  models?: AiModelProfileInput[]
  /** 只给指定模型写专属 Key；共享 Key 仍走 apiKey。 */
  modelKeys?: Record<string, string>
  clearModelKeys?: string[]
}

export type AiErrorCode =
  | 'no_key'
  | 'invalid_config'
  | 'unsupported_provider'
  | 'busy'
  | 'network'
  | 'timeout'
  | 'rate_limit'
  | 'bad_response'
  | 'length_truncated'
  | 'cancelled'
  | 'key_storage_unavailable'

export interface AiChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  /** 流式输出中的助手消息标记，结束后清空。 */
  streaming?: boolean
  /** S2：本轮使用的 Agent 与深度思考三态，便于事后复盘模型行为。 */
  agentId?: string
  reasoningMode?: 'off' | 'on' | 'auto'
  /** P1-2：本轮随消息发出的图片附件（data URL）。只在内存，不落盘、不进日志。 */
  images?: AiChatImage[]
}

/** 一张随消息外发的图片附件。 */
export interface AiChatImage {
  name: string
  mimeType: string
  /** 形如 data:image/png;base64,... */
  dataUrl: string
}

/**
 * S2：随会话下发的 Agent 参数（core 层不依赖 features，故独立定义）。
 * systemPrompt 是渲染层 renderPrompt() 渲染后的最终字符串，主进程只做限长
 * 与单 system 构造，不解析模板语法；这里绝不含 baseURL / apiKey（决策 9）。
 */
export interface AiChatAgentPayload {
  agentId: string
  systemPrompt: string
  /** P5：本轮生效的模型 id（会话选择 > Agent 绑定 > 全局默认，渲染层已解析）。 */
  modelId?: string
  model?: {
    model?: string
    temperature?: number
    topP?: number
    topK?: number
    maxTokens?: number
    presencePenalty?: number
  }
  /** 会话覆盖优先于 Agent 定义；渲染层已完成合并。 */
  reasoning?: {
    mode: 'off' | 'on' | 'auto'
    protocol?: string
    effort?: 'low' | 'medium' | 'high'
  }
}

/** P2：下发给模型的 function tool 定义（主进程会再做一次白名单校验）。 */
export interface AiToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

/** P2：模型返回的 tool_call；arguments 是 JSON 字符串，由渲染层解析并校验。 */
export interface AiToolCall {
  id: string
  name: string
  arguments: string
}

/** P2：assistant 回灌用的 tool_call 结构（OpenAI 兼容格式）。 */
export interface AiWireToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

/** P2：多轮消息；tool 轮次必须带 tool_call_id，assistant 轮次可只有 tool_calls。 */
export interface AiWireMessage {
  role: 'user' | 'assistant' | 'tool'
  content: string
  tool_call_id?: string
  tool_calls?: AiWireToolCall[]
}

export interface AiChunkEvent {
  taskId: string
  delta: string
  /** 主进程单调递增序号；渲染层据此丢弃重复/乱序推送。 */
  seq?: number
}

export interface AiDoneEvent {
  taskId: string
  cancelled: boolean
  seq?: number
  /** P2：本轮模型请求的工具调用；非空时渲染层执行工具并发起下一轮，而不是结束会话。 */
  toolCalls?: AiToolCall[]
}

export interface AiErrorEvent {
  taskId: string
  code: AiErrorCode
  message: string
}

export interface AiTestResult {
  ok: boolean
  code?: AiErrorCode
  message?: string
  model?: string
}

export interface AiStartResult {
  ok: boolean
  taskId?: string
  code?: AiErrorCode
  message?: string
}

/**
 * P3 / D：简版 RAG 的本地检索契约。
 * 主进程只做本地磁盘倒排检索，不联网；hits 里的 cardPath 是给渲染层做引用跳转的，
 * 由 buildContextEnvelope() 裁剪后才允许把正文片段外发给模型（§8 唯一外发组装点）。
 */
export type AiIndexScope = 'all' | 'kb' | 'room'

export interface AiIndexQuery {
  question: string
  scope?: AiIndexScope
  /** 当前房间路径（相对 kbs），用于 room / kb 范围过滤。 */
  roomPath?: string
  topK?: number
}

export interface AiIndexHit {
  ref: number
  docId: string
  cardPath: string
  title: string
  breadcrumb: string
  /** P5-r：所属节点的可读名（不是路径 id）。 */
  nodeName?: string
  /** P5-r：命中片段落在哪个块，形如「段落「首句…」」。 */
  blockLabel?: string
  /** P5-r：命中片段的短摘要，只供 UI 展示，不外发。 */
  snippet?: string
  /** 片段相对抽取全文的字符范围，供引用定位。 */
  charRange: [number, number]
  text: string
  score: number
}

export interface AiIndexMeta {
  created: boolean
  rebuiltSources: number
  removedSources: number
  totalSources: number
  totalChunks: number
  scope: AiIndexScope
  tookMs: number
  noHit: boolean
}

export interface AiIndexResult {
  ok: boolean
  code?: 'invalid_request' | 'index_unavailable'
  message?: string
  hits: AiIndexHit[]
  meta: AiIndexMeta
}

/** 只存在渲染层内存的 [ref:i] → docId 映射，不随任何请求外发。 */
export interface AiReference {
  ref: number
  docId: string
  cardPath: string
  title: string
  breadcrumb: string
  /** P5-r：用户能看懂的三层名字，全部来自主进程检索结果，渲染层不猜路径。 */
  nodeName?: string
  blockLabel?: string
  snippet?: string
  charRange: [number, number]
}

/**
 * 历史会话（P4-S）：渲染层 ↔ 主进程 pi JSONL 的 IPC 契约。
 * 只含对话正文与列表元数据；工具明细 / 变更预览 / 引用映射不落盘。
 */
export interface AiSessionMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  agentId?: string
  reasoningMode?: 'off' | 'on' | 'auto'
}

export interface AiSessionRecord {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  messages: AiSessionMessage[]
}

/** 列表只回摘要，避免把全部历史正文常驻渲染层内存。 */
export interface AiSessionSummary {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  messageCount: number
}

export interface AiSessionListResult {
  schema: string
  version: number
  sessions: AiSessionSummary[]
}

export interface AiSessionDeleteResult {
  ok: boolean
  removed: boolean
}

/**
 * 跨会话记忆文件（主进程 <workDir>/.topomind/ai/memory.json）。
 * 主进程 normalize 与 features 的 normalizeMemoryList 口径一致；IPC 只传信封。
 */
export interface AiMemoryEntry {
  id: string
  text: string
  createdAt: number
}

export interface AiMemoryFile {
  schema: string
  version: number
  entries: AiMemoryEntry[]
}

/**
 * 回答反馈文件（主进程 <workDir>/.topomind/ai/feedback.json）。
 * 只存问题、评分、工具轨迹与用户备注，绝不存回答正文。
 */
export interface AiFeedbackRecord {
  id: string
  messageId: string
  rating: 'up' | 'down'
  question: string
  note: string
  agentId: string
  modelId: string
  toolIds: string[]
  createdAt: number
}

export interface AiFeedbackFile {
  schema: string
  version: number
  records: AiFeedbackRecord[]
}
