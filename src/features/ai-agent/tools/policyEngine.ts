/**
 * 写入权限策略引擎（Phase 2 后半）：把「这个能力在当前档位下能不能自动做」
 * 收敛成纯函数，主进程写闸门与渲染层设置页共用同一份判定。
 *
 * 决策顺序（先命中先返回）：
 *  1. 能力未在注册表声明 → deny（未知能力一律拒绝，不信任工具名）；
 *  2. 只读能力（kind === 'read'）→ auto（任何档位都允许读，plan 只约束写）；
 *  3. defaultPermission === 'never' → deny（破坏性操作永不开放，档位 / 授权都不能覆盖）；
 *  4. mode === 'plan' → deny（写提案只附在回答里，不产生可提交 Patch）；
 *  5. grantedKeys 含 tool:<id> → auto（按工具粒度复用既有授权记忆）；
 *  6. mode === 'full_auto' → auto（显式开启后非破坏性写全部自动提交）；
 *  7. mode === 'accept_edits' → 低风险且可逆自动提交，其余 ask；
 *  8. mode === 'ask'（默认）→ ask。
 *
 * 提案级聚合（decideProposalPolicy）：同一批 ops 只要有一项要问就整批询问，
 * 只要有一项被拒绝就整批拒绝，全部 auto 才整批自动应用。渲染层只会拿到一个
 * 整体决策，不会在没提示用户的情况下部分写入。
 *
 * 约束：纯函数、零 IO、不 import React / window；能力元数据只读 capabilityRegistry。
 */
import type { PiPermissionMode } from '@/shared/ipc/pi-types'
import { getCapability, type CapabilityRisk } from './capabilityRegistry'

export type PermissionMode = PiPermissionMode

export type PolicyAction = 'auto' | 'ask' | 'deny'

export const DEFAULT_PERMISSION_MODE: PermissionMode = 'ask'
export const PERMISSION_MODES: readonly PermissionMode[] = ['plan', 'ask', 'accept_edits', 'full_auto']

export interface PolicyOptions {
  /** 权限档位；缺省 / 非法值一律回落 ask。 */
  mode?: unknown
  /** 已授权的审批键（tool:<capabilityId>）；`approvalKey` 可写入此数组复用。 */
  grantedKeys?: readonly string[]
}

export interface PolicyDecision {
  capabilityId: string
  action: PolicyAction
  reason: string
  mode: PermissionMode
  /** 工具级授权键；只对非 never 的写能力给出。 */
  approvalKey?: string
  risk?: CapabilityRisk
  reversible?: boolean
}

export interface ProposalPolicyDecision {
  action: PolicyAction
  reason: string
  mode: PermissionMode
  capabilityIds: string[]
  approvalKey?: string
}

const PERMISSION_MODE_SET = new Set<string>(PERMISSION_MODES)

/** 非法 / 缺失档位一律回落默认 ask，绝不因为存档脏值放宽权限。 */
export function normalizePermissionMode(value: unknown): PermissionMode {
  return typeof value === 'string' && PERMISSION_MODE_SET.has(value)
    ? value as PermissionMode
    : DEFAULT_PERMISSION_MODE
}

/** 工具级授权键：后续「本会话记住授权」与 SQLite 审批记忆都按这个键复用。 */
export function buildApprovalKey(capabilityId: string): string {
  return `tool:${capabilityId}`
}

/**
 * 审批记忆只允许记住「非 never 的写能力」的工具级键。
 * 未知能力 / 只读能力（无需授权）/ 破坏性 never / 非 `tool:` 前缀一律不可授予，
 * 主进程写 IPC 与提交时记住授权都以这份判定收口。
 */
export function isGrantableApprovalKey(value: unknown): value is string {
  if (typeof value !== 'string' || !/^tool:[a-z][a-zA-Z0-9._]*$/.test(value)) return false
  const capabilityId = value.slice(5)
  const decision = decideCapabilityPolicy(capabilityId, { mode: 'ask' })
  return decision.action !== 'deny' && decision.approvalKey === value
}

