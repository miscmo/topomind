/**
 * AI 会话的纯 UI 偏好（P0 字号 + S1 深度思考三态 + 工具轮次上限）。
 *
 * 与 themeStore 同口径：全局界面偏好、不绑工作区、只存枚举字符串到
 * localStorage（绝不放大段内容，项目已有 base64 撑爆 localStorage 的教训）。
 * 不进主进程 ai/config.json —— 不需要跨进程、不需要加密、也不该触发 IPC 审计。
 *
 * 深度思考的优先级（docs/design §15.7）：**会话覆盖 > Agent 定义 > 全局默认**。
 * reasoningMode 为 null 表示「跟随当前 Agent 定义」，三态按钮会写入具体值；
 * 「恢复为该 Agent 默认」把值清回 null。非法存档值一律回落，不抛错。
 *
 * maxToolRounds：一次提问允许模型连续调用工具的轮数。早期 P2 写死 3 轮，
 * 复杂检索任务常被截断；这里改为用户可调，默认 20 轮，并保留 1..50 的
 * 硬夹取作为防止模型无限自问自答 / 上下文膨胀的安全阀。
 */
import { create } from 'zustand'
import {
  isReasoningMode,
  isReasoningProtocol,
  type ReasoningMode,
  type ReasoningProtocol,
} from '../config/agentTypes'
import { normalizePermissionMode, type PermissionMode } from '../tools/policyEngine'

export type AiChatFontSize = 'small' | 'medium' | 'large'

export const DEFAULT_AI_CHAT_FONT_SIZE: AiChatFontSize = 'medium'

export const AI_CHAT_FONT_SIZE_OPTIONS: ReadonlyArray<{ value: AiChatFontSize; label: string; hint: string }> = [
  { value: 'small', label: '小', hint: '紧凑' },
  { value: 'medium', label: '中', hint: '默认' },
  { value: 'large', label: '大', hint: '接近旧版' },
]

/** 默认 20 轮：覆盖绝大多数多跳检索 / 分批处理任务；50 是防跑飞的硬上限。 */
export const DEFAULT_MAX_TOOL_ROUNDS = 20
export const MAX_TOOL_ROUNDS_LIMIT = 50
/** 设置页按钮组档位；数值本身仍由 normalizeMaxToolRounds 统一校验。 */
export const MAX_TOOL_ROUNDS_OPTIONS: readonly number[] = [5, 10, 20, 30, 50]

/**
 * Phase 2：写入权限档位展示文案；值域与 tools/policyEngine 的 PERMISSION_MODES 保持一致。
 * full_auto 默认不可用，设置页必须二次确认后才写入。
 */
export const PERMISSION_MODE_OPTIONS: ReadonlyArray<{ value: PermissionMode; label: string; hint: string }> = [
  { value: 'plan', label: '计划', hint: '只读：写建议只写在回答里，不产生可提交变更' },
  { value: 'ask', label: '询问', hint: '默认：每次写入先展示变更预览，确认后才落库' },
  { value: 'accept_edits', label: '低风险自动', hint: '仅低风险可逆写入（草稿 / 润色 / 大纲）自动应用，其余仍询问' },
  { value: 'full_auto', label: '完全自动', hint: '所有非破坏性写入自动应用，需显式确认开启' },
]

const FONT_KEY = 'topomind:ai-chat-font-size'
const REASONING_MODE_KEY = 'topomind:ai-reasoning-mode'
const REASONING_PROTOCOL_KEY = 'topomind:ai-reasoning-protocol'
const MAX_TOOL_ROUNDS_KEY = 'topomind:ai-max-tool-rounds'
const PERMISSION_MODE_KEY = 'topomind:ai-permission-mode'
const SESSION_MODEL_ID_KEY = 'topomind:ai-session-model-id'
const AUTO_COMPACT_KEY = 'topomind:ai-auto-compact'
const CACHE_WARMING_KEY = 'topomind:ai-cache-warming'
const TOOL_SEARCH_KEY = 'topomind:ai-tool-search'
const DELEGATE_MODEL_KEY = 'topomind:ai-delegate-model'
const MEMORY_KEY = 'topomind:ai-memory-enabled'

