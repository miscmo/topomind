/**
 * AI 网关渲染侧类型的既有入口（保留历史 import 路径）。
 *
 * DTO 单一真源已迁至 `src/shared/ipc/ai-types.ts`（供 IPC 契约与渲染层共同消费，
 * 避免 shared → core 的反向依赖）；这里原样重导出并保留运行时常量 `AI_ERROR_LABELS`。
 */
import type { AiErrorCode } from '../shared/ipc/ai-types'

export type {
  AiChatAgentPayload,
  AiChatImage,
  AiChatMessage,
  AiChunkEvent,
  AiConfigPatch,
  AiDoneEvent,
  AiErrorCode,
  AiErrorEvent,
  AiIndexHit,
  AiIndexMeta,
  AiIndexQuery,
  AiIndexResult,
  AiIndexScope,
  AiModelProfile,
  AiModelProfileInput,
  AiProviderType,
  AiPublicConfig,
  AiReference,
  AiSessionDeleteResult,
  AiSessionListResult,
  AiSessionMessage,
  AiSessionRecord,
  AiSessionSummary,
  AiStartResult,
  AiTestResult,
  AiToolCall,
  AiToolDefinition,
  AiWireMessage,
  AiWireToolCall,
} from '../shared/ipc/ai-types'

export const AI_ERROR_LABELS: Record<AiErrorCode, string> = {
  no_key: '尚未配置 API Key',
  invalid_config: '配置不合法',
  unsupported_provider: '暂不支持该供应商',
  busy: '对话过多',
  network: '网络异常',
  timeout: '响应超时',
  rate_limit: '服务限流',
  bad_response: '响应解析失败',
  length_truncated: '输出被长度限制截断',
  cancelled: '已停止',
  key_storage_unavailable: '系统不支持安全存储',
}