function isGranted(approvalKey: string, grantedKeys: readonly string[] | undefined): boolean {
  return Array.isArray(grantedKeys) && grantedKeys.includes(approvalKey)
}

/** 单个能力在当前档位下的决策（纯函数）。 */
export function decideCapabilityPolicy(capabilityId: string, options: PolicyOptions = {}): PolicyDecision {
  const mode = normalizePermissionMode(options?.mode)
  const id = typeof capabilityId === 'string' ? capabilityId : ''
  const capability = getCapability(id)
  if (!capability) {
    return {
      capabilityId: id,
      action: 'deny',
      reason: `未知能力：${id || '（空）'} 未在能力注册表声明，拒绝执行`,
      mode,
    }
  }
  if (capability.kind === 'read') {
    return {
      capabilityId: capability.id,
      action: 'auto',
      reason: '只读能力，无需审批',
      mode,
      risk: capability.risk,
      reversible: capability.reversible,
    }
  }
  if (capability.defaultPermission === 'never') {
    return {
      capabilityId: capability.id,
      action: 'deny',
      reason: '破坏性操作永不开放（defaultPermission: never），请改写为可审查的提案',
      mode,
      risk: capability.risk,
      reversible: capability.reversible,
    }
  }
  const approvalKey = buildApprovalKey(capability.id)
  const base = {
    capabilityId: capability.id,
    mode,
    approvalKey,
    risk: capability.risk,
    reversible: capability.reversible,
  }
  if (mode === 'plan') {
    return { ...base, action: 'deny', reason: '计划模式（plan）：写提案只附在回答里，不执行写入' }
  }
  if (isGranted(approvalKey, options?.grantedKeys)) {
    return { ...base, action: 'auto', reason: `已授权 ${approvalKey}，按已有审批记忆放行` }
  }
  if (mode === 'full_auto') {
    return { ...base, action: 'auto', reason: '完全自动模式（full_auto）：非破坏性写入自动提交' }
  }
  if (mode === 'accept_edits') {
    if (capability.risk === 'low' && capability.reversible) {
      return { ...base, action: 'auto', reason: '自动接受低风险可逆写入（accept_edits）' }
    }
    return { ...base, action: 'ask', reason: '中高风险或不可逆写入仍需要人工确认' }
  }
  return { ...base, action: 'ask', reason: '询问模式（ask）：写入前需要人工确认' }
}

/**
 * 整批提案（同一次工具循环产出的全部 ops）的聚合决策：
 * 任一 deny → deny；任一 ask → ask；全部 auto → auto。
 * 空能力列表（缺省来源，如旧 renderer 回退链路）保守走 ask，除非档位为 plan（由调用方拦截）。
 */
export function decideProposalPolicy(
  capabilityIds: readonly string[],
  options: PolicyOptions = {},
): ProposalPolicyDecision {
  const mode = normalizePermissionMode(options?.mode)
  const ids = [...new Set(Array.isArray(capabilityIds)
    ? capabilityIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [])]
  if (ids.length === 0) {
    return { action: 'ask', mode, capabilityIds: [], reason: '提案未声明能力归属，按需确认处理' }
  }
  const decisions = ids.map((id) => decideCapabilityPolicy(id, { ...options, mode }))
  const denied = decisions.find((decision) => decision.action === 'deny')
  if (denied) {
    return {
      action: 'deny',
      mode,
      capabilityIds: ids,
      reason: denied.reason,
      ...(denied.approvalKey ? { approvalKey: denied.approvalKey } : {}),
    }
  }
  const pending = decisions.filter((decision) => decision.action === 'ask')
  if (pending.length > 0) {
    return {
      action: 'ask',
      mode,
      capabilityIds: ids,
      reason: `以下能力需要确认：${pending.map((decision) => decision.capabilityId).join('、')}`,
      ...(pending[0]?.approvalKey ? { approvalKey: pending[0].approvalKey } : {}),
    }
  }
  return { action: 'auto', mode, capabilityIds: ids, reason: `策略模式 ${mode} 下全部能力可自动应用` }
}
