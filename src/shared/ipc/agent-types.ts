/**
 * Agent 定义 / AgentConfigFile 的共享 DTO —— 单一真源。
 *
 * 唯一设计来源：docs/design/native-ai-agent-design.md §15.8。
 * 字段与 electron/services/ai-agent-store.js 的 normalize 一一对应；
 * 类型定义放在 shared/ipc，供 IPC 契约（ai:agents:get / set）与 features 共同消费。
 * `src/features/ai-agent/config/agentTypes.ts` 原样重导出本文件，历史 import 路径不变。
 *
 * 三条不可协商的约束：
 *  1. 不含 baseURL / apiKeyRef —— 连接配置只有一个全局来源（决策 9）；
 *  2. 不用索引签名 —— 防止未知字段（尤其是密钥）被悄悄塞进来；
 *  3. 未知 version 抛错且不回写（对齐 normalizeCardSpecContent）。
 *
 * 本文件只允许出现可擦除的 TS 语法（type / interface）。
 */

export type AgentKind = 'orchestrator' | 'sub'
export type ReasoningMode = 'off' | 'on' | 'auto'
export type ReasoningEffort = 'low' | 'medium' | 'high'

export type ReasoningProtocol =
  | 'auto'
  | 'volcengine.thinking'
  | 'openai.reasoning_effort'
  | 'qwen.enable_thinking'
  | 'ollama.think'
  | 'openrouter.reasoning'
  | 'gemini.thinking_config'

export type PromptVarId =
  | 'nodeTitle'
  | 'roomPath'
  | 'selectedNodes'
  | 'activeTab'
  | 'documentTitle'
  | 'documentSummary'
  | 'linkedDocuments'
  | 'date'
  | 'tools'

export interface AgentModelConfig {
  /** 留空 = 继承全局 config.json 的 model。 */
  model?: string
  temperature?: number
  topP?: number
  /** 非 OpenAI Chat Completions 标准字段，仅能力位允许时才发送。 */
  topK?: number
  maxTokens?: number
  presencePenalty?: number
  reasoning: {
    mode: ReasoningMode
    protocol: ReasoningProtocol
    effort?: ReasoningEffort
  }
}

export interface AgentDefinition {
  schema: 'topomind.agent-definition'
  version: 1
  id: string
  name: string
  description: string
  kind: AgentKind
  /** 可含 {{var}}，变量必须在 promptVars 中声明。 */
  systemPrompt: string
  promptVars: PromptVarId[]
  model: AgentModelConfig
  /** P5：绑定到模型列表里的具体配置；留空 = 跟随全局默认，对话界面仍可临时覆盖。 */
  modelId?: string
  /** 只能引用 toolCatalog 中的 id，且不得包含 never 组。 */
  toolIds: string[]
  /**
   * 该 Agent 已见过的内置工具集版本；缺省视为 0（最老）。
   *
   * 主进程读盘时据此补齐「尚未见过的版本」新增的工具 —— 老工作区升级后
   * 不会因为 agents.json 是旧快照而拿不到新工具（实测：11 月落盘的配置里
   * 没有 card.html，AI 直接回答「我调用不了写 HTML 节点的工具」）。
   * 迁移只补新增，绝不重开用户手动关掉的旧工具。
   */
  toolIdsVersion?: number
  enabled: boolean
  origin: 'template' | 'user'
  templateId?: string
  tags?: string[]
}

/**
 * 主进程读盘时做工具集迁移的如实回报（只在 getConfig 返回值里，不落盘）。
 *
 * 旧实现把失效 id 静默丢弃，用户既拿不到新工具，也不知道自己配的东西已经失效。
 */
export interface AgentMigrationReport {
  /** 本次自动补齐的工具 id。 */
  added: string[]
  /** 旧 id → 新 id 的改名映射（老配置里的 node.style 现在叫 node.template）。 */
  renamed: Array<{ from: string; to: string }>
  /** 已不在目录里、被丢弃的 id。 */
  dropped: string[]
  /** 一并补进 systemPrompt 的规范段落对应的工具 id。 */
  promptPatched: string[]
}

export interface AgentConfigFile {
  schema: 'topomind.agent-config'
  version: 1
  agents: AgentDefinition[]
  /** 有且仅有一个 kind:'orchestrator' 的 Agent。 */
  orchestratorId: string
  /** S3 调度白名单；S1 / S2 只做展示。 */
  allowedSubAgentIds: string[]
}

/** getAiAgentConfig 的实际返回：配置本体 + 迁移回报。 */
export interface AgentConfigResult extends AgentConfigFile {
  migration?: AgentMigrationReport
}
