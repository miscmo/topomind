/**
 * 工具只读目录（S1-2）——派生视图，运行时永不修改。
 *
 * Phase 2 起单一真源是 `tools/capabilityRegistry.ts`：本文件从 `CAPABILITIES`
 * 派生 `TOOL_CATALOG` 与可分配集合，字段形状与历史目录保持一致（id / kind / permission /
 * params / output / source / status / note），供设置页与门禁只读消费。
 *
 * 注意（§15.3）：
 *  - `params` 只是界面展示用的最小草案，不是完整 JSON Schema；
 *    真正下发给模型的 schema 由 `tools/toolSchemas.ts` 从同一声明派生，本目录**永不进 tools 请求体**；
 *  - `status` / `permission` 不再逐条手写：由声明里的 `kind + defaultPermission` 推出，
 *    新增能力只需在注册表加一条声明，目录 / schema / 注册表 / 子 Agent 子集自动同步。
 */

import {
  CAPABILITIES,
  SUB_AGENT_TOOL_IDS,
  selectAssignableIds,
  selectNeverIds,
  toCatalogEntry,
} from '../tools/capabilityRegistry'
import type {
  ToolCatalogEntry,
  ToolKind,
  ToolParam,
  ToolParamType,
  ToolPermission,
  ToolStatus,
} from '../tools/capabilityRegistry'

export type { ToolCatalogEntry, ToolKind, ToolParam, ToolParamType, ToolPermission, ToolStatus }

export const TOOL_CATALOG: readonly ToolCatalogEntry[] = CAPABILITIES.map(toCatalogEntry)

/** S3 子调用可用工具：可分配只读工具去掉两个调度元工具（定义见 capabilityRegistry）。 */
export { SUB_AGENT_TOOL_IDS }

export const TOOL_CATALOG_IDS: readonly string[] = TOOL_CATALOG.map((entry) => entry.id)

export const NEVER_TOOL_IDS: readonly string[] = selectNeverIds()

export function isCatalogToolId(value: unknown): value is string {
  return typeof value === 'string' && TOOL_CATALOG_IDS.includes(value)
}

export function isAssignableToolId(value: unknown): boolean {
  return typeof value === 'string'
    && TOOL_CATALOG_IDS.includes(value)
    && !NEVER_TOOL_IDS.includes(value)
}

/** 可分配集合（非 never）：与历史 `permission !== 'never'` 口径一致。 */
export const ASSIGNABLE_TOOL_IDS: readonly string[] = selectAssignableIds()