/** pi 官方缓存预热档位：off / streaming（仅流式期间）/ idle（空闲时也保活）。 */
export type AiCacheWarmingMode = 'off' | 'streaming' | 'idle'

/**
 * 默认 idle：读完回答再追问是聊天场景的常态，而 system prompt + 工具声明每轮完全固定，
 * 正是 prompt 缓存收益最高的地方。是否真的发预热请求由 pi 自己按
 * warmCost / missCost / 续聊概率判断，我们只负责把档位透传。
 */
export const DEFAULT_CACHE_WARMING: AiCacheWarmingMode = 'idle'

export const CACHE_WARMING_OPTIONS: ReadonlyArray<{ value: AiCacheWarmingMode; label: string; hint: string }> = [
  { value: 'off', label: '关', hint: '不保活 prompt 缓存' },
  { value: 'streaming', label: '流式中', hint: '只在模型输出期间保活缓存' },
  { value: 'idle', label: '空闲时', hint: '读完回答后也保活缓存，追问更快更省' },
]

function normalizeCacheWarming(value: unknown): AiCacheWarmingMode {
  return value === 'off' || value === 'streaming' || value === 'idle' ? value : DEFAULT_CACHE_WARMING
}

/** 非数字 / 越界 / NaN 一律夹回合法区间，非法存档不抛错。 */
export function normalizeMaxToolRounds(value: unknown): number {
  const raw = typeof value === 'string' && value.trim() === '' ? null : value
  const num = typeof raw === 'number' ? raw : Number(raw)
  if (raw === null || raw === undefined || !Number.isFinite(num)) return DEFAULT_MAX_TOOL_ROUNDS
  return Math.min(MAX_TOOL_ROUNDS_LIMIT, Math.max(1, Math.round(num)))
}

function normalizeFont(value: unknown): AiChatFontSize {
  return value === 'small' || value === 'medium' || value === 'large'
    ? value
    : DEFAULT_AI_CHAT_FONT_SIZE
}

/** null = 跟随 Agent 定义。存档里只有 'off' / 'on' / 'auto' 三个合法值。 */
function normalizeReasoningMode(value: unknown): ReasoningMode | null {
  return isReasoningMode(value) ? value : null
}

function normalizeReasoningProtocol(value: unknown): ReasoningProtocol {
  return isReasoningProtocol(value) ? value : 'auto'
}

function read(key: string): string | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function write(key: string, value: string | null) {
  if (typeof window === 'undefined') return
  try {
    if (value === null) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, value)
  } catch {
    // 隐私模式 / 配额不足时降级为「本次会话有效」，不阻断设置操作。
  }
}

interface AgentPreferencesState {
  fontSize: AiChatFontSize
  reasoningMode: ReasoningMode | null
  reasoningProtocol: ReasoningProtocol
  maxToolRounds: number
  /** Phase 2：写入权限档位（plan / ask / accept_edits / full_auto），默认 ask。 */
  permissionMode: PermissionMode
  /** P5：对话界面临时选择的模型 id；null = 跟随 Agent 绑定 / 全局默认。只存短 id。 */
  sessionModelId: string | null
  /**
   * 是否开启 pi 官方自动压缩（超过模型阈值时由 pi 自己压缩历史）。
   * 默认开启：长会话不压缩会直接撞上下文窗口，表现为「回答半截就没了」。
   */
  autoCompact: boolean
  /** pi 官方 prompt 缓存预热档位。 */
  cacheWarming: AiCacheWarmingMode
  /**
   * 是否把重工具（画板 / HTML 卡片 / CardSpec）改为延迟暴露，交给 pi 官方 tool_search 按需加载。
   * 默认开启：这三个工具的声明占了全部工具声明的近四成，却不是每轮都要用。
   */
  deferHeavyTools: boolean
  /**
   * P1-4：子委托统一走这个模型（通常选便宜快的）；null = 跟随子 Agent 自己的绑定。
   * 只存短 id：模型被删 / 换工作区时回落，不留死链。
   */
  delegateModelId: string | null
  /**
   * P1-5：是否把用户维护的跨会话记忆注入 system prompt。
   * 默认开启：记忆只有几十到几百字，收益远大于成本；关闭后提示词逐字节回到旧行为。
   */
  memoryEnabled: boolean
  setFontSize: (size: AiChatFontSize) => void
  setReasoningMode: (mode: ReasoningMode | null) => void
  setReasoningProtocol: (protocol: ReasoningProtocol) => void
  setMaxToolRounds: (rounds: number) => void
  setPermissionMode: (mode: PermissionMode) => void
  setSessionModelId: (id: string | null) => void
  setAutoCompact: (enabled: boolean) => void
  setCacheWarming: (mode: AiCacheWarmingMode) => void
  setDeferHeavyTools: (enabled: boolean) => void
  setDelegateModelId: (id: string | null) => void
  setMemoryEnabled: (enabled: boolean) => void
}

