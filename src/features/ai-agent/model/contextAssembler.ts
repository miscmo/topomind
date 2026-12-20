/**
 * Phase 3：Context Assembler（docs/design/agent-runtime-v2.md §5.4）。
 *
 * 设计约束：
 *  - **纯函数**：不读 store、不碰 IPC / window / 磁盘，可被门禁 esbuild 打包真跑；
 *    调用方（发问组装点 / 上下文检视组装点）负责取好快照并传入。
 *  - **分层与预算**：按 §5.4 固定顺序 agent_prompt → workspace_instructions →
 *    skills_index → memory → session_summary → turn_resources → retrieval →
 *    tool_schemas 记账与裁剪；agent_prompt 永不裁，其余层超总预算时标
 *    `included:false` + `droppedReason:'over_budget'`（tokens 保留实际值，
 *    方便解释「为什么这一层没注入」）。
 *  - **逐字节兼容**：各层开关关闭（memoryEnabled=false / deferHeavyTools=false /
 *    无选中 / 无附件 / 无检索）时 systemPrompt 与旧链
 *    `withMemorySection(withToolSearchHint(...))` 完全一致。为此直接复用旧链的
 *    两个 helper 做拼接，分隔符（\n\n）与空串降级不漂移；组装器只负责分层记账与预算。
 *  - **原文 vs 外发信封分离（C10）**：manifest 只记录各层来源、token 与是否注入，
 *    绝不保存提示词 / 记忆 / 文档正文 / 附件内容；正文真源仍在 pi JSONL。
 *  - **retrieval 层**：复用 contextBuilder 的 L1/L2/L3 预算（buildContextEnvelope），
 *    kb.ask 的 buildRetrievalEnvelope 保持原样，不把后者改成第二套装配逻辑。
 */
import type { AiContextLayerId, AiContextManifest, AiContextManifestLayer } from '@/core/pi-backend'
import { memoryPromptSection, withMemorySection } from './agentMemory'
import { withToolSearchHint } from '../config/toolSearchHint'
import {
  buildContextEnvelope,
  DEFAULT_CONTEXT_BUDGET,
  estimateTokens,
  type ContextEnvelope,
  type ContextFragment,
} from './contextBuilder'

export type ContextManifest = AiContextManifest
export type ContextManifestLayer = AiContextManifestLayer

/** 优先级顺序（也是 manifest.layers 的稳定顺序）。 */
export const CONTEXT_LAYER_ORDER: readonly AiContextLayerId[] = [
  'agent_prompt',
  'workspace_instructions',
  'skills_index',
  'memory',
  'session_summary',
  'turn_resources',
  'retrieval',
  'tool_schemas',
]

/** 面板占位标签（短名，用于上下文占用条逐层展示）。 */
export const CONTEXT_LAYER_LABELS: Record<AiContextLayerId, string> = {
  agent_prompt: '提示词',
  workspace_instructions: '指令',
  skills_index: '技能',
  memory: '记忆',
  session_summary: '摘要',
  turn_resources: '引用',
  retrieval: '检索',
  tool_schemas: '工具',
}

/** 按层 id 取展示标签；未知 id 原样返回（投影数据来自旧库时也安全）。 */
export function contextLayerLabel(id: string): string {
  return CONTEXT_LAYER_LABELS[id as AiContextLayerId] ?? id
}

export const DEFAULT_CONTEXT_MANIFEST_BUDGET = 48000
export const MIN_CONTEXT_MANIFEST_BUDGET = 1024
export const MAX_CONTEXT_MANIFEST_BUDGET = 128000
/** agent_prompt 永不裁；该预算仅作 manifest 展示口径，与主进程 24000 字符上限同量级。 */
export const AGENT_PROMPT_BUDGET = 12000
/** 图片附件按 pi-context-usage 口径估算（4800 字符 / 4 = 1200 tokens/张）。 */
export const IMAGE_RESOURCE_TOKENS = 1200

/**
 * 每层的展示口径预算（ContextLayer.budget）。Phase 3 前半只强制总预算与 retrieval
 * 自身预算；分层预算先记账，留给后续按层限额时直接复用。
 */
const LAYER_BUDGETS: Record<AiContextLayerId, number> = {
  agent_prompt: AGENT_PROMPT_BUDGET,
  workspace_instructions: 4000,
  skills_index: 2000,
  memory: 8000,
  session_summary: 4000,
  turn_resources: 6000,
  retrieval: DEFAULT_CONTEXT_BUDGET,
  tool_schemas: 16000,
}

