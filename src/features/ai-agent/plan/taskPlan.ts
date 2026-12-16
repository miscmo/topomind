/**
 * 任务计划（todo / plan）的纯函数层。
 *
 * 定位：模型在动手之前先把「要做哪几步」写成结构化清单，之后每完成一步就更新状态，
 * 用户在面板上能看到进度，而不是只看到一长串工具调用。
 *
 * 边界：
 *  - 纯数据模块，无 import、无 IO、无 React，可在门禁里打包真跑；
 *  - 只做「校验 + 归一」，不持有状态；状态由 agentSessionStore 持有；
 *  - 计划**不是** AgentPatch：它不碰任何业务数据、不需要人工确认、不进写闸门；
 *  - 计划只是模型自己的待办，不构成对用户的承诺，也不影响工具白名单。
 */

export type TaskPlanStatus = 'pending' | 'in_progress' | 'done' | 'skipped'

export interface TaskPlanStep {
  /** 稳定 id：模型没给就按顺序补确定性 id，保证同一份清单两次归一完全一致。 */
  id: string
  title: string
  status: TaskPlanStatus
}

/** 上限：再多就不是「计划」而是「流水账」，面板也放不下。 */
export const MAX_PLAN_STEPS = 12
export const MAX_PLAN_TITLE = 120

const STATUSES: readonly TaskPlanStatus[] = ['pending', 'in_progress', 'done', 'skipped']

function cleanTitle(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  let result = ''
  for (const char of raw) {
    const code = char.charCodeAt(0)
    if (code < 32 || code === 127) continue
    result += char
  }
  return result.trim().slice(0, MAX_PLAN_TITLE)
}

function normalizeStatus(raw: unknown): TaskPlanStatus {
  return STATUSES.includes(raw as TaskPlanStatus) ? (raw as TaskPlanStatus) : 'pending'
}

/**
 * 归一模型提交的步骤列表。
 *
 * 规则：
 *  - 必须是数组；空数组合法（表示「清空计划」），非数组抛错；
 *  - 超过 MAX_PLAN_STEPS 直接抛错 —— 静默截断会让模型以为后面的步骤也被接受了；
 *  - 标题为空的步骤丢弃；全部丢弃后返回空数组；
 *  - id 缺失 / 重复时按顺序补 `step-N`，保证确定性；
 *  - 同一时刻最多一个 in_progress：多出来的降级为 pending（模型偶尔会一次标好几个）。
 */
export function normalizeTaskPlan(raw: unknown): TaskPlanStep[] {
  if (!Array.isArray(raw)) throw new Error('steps 必须是数组')
  if (raw.length > MAX_PLAN_STEPS) throw new Error(`步骤不能超过 ${MAX_PLAN_STEPS} 条`)
  const steps: TaskPlanStep[] = []
  const usedIds = new Set<string>()
  let inProgressTaken = false
  raw.forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return
    const record = item as Record<string, unknown>
    const title = cleanTitle(record.title)
    if (!title) return
    const fallbackId = `step-${index + 1}`
    const rawId = typeof record.id === 'string' && record.id.trim() ? record.id.trim().slice(0, 64) : fallbackId
    const id = usedIds.has(rawId) ? fallbackId : rawId
    usedIds.add(id)
    let status = normalizeStatus(record.status)
    if (status === 'in_progress') {
      if (inProgressTaken) status = 'pending'
      else inProgressTaken = true
    }
    steps.push({ id, title, status })
  })
  return steps
}

export interface TaskPlanProgress {
  total: number
  done: number
  /** 0–100 的整数百分比；空计划为 0。 */
  percent: number
  /** 当前正在进行的那一步（没有则为 null）。 */
  current: TaskPlanStep | null
}

export function planProgress(steps: readonly TaskPlanStep[]): TaskPlanProgress {
  const total = steps.length
  const done = steps.filter((step) => step.status === 'done').length
  return {
    total,
    done,
    percent: total === 0 ? 0 : Math.round((done / total) * 100),
    current: steps.find((step) => step.status === 'in_progress') ?? null,
  }
}

/** 回灌给模型的一句话确认：让它知道计划已被接受，不必重复提交。 */
export function planAckText(steps: readonly TaskPlanStep[]): string {
  const progress = planProgress(steps)
  if (progress.total === 0) return JSON.stringify({ ok: true, steps: 0, note: '计划已清空' })
  return JSON.stringify({
    ok: true,
    steps: progress.total,
    done: progress.done,
    current: progress.current?.title ?? null,
    note: '计划已更新；继续执行下一步，完成后再次调用 plan.update 更新状态。',
  })
}
