/**
 * AI 相关主进程能力的渲染侧 IPC 封装（阶段 2B 瘦身）。
 *
 * 与 db-backend.ts 同构：业务代码只通过这里访问 window.electronAPI，
 * 不直接碰 IPC、更不能在渲染进程里 fetch 外部模型端点（生产 CSP 禁止）。
 *
 * 阶段 2B 后自研 SSE 网关 / 渲染层工具循环 / sessions.json store 已物理删除：
 *  - 对话流式事件 → `pi-backend.ts` 的 `subscribePiEvent`；
 *  - 工具反向请求 → `pi-backend.ts` 的 `subscribePiToolRequest`；
 *  - 历史会话真源 → `pi-backend.ts` 的 `piSessions`（pi JSONL）；
 *  - 启动 / 停止 → `startPiRun` / `abortPiRun`。
 *
 * 本文件只保留与引擎无关的 5 类通道：配置、密钥测试、Agent 定义、跨会话记忆、本地 RAG 索引。
 * 9 个通道的 args / result 单一真源是 `src/shared/ipc/contract.ts` 的 `IpcInvokeSignatures`
 * （DTO 在 `src/shared/ipc/ai-types.ts` 与 `agent-types.ts`）：`invoke` 泛型按通道名推导，
 * 不再手写 `invoke<T>(...)` 断言。
 */
import type { ElectronAPI } from '../types/electron-api'
import type { IpcInvokeArgs, IpcInvokeChannel, IpcInvokeResult } from '../shared/ipc/contract'
import type {
  AgentConfigFile,
  AgentConfigResult,
} from '../shared/ipc/agent-types'
import type {
  AiConfigPatch,
  AiFeedbackFile,
  AiIndexQuery,
  AiIndexResult,
  AiMemoryFile,
  AiPublicConfig,
  AiTestResult,
} from '../shared/ipc/ai-types'

const getApi = (): ElectronAPI | null => {
  const w = window as Window
  return (w.electronAPI ?? null) as ElectronAPI | null
}

function requireApi(): ElectronAPI {
  const api = getApi()
  if (!api || typeof api.invoke !== 'function') {
    throw new Error('AI 网关不可用：需要 Electron 桌面环境')
  }
  return api
}

function invoke<C extends IpcInvokeChannel>(channel: C, ...args: IpcInvokeArgs<C>): Promise<IpcInvokeResult<C>> {
  const raw = requireApi().invoke as (channel: IpcInvokeChannel, ...invokeArgs: unknown[]) => Promise<unknown>
  return raw(channel, ...(args as unknown[])) as Promise<IpcInvokeResult<C>>
}

export function getAiConfig(): Promise<AiPublicConfig> {
  return invoke('ai:config:get')
}

export function saveAiConfig(patch: AiConfigPatch): Promise<AiPublicConfig> {
  return invoke('ai:config:save', patch)
}

/** P5：可指定要测试的模型 id；不传时主进程测全局默认模型。 */
export function testAiConnection(modelId?: string): Promise<AiTestResult> {
  return invoke('pi:agent:test', modelId ?? '')
}

/**
 * S1：智能体定义读写，独立 .topomind/ai/agents.json。
 * 配置本体 + 迁移回报（migration 只在读盘时返回，不落盘）。
 */
export function getAiAgentConfig(): Promise<AgentConfigResult> {
  return invoke('ai:agents:get')
}

export function saveAiAgentConfig(config: AgentConfigFile): Promise<AgentConfigFile> {
  return invoke('ai:agents:set', config)
}

/** P1-5：跨会话记忆读 / 写，独立 .topomind/ai/memory.json。 */
export function getAiMemory(): Promise<AiMemoryFile> {
  return invoke('ai:memory:get')
}

export function saveAiMemory(memory: AiMemoryFile): Promise<AiMemoryFile> {
  return invoke('ai:memory:set', memory)
}

/**
 * P2-1：回答反馈读 / 写，独立 .topomind/ai/feedback.json。
 * 只存问题、评分、工具轨迹与用户备注，**绝不存回答正文**。
 */
export function getAiFeedback(): Promise<AiFeedbackFile> {
  return invoke('ai:feedback:get')
}

export function saveAiFeedback(feedback: AiFeedbackFile): Promise<AiFeedbackFile> {
  return invoke('ai:feedback:set', feedback)
}

/**
 * P3 / D：本地简版 RAG 检索。主进程惰性建 / 增量重建索引，只读写
 * `.topomind/ai-index/`；渲染层不直接读盘、不直连外部检索服务。
 */
export function queryAiIndex(request: AiIndexQuery): Promise<AiIndexResult> {
  return invoke('ai:index:query', request)
}
