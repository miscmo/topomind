/**
 * AgentDefinition v1 / AgentConfigFile v1 —— S1-1 类型契约（运行时入口）。
 *
 * 唯一设计来源：docs/design/native-ai-agent-design.md §15.8。
 * 本文件是**纯类型 + 编译期常量**：零 IO、零 React、零运行时副作用，
 * 主进程 electron/services/ai-agent-store.js 的 normalize 必须与字段一一对应。
 *
 * 类型（AgentDefinition / AgentConfigFile 等）的单一真源在
 * `src/shared/ipc/agent-types.ts`（供 IPC 契约与 features 共同消费），这里原样重导出
 * 以保持既有 import 路径；常量、枚举表与校验函数仍留在本文件。
 */
import type {
  AgentModelConfig,
  PromptVarId,
  ReasoningMode,
  ReasoningProtocol,
} from '../../../shared/ipc/agent-types'

export type {
  AgentConfigFile,
  AgentConfigResult,
  AgentDefinition,
  AgentKind,
  AgentMigrationReport,
  AgentModelConfig,
  PromptVarId,
  ReasoningEffort,
  ReasoningMode,
  ReasoningProtocol,
} from '../../../shared/ipc/agent-types'

export const AGENT_DEFINITION_SCHEMA = 'topomind.agent-definition'
export const AGENT_DEFINITION_VERSION = 1
export const AGENT_CONFIG_SCHEMA = 'topomind.agent-config'
export const AGENT_CONFIG_VERSION = 1

/** 白名单变量表：renderPrompt 只认这里的 id，值一律由 buildContextEnvelope() 提供。 */
export const PROMPT_VAR_IDS: readonly PromptVarId[] = [
  'nodeTitle', 'roomPath', 'selectedNodes', 'activeTab',
  'documentTitle', 'documentSummary', 'linkedDocuments', 'date', 'tools',
]

export const PROMPT_VAR_LABELS: Readonly<Record<PromptVarId, string>> = {
  nodeTitle: '当前节点标题',
  roomPath: '房间路径',
  selectedNodes: '选中节点',
  activeTab: '当前标签页',
  documentTitle: '当前文档标题',
  documentSummary: '当前文档摘要',
  linkedDocuments: '关联文档',
  date: '日期',
  tools: '可用工具清单（仅元数据）',
}

export const REASONING_PROTOCOLS: readonly ReasoningProtocol[] = [
  'auto', 'volcengine.thinking', 'openai.reasoning_effort',
  'qwen.enable_thinking', 'ollama.think', 'openrouter.reasoning',
  'gemini.thinking_config',
]

export const REASONING_PROTOCOL_LABELS: Readonly<Record<ReasoningProtocol, string>> = {
  auto: '自动识别',
  'volcengine.thinking': '火山方舟 thinking',
  'openai.reasoning_effort': 'OpenAI reasoning_effort',
  'qwen.enable_thinking': 'Qwen / SiliconFlow enable_thinking',
  'ollama.think': 'Ollama think',
  'openrouter.reasoning': 'OpenRouter reasoning',
  'gemini.thinking_config': 'Gemini thinking_config',
}

export const REASONING_MODE_OPTIONS: ReadonlyArray<{ value: ReasoningMode; label: string; hint: string }> = [
  { value: 'auto', label: '自动', hint: '按供应商能力表匹配，识别不到就按普通模式发送' },
  { value: 'on', label: '开启', hint: '手动开启深度思考' },
  { value: 'off', label: '关闭', hint: '不发送任何推理字段' },
]

/** 字段级约束：S1-1 只声明，校验实现在 S1-4 的主进程 normalize。 */
export const AGENT_LIMITS = {
  systemPromptMax: 8000,
  nameMax: 60,
  descriptionMax: 200,
  maxAgents: 50,
  maxTags: 8,
  tagMax: 24,
  maxToolIds: 32,
} as const

export const AGENT_ERROR_CODES = [
  'agent_version_invalid',
  'agent_prompt_too_long',
  'agent_tool_unknown',
  'agent_orchestrator_invalid',
  'agent_duplicate_id',
  'agent_invalid_shape',
] as const

export type AgentErrorCode = (typeof AGENT_ERROR_CODES)[number]

export const AGENT_ERROR_LABELS: Readonly<Record<AgentErrorCode, string>> = {
  agent_version_invalid: 'Agent 配置版本不兼容',
  agent_prompt_too_long: '系统提示词过长',
  agent_tool_unknown: '引用了未登记的工具',
  agent_orchestrator_invalid: '必须有且仅有一个总调度 Agent',
  agent_duplicate_id: 'Agent id 重复',
  agent_invalid_shape: 'Agent 定义不合法',
}

export const DEFAULT_REASONING: Readonly<AgentModelConfig['reasoning']> = {
  mode: 'auto',
  protocol: 'auto',
}

export const DEFAULT_AGENT_MODEL: Readonly<AgentModelConfig> = {
  reasoning: DEFAULT_REASONING,
}

export function isPromptVarId(value: unknown): value is PromptVarId {
  return typeof value === 'string' && (PROMPT_VAR_IDS as readonly string[]).includes(value)
}

export function isReasoningMode(value: unknown): value is ReasoningMode {
  return value === 'off' || value === 'on' || value === 'auto'
}

export function isReasoningProtocol(value: unknown): value is ReasoningProtocol {
  return typeof value === 'string' && (REASONING_PROTOCOLS as readonly string[]).includes(value)
}
