/**
 * P2：下发给模型的完整 function JSON Schema（派生视图）。
 *
 * Phase 2 起 schema 的声明真源是 `capabilityRegistry.ts` 的 `CAPABILITIES`；
 * 本文件只做只读派生，保持既有导出形状不变，供 `toolRegistry.ts`、渲染层与门禁使用。
 * 目录（`config/toolCatalog.ts`）同样由注册表派生，**永不进发给模型的 tools 请求体**（§15.3）。
 *
 * 纯数据模块，不 import React / window / IO，供门禁 esbuild 打包真跑。
 */

import { CAPABILITIES } from './capabilityRegistry'

type Schema = Record<string, unknown>

export interface ToolSchemaEntry {
  description: string
  parameters: Schema
}

export const TOOL_SCHEMAS: Readonly<Record<string, ToolSchemaEntry>> = Object.freeze(
  Object.fromEntries(
    CAPABILITIES
      .filter((entry) => entry.defaultPermission !== 'never')
      .map((entry) => [entry.id, { description: entry.description, parameters: entry.parameters }]),
  ),
)

export const TOOL_SCHEMA_IDS: readonly string[] = Object.keys(TOOL_SCHEMAS).sort()