export const useAgentPreferencesStore = create<AgentPreferencesState>((set) => ({
  fontSize: normalizeFont(read(FONT_KEY)),
  reasoningMode: normalizeReasoningMode(read(REASONING_MODE_KEY)),
  reasoningProtocol: normalizeReasoningProtocol(read(REASONING_PROTOCOL_KEY)),
  maxToolRounds: normalizeMaxToolRounds(read(MAX_TOOL_ROUNDS_KEY)),
  permissionMode: normalizePermissionMode(read(PERMISSION_MODE_KEY)),
  sessionModelId: read(SESSION_MODEL_ID_KEY),
  autoCompact: read(AUTO_COMPACT_KEY) !== 'false',
  cacheWarming: normalizeCacheWarming(read(CACHE_WARMING_KEY)),
  deferHeavyTools: read(TOOL_SEARCH_KEY) !== 'false',
  delegateModelId: read(DELEGATE_MODEL_KEY) || null,
  memoryEnabled: read(MEMORY_KEY) !== 'false',

  setFontSize: (size) => {
    const next = normalizeFont(size)
    write(FONT_KEY, next)
    set({ fontSize: next })
  },

  setReasoningMode: (mode) => {
    const next = normalizeReasoningMode(mode)
    write(REASONING_MODE_KEY, next)
    set({ reasoningMode: next })
  },

  setReasoningProtocol: (protocol) => {
    const next = normalizeReasoningProtocol(protocol)
    write(REASONING_PROTOCOL_KEY, next)
    set({ reasoningProtocol: next })
  },

  setMaxToolRounds: (rounds) => {
    const next = normalizeMaxToolRounds(rounds)
    write(MAX_TOOL_ROUNDS_KEY, String(next))
    set({ maxToolRounds: next })
  },

  setPermissionMode: (mode) => {
    const next = normalizePermissionMode(mode)
    write(PERMISSION_MODE_KEY, next)
    set({ permissionMode: next })
  },

  setSessionModelId: (id) => {
    // 只存 id 字符串；模型被删 / 换了工作区时由 resolveModelId 回落默认，不留死链。
    const next = id && id.trim() ? id.trim().slice(0, 80) : null
    write(SESSION_MODEL_ID_KEY, next)
    set({ sessionModelId: next })
  },

  setAutoCompact: (enabled) => {
    const next = Boolean(enabled)
    write(AUTO_COMPACT_KEY, String(next))
    set({ autoCompact: next })
  },

  setCacheWarming: (mode) => {
    const next = normalizeCacheWarming(mode)
    write(CACHE_WARMING_KEY, next)
    set({ cacheWarming: next })
  },

  setDelegateModelId: (id) => {
    const next = id && id.trim() ? id.trim().slice(0, 80) : null
    write(DELEGATE_MODEL_KEY, next)
    set({ delegateModelId: next })
  },

  setMemoryEnabled: (enabled) => {
    const next = Boolean(enabled)
    write(MEMORY_KEY, String(next))
    set({ memoryEnabled: next })
  },

  setDeferHeavyTools: (enabled) => {
    const next = Boolean(enabled)
    write(TOOL_SEARCH_KEY, String(next))
    set({ deferHeavyTools: next })
  },
}))