export interface ContextAssemblyMemoryInput {
  entries?: unknown
  enabled?: boolean
  source?: string
}

export interface ContextAssemblySkillItem {
  name?: string
  description?: string
  trigger?: string
}

export interface ContextAssemblyAttachment {
  name?: string
  mimeType?: string
  dataUrl?: string
  bytes?: number
}

/**
 * Phase 3：本轮附加的非图片资源（§5.5）。
 * 只取 token 估算所需的最小字段；manifest 绝不保存正文（C10）。
 */
export interface ContextAssemblyTurnResource {
  kind?: string
  injection?: string
  label?: string
  /** 纯文本文件内联内容：仅用于 token 估算，不落 manifest。 */
  text?: string
}

export interface ContextAssemblyTurnResourcesInput {
  /** 本轮选中信封（只含 [ref:i] 与可读名称，不含 docId / 路径）。 */
  selectionEnvelope?: string
  /** 选中目标的当前内容信封（已过最大字符限制）。 */
  selectionContent?: string
  attachments?: readonly ContextAssemblyAttachment[]
  /** Phase 3：统一资源模型里的纯文本文件 / ref_only 引用（图片仍走 attachments）。 */
  resources?: readonly ContextAssemblyTurnResource[]
  pinnedCount?: number
  source?: string
}

export interface ContextAssemblyRetrievalInput {
  l1?: string
  l2?: readonly ContextFragment[]
  l3?: readonly ContextFragment[]
  budget?: number
  source?: string
}

export interface ContextAssemblyToolInput {
  /** 与 exportToolSchemas() 输出同形；只为 token 估算，绝不把 schema 正文写入 manifest。 */
  definitions?: readonly unknown[]
  /** deferred 分组（重工具名），只在 deferHeavyTools 开启时经 tool_search 展开。 */
  deferred?: readonly string[]
  deferHeavyTools?: boolean
  source?: string
}

export interface ContextAssemblyInput {
  turnId: string
  /** 已由 renderPrompt 渲染好的提示词（本模块负责叠加其后各层）。 */
  agentPrompt: string
  agentSource?: string
  memory?: ContextAssemblyMemoryInput
  workspaceInstructions?: string
  /** §5.6：指令内容版本来源（如 `workspace:instructions@ab12cd34`）；缺省沿用旧口径。 */
  workspaceInstructionsSource?: string
  skillsIndex?: readonly ContextAssemblySkillItem[]
  /** §5.6：技能索引来源（可带版本哈希）；缺省 `skills:index`。 */
  skillsSource?: string
  sessionSummary?: string
  /** §5.6：压缩摘要来源（如 `session:compaction@ab12cd34`）；缺省 `session:summary`。 */
  sessionSummarySource?: string
  /**
   * §5.6：压缩摘要是否追加进 systemPrompt（缺省 true 保持旧行为）。
   * pi 自身已把最新 compaction summary 投影进会话上下文，发问链路传 false 时
   * 该层只进 manifest 记账（tokens / source），不再重复拼进 systemPrompt。
   */
  sessionSummaryInPrompt?: boolean
  turnResources?: ContextAssemblyTurnResourcesInput
  retrieval?: ContextAssemblyRetrievalInput
  toolSchemas?: ContextAssemblyToolInput
  budget?: number
  createdAt?: number
}

export interface ContextAssemblyResult {
  /** 实际写进 ChatAgentPayload.systemPrompt 的最终文本（分层拼接，兼容旧链）。 */
  systemPrompt: string
  /** 本轮注入清单：每层来源 / token / 是否注入 / 未注入原因。 */
  manifest: ContextManifest
  /** retrieval 层产出的 L1/L2/L3 信封；未提供检索输入时为 undefined。 */
  retrieval?: ContextEnvelope
}

type DroppedReason = 'disabled' | 'empty' | 'not_configured' | 'not_requested' | 'over_budget'

interface PendingLayer {
  id: AiContextLayerId
  source: string
  text: string
  tokens: number
  budget: number
  cacheable: boolean
  visibility: 'always' | 'on_demand'
  neverDrop?: boolean
  excluded?: DroppedReason
}

