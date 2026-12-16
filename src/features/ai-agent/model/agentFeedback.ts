/**
 * 回答反馈信号与评测集的纯函数（P2-1）。
 *
 * 目标：让「这个 agent 到底好不好」变成可度量、可回归的东西。
 *  - **信号**：每条回答一个 👍/👎，落盘为结构化元数据；
 *  - **评测集**：把差评样本（含当时的问题与工具轨迹）导出成 JSONL，
 *    供外部批量回放 —— 我们不做自动打分（那要额外烧模型调用，且结果不可信）。
 *
 * 隐私硬约束（门禁会锁）：
 *  - **绝不存回答正文**：只存问题、评分、工具轨迹与用户自己写的备注；
 *  - 问题与备注有硬长度上限，避免把整篇文档塞进反馈文件；
 *  - 反馈只落在工作区 `.topomind/ai/feedback.json`，不进 localStorage、不进日志。
 *
 * 本文件不 import 任何东西：主进程侧的同名上限常量由门禁校验一致。
 */

export const MAX_FEEDBACK_RECORDS = 500
export const MAX_FEEDBACK_QUESTION = 500
export const MAX_FEEDBACK_NOTE = 300
export const MAX_FEEDBACK_TOOL_IDS = 24

export type FeedbackRating = 'up' | 'down'

export interface FeedbackRecord {
  id: string
  /** 被评价的那条助手回答的 id；同一 messageId 只保留最新一条评价。 */
  messageId: string
  rating: FeedbackRating
  /** 触发这条回答的提问（截断到上限）；评测集靠它回放。 */
  question: string
  /** 用户可选的补充说明；不填则为空串。 */
  note: string
  agentId: string
  modelId: string
  /** 这一轮实际调用过的工具 id（去重、排序，保证可比较）。 */
  toolIds: string[]
  createdAt: number
}

export interface FeedbackStats {
  total: number
  up: number
  down: number
  /** 好评率；total 为 0 时返回 0，不返回 NaN。 */
  ratio: number
  byAgent: Record<string, { total: number; up: number; down: number }>
  byModel: Record<string, { total: number; up: number; down: number }>
}

function shortText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function bucket(map: Record<string, { total: number; up: number; down: number }>, key: string, rating: FeedbackRating) {
  const id = key || '（未知）'
  const slot = map[id] ?? { total: 0, up: 0, down: 0 }
  slot.total += 1
  slot[rating] += 1
  map[id] = slot
}

/** 单条归一化：非法评分 / 空 messageId 一律丢弃，绝不把脏数据写回主进程。 */
export function normalizeFeedbackRecord(raw: unknown, fallbackId: string): FeedbackRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const input = raw as Record<string, unknown>
  if (input.rating !== 'up' && input.rating !== 'down') return null
  const messageId = shortText(input.messageId, 120)
  if (!messageId) return null
  const id = shortText(input.id, 120) || fallbackId
  const createdAt = Number(input.createdAt)
  const toolIds = Array.isArray(input.toolIds)
    ? [...new Set(input.toolIds.filter((item): item is string => typeof item === 'string' && item.trim() !== ''))]
      .map((item) => item.trim().slice(0, 80))
      .sort()
      .slice(0, MAX_FEEDBACK_TOOL_IDS)
    : []
  return {
    id,
    messageId,
    rating: input.rating,
    question: shortText(input.question, MAX_FEEDBACK_QUESTION),
    note: shortText(input.note, MAX_FEEDBACK_NOTE),
    agentId: shortText(input.agentId, 80),
    modelId: shortText(input.modelId, 80),
    toolIds,
    createdAt: Number.isFinite(createdAt) && createdAt > 0 ? Math.round(createdAt) : 0,
  }
}

/** 列表归一化：非数组当空；id 重复只留第一条；同一 messageId 只留最后一条（用户可改评价）。 */
export function normalizeFeedbackList(raw: unknown): FeedbackRecord[] {
  if (!Array.isArray(raw)) return []
  const byMessage = new Map<string, FeedbackRecord>()
  const ids = new Set<string>()
  for (let index = 0; index < raw.length; index += 1) {
    const record = normalizeFeedbackRecord(raw[index], `feedback-${index + 1}`)
    if (!record) continue
    if (ids.has(record.id)) continue
    ids.add(record.id)
    byMessage.set(record.messageId, record)
  }
  return [...byMessage.values()].slice(0, MAX_FEEDBACK_RECORDS)
}

export function feedbackStats(records: unknown): FeedbackStats {
  const list = normalizeFeedbackList(records)
  const stats: FeedbackStats = { total: list.length, up: 0, down: 0, ratio: 0, byAgent: {}, byModel: {} }
  for (const record of list) {
    stats[record.rating] += 1
    bucket(stats.byAgent, record.agentId, record.rating)
    bucket(stats.byModel, record.modelId, record.rating)
  }
  stats.ratio = stats.total > 0 ? stats.up / stats.total : 0
  return stats
}

/**
 * 导出评测集（JSONL，一行一个用例）。
 * 默认只导出差评：好评样本对「找问题」没有信息量，需要全量时传 onlyDown=false。
 */
export function buildEvalCases(records: unknown, options?: { onlyDown?: boolean }): string {
  const onlyDown = options?.onlyDown !== false
  const list = normalizeFeedbackList(records)
    .filter((record) => !onlyDown || record.rating === 'down')
    .sort((a, b) => b.createdAt - a.createdAt)
  return list
    .map((record) => JSON.stringify({
      id: record.id,
      question: record.question,
      agentId: record.agentId,
      modelId: record.modelId,
      tools: record.toolIds,
      rating: record.rating,
      note: record.note,
      createdAt: record.createdAt,
    }))
    .join('\n')
}
