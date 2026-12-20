/**
 * Phase 4（§5.8）：AI 运行失败分类与重试策略（纯函数，单一真源）。
 *
 * 七分类覆盖运行时能观察到的失败路径：模型服务异常、超时、输出截断、工具失败、
 * 审批被拒、主动取消、引擎不可用。主进程经 `electron/agent-runtime.generated.js`
 * 消费同一份映射（`npm run gen:agent-runtime`），渲染层直接 import —— 两边口径永不漂移。
 */
import type { AiFailureClass, AiFailureRetryPolicy } from '@/shared/ipc/pi-types'

export type FailureClass = AiFailureClass
export type FailureRetryPolicy = AiFailureRetryPolicy

/** 七分类枚举（顺序与 §5.8 一致，供门禁逐项校验）。 */
export const FAILURE_CLASSES: readonly FailureClass[] = [
  'provider_error',
  'timeout',
  'length_truncated',
  'tool_error',
  'approval_denied',
  'cancelled',
  'engine_unavailable',
]

const FAILURE_CLASS_SET: ReadonlySet<string> = new Set(FAILURE_CLASSES)

export const FAILURE_CLASS_LABELS: Record<FailureClass, string> = {
  provider_error: '模型服务异常',
  timeout: '响应超时',
  length_truncated: '输出被截断',
  tool_error: '工具执行失败',
  approval_denied: '审批未通过',
  cancelled: '已取消',
  engine_unavailable: 'AI 引擎不可用',
}

/**
 * 重试策略：retryable 可重试；degrade 降级处理（如引导续写）；non_retryable 重试无意义。
 * 审批被拒 / 主动取消 / 引擎不可用（未配置 Key 等）重试只会重复失败，因此不可重试。
 */
export const FAILURE_RETRY_POLICY: Record<FailureClass, FailureRetryPolicy> = {
  provider_error: 'retryable',
  timeout: 'retryable',
  length_truncated: 'degrade',
  tool_error: 'retryable',
  approval_denied: 'non_retryable',
  cancelled: 'non_retryable',
  engine_unavailable: 'non_retryable',
}

/** 已知错误码 → 失败分类（覆盖 AiErrorCode、宿主错误码与委托错误码）。 */
const CODE_FAILURE_CLASS: Record<string, FailureClass> = {
  // provider_error：模型请求失败 / 限流 / 网关异常 / 并发忙
  network: 'provider_error',
  rate_limit: 'provider_error',
  bad_response: 'provider_error',
  busy: 'provider_error',
  // timeout
  timeout: 'timeout',
  // length_truncated
  length_truncated: 'length_truncated',
  // tool_error：工具参数 / 执行 / 提交失败
  tool_error: 'tool_error',
  tool_args_invalid: 'tool_error',
  tool_not_found: 'tool_error',
  tool_unavailable: 'tool_error',
  commit_failed: 'tool_error',
  workspace_unavailable: 'tool_error',
  skill_read_failed: 'tool_error',
  // approval_denied：策略拒绝 / 审批被否决或放弃 / 委托白名单拒绝
  approval_denied: 'approval_denied',
  policy_denied: 'approval_denied',
  approval_rejected: 'approval_denied',
  approval_discarded: 'approval_denied',
  discarded: 'approval_denied',
  delegate_not_allowed: 'approval_denied',
  delegate_target_invalid: 'approval_denied',
  delegate_budget_exceeded: 'approval_denied',
  // cancelled
  cancelled: 'cancelled',
  aborted: 'cancelled',
  interrupted: 'cancelled',
  delegate_cancelled: 'cancelled',
  // engine_unavailable：引擎 / 配置 / 密钥 / 资产不可用
  engine_unavailable: 'engine_unavailable',
  delegate_unavailable: 'engine_unavailable',
  delegate_config_unavailable: 'engine_unavailable',
  assets_unavailable: 'engine_unavailable',
  no_key: 'engine_unavailable',
  invalid_config: 'engine_unavailable',
  unsupported_provider: 'engine_unavailable',
  key_storage_unavailable: 'engine_unavailable',
}

/** 未知错误码保守归入 provider_error：可重试且不会遮蔽真实故障。 */
const DEFAULT_FAILURE_CLASS: FailureClass = 'provider_error'

/**
 * 把任意错误码归一化为七分类之一。
 *
 * `delegate_<code>` 先剥离前缀递归归类（如 `delegate_timeout` → timeout、
 * `delegate_bad_response` → provider_error）；无内层明确的 `delegate_failed`
 * 按工具执行失败处理；未知错误码回落 provider_error。
 */
export function classifyFailure(code: string | null | undefined): FailureClass {
  const raw = String(code ?? '').trim().toLowerCase()
  if (!raw) return DEFAULT_FAILURE_CLASS
  const direct = CODE_FAILURE_CLASS[raw]
  if (direct) return direct
  if (raw.startsWith('delegate_')) {
    const inner = raw.slice('delegate_'.length)
    if (inner && inner !== 'failed' && inner !== 'error') {
      const mapped = CODE_FAILURE_CLASS[inner]
      if (mapped) return mapped
    }
    return 'tool_error'
  }
  if (raw.startsWith('tool_')) return 'tool_error'
  return DEFAULT_FAILURE_CLASS
}

export function isFailureClass(value: unknown): value is FailureClass {
  return typeof value === 'string' && FAILURE_CLASS_SET.has(value)
}

/** 校验持久化 / 投影里的分类值；非法或缺省返回 null（调用方按缺省处理）。 */
export function normalizeFailureClass(value: unknown): FailureClass | null {
  return isFailureClass(value) ? value : null
}

export function retryPolicyOf(failureClass: FailureClass | string | null | undefined): FailureRetryPolicy {
  if (isFailureClass(failureClass)) return FAILURE_RETRY_POLICY[failureClass]
  return 'non_retryable'
}

export function failureClassLabel(failureClass: FailureClass | string | null | undefined): string {
  if (isFailureClass(failureClass)) return FAILURE_CLASS_LABELS[failureClass]
  return '未知错误'
}