function shortText(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

function clampManifestBudget(value: number | undefined): number {
  const num = Number(value)
  if (!Number.isFinite(num)) return DEFAULT_CONTEXT_MANIFEST_BUDGET
  return Math.min(MAX_CONTEXT_MANIFEST_BUDGET, Math.max(MIN_CONTEXT_MANIFEST_BUDGET, Math.round(num)))
}

/** 追加段落；与旧链分隔符一致（\n\n），空 base 时不带前导分隔符。 */
function appendSection(base: string, section: string): string {
  if (!section) return base
  return base ? `${base}\n\n${section}` : section
}

function estimateAttachmentTokens(item: ContextAssemblyAttachment): number {
  const dataUrl = typeof item.dataUrl === 'string' ? item.dataUrl : ''
  if (shortText(item.mimeType, 80).startsWith('image/') || dataUrl.startsWith('data:image/')) {
    return IMAGE_RESOURCE_TOKENS
  }
  return estimateTokens(dataUrl || String(item.name ?? ''))
}

function estimateTurnResourceTokens(item: ContextAssemblyTurnResource): number {
  const kind = shortText(item.kind, 32)
  const injection = shortText(item.injection, 32)
  if (kind === 'image' || injection === 'image') return IMAGE_RESOURCE_TOKENS
  // 纯文本文件：内联内容按字符估算（正文只用于估算，不进 manifest）。
  if (injection === 'inline_text' || typeof item.text === 'string') return estimateTokens(String(item.text ?? ''))
  // ref_only：只注入定位 id 与标题，按短标签估算并留固定开销。
  return estimateTokens(shortText(item.label, 120)) + 8
}

function buildSkillsText(items: readonly ContextAssemblySkillItem[]): string {
  const lines = items
    .map((item) => {
      const name = shortText(item.name, 80)
      if (!name) return ''
      const description = shortText(item.description, 200)
      const trigger = shortText(item.trigger, 120)
      return `- ${name}${description ? `：${description}` : ''}${trigger ? `（触发：${trigger}）` : ''}`
    })
    .filter(Boolean)
  if (lines.length === 0) return ''
  // §5.6 渐进披露：索引只放元数据与取用方式；正文由 skill.read 按需读取，避免常驻上下文。
  return [
    '以下技能只在任务匹配时启用；需要时先用 skill.read 按技能名读取完整说明，再按说明工作：',
    ...lines,
  ].join('\n')
}

/**
 * 组装一轮上下文：产出最终 systemPrompt 与可解释的 ContextManifest。
 *
 * 注意：totalTokens 只统计 included 层；超预算被裁的层 tokens 仍记录原值，
 * `manifest.layers[].included === false` + `droppedReason === 'over_budget'`。
 */
export function assembleContext(input: ContextAssemblyInput): ContextAssemblyResult {
  const budget = clampManifestBudget(input.budget)
  const agentText = typeof input.agentPrompt === 'string' ? input.agentPrompt : ''
  const pending: PendingLayer[] = []

  // 1. agent_prompt：永不裁。
  pending.push({
    id: 'agent_prompt',
    source: shortText(input.agentSource, 120) || 'agent:active',
    text: agentText,
    tokens: estimateTokens(agentText),
    budget: LAYER_BUDGETS.agent_prompt,
    cacheable: true,
    visibility: 'always',
    neverDrop: true,
  })

  // 2. workspace_instructions（§5.6：工作区 / 用户级指令文件或设置页补充；无来源时如实记 not_configured）。
  const hasInstructionsInput = typeof input.workspaceInstructions === 'string'
  const instructionsText = String(input.workspaceInstructions ?? '').trim()
  pending.push({
    id: 'workspace_instructions',
    source: shortText(input.workspaceInstructionsSource, 120) || 'workspace:instructions',
    text: instructionsText,
    tokens: estimateTokens(instructionsText),
    budget: LAYER_BUDGETS.workspace_instructions,
    cacheable: true,
    visibility: 'always',
    excluded: instructionsText ? undefined : (hasInstructionsInput ? 'empty' : 'not_configured'),
  })

  // 3. skills_index（§5.6：技能索引只放名称 + 一句话描述 + 触发条件；正文经 skill.read 按需取）。
  const skillsInput = input.skillsIndex
  const hasSkillsInput = Array.isArray(skillsInput)
  const skillItems: ContextAssemblySkillItem[] = Array.isArray(skillsInput)
    ? skillsInput.filter((item): item is ContextAssemblySkillItem => Boolean(item && typeof item === 'object'))
    : []
  const skillsText = buildSkillsText(skillItems)
  pending.push({
    id: 'skills_index',
    source: shortText(input.skillsSource, 120) || 'skills:index',
    text: skillsText,
    tokens: estimateTokens(skillsText),
    budget: LAYER_BUDGETS.skills_index,
    cacheable: true,
    visibility: 'always',
    excluded: skillsText ? undefined : (hasSkillsInput ? 'empty' : 'not_configured'),
  })

  // 4. memory：关闭 / 空列表时既不改提示词，也在 manifest 里如实说明原因。
  const hasMemoryInput = input.memory !== undefined
  const memoryEnabled = input.memory?.enabled === true
  const memoryEntries = input.memory?.entries
  const memorySection = memoryPromptSection(memoryEntries, memoryEnabled)
  pending.push({
    id: 'memory',
    source: shortText(input.memory?.source, 120) || 'memory:global',
    text: memorySection,
    tokens: estimateTokens(memorySection),
    budget: LAYER_BUDGETS.memory,
    cacheable: true,
    visibility: 'always',
    excluded: !hasMemoryInput ? 'not_configured' : !memoryEnabled ? 'disabled' : (memorySection ? undefined : 'empty'),
  })

  // 5. session_summary（§5.6：最新压缩摘要；pi 已投影进会话上下文，可只记账不重复注入）。
  const hasSummaryInput = typeof input.sessionSummary === 'string'
  const summaryText = String(input.sessionSummary ?? '').trim()
  pending.push({
    id: 'session_summary',
    source: shortText(input.sessionSummarySource, 120) || 'session:summary',
    text: summaryText,
    tokens: estimateTokens(summaryText),
    budget: LAYER_BUDGETS.session_summary,
    cacheable: false,
    visibility: 'on_demand',
    excluded: summaryText ? undefined : (hasSummaryInput ? 'empty' : 'not_configured'),
  })

  // 6. turn_resources：本轮选中信封 / 选中内容 / 附件 / 附加引用（只记账，不改外发文本）。
  const turn = input.turnResources
  const selectionEnvelope = String(turn?.selectionEnvelope ?? '')
  const selectionContent = String(turn?.selectionContent ?? '')
  const attachments = Array.isArray(turn?.attachments)
    ? turn.attachments.filter((item): item is ContextAssemblyAttachment => Boolean(item && typeof item === 'object'))
    : []
  const resources = Array.isArray(turn?.resources)
    ? turn.resources.filter((item): item is ContextAssemblyTurnResource => Boolean(item && typeof item === 'object'))
    : []
  const pinnedCount = Math.max(0, Math.round(Number(turn?.pinnedCount) || 0))
  const turnParts: string[] = []
  if (selectionEnvelope) turnParts.push('selection')
  if (selectionContent) turnParts.push('selection_content')
  if (attachments.length > 0) turnParts.push(`attachments:${attachments.length}`)
  if (resources.length > 0) turnParts.push(`resources:${resources.length}`)
  if (pinnedCount > 0) turnParts.push(`pinned:${pinnedCount}`)
  const turnTokens = estimateTokens(selectionEnvelope)
    + estimateTokens(selectionContent)
    + attachments.reduce((sum, item) => sum + estimateAttachmentTokens(item), 0)
    + resources.reduce((sum, item) => sum + estimateTurnResourceTokens(item), 0)
  pending.push({
    id: 'turn_resources',
    source: shortText(turn?.source, 120) || (turnParts.length > 0 ? `turn:${turnParts.join('+')}` : 'turn:none'),
    text: [selectionEnvelope, selectionContent].filter(Boolean).join('\n\n'),
    tokens: turnTokens,
    budget: LAYER_BUDGETS.turn_resources,
    cacheable: false,
    visibility: 'always',
    excluded: turn === undefined ? 'not_requested' : (turnParts.length > 0 ? undefined : 'empty'),
  })

  // 7. retrieval：L1/L2/L3 预算并入本层（直接复用 contextBuilder.buildContextEnvelope）。
  let retrievalEnvelope: ContextEnvelope | undefined
  let retrievalExcluded: DroppedReason | undefined
  const retrievalInput = input.retrieval
  if (!retrievalInput) {
    retrievalExcluded = 'not_configured'
  } else {
    retrievalEnvelope = buildContextEnvelope({
      ...(typeof retrievalInput.l1 === 'string' ? { l1: retrievalInput.l1 } : {}),
      ...(Array.isArray(retrievalInput.l2) ? { l2: retrievalInput.l2 } : {}),
      ...(Array.isArray(retrievalInput.l3) ? { l3: retrievalInput.l3 } : {}),
      ...(typeof retrievalInput.budget === 'number' ? { budget: retrievalInput.budget } : {}),
    })
    retrievalExcluded = retrievalEnvelope.text ? undefined : 'empty'
  }
  pending.push({
    id: 'retrieval',
    source: shortText(retrievalInput?.source, 120) || 'contextBuilder:L1/L2/L3',
    text: retrievalEnvelope?.text ?? '',
    tokens: retrievalEnvelope?.usedTokens ?? 0,
    budget: retrievalEnvelope?.budget ?? LAYER_BUDGETS.retrieval,
    cacheable: false,
    visibility: 'on_demand',
    excluded: retrievalExcluded,
  })

  // 8. tool_schemas：常驻 schemas + deferred 分组（重工具经 tool_search 展开）。
  const toolInput = input.toolSchemas
  const definitions = Array.isArray(toolInput?.definitions) ? toolInput.definitions : []
  const deferred = Array.isArray(toolInput?.deferred)
    ? toolInput.deferred.map((name) => shortText(name, 80)).filter(Boolean)
    : []
  const deferHeavyTools = toolInput?.deferHeavyTools === true
  const hintText = deferHeavyTools ? withToolSearchHint('', true) : ''
  let schemaJson = ''
  if (definitions.length > 0) {
    try {
      schemaJson = JSON.stringify(definitions)
    } catch {
      schemaJson = ''
    }
  }
  const toolTokens = estimateTokens(hintText) + estimateTokens(schemaJson)
  let toolSource = shortText(toolInput?.source, 120)
  if (!toolSource) {
    toolSource = definitions.length > 0 ? `tools:${definitions.length}` : 'tools:none'
    if (deferHeavyTools) {
      toolSource += deferred.length > 0 ? `;deferred:${deferred.join(',')}` : ';tool_search'
    }
    toolSource = shortText(toolSource, 120)
  }
  pending.push({
    id: 'tool_schemas',
    source: toolSource,
    text: hintText,
    tokens: toolTokens,
    budget: LAYER_BUDGETS.tool_schemas,
    cacheable: true,
    visibility: 'always',
    excluded: toolTokens > 0 ? undefined : 'not_configured',
  })

  // 预算裁剪：按优先级逐层占位；agent_prompt 永不裁；超预算的层保留 tokens 原值并标原因。
  const layers: ContextManifestLayer[] = []
  const includedById = new Map<AiContextLayerId, boolean>()
  const layerById = new Map<AiContextLayerId, PendingLayer>()
  let used = 0
  let totalTokens = 0
  for (const layer of pending) {
    layerById.set(layer.id, layer)
    let included = !layer.excluded
    let droppedReason: DroppedReason | undefined = layer.excluded
    if (included && !layer.neverDrop && used + layer.tokens > budget) {
      included = false
      droppedReason = 'over_budget'
    }
    if (included) {
      used += layer.tokens
      totalTokens += layer.tokens
    }
    includedById.set(layer.id, included)
    layers.push({
      id: layer.id,
      source: layer.source,
      tokens: layer.tokens,
      included,
      ...(droppedReason ? { droppedReason } : {}),
    })
  }

  // 最终 systemPrompt：按旧链原顺序拼接（agent → 指令/技能/摘要 → tool hint → memory），
  // 并直接复用 withToolSearchHint / withMemorySection，确保关闭开关与空串边界逐字节一致。
  let systemPrompt = agentText
  if (includedById.get('workspace_instructions')) {
    systemPrompt = appendSection(systemPrompt, layerById.get('workspace_instructions')?.text ?? '')
  }
  if (includedById.get('skills_index')) {
    systemPrompt = appendSection(systemPrompt, layerById.get('skills_index')?.text ?? '')
  }
  if (includedById.get('session_summary') && input.sessionSummaryInPrompt !== false) {
    systemPrompt = appendSection(systemPrompt, layerById.get('session_summary')?.text ?? '')
  }
  if (includedById.get('tool_schemas') && hintText) {
    systemPrompt = withToolSearchHint(systemPrompt, true)
  }
  if (includedById.get('memory') && memorySection) {
    systemPrompt = withMemorySection(systemPrompt, memoryEntries, true)
  }

  const turnId = shortText(input.turnId, 100) || 'turn'
  const createdAtRaw = Number(input.createdAt)
  const manifest: ContextManifest = {
    turnId,
    layers,
    totalTokens,
    budget,
    ...(Number.isFinite(createdAtRaw) && createdAtRaw > 0 ? { createdAt: Math.round(createdAtRaw) } : {}),
  }
  return {
    systemPrompt,
    manifest,
    ...(retrievalEnvelope ? { retrieval: retrievalEnvelope } : {}),
  }
}
