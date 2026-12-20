/**
 * Phase 4（§5.7）：Task 服务 —— 子任务并发 / 预算 / 取消树 / 结果归档真源（纯逻辑）。
 *
 * 取代 agentDelegation.ts 里的模块级散变量：并发槽上限、每主任务委托预算、
 * 取消级联（含子任务树）与任务记录归档统一由本服务管理；agentDelegation 只做
 * 1:1 兼容接线（沿用原有委托语义与工具白名单），DelegationCard 只读 TaskRecord 投影。
 *
 * 任务状态机：queued → running → succeeded | failed | cancelled
 * （queued 期间被取消直接落 cancelled；终态一旦写入不再被 finish 覆盖。）
 */
import type { FailureClass } from './failureClass'
import { classifyFailure } from './failureClass'

export const MAX_PARALLEL_TASKS = 3
export const MAX_TASKS_PER_PARENT = 4
export const MAX_ARCHIVED_TASKS = 20

export type AgentTaskStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'

export interface TaskBudget {
  tokens?: number
  ms?: number
}

/** §5.7 TaskSpec：发起一次子任务所需的全部输入（isolation：in_memory / fork）。 */
export interface TaskSpec {
  parentRunId?: string
  agentId: string
  goal: string
  tools: string[]
  modelId?: string
  maxRounds: number
  budget: TaskBudget
  isolation: 'in_memory' | 'fork'
}

/** §5.7 TaskRecord：任务归档记录（含审计字段），供 UI 只读投影与门禁校验。 */
export interface TaskRecord {
  id: string
  status: AgentTaskStatus
  parentTaskId?: string
  summary?: string
  parentRunId?: string
  agentId: string
  goal: string
  tools: string[]
  modelId?: string
  maxRounds: number
  isolation: 'in_memory' | 'fork'
  budgetMs?: number
  createdAt: number
  startedAt?: number
  finishedAt?: number
  elapsedMs?: number
  rounds?: number
  toolIds?: string[]
  failureClass?: FailureClass
  code?: string
  error?: string
}

export type TaskLifecycleType =
  | 'task_queued'
  | 'task_started'
  | 'task_succeeded'
  | 'task_failed'
  | 'task_cancelled'

/** 任务生命周期事件（不含任务正文；供写 RunEvent 与门禁断言）。 */
export interface TaskLifecycleEvent {
  type: TaskLifecycleType
  taskId: string
  status: AgentTaskStatus
  agentId: string
  at: number
  parentTaskId?: string
  parentRunId?: string
  failureClass?: FailureClass
  summary?: string
}

export type TaskTerminalStatus = 'succeeded' | 'failed' | 'cancelled'

export interface TaskOutcome {
  status: TaskTerminalStatus
  summary?: string
  failureClass?: FailureClass
  code?: string
  error?: string
  rounds?: number
  toolIds?: string[]
}

export interface TaskServiceOptions {
  maxParallel?: number
  maxPerParent?: number
  maxArchived?: number
  idPrefix?: string
  now?: () => number
}

export interface TaskService {
  readonly maxParallel: number
  readonly maxPerParent: number
  list(): TaskRecord[]
  get(taskId: string): TaskRecord | undefined
  activeTaskIds(): string[]
  activeCount(): number
  queuedCount(): number
  /** 每个主任务（parentRunId）独立预算；省略 key 时按全局桶（兼容旧调用）。 */
  budgetUsed(parentRunId?: string): number
  budgetExhausted(parentRunId?: string): boolean
  consumeBudget(parentRunId?: string): boolean
  resetBudget(parentRunId?: string): void
  create(spec: TaskSpec, options?: { parentTaskId?: string }): TaskRecord
  acquireSlot(taskId: string): Promise<boolean>
  releaseSlot(taskId: string): void
  finish(taskId: string, outcome: TaskOutcome): TaskRecord | null
  cancel(taskId: string): string[]
  /** 只取消某个主 run 名下的未终态委托（多会话后台并行时互不影响）。 */
  cancelByParent(parentRunId: string): string[]
  cancelAll(): string[]
  onCancel(taskId: string, handler: (taskId: string) => void): void
  subscribe(listener: (event: TaskLifecycleEvent) => void): () => void
}

