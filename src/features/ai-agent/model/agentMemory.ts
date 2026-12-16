/**
 * 跨会话记忆的纯函数（P1-5）。
 *
 * 设计取舍（对标 Claude Code 的 CLAUDE.md，而不是黑盒长期记忆）：
 *  - **只由用户显式维护**：AI 不会偷偷往记忆里写东西。记忆是用户资产，
 *    必须看得见、删得掉；自动抽取一旦出错会跨会话污染每一次回答。
 *  - **只存一句话事实**：不存对话摘要、不存文档正文，避免把大段内容
 *    常驻 system prompt（每轮都要重新付费）。
 *  - **注入是纯追加**：关闭开关或列表为空时 `withMemorySection` 原样返回，
 *    一个字节都不改 —— 与 toolSearchHint 同一口径。
 *
 * 本文件不 import 任何东西：渲染层 store 与主进程 store 各自持有同名上限常量，
 * scripts/verify-ai-agent-contracts.mts 会校验两层常量完全一致。
 */

export const MAX_MEMORY_ENTRIES = 40
export const MAX_MEMORY_TEXT = 300

export interface MemoryEntry {
  id: string
  text: string
  /** 毫秒时间戳；仅用于设置页排序展示，不参与 prompt 内容。 */
  createdAt: number
}

export const MEMORY_SECTION_TITLE = '跨会话记忆（用户手动维护的长期事实）'

const MEMORY_SECTION_NOTE = '以下条目由用户在设置中维护，跨会话有效。与当前任务无关时直接忽略，不要复述，也不要声称这是你自己记住的。'

/** 单条归一化：非对象 / 空文本一律丢弃；id 缺失时用调用方给的确定性兜底 id。 */
export function normalizeMemoryEntry(raw: unknown, fallbackId: string): MemoryEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const input = raw as Record<string, unknown>
  const text = typeof input.text === 'string' ? input.text.trim() : ''
  if (!text) return null
  const id = typeof input.id === 'string' && input.id.trim() ? input.id.trim().slice(0, 80) : fallbackId
  const createdAt = Number(input.createdAt)
  return {
    id,
    text: text.slice(0, MAX_MEMORY_TEXT),
    createdAt: Number.isFinite(createdAt) && createdAt > 0 ? Math.round(createdAt) : 0,
  }
}

/**
 * 列表归一化：非数组一律当成空；id 重复 / 文本重复只保留第一条；
 * 超上限截断。对已归一化的数据幂等，因此可以安全地在注入前再跑一次。
 */
export function normalizeMemoryList(raw: unknown): MemoryEntry[] {
  if (!Array.isArray(raw)) return []
  const ids = new Set<string>()
  const texts = new Set<string>()
  const result: MemoryEntry[] = []
  for (let index = 0; index < raw.length; index += 1) {
    const entry = normalizeMemoryEntry(raw[index], `memory-${index + 1}`)
    if (!entry) continue
    if (ids.has(entry.id) || texts.has(entry.text)) continue
    ids.add(entry.id)
    texts.add(entry.text)
    result.push(entry)
    if (result.length >= MAX_MEMORY_ENTRIES) break
  }
  return result
}

/** 注入 system prompt 的记忆段落；关闭或为空时返回空串。 */
export function memoryPromptSection(entries: unknown, enabled: boolean): string {
  if (!enabled) return ''
  const list = normalizeMemoryList(entries)
  if (list.length === 0) return ''
  const lines = list.map((entry, index) => `${index + 1}. ${entry.text}`)
  return [MEMORY_SECTION_TITLE, MEMORY_SECTION_NOTE, ...lines].join('\n')
}

/** 追加记忆段落；关闭 / 空列表时逐字节返回原提示词。 */
export function withMemorySection(prompt: string, entries: unknown, enabled: boolean): string {
  const section = memoryPromptSection(entries, enabled)
  return section ? `${prompt}\n\n${section}` : prompt
}
