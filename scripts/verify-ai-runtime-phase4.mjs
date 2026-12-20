/**
 * Phase 4 行为测试（§5.7 Task 服务 + §5.8 失败分类 / 最小 checkpoint 恢复）。
 *
 * 无头真跑（不启动 Electron）：
 *  - 生成物与真源逐字一致，且导出失败分类纯函数（主进程 / 渲染层同源）；
 *  - 失败分类矩阵：七分类枚举顺序 / 中文标签 / 重试策略、错误码全映射、
 *    delegate_* 剥前缀、未知码保守回落、非法值归一化；
 *  - Task 服务真跑：queued → running → 终态状态机、并发槽 3 与等待队列唤醒、
 *    排队取消即刻退出、每主任务预算 4 与重置、终态不可覆盖、取消树级联与回调、
 *    cancelAll、生命周期事件序列、终态归档裁剪；
 *  - 主进程投影：recordRunFinish 落 failureClass、markInterruptedRuns 追加分类、
 *    sessionView 返回 runs[].failureClass 与最小 checkpoint recovery（含待审提案）；
 *  - 渲染层：hydrate 恢复 / 清空 recovery、fail 附带 failureClass、面板错误条与恢复条、
 *    委托卡片状态 / 失败分类、静态接线（host / run-store / pi-types / store / adapter / panel）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  FAILURE_CLASSES,
  FAILURE_CLASS_LABELS,
  FAILURE_RETRY_POLICY,
  classifyFailure,
  failureClassLabel,
  isFailureClass,
  normalizeFailureClass,
  retryPolicyOf,
} from '../electron/agent-runtime.generated.js'
import { closeAllDatabases } from '../electron/db/connection.js'
import { createAiRunStore } from '../electron/services/ai-run-store.js'
import { buildGeneratedJs, GENERATED_PATH } from './gen-agent-runtime.mts'

const { build } = await import('esbuild')
const { readFile } = await import('node:fs/promises')

const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
const readSource = (relativePath) => fs.readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8')

async function loadBundle(relativePath) {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(relativePath, import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
  })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

let checks = 0
async function check(name, fn) {
  await fn()
  checks += 1
  console.log(`  ok  ${name}`)
}

const roots = []
function workDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tm-runtime-${prefix}-`))
  roots.push(dir)
  return dir
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))
const taskSpec = (overrides = {}) => ({
  agentId: 'analyst',
  goal: '整理图谱摘要',
  tools: ['graph.read', 'document.read'],
  maxRounds: 2,
  budget: { ms: 1000 },
  isolation: 'in_memory',
  ...overrides,
})

try {
  const failureModule = await loadBundle('../src/features/ai-agent/model/failureClass.ts')
  const taskModule = await loadBundle('../src/features/ai-agent/model/agentTaskService.ts')

  await check('生成物与真源逐字一致，且导出失败分类符号', async () => {
    const built = await buildGeneratedJs()
    const disk = await readFile(GENERATED_PATH, 'utf8')
    assert.equal(disk, built, '请运行 npm run gen:agent-runtime')
    for (const symbol of ['classifyFailure', 'FAILURE_CLASSES', 'FAILURE_CLASS_LABELS', 'FAILURE_RETRY_POLICY', 'retryPolicyOf', 'failureClassLabel', 'normalizeFailureClass']) {
      assert.ok(disk.includes(symbol), `生成物缺少 ${symbol}`)
    }
    const genSource = stripComments(readSource('../scripts/gen-agent-runtime.mts'))
    assert.ok(genSource.includes('model/failureClass'))
  })

  await check('失败分类矩阵：七分类 / 标签 / 重试策略 / 错误码映射 / 委托前缀 / 未知回落', () => {
    assert.deepEqual([...FAILURE_CLASSES], [
      'provider_error', 'timeout', 'length_truncated', 'tool_error', 'approval_denied', 'cancelled', 'engine_unavailable',
    ])
    assert.equal(FAILURE_CLASS_LABELS.provider_error, '模型服务异常')
    assert.equal(FAILURE_CLASS_LABELS.length_truncated, '输出被截断')
    assert.equal(FAILURE_CLASS_LABELS.engine_unavailable, 'AI 引擎不可用')
    assert.equal(Object.keys(FAILURE_CLASS_LABELS).length, 7)
    for (const cls of FAILURE_CLASSES) assert.ok(FAILURE_RETRY_POLICY[cls], `缺少 ${cls} 重试策略`)
    assert.equal(retryPolicyOf('provider_error'), 'retryable')
    assert.equal(retryPolicyOf('timeout'), 'retryable')
    assert.equal(retryPolicyOf('tool_error'), 'retryable')
    assert.equal(retryPolicyOf('length_truncated'), 'degrade')
    assert.equal(retryPolicyOf('approval_denied'), 'non_retryable')
    assert.equal(retryPolicyOf('cancelled'), 'non_retryable')
    assert.equal(retryPolicyOf('engine_unavailable'), 'non_retryable')
    assert.equal(retryPolicyOf('not-a-class'), 'non_retryable')

    const cases = {
      network: 'provider_error', rate_limit: 'provider_error', bad_response: 'provider_error', busy: 'provider_error',
      timeout: 'timeout',
      length_truncated: 'length_truncated',
      tool_error: 'tool_error', tool_args_invalid: 'tool_error', tool_not_found: 'tool_error', tool_custom: 'tool_error',
      approval_denied: 'approval_denied', policy_denied: 'approval_denied', approval_rejected: 'approval_denied',
      discarded: 'approval_denied', delegate_not_allowed: 'approval_denied', delegate_budget_exceeded: 'approval_denied',
      cancelled: 'cancelled', aborted: 'cancelled', interrupted: 'cancelled', delegate_cancelled: 'cancelled',
      engine_unavailable: 'engine_unavailable', no_key: 'engine_unavailable', invalid_config: 'engine_unavailable',
      unsupported_provider: 'engine_unavailable', key_storage_unavailable: 'engine_unavailable',
      delegate_timeout: 'timeout', delegate_bad_response: 'provider_error', delegate_rate_limit: 'provider_error',
      delegate_failed: 'tool_error', delegate_error: 'tool_error', DELEGATE_TIMEOUT: 'timeout',
      E_NET: 'provider_error', '': 'provider_error', mystery: 'provider_error',
    }
    for (const [code, expected] of Object.entries(cases)) {
      assert.equal(classifyFailure(code), expected, `classifyFailure(${JSON.stringify(code)})`)
      assert.equal(failureModule.classifyFailure(code), expected, `渲染层与生成物口径一致：${code}`)
    }
    assert.equal(classifyFailure(null), 'provider_error')
    assert.equal(classifyFailure(undefined), 'provider_error')
    assert.equal(isFailureClass('timeout'), true)
    assert.equal(isFailureClass('nope'), false)
    assert.equal(normalizeFailureClass('approval_denied'), 'approval_denied')
    assert.equal(normalizeFailureClass('bogus'), null)
    assert.equal(normalizeFailureClass(undefined), null)
    assert.equal(failureClassLabel('length_truncated'), '输出被截断')
    assert.equal(failureClassLabel('bogus'), '未知错误')
    assert.equal(failureModule.failureClassLabel('timeout'), '响应超时')
  })

  await check('Task 服务状态机与生命周期事件：queued → running → succeeded（终态不可覆盖）', async () => {
    const service = taskModule.createTaskService({ idPrefix: 'ai-sub-' })
    assert.equal(service.maxParallel, 3)
    assert.equal(service.maxPerParent, 4)
    assert.equal(taskModule.MAX_PARALLEL_TASKS, 3)
    assert.equal(taskModule.MAX_TASKS_PER_PARENT, 4)
    assert.equal(taskModule.MAX_ARCHIVED_TASKS, 20)
    const events = []
    const unsubscribe = service.subscribe((event) => events.push(event))
    const record = service.create(taskSpec({ modelId: 'cheap-model', parentRunId: 'run-1' }), { parentTaskId: 'parent-task' })
    assert.ok(record.id.startsWith('ai-sub-'))
    assert.equal(record.status, 'queued')
    assert.equal(record.parentTaskId, 'parent-task')
    assert.equal(record.parentRunId, 'run-1')
    assert.equal(record.modelId, 'cheap-model')
    assert.equal(record.budgetMs, 1000)
    assert.equal(record.isolation, 'in_memory')
    assert.equal(service.queuedCount(), 1)
    assert.equal(service.activeCount(), 1)

    assert.equal(await service.acquireSlot(record.id), true)
    const running = service.get(record.id)
    assert.equal(running.status, 'running')
    assert.ok(running.startedAt > 0)

    const finished = service.finish(record.id, {
      status: 'succeeded',
      summary: '摘要完成',
      rounds: 2,
      toolIds: ['graph.read'],
    })
    assert.equal(finished.status, 'succeeded')
    assert.equal(finished.summary, '摘要完成')
    assert.equal(finished.rounds, 2)
    assert.deepEqual(finished.toolIds, ['graph.read'])
    assert.ok(finished.finishedAt >= finished.startedAt)

    // 终态不可被迟到的失败 / 取消覆盖，也不再追加事件。
    const eventCount = events.length
    const late = service.finish(record.id, { status: 'failed', code: 'delegate_timeout', error: '迟到' })
    assert.equal(late.status, 'succeeded')
    assert.equal(events.length, eventCount)
    assert.deepEqual(service.cancel(record.id), [])
    assert.equal(service.get(record.id).status, 'succeeded')
    assert.deepEqual(events.map((event) => event.type), ['task_queued', 'task_started', 'task_succeeded'])
    unsubscribe()
  })

  await check('Task 服务并发槽：上限 3、第 4 个排队、释放后按序唤醒；排队取消立即退出', async () => {
    const service = taskModule.createTaskService()
    const tasks = [1, 2, 3, 4].map((index) => service.create(taskSpec({ goal: `任务${index}` })))
    const pending = tasks.map((task) => service.acquireSlot(task.id))
    assert.deepEqual(await Promise.all(pending.slice(0, 3)), [true, true, true])
    let fourthResolved = false
    let fourthValue = null
    pending[3].then((value) => { fourthResolved = true; fourthValue = value })
    await tick()
    assert.equal(fourthResolved, false)
    assert.equal(service.queuedCount(), 1)
    service.releaseSlot(tasks[0].id)
    assert.equal(await pending[3], true)
    assert.equal(fourthResolved, true)
    assert.equal(fourthValue, true)
    assert.equal(service.queuedCount(), 0)
    assert.equal(service.get(tasks[3].id).status, 'running')
    for (const task of tasks) service.releaseSlot(task.id)

    // 排队中被取消：取消即刻唤醒等待者并让其退出（不占槽、不泄漏 Promise）。
    const single = taskModule.createTaskService({ maxParallel: 1 })
    const a = single.create(taskSpec({ goal: 'A' }))
    const b = single.create(taskSpec({ goal: 'B' }))
    assert.equal(await single.acquireSlot(a.id), true)
    const waiting = single.acquireSlot(b.id)
    assert.deepEqual(single.cancel(b.id), [b.id])
    assert.equal(await waiting, false)
    assert.equal(single.get(b.id).status, 'cancelled')
    assert.equal(single.get(b.id).failureClass, 'cancelled')
    single.releaseSlot(a.id)
  })

  await check('Task 服务预算：每主任务 4 次、耗尽拒绝、resetBudget 重置；map 字段不被外部篡改', async () => {
    const service = taskModule.createTaskService()
    for (let index = 0; index < 4; index += 1) {
      assert.equal(service.consumeBudget(), true)
      assert.equal(service.budgetUsed(), index + 1)
    }
    assert.equal(service.budgetExhausted(), true)
    assert.equal(service.consumeBudget(), false)
    assert.equal(service.budgetUsed(), 4)
    service.resetBudget()
    assert.equal(service.budgetUsed(), 0)
    assert.equal(service.budgetExhausted(), false)
    assert.equal(service.consumeBudget(), true)

    // 每主任务预算隔离：run-a 耗尽不影响 run-b；resetBudget(run-a) 只清 run-a。
    const perParent = taskModule.createTaskService()
    for (let index = 0; index < 4; index += 1) assert.equal(perParent.consumeBudget('run-a'), true)
    assert.equal(perParent.consumeBudget('run-a'), false)
    assert.equal(perParent.consumeBudget('run-b'), true)
    assert.equal(perParent.budgetUsed('run-a'), 4)
    assert.equal(perParent.budgetUsed('run-b'), 1)
    perParent.resetBudget('run-a')
    assert.equal(perParent.budgetUsed('run-a'), 0)
    assert.equal(perParent.budgetUsed('run-b'), 1)

    const record = service.create(taskSpec({ tools: ['graph.read'] }))
    const snapshot = service.get(record.id)
    snapshot.tools.push('hacked')
    snapshot.status = 'failed'
    assert.deepEqual(service.get(record.id).tools, ['graph.read'])
    assert.equal(service.get(record.id).status, 'queued')
  })

  await check('Task 服务失败分类与取消树：父 → 子 → 孙级联、回调触发一次、无关任务不受影响', async () => {
    const service = taskModule.createTaskService({ idPrefix: 'ai-sub-' })
    const events = []
    service.subscribe((event) => events.push(event))
    // 失败分类：无显式分类时按错误码推导；显式分类优先；终态不可覆盖。
    const classifier = taskModule.createTaskService()
    const failedTask = classifier.create(taskSpec({ goal: '失败任务' }))
    assert.equal(await classifier.acquireSlot(failedTask.id), true)
    const failed = classifier.finish(failedTask.id, { status: 'failed', code: 'delegate_not_allowed', error: '白名单外' })
    assert.equal(failed.status, 'failed')
    assert.equal(failed.failureClass, 'approval_denied')
    assert.equal(failed.code, 'delegate_not_allowed')
    const explicit = classifier.create(taskSpec({ goal: '显式分类' }))
    assert.equal(await classifier.acquireSlot(explicit.id), true)
    const failedExplicit = classifier.finish(explicit.id, { status: 'failed', code: 'whatever', failureClass: 'engine_unavailable' })
    assert.equal(failedExplicit.failureClass, 'engine_unavailable')
    assert.equal(classifier.finish(explicit.id, { status: 'cancelled' }).status, 'failed')
    const cancelledTask = classifier.create(taskSpec({ goal: '取消终态' }))
    assert.equal(await classifier.acquireSlot(cancelledTask.id), true)
    const cancelledOutcome = classifier.finish(cancelledTask.id, { status: 'cancelled', code: 'aborted' })
    assert.equal(cancelledOutcome.status, 'cancelled')
    assert.equal(cancelledOutcome.failureClass, 'cancelled')

    const parent = service.create(taskSpec({ goal: '父' }))
    const child = service.create(taskSpec({ goal: '子' }), { parentTaskId: parent.id })
    const grand = service.create(taskSpec({ goal: '孙' }), { parentTaskId: child.id })
    const other = service.create(taskSpec({ goal: '无关' }))
    assert.equal(await service.acquireSlot(parent.id), true)
    assert.equal(await service.acquireSlot(child.id), true)
    assert.equal(await service.acquireSlot(grand.id), true)

    const aborted = []
    for (const task of [parent, child, grand, other]) {
      service.onCancel(task.id, (id) => aborted.push(id))
    }

    const cancelled = service.cancel(parent.id)
    assert.deepEqual(cancelled, [parent.id, child.id, grand.id])
    for (const id of cancelled) {
      const task = service.get(id)
      assert.equal(task.status, 'cancelled')
      assert.equal(task.failureClass, 'cancelled')
      assert.ok(task.finishedAt > 0)
    }
    assert.deepEqual(aborted, [parent.id, child.id, grand.id])
    assert.equal(service.get(other.id).status, 'queued')
    assert.equal(service.get(other.id).status === 'cancelled', false)
    // 取消是幂等的：再次 cancel 不再触发回调 / 事件。
    const eventCount = events.length
    assert.deepEqual(service.cancel(parent.id), [])
    assert.equal(aborted.length, 3)
    assert.equal(events.length, eventCount)

    // cancelAll 清掉剩余未终态任务（other 与它的两个已失败子任务不重复处理）。
    const all = service.cancelAll()
    assert.deepEqual(all, [other.id])
    assert.equal(service.get(other.id).status, 'cancelled')
    assert.equal(service.activeCount(), 0)
    const cancelledEvents = events.filter((event) => event.type === 'task_cancelled')
    assert.equal(cancelledEvents.length, 4)
    assert.ok(cancelledEvents.some((event) => event.parentTaskId === child.id), '孙子任务取消事件必须带 parentTaskId')
  })

  await check('Task 服务按主任务取消：cancelByParent 只影响该 run 的委托，不误伤其它后台会话', async () => {
    const service = taskModule.createTaskService({ idPrefix: 'ai-sub-', maxParallel: 4 })
    const a = service.create(taskSpec({ goal: 'A', parentRunId: 'run-a' }))
    const a2 = service.create(taskSpec({ goal: 'A2', parentRunId: 'run-a' }))
    const b = service.create(taskSpec({ goal: 'B', parentRunId: 'run-b' }))
    const orphan = service.create(taskSpec({ goal: '无归属' }))
    for (const task of [a, a2, b, orphan]) assert.equal(await service.acquireSlot(task.id), true)
    assert.deepEqual(service.cancelByParent('run-a'), [a.id, a2.id])
    assert.equal(service.get(a.id).status, 'cancelled')
    assert.equal(service.get(a2.id).status, 'cancelled')
    assert.equal(service.get(b.id).status, 'running', '其它主任务的委托不得被连带取消')
    assert.equal(service.get(orphan.id).status, 'running')
    assert.deepEqual(service.cancelByParent(''), [], '空主任务 id 不批量取消无归属任务')
    assert.equal(service.get(orphan.id).status, 'running')
  })

  await check('Task 服务归档修剪：只保留最近 maxArchived 条终态记录，未终态不裁剪', async () => {
    const service = taskModule.createTaskService({ maxArchived: 2 })
    const ids = []
    for (let index = 0; index < 3; index += 1) {
      const task = service.create(taskSpec({ goal: `归档${index}` }))
      ids.push(task.id)
      assert.equal(await service.acquireSlot(task.id), true)
      service.finish(task.id, { status: 'succeeded', summary: `#${index}` })
      service.releaseSlot(task.id)
    }
    const listed = service.list().map((task) => task.id)
    assert.equal(listed.length, 2)
    assert.equal(listed.includes(ids[0]), false)
    assert.deepEqual(listed, [ids[1], ids[2]])

    const active = service.create(taskSpec({ goal: '仍在队列' }))
    for (let index = 0; index < 3; index += 1) {
      const task = service.create(taskSpec({ goal: `归档更多${index}` }))
      assert.equal(await service.acquireSlot(task.id), true)
      service.finish(task.id, { status: 'failed', code: 'tool_error' })
      service.releaseSlot(task.id)
    }
    assert.equal(service.get(active.id).status, 'queued', '未终态任务不得被归档修剪')
    assert.equal(service.list().filter((task) => task.status === 'queued').length, 1)
  })

  await check('委托层 1:1 兼容接线：agentDelegation 消费 Task 服务并保留全部安全边界', () => {
    const delegation = stripComments(readSource('../src/features/ai-agent/model/agentDelegation.ts'))
    for (const literal of [
      'MAX_PARALLEL_DELEGATIONS = 3',
      'MAX_DELEGATIONS_PER_TASK = 4',
      'MAX_SUB_TOOL_ROUNDS = 2',
      'createTaskService(',
      'delegationTasks.consumeBudget(',
      'delegationTasks.cancelByParent(',
      'delegationTasks.acquireSlot(taskId)',
      'delegationTasks.onCancel(',
      'delegationTasks.finish(',
      'delegationTasks.releaseSlot(taskId)',
      'delegationTasks.resetBudget(',
      'delegationTasks.cancelAll()',
      'classifyFailure(code)',
      'registerPiToolOverride(taskId, subRuntime, allowedIds)',
      'void abortPiRun(taskId)',
      'clearPiToolOverride(taskId)',
      'config.allowedSubAgentIds.includes(subAgentId)',
      "agent.kind === 'orchestrator'",
      'exportToolSchemas(toolIds)',
    ]) assert.ok(delegation.includes(literal), `agentDelegation 缺少 ${literal}`)
    assert.ok(!delegation.includes('withSlot'), '并发槽必须由 Task 服务管理')
    assert.ok(!/let\s+(running|budget|sequence)\s*=/.test(delegation), '模块级散变量必须迁入 Task 服务')
    assert.ok(!/subRuntime:\s*ToolRuntime\s*=\s*\{[^}]*delegate/s.test(delegation), '子 runtime 不得注入 delegate')

    const toolTypes = stripComments(readSource('../src/features/ai-agent/tools/toolTypes.ts'))
    assert.ok(toolTypes.includes('taskId?: string'))
    assert.ok(toolTypes.includes('status?:'))
    assert.ok(toolTypes.includes('failureClass?:'))
    assert.ok(toolTypes.includes('modelId?: string'))

    const endpoint = stripComments(readSource('../src/features/ai-agent/pi/piToolEndpoint.ts'))
    assert.ok(endpoint.includes('record.taskId'))
    assert.ok(endpoint.includes('record.failureClass'))
    assert.ok(endpoint.includes('parentTaskId: record.parentTaskId'))

    const card = stripComments(readSource('../src/features/ai-agent/components/DelegationCard.tsx'))
    assert.ok(card.includes('data-tm-ai-delegation-status'))
    assert.ok(card.includes('failureClassLabel'))
    assert.ok(card.includes('record.modelId'))
    assert.ok(card.includes('已取消'))
    assert.ok(card.includes('失败'))
  })

  await check('主进程接线静态契约：宿主 / RunStore 失败分类单一真源与恢复投影', () => {
    const host = stripComments(readSource('../electron/services/pi-agent-host.js'))
    assert.ok(host.includes('classifyFailure'))
    assert.ok(host.includes('const failureClass = classifyFailure(code)'))
    assert.ok(host.includes("emit(run, { type: 'error', code, message, failureClass })"))
    assert.ok(host.includes('failureClass: extra.failureClass'))

    const runStore = stripComments(readSource('../electron/services/ai-run-store.js'))
    assert.ok(runStore.includes('normalizeFailureClass(input.failureClass)'))
    assert.ok(runStore.includes('failureClassOfRun'))
    assert.ok(runStore.includes('recovery: null'))
    assert.ok(runStore.includes('resumable:'))
    assert.ok(runStore.includes("failureClass: classifyFailure('interrupted')"))
    const clientSet = /const CLIENT_EVENT_TYPES = new Set\(\[([\s\S]*?)\]\)/.exec(runStore)
    assert.ok(clientSet && !clientSet[1].includes('task_queued'), '任务生命周期仍走 delegation RunEvent 投影，不复用客户端白名单写新类型')
  })

  await check('RunStore 投影：失败分类落 run_failed + runs[].failureClass + 最小 checkpoint recovery', () => {
    const dir = workDir('phase4-failure')
    const store = createAiRunStore({ getWorkDir: () => dir })

    // 空库 / 不存在会话：recovery 恒为 null（字段存在，不污染旧投影）。
    const blank = store.sessionView('', [])
    assert.equal(blank.recovery, null)
    assert.ok(Object.prototype.hasOwnProperty.call(blank, 'recovery'))
    assert.equal(store.sessionView('missing-session', []).recovery, null)

    // 失败 run（provider_error 可重试）：payload / runs / recovery 三处口径一致。
    store.recordRunStart({ sessionId: 's-fail', taskId: 'r-fail', userText: '整理图谱' })
    store.appendEvents({
      taskId: 'r-fail', sessionId: 's-fail',
      events: [{ type: 'text', payload: { text: '部分回答' } }],
    })
    store.recordRunFinish({
      taskId: 'r-fail', sessionId: 's-fail', status: 'failed',
      errorCode: 'bad_response', errorMessage: '模型请求失败',
    })
    const failEvent = store.listEvents('s-fail').find((event) => event.type === 'run_failed')
    assert.equal(failEvent.payload.failureClass, 'provider_error')
    const failedView = store.sessionView('s-fail', [
      { id: 'u1', role: 'user', content: '整理图谱' },
      { id: 'a1', role: 'assistant', content: '部分回答' },
    ])
    assert.equal(failedView.runs[0].failureClass, 'provider_error')
    assert.ok(failedView.recovery)
    assert.equal(failedView.recovery.runId, 'r-fail')
    assert.equal(failedView.recovery.status, 'failed')
    assert.equal(failedView.recovery.failureClass, 'provider_error')
    assert.equal(failedView.recovery.completedSteps, 1)
    assert.equal(failedView.recovery.pendingApprovals, 0)
    assert.equal(failedView.recovery.pendingProposalRequestId, undefined)
    assert.equal(failedView.recovery.resumable, true)
    assert.equal(failedView.recovery.message, '上次运行失败：模型服务异常')

    // 主动中止（aborted）：默认归入 cancelled，不可重试。
    store.recordRunStart({ sessionId: 's-abort', taskId: 'r-abort', userText: '停止' })
    store.recordRunFinish({ taskId: 'r-abort', sessionId: 's-abort', status: 'aborted' })
    const abortEvent = store.listEvents('s-abort').find((event) => event.type === 'run_aborted')
    assert.equal(abortEvent.payload.failureClass, 'cancelled')
    const abortView = store.sessionView('s-abort', [])
    assert.equal(abortView.runs[0].failureClass, 'cancelled')
    assert.equal(abortView.recovery.failureClass, 'cancelled')
    assert.equal(abortView.recovery.resumable, false)
    assert.equal(abortView.recovery.message, '上次运行失败：已取消')

    // 显式分类透传：未知错误码也按传入分类落库，不可重试。
    store.recordRunStart({ sessionId: 's-engine', taskId: 'r-engine', userText: '启动' })
    store.recordRunFinish({
      taskId: 'r-engine', sessionId: 's-engine', status: 'failed',
      errorCode: 'weird_code', errorMessage: '引擎缺失', failureClass: 'engine_unavailable',
    })
    const engineView = store.sessionView('s-engine', [])
    assert.equal(engineView.runs[0].failureClass, 'engine_unavailable')
    assert.equal(engineView.recovery.failureClass, 'engine_unavailable')
    assert.equal(engineView.recovery.resumable, false)

    // 后续成功收敛：不再提示恢复，历史失败 run 的 classification 仍保留。
    store.recordRunStart({ sessionId: 's-ok', taskId: 'r-ok1', userText: '第一问' })
    store.recordRunFinish({ taskId: 'r-ok1', sessionId: 's-ok', status: 'failed', errorCode: 'timeout' })
    store.recordRunStart({ sessionId: 's-ok', taskId: 'r-ok2', userText: '第二问' })
    store.recordRunFinish({ taskId: 'r-ok2', sessionId: 's-ok', status: 'settled' })
    const okView = store.sessionView('s-ok', [])
    assert.equal(okView.recovery, null)
    assert.equal(okView.runs[0].failureClass, 'timeout')
    assert.equal(okView.runs[1].failureClass, undefined)
  })

  await check('中断恢复投影：启动标记追加 failureClass，保留的待审提案 / 审批可从 checkpoint 继续', () => {
    const dir = workDir('phase4-recovery')
    const store = createAiRunStore({ getWorkDir: () => dir })
    const patch = { schema: 'agent-patch', version: 1, ops: [] }
    const plan = { schema: 'agent-patch-plan', version: 1, items: [] }
    store.recordRunStart({ sessionId: 's-crash', taskId: 'r-crash', userText: '改文档' })
    store.appendEvents({
      taskId: 'r-crash', sessionId: 's-crash',
      events: [{ type: 'text', payload: { text: '先看一下文档' } }],
    })
    store.appendClientEvents({
      taskId: 'r-crash', sessionId: 's-crash',
      events: [{ type: 'proposal_created', payload: { requestId: 'req-crash', opCount: 1, opKinds: ['document.update'], readyCount: 1, blockedCount: 0 } }],
    })
    assert.equal(store.savePatchProposal({ requestId: 'req-crash', sessionId: 's-crash', runId: 'r-crash', patch, plan }).ok, true)

    const marked = store.markInterruptedRuns()
    assert.equal(marked.ok, true)
    assert.ok(marked.count >= 1)
    assert.equal(marked.keptApprovals, 1, '有持久化提案的待审审批必须保留')
    const failureEvent = store.listEvents('s-crash').filter((event) => event.type === 'run_failed').at(-1)
    assert.equal(failureEvent.payload.code, 'interrupted')
    assert.equal(failureEvent.payload.failureClass, 'cancelled')

    const messages = [{ id: 'u1', role: 'user', content: '改文档' }]
    const view = store.sessionView('s-crash', messages)
    assert.equal(view.runs[0].status, 'failed')
    assert.equal(view.runs[0].failureClass, 'cancelled')
    assert.ok(view.recovery)
    assert.equal(view.recovery.runId, 'r-crash')
    assert.equal(view.recovery.status, 'failed')
    assert.equal(view.recovery.failureClass, 'cancelled')
    assert.ok(view.recovery.completedSteps >= 1, '已完成步骤必须计入时间线条目')
    assert.equal(view.recovery.pendingApprovals, 1)
    assert.equal(view.recovery.pendingProposalRequestId, 'req-crash')
    assert.equal(view.recovery.resumable, true, '仍有未决审批 / 提案时即使 cancelled 也可从 checkpoint 继续')
    assert.equal(view.recovery.message, '应用重启，上次运行已中断')
    assert.equal(view.pendingProposal.requestId, 'req-crash')
    assert.equal(view.pendingApprovals.length, 1)

    // 删除会话后投影归零（无孤儿恢复提示）。
    store.deleteSession('s-crash')
    assert.equal(store.sessionView('s-crash', []).recovery, null)
  })

  await check('渲染层：类型重导出 / store 恢复与失败分类 / 面板错误条与恢复条 / 事件适配器', async () => {
    const piTypes = stripComments(readSource('../src/shared/ipc/pi-types.ts'))
    assert.ok(piTypes.includes('export type AiFailureClass ='))
    assert.ok(piTypes.includes('export type AiFailureRetryPolicy ='))
    assert.ok(piTypes.includes('export interface AiSessionRecovery'))
    assert.ok(piTypes.includes('recovery?: AiSessionRecovery | null'))
    assert.ok(piTypes.includes('export interface AiTaskRecord'))
    assert.ok(piTypes.includes('failureClass?: AiFailureClass'))
    assert.ok(piTypes.includes('pendingProposal?: AiSessionPendingProposal | null'))
    for (const cls of FAILURE_CLASSES) assert.ok(piTypes.includes(`'${cls}'`), `pi-types 缺少 ${cls}`)
    const piBackend = stripComments(readSource('../src/core/pi-backend.ts'))
    assert.ok(piBackend.includes('AiFailureClass,'))
    assert.ok(piBackend.includes('AiSessionRecovery,'))
    assert.ok(piBackend.includes('AiTaskRecord,'))
    const adapter = stripComments(readSource('../src/features/ai-agent/pi/piEventAdapter.ts'))
    assert.ok(adapter.includes('event.failureClass'))
    const panel = stripComments(readSource('../src/features/ai-agent/AgentPanel.tsx'))
    for (const attr of [
      'data-tm-ai-error=',
      'data-tm-ai-error-class=',
      'data-tm-ai-recovery=',
      'data-tm-ai-recovery-class=',
      'data-tm-ai-recovery-steps=',
      'data-tm-ai-recovery-pending=',
      'data-tm-ai-recovery-resumable=',
    ]) assert.ok(panel.includes(attr), `AgentPanel 缺少 ${attr}`)
    assert.ok(panel.includes('failureClassLabel(error.failureClass)'))
    assert.ok(panel.includes('clearRecovery()'))

    const sessionStore = await loadBundle('../src/features/ai-agent/model/agentSessionStore.ts')
    const store = sessionStore.useAgentSessionStore
    const recovery = {
      runId: 'r-crash', status: 'failed', failureClass: 'cancelled', completedSteps: 2,
      pendingApprovals: 1, pendingProposalRequestId: 'req-1', resumable: true, message: '应用重启，上次运行已中断',
    }
    const view = {
      sessionId: 's-hydrate', runs: [], timelines: {}, approvals: [], pendingApprovals: [],
      pendingProposal: null, contextManifest: null, recovery, references: [], activeRun: null,
    }
    store.getState().hydrate([], view)
    assert.deepEqual(store.getState().recovery, recovery, 'hydrate 必须恢复 recovery 投影')
    store.getState().hydrate([], { ...view, recovery: undefined })
    assert.equal(store.getState().recovery, null, '旧投影缺 recovery 时必须清空')
    store.getState().hydrate([], view)
    store.getState().clearRecovery()
    assert.equal(store.getState().recovery, null, 'clearRecovery 关闭恢复提示')
    store.getState().hydrate([], view)
    store.getState().startAssistant('task-next')
    assert.equal(store.getState().recovery, null, '新一轮开始清掉旧恢复提示')
    store.getState().hydrate([], view)
    store.getState().clearSession()
    assert.equal(store.getState().recovery, null, '新建 / 切换会话清空恢复提示')

    store.getState().clearSession()
    store.getState().fail('timeout', '模型超时')
    assert.equal(store.getState().error.failureClass, 'timeout')
    store.getState().clearError()
    store.getState().fail('no_key', '未配置密钥', undefined, 'engine_unavailable')
    assert.equal(store.getState().error.failureClass, 'engine_unavailable')
    store.getState().fail('bad_response', '未知码但宿主显式分类', undefined, 'tool_error')
    assert.equal(store.getState().error.failureClass, 'tool_error', '显式传入的 failureClass 优先于按 code 推导')
    store.getState().clearSession()
  })

  console.log(`\nAI_RUNTIME_PHASE4_VERIFIED (${checks} checks)`)
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  closeAllDatabases()
  for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true })
}