function isTerminalStatus(status: AgentTaskStatus): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled'
}

export function createTaskService(options: TaskServiceOptions = {}): TaskService {
  const maxParallel = Math.max(1, Math.floor(Number(options.maxParallel) || MAX_PARALLEL_TASKS))
  const maxPerParent = Math.max(1, Math.floor(Number(options.maxPerParent) || MAX_TASKS_PER_PARENT))
  const maxArchived = Math.max(1, Math.floor(Number(options.maxArchived) || MAX_ARCHIVED_TASKS))
  const idPrefix = typeof options.idPrefix === 'string' && options.idPrefix ? options.idPrefix : 'task-'
  const now = typeof options.now === 'function' ? options.now : () => Date.now()

  const tasks = new Map<string, TaskRecord>()
  const cancelHandlers = new Map<string, (taskId: string) => void>()
  const listeners = new Set<(event: TaskLifecycleEvent) => void>()
  const waiters: Array<{ taskId: string; resolve: () => void }> = []
  const heldSlots = new Set<string>()
  let inUse = 0
  /** 每主任务（parentRunId → 已用次数）；空串为未声明主任务的兼容桶。 */
  const budgetByParent = new Map<string, number>()
  let sequence = 0

  function emitEvent(event: TaskLifecycleEvent): void {
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch {
        // 订阅者异常不影响任务生命周期。
      }
    }
  }

  function snapshot(task: TaskRecord): TaskRecord {
    return {
      ...task,
      tools: [...task.tools],
      ...(task.toolIds ? { toolIds: [...task.toolIds] } : {}),
    }
  }

  /** 归档只保留最近 maxArchived 条终态记录；未终态任务永不裁剪。 */
  function pruneArchived(): void {
    const finished = [...tasks.values()].filter((task) => isTerminalStatus(task.status))
    if (finished.length <= maxArchived) return
    for (const task of finished.slice(0, finished.length - maxArchived)) {
      tasks.delete(task.id)
      cancelHandlers.delete(task.id)
    }
  }

  function create(spec: TaskSpec, createOptions?: { parentTaskId?: string }): TaskRecord {
    sequence += 1
    const createdAt = now()
    const id = `${idPrefix}${createdAt.toString(36)}-${sequence.toString(36)}`
    const budgetMs = Number(spec.budget?.ms)
    const record: TaskRecord = {
      id,
      status: 'queued',
      agentId: spec.agentId,
      goal: spec.goal,
      tools: Array.isArray(spec.tools) ? [...spec.tools] : [],
      maxRounds: Math.max(0, Math.floor(Number(spec.maxRounds) || 0)),
      isolation: spec.isolation === 'fork' ? 'fork' : 'in_memory',
      createdAt,
      ...(createOptions?.parentTaskId ? { parentTaskId: createOptions.parentTaskId } : {}),
      ...(spec.parentRunId ? { parentRunId: spec.parentRunId } : {}),
      ...(spec.modelId ? { modelId: spec.modelId } : {}),
      ...(Number.isFinite(budgetMs) && budgetMs > 0 ? { budgetMs } : {}),
    }
    tasks.set(id, record)
    emitEvent({
      type: 'task_queued',
      taskId: id,
      status: 'queued',
      agentId: record.agentId,
      at: createdAt,
      ...(record.parentTaskId ? { parentTaskId: record.parentTaskId } : {}),
      ...(record.parentRunId ? { parentRunId: record.parentRunId } : {}),
    })
    return snapshot(record)
  }

  function get(taskId: string): TaskRecord | undefined {
    const task = tasks.get(taskId)
    return task ? snapshot(task) : undefined
  }

  function list(): TaskRecord[] {
    return [...tasks.values()].map(snapshot)
  }

  function activeTaskIds(): string[] {
    return [...tasks.values()].filter((task) => !isTerminalStatus(task.status)).map((task) => task.id)
  }

  function queuedCount(): number {
    return [...tasks.values()].filter((task) => task.status === 'queued').length
  }

  function budgetKey(parentRunId?: string): string {
    return typeof parentRunId === 'string' && parentRunId ? parentRunId : ''
  }

  function budgetUsed(parentRunId?: string): number {
    return budgetByParent.get(budgetKey(parentRunId)) ?? 0
  }

  function budgetExhausted(parentRunId?: string): boolean {
    return budgetUsed(parentRunId) >= maxPerParent
  }

  function consumeBudget(parentRunId?: string): boolean {
    const key = budgetKey(parentRunId)
    const used = budgetByParent.get(key) ?? 0
    if (used >= maxPerParent) return false
    budgetByParent.set(key, used + 1)
    return true
  }

  function resetBudget(parentRunId?: string): void {
    if (parentRunId === undefined) budgetByParent.clear()
    else budgetByParent.delete(budgetKey(parentRunId))
  }

  async function acquireSlot(taskId: string): Promise<boolean> {
    for (;;) {
      const task = tasks.get(taskId)
      if (!task || task.status !== 'queued') return false
      if (inUse < maxParallel) {
        inUse += 1
        heldSlots.add(taskId)
        const at = now()
        task.status = 'running'
        task.startedAt = at
        emitEvent({
          type: 'task_started',
          taskId,
          status: 'running',
          agentId: task.agentId,
          at,
          ...(task.parentTaskId ? { parentTaskId: task.parentTaskId } : {}),
          ...(task.parentRunId ? { parentRunId: task.parentRunId } : {}),
        })
        return true
      }
      await new Promise<void>((resolve) => { waiters.push({ taskId, resolve }) })
    }
  }

  /** 唤醒下一个仍在排队的等待者（跳过已取消 / 已结束的等待者，唤醒后由其自行退出）。 */
  function wakeNextWaiter(): void {
    while (waiters.length > 0) {
      const entry = waiters.shift() as { taskId: string; resolve: () => void }
      const task = tasks.get(entry.taskId)
      entry.resolve()
      if (task && task.status === 'queued') return
    }
  }

  /** 取消排队中的任务时立刻唤醒对应等待者，避免已取消的任务继续占着 Promise。 */
  function dropWaiter(taskId: string): void {
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      if (waiters[index].taskId !== taskId) continue
      const [entry] = waiters.splice(index, 1)
      entry.resolve()
    }
  }

  function releaseSlot(taskId: string): void {
    if (!heldSlots.delete(taskId)) return
    inUse = Math.max(0, inUse - 1)
    wakeNextWaiter()
  }

  function onCancel(taskId: string, handler: (taskId: string) => void): void {
    if (!tasks.has(taskId)) return
    cancelHandlers.set(taskId, handler)
  }

  function finish(taskId: string, outcome: TaskOutcome): TaskRecord | null {
    const task = tasks.get(taskId)
    if (!task) return null
    // 终态（例如已被 cancel / cancelAll 取消）不可被迟到的执行结果覆盖。
    if (isTerminalStatus(task.status)) return snapshot(task)
    const status: TaskTerminalStatus = outcome.status === 'succeeded'
      ? 'succeeded'
      : outcome.status === 'cancelled' ? 'cancelled' : 'failed'
    const at = now()
    task.status = status
    task.finishedAt = at
    task.elapsedMs = Math.max(0, at - (task.startedAt ?? task.createdAt))
    if (typeof outcome.summary === 'string') task.summary = outcome.summary
    if (typeof outcome.rounds === 'number') task.rounds = outcome.rounds
    if (Array.isArray(outcome.toolIds)) task.toolIds = [...outcome.toolIds]
    if (status === 'failed') {
      task.failureClass = outcome.failureClass ?? classifyFailure(outcome.code)
      if (outcome.code) task.code = outcome.code
      if (outcome.error) task.error = outcome.error
    } else if (status === 'cancelled') {
      task.failureClass = outcome.failureClass ?? 'cancelled'
      if (outcome.code) task.code = outcome.code
      if (outcome.error) task.error = outcome.error
    }
    const type: TaskLifecycleType = status === 'succeeded'
      ? 'task_succeeded'
      : status === 'cancelled' ? 'task_cancelled' : 'task_failed'
    emitEvent({
      type,
      taskId,
      status,
      agentId: task.agentId,
      at,
      ...(task.parentTaskId ? { parentTaskId: task.parentTaskId } : {}),
      ...(task.failureClass ? { failureClass: task.failureClass } : {}),
      ...(task.summary ? { summary: task.summary } : {}),
    })
    cancelHandlers.delete(taskId)
    pruneArchived()
    return snapshot(task)
  }

  /** 取消单个任务及其全部后代：触发登记的取消回调（如 abort 子会话），返回被取消的 id 列表。 */
  function cancel(taskId: string): string[] {
    if (!tasks.has(taskId)) return []
    const targets: string[] = []
    const queue = [taskId]
    const seen = new Set<string>()
    while (queue.length > 0) {
      const current = queue.shift() as string
      if (seen.has(current)) continue
      seen.add(current)
      const task = tasks.get(current)
      if (!task) continue
      if (!isTerminalStatus(task.status)) targets.push(current)
      for (const other of tasks.values()) {
        if (other.parentTaskId === current && !seen.has(other.id)) queue.push(other.id)
      }
    }
    if (targets.length === 0) return []
    const at = now()
    const cancelled: string[] = []
    for (const id of targets) {
      const task = tasks.get(id)
      if (!task || isTerminalStatus(task.status)) continue
      task.status = 'cancelled'
      task.finishedAt = at
      task.elapsedMs = Math.max(0, at - (task.startedAt ?? task.createdAt))
      task.failureClass = 'cancelled'
      emitEvent({
        type: 'task_cancelled',
        taskId: id,
        status: 'cancelled',
        agentId: task.agentId,
        at,
        ...(task.parentTaskId ? { parentTaskId: task.parentTaskId } : {}),
        failureClass: 'cancelled',
      })
      cancelled.push(id)
      dropWaiter(id)
      const handler = cancelHandlers.get(id)
      cancelHandlers.delete(id)
      if (handler) {
        try {
          handler(id)
        } catch {
          // 取消回调异常不阻断级联。
        }
      }
    }
    pruneArchived()
    return cancelled
  }

  /** 只取消某一个主 run 名下的未终态任务（含其取消树）；其它并发会话的委托不受影响。 */
  function cancelByParent(parentRunId: string): string[] {
    const parent = typeof parentRunId === 'string' ? parentRunId : ''
    if (!parent) return []
    const ids = [...tasks.values()]
      .filter((task) => task.parentRunId === parent && !isTerminalStatus(task.status))
      .map((task) => task.id)
    const cancelled: string[] = []
    for (const id of ids) {
      for (const item of cancel(id)) {
        if (!cancelled.includes(item)) cancelled.push(item)
      }
    }
    return cancelled
  }

  /** 取消全部未终态任务（退出 / 工作区切换等需要全量收敛的场景）。 */
  function cancelAll(): string[] {
    const ids = [...tasks.values()].filter((task) => !isTerminalStatus(task.status)).map((task) => task.id)
    const cancelled: string[] = []
    for (const id of ids) {
      for (const item of cancel(id)) {
        if (!cancelled.includes(item)) cancelled.push(item)
      }
    }
    return cancelled
  }

  function subscribe(listener: (event: TaskLifecycleEvent) => void): () => void {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  return {
    maxParallel,
    maxPerParent,
    list,
    get,
    activeTaskIds,
    activeCount: () => activeTaskIds().length,
    queuedCount,
    budgetUsed,
    budgetExhausted,
    consumeBudget,
    resetBudget,
    create,
    acquireSlot,
    releaseSlot,
    finish,
    cancel,
    cancelByParent,
    cancelAll,
    onCancel,
    subscribe,
  }
}
