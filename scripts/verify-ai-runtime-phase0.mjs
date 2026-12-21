/**
 * Phase 0 行为测试：AI 运行时事件表（schema v3）+ 主进程 Session 投影 + 渲染层路由契约。
 *
 * 真跑 sqlite（node:sqlite，不启动 Electron）：
 *  - 空库直建 v3 / v1→v3 迁移（先备份、数据保留、重复打开幂等、自愈补表）/ 高于 v3 拒开；
 *  - ai-run-store：run 生命周期、事件 seq 单调、裁剪上限、客户端事件白名单；
 *  - sessionView 投影：工具 / 审批 / 计划 / 通知时间线、thinking/text 分片合并、
 *    审批三级解析（approvalId 限本 run / requestId / 最新 pending）、越权 approvalId 不得命中、
 *    引用合并、live run 时间线与 activeRun、无助手消息归档键、中断标记、删除清理三表；
 *  - 渲染层路由契约静态断言：按 sessionId 过滤、无正文回写、切会话不 abort。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createSchema, SCHEMA_VERSION } from '../electron/db/schema.js'
import { closeAllDatabases, inspectDatabase, openDatabase } from '../electron/db/connection.js'
import { createAiRunStore } from '../electron/services/ai-run-store.js'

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

function tableNames(info) {
  return info.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name)
}

function makeV1Dir(dir) {
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'topomind.db')
  const db = new DatabaseSync(file, { open: true })
  db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
  db.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', '1')").run()
  db.prepare("INSERT INTO meta(key, value) VALUES ('workspace_id', 'ws_legacy')").run()
  db.prepare("INSERT INTO meta(key, value) VALUES ('asset_key_namespace', 'path-v1')").run()
  db.exec(`CREATE TABLE kbs (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, deleted_at INTEGER
  )`)
  db.prepare("INSERT INTO kbs(id, name, sort_order, created_at) VALUES ('kb-legacy', '旧库', 0, 1)").run()
  db.close()
  return file
}

try {
  await check('空库直建 v3：三张 AI 运行时表与索引齐备，meta 种子完整', () => {
    const dir = workDir('fresh')
    const info = openDatabase(dir)
    const version = info.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value
    assert.equal(Number(version), SCHEMA_VERSION)
    assert.equal(SCHEMA_VERSION, 3)
    const tables = tableNames(info)
    for (const name of ['ai_runs', 'ai_run_events', 'ai_approvals']) assert.ok(tables.includes(name), `缺少表 ${name}`)
    const indexes = info.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => row.name)
    for (const name of ['idx_ai_runs_session', 'idx_ai_run_events_session', 'idx_ai_run_events_run', 'idx_ai_approvals_session']) {
      assert.ok(indexes.includes(name), `缺少索引 ${name}`)
    }
    assert.ok(info.db.prepare("SELECT value FROM meta WHERE key = 'workspace_id'").get()?.value)
    assert.equal(info.db.prepare("SELECT value FROM meta WHERE key = 'asset_key_namespace'").get()?.value, 'path-v1')
    assert.equal(fs.existsSync(path.join(dir, 'backups')), false, '空库直建不应产生迁移备份')
  })

  await check('v1 旧库：inspect 标记 needsMigration，打开时先 VACUUM INTO 备份再迁移且数据保留', () => {
    const dir = workDir('v1')
    makeV1Dir(dir)
    const before = inspectDatabase(dir)
    assert.equal(before.valid, true)
    assert.equal(before.version, 1)
    assert.equal(before.needsMigration, true)

    const info = openDatabase(dir)
    assert.equal(info.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value, '3')
    assert.equal(info.db.prepare('SELECT name FROM kbs WHERE legacy_id = ?').get('kb-legacy')?.name, '旧库')
    assert.match(info.db.prepare('SELECT id FROM kbs WHERE legacy_id = ?').get('kb-legacy').id, /^kb_/)
    assert.ok(tableNames(info).includes('ai_run_events'))
    const backups = fs.readdirSync(path.join(dir, 'backups'))
    assert.equal(backups.length, 1, '迁移前必须留一份旧库快照')
    assert.match(backups[0], /-v1-topomind\.db$/)
    assert.ok(fs.statSync(path.join(dir, 'backups', backups[0])).size > 0)

    // 再次打开幂等：版本不变，不再产生第二份备份。
    closeAllDatabases()
    const again = openDatabase(dir)
    assert.equal(again.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value, '3')
    assert.equal(fs.readdirSync(path.join(dir, 'backups')).length, 1)
    assert.equal(inspectDatabase(dir).needsMigration, undefined)
  })

  await check('v3 自愈：表被删后重跑 createSchema 幂等补回，版本仍为 3', () => {
    const dir = workDir('heal')
    const info = openDatabase(dir)
    info.db.exec('DROP TABLE ai_approvals')
    assert.equal(tableNames(info).includes('ai_approvals'), false)
    createSchema(info.db, {})
    assert.ok(tableNames(info).includes('ai_approvals'))
    assert.equal(info.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value, '3')
  })

  await check('高于当前版本（v4）的库直接拒开，绝不降级写入', () => {
    const dir = workDir('v4')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'topomind.db')
    const raw = new DatabaseSync(file, { open: true })
    raw.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    raw.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', '4')").run()
    raw.close()
    assert.equal(inspectDatabase(dir).valid, false)
    assert.throws(() => openDatabase(dir), /不支持的 SQLite schema 版本/)
  })

  await check('ai-run-store：run 生命周期 + seq 单调唯一 + 事件裁剪 + 客户端白名单', () => {
    const dir = workDir('store')
    const store = createAiRunStore({ getWorkDir: () => dir })
    assert.deepEqual(store.recordRunStart({ sessionId: 's1', taskId: 'r1', agentId: 'main', modelId: 'm1', userText: '问题一' }), { ok: true })
    assert.equal(store.recordRunStart({ sessionId: '', taskId: 'r1' }).ok, false)
    const runs = store.listRuns('s1')
    assert.equal(runs.length, 1)
    assert.equal(runs[0].status, 'running')
    assert.equal(runs[0].agentId, 'main')
    assert.equal(runs[0].modelId, 'm1')
    assert.ok(!('userText' in runs[0]), '公开 run 摘要不得泄漏内部 userText')

    const big = store.appendEvents({
      taskId: 'r1',
      sessionId: 's1',
      events: [
        { type: 'thinking', turnIndex: 0, payload: { text: '想' } },
        { type: 'text', turnIndex: 0, payload: { text: 'x'.repeat(20000) } },
        { type: 'text', turnIndex: 1, payload: { text: '第二段' } },
      ],
    })
    assert.deepEqual(big, { ok: true, appended: 3 })
    const listed = store.listEvents('s1')
    assert.deepEqual(listed.map((event) => event.type), ['run_started', 'thinking', 'text', 'text'])
    assert.deepEqual(listed.map((event) => event.seq), [1, 2, 3, 4], 'seq 必须在 run 内单调递增')
    assert.ok(listed[2].payload.text.includes('[已截断]'), '超长字符串必须裁剪')
    assert.equal(listed[2].payload.text.length <= 8100, true)

    // 单次追加上限 48 条；被过滤的非法类型不占 seq。
    const many = Array.from({ length: 60 }, (_, i) => ({ type: 'notice', payload: { text: `n${i}` } }))
    assert.equal(store.appendEvents({ taskId: 'r1', sessionId: 's1', events: many }).appended, 48)
    const client = store.appendClientEvents({
      taskId: 'r1',
      sessionId: 's1',
      events: [
        { type: 'tool_call', payload: { callId: 'c1', toolId: 'document.read', args: '{}' } },
        { type: 'run_settled', payload: {} },
        { type: 'run_started', payload: {} },
        { type: 'notice', payload: { text: '提示' } },
      ],
    })
    assert.equal(client.appended, 2, '客户端只允许白名单事件，内部 run_* 事件被丢弃')
    assert.equal(store.appendEvents({
      taskId: 'r-missing',
      sessionId: '',
      events: [{ type: 'notice', payload: { text: '无会话' } }],
    }).ok, false, '未知 run 且没有 sessionId 时不得落库')

    const finished = store.recordRunFinish({ taskId: 'r1', status: 'settled', usage: { totalTokens: 42 } })
    assert.equal(finished.ok, true)
    const after = store.listRuns('s1')[0]
    assert.equal(after.status, 'settled')
    assert.ok(typeof after.finishedAt === 'number' && after.finishedAt > 0)
    // 终态只允许 running → settled/aborted/failed；再次 finish 不得改写终态。
    store.recordRunFinish({ taskId: 'r1', status: 'aborted' })
    assert.equal(store.listRuns('s1')[0].status, 'settled')
    assert.equal(store.listEvents('s1').at(-1).type, 'run_aborted')
  })

  await check('ai-run-store 上限语义：超过 6000 事件 / 400 run 时保留最新并裁剪最旧', () => {
    const dir = workDir('caps')
    const store = createAiRunStore({ getWorkDir: () => dir })
    let lastRunId = ''
    for (let i = 1; i <= 405; i += 1) {
      lastRunId = `cap-r${i}`
      store.recordRunStart({ sessionId: 's-cap', taskId: lastRunId, userText: `q${i}` })
      store.recordRunFinish({ taskId: lastRunId, status: 'settled' })
    }
    const runs = store.listRuns('s-cap')
    assert.equal(runs.length, 400, '只保留最近 400 个 run')
    assert.equal(runs.at(-1).id, lastRunId, '最新 run 必须在末尾（时间正序）')
    assert.equal(runs[0].id, 'cap-r6', '最旧 run 必须被裁剪')
    for (let b = 0; b < 130; b += 1) {
      const events = Array.from({ length: 48 }, (_, i) => ({ type: 'notice', payload: { text: `b${b}-${i}` } }))
      assert.equal(store.appendEvents({ taskId: lastRunId, sessionId: 's-cap', events }).appended, 48)
    }
    const listed = store.listEvents('s-cap')
    assert.equal(listed.length, 6000, '只保留最近 6000 条事件')
    assert.equal(listed.at(-1).payload.text, 'b129-47', '最新事件必须在末尾且不被上限裁掉')
    assert.equal(listed.some((event) => event.payload?.text === 'b0-0'), false, '最旧事件必须被裁剪')
    const view = store.sessionView('s-cap', [])
    assert.equal(view.runs.length, 400)
    assert.equal(view.runs.at(-1).id, lastRunId, 'sessionView 也必须投影最新 run')
  })

  await check('sessionView 投影：工具 / 审批时间线 + 引用合并 + live run 占位键', () => {
    const dir = workDir('view')
    const store = createAiRunStore({ getWorkDir: () => dir })
    store.recordRunStart({ sessionId: 's2', taskId: 'rA', userText: '问题A' })
    const appended = store.appendClientEvents({
      taskId: 'rA',
      sessionId: 's2',
      events: [
        { type: 'tool_call', turnIndex: 0, payload: { callId: 'c1', toolId: 'document.read', args: '{"id":"d1"}' } },
        { type: 'tool_result', turnIndex: 0, payload: { callId: 'c1', outcome: 'result', result: '正文', ops: [], durationMs: 5 } },
        { type: 'proposal_created', turnIndex: 0, payload: { requestId: 'req-1', opCount: 2, opKinds: ['create', 'update'], readyCount: 1, blockedCount: 1 } },
        { type: 'references', turnIndex: 0, payload: { references: [{ ref: 2, docId: 'd2' }, { ref: 1, docId: 'd1' }] } },
        { type: 'plan_update', turnIndex: 0, payload: { steps: [{ id: 'p1' }, { id: 'p2' }] } },
      ],
    })
    assert.equal(appended.appended, 5)
    store.recordRunFinish({ taskId: 'rA', status: 'settled' })

    const messages = [{ id: 'u1', role: 'user', content: '问题A' }, { id: 'a1', role: 'assistant', content: '回答A' }]
    const view = store.sessionView('s2', messages)
    assert.equal(view.sessionId, 's2')
    assert.equal(view.runs.length, 1)
    assert.equal(view.runs[0].status, 'settled')
    assert.equal(view.activeRun, null)
    assert.deepEqual(view.references.map((ref) => ref.ref), [1, 2], '引用必须按编号排序合并')
    const entries = view.timelines.a1
    assert.ok(Array.isArray(entries) && entries.length === 3, '工具 / 变更建议 / 计划应挂到助手消息上')
    assert.deepEqual(entries.map((entry) => entry.kind), ['tool', 'note', 'note'])
    assert.equal(entries[0].status, 'done')
    assert.equal(entries[0].result, '正文')
    assert.equal(entries[0].durationMs, 5)
    assert.equal(entries[1].tone, 'approval')
    assert.equal(entries[1].text, '变更建议：2 项操作，等待确认')
    assert.equal(entries[2].tone, 'plan')
    assert.equal(entries[2].text, '任务计划：2 步')

    assert.equal(view.approvals.length, 1)
    assert.equal(view.pendingApprovals.length, 1)
    const approvalId = view.approvals[0].id
    assert.equal(view.approvals[0].requestId, 'req-1')
    assert.equal(view.approvals[0].status, 'pending')

    // 审批三级解析 ①：approvalId 只解本 run 的审批。
    store.appendClientEvents({
      taskId: 'rA',
      sessionId: 's2',
      events: [{ type: 'approval_resolved', turnIndex: 0, payload: { decision: 'approved', approvalId, selectedOpIds: ['op-1', 'op-2'] } }],
    })
    const approved = store.listApprovals('s2')[0]
    assert.equal(approved.status, 'approved')
    assert.deepEqual(approved.selectedOpIds, ['op-1', 'op-2'])
    assert.ok(typeof approved.resolvedAt === 'number')
    const afterApprove = store.sessionView('s2', messages)
    const lastEntry = afterApprove.timelines.a1.at(-1)
    assert.equal(lastEntry.tone, 'approval')
    assert.equal(lastEntry.text, '变更建议：已应用')
    assert.equal(afterApprove.pendingApprovals.length, 0)
  })

  await check('审批三级解析 ②requestId / ③最新 pending，且越权 approvalId 不得命中', () => {
    const dir = workDir('approval')
    const store = createAiRunStore({ getWorkDir: () => dir })
    const messages = [{ id: 'u1', role: 'user', content: '问题' }]

    // ② requestId
    store.recordRunStart({ sessionId: 's3', taskId: 'r2-1' })
    store.appendClientEvents({
      taskId: 'r2-1', sessionId: 's3',
      events: [{ type: 'proposal_created', payload: { requestId: 'req-2', opCount: 1 } }],
    })
    store.appendClientEvents({
      taskId: 'r2-1', sessionId: 's3',
      events: [{ type: 'approval_resolved', payload: { decision: 'discarded', requestId: 'req-2' } }],
    })
    let view = store.sessionView('s3', messages)
    assert.equal(view.approvals[0].status, 'discarded')
    assert.equal(view.timelines['assistant-archived-r2-1'].at(-1).text, '变更建议：已放弃')

    // ③ 不带 id 时解析本 run 最新 pending
    store.recordRunStart({ sessionId: 's3', taskId: 'r2-2' })
    store.appendClientEvents({
      taskId: 'r2-2', sessionId: 's3',
      events: [{ type: 'proposal_created', payload: { requestId: 'req-3', opCount: 0 } }],
    })
    store.appendClientEvents({
      taskId: 'r2-2', sessionId: 's3',
      events: [{ type: 'approval_resolved', payload: { decision: 'failed', selectedOpIds: [] } }],
    })
    view = store.sessionView('s3', messages)
    const failed = view.approvals.find((item) => item.requestId === 'req-3')
    assert.equal(failed.status, 'rejected', 'failed 决策落库为 rejected，由投影显示「应用失败」')
    assert.equal(view.timelines['assistant-archived-r2-2'].at(-1).text, '变更建议：应用失败')

    // 越权：r2-3 用 r2-4 的 approvalId 尝试改别人的审批，必须不得命中。
    store.recordRunStart({ sessionId: 's3', taskId: 'r2-4' })
    store.appendClientEvents({
      taskId: 'r2-4', sessionId: 's3',
      events: [{ type: 'proposal_created', payload: { requestId: 'req-4', opCount: 3 } }],
    })
    const otherId = store.listApprovals('s3').find((item) => item.requestId === 'req-4').id
    store.recordRunStart({ sessionId: 's3', taskId: 'r2-3' })
    store.appendClientEvents({
      taskId: 'r2-3', sessionId: 's3',
      events: [{ type: 'approval_resolved', payload: { decision: 'approved', approvalId: otherId, selectedOpIds: ['x'] } }],
    })
    assert.equal(store.listApprovals('s3').find((item) => item.id === otherId).status, 'pending', '跨 run 的 approvalId 必须被拒绝')
    assert.equal(store.listApprovals('s3').find((item) => item.id === otherId).selectedOpIds, undefined)
  })

  await check('live run 时间线与 activeRun；无 live 时归档到 assistant-archived-<runId>', () => {
    const dir = workDir('live')
    const store = createAiRunStore({ getWorkDir: () => dir })
    store.recordRunStart({ sessionId: 's4', taskId: 'rLive', userText: '问题B' })
    store.appendEvents({
      taskId: 'rLive', sessionId: 's4',
      events: [
        { type: 'text', turnIndex: 2, payload: { text: '进行中' } },
        { type: 'tool_call', turnIndex: 2, payload: { callId: 'c9', toolId: 'kb.read', args: '{}' } },
      ],
    })
    const messages = [
      { id: 'u1', role: 'user', content: '问题A' },
      { id: 'a1', role: 'assistant', content: '回答A' },
      { id: 'u2', role: 'user', content: '问题B' },
    ]
    const liveView = store.sessionView('s4', messages, { liveRunIds: new Set(['rLive']) })
    assert.equal(liveView.activeRun.runId, 'rLive')
    assert.equal(liveView.activeRun.round, 2)
    assert.equal(liveView.activeRun.timelineKey, 'assistant-live-rLive')
    assert.equal(liveView.timelines['assistant-live-rLive'].length, 2)
    assert.equal(liveView.timelines['assistant-live-rLive'][0].text, '进行中')

    // 不在 liveRunIds 中时落归档键，便于失败 / 中断后复盘。
    const archivedView = store.sessionView('s4', messages)
    assert.equal(archivedView.activeRun, null)
    assert.ok(Array.isArray(archivedView.timelines['assistant-archived-rLive']))
    assert.equal(archivedView.timelines['assistant-live-rLive'], undefined)

    // 失败 run 无助手消息时也归档。
    store.recordRunStart({ sessionId: 's5', taskId: 'rFail', userText: '问题C' })
    store.appendClientEvents({ taskId: 'rFail', sessionId: 's5', events: [{ type: 'notice', payload: { text: '失败提示' } }] })
    store.recordRunFinish({ taskId: 'rFail', status: 'failed', errorCode: 'E_NET', errorMessage: '网络断开' })
    const failedView = store.sessionView('s5', [{ id: 'u3', role: 'user', content: '问题C' }])
    assert.equal(failedView.runs[0].status, 'failed')
    assert.equal(failedView.runs[0].errorCode, 'E_NET')
    assert.equal(failedView.runs[0].errorMessage, '网络断开')
    assert.equal(failedView.timelines['assistant-archived-rFail'][0].text, '失败提示')
  })

  await check('thinking / text 同轮相邻分片合并，跨轮不合并', () => {
    const dir = workDir('shard')
    const store = createAiRunStore({ getWorkDir: () => dir })
    store.recordRunStart({ sessionId: 's6', taskId: 'rM' })
    store.appendEvents({
      taskId: 'rM', sessionId: 's6',
      events: [
        { type: 'thinking', turnIndex: 0, payload: { text: '一' } },
        { type: 'thinking', turnIndex: 0, payload: { text: '二' } },
        { type: 'text', turnIndex: 0, payload: { text: '甲' } },
        { type: 'text', turnIndex: 0, payload: { text: '乙' } },
        { type: 'text', turnIndex: 1, payload: { text: '丙' } },
      ],
    })
    store.recordRunFinish({ taskId: 'rM', status: 'settled' })
    const view = store.sessionView('s6', [
      { id: 'u1', role: 'user', content: '问题' },
      { id: 'a1', role: 'assistant', content: '甲乙丙' },
    ])
    const entries = view.timelines.a1
    assert.deepEqual(entries.map((entry) => entry.kind), ['thinking', 'text', 'text'])
    assert.equal(entries[0].text, '一二')
    assert.equal(entries[0].done, true)
    assert.equal(entries[1].text, '甲乙')
    assert.equal(entries[1].round, 0)
    assert.equal(entries[2].text, '丙')
    assert.equal(entries[2].round, 1)
  })

  await check('中断标记：启动时把遗留 running 置为 failed(interrupted) 并追加事件', () => {
    const dir = workDir('interrupt')
    const store = createAiRunStore({ getWorkDir: () => dir })
    store.recordRunStart({ sessionId: 's7', taskId: 'rCrash', userText: '重启前' })
    const marked = store.markInterruptedRuns()
    assert.equal(marked.ok, true)
    assert.ok(marked.count >= 1)
    const run = store.listRuns('s7')[0]
    assert.equal(run.status, 'failed')
    assert.equal(run.errorCode, 'interrupted')
    assert.equal(run.errorMessage, '应用重启，上次运行已中断')
    const events = store.listEvents('s7')
    assert.equal(events.at(-1).type, 'run_failed')
    assert.equal(events.at(-1).payload.code, 'interrupted')
    // 再次调用不再重复标记。
    assert.equal(store.markInterruptedRuns().count, 0)
  })

  await check('启动清理遗留审批：pending 审批转 discarded（写 resolved_at）并补 approval_resolved 事件', () => {
    const dir = workDir('expire-approval')
    const store = createAiRunStore({ getWorkDir: () => dir })
    store.recordRunStart({ sessionId: 's8', taskId: 'rOld', userText: '重启前' })
    store.appendClientEvents({
      taskId: 'rOld',
      sessionId: 's8',
      events: [{ type: 'proposal_created', payload: { requestId: 'req-old', opCount: 2, opKinds: ['node.rename'], readyCount: 2, blockedCount: 0 } }],
    })
    const before = store.sessionView('s8', [])
    assert.equal(before.pendingApprovals.length, 1)
    const marked = store.markInterruptedRuns()
    assert.equal(marked.ok, true)
    assert.equal(marked.expiredApprovals, 1)
    const after = store.sessionView('s8', [])
    assert.equal(after.pendingApprovals.length, 0, '重启后旧审批不得再出现在待审批列表')
    const approval = after.approvals.find((item) => item.requestId === 'req-old')
    assert.equal(approval.status, 'discarded')
    assert.ok(approval.resolvedAt > 0, '过期审批必须写 resolved_at')
    const resolved = store.listEvents('s8').filter((event) => event.type === 'approval_resolved')
    assert.equal(resolved.length, 1)
    assert.equal(resolved[0].payload.status, 'discarded')
    assert.equal(resolved[0].payload.reason, 'interrupted')
    // 重复启动不重复清理。
    assert.equal(store.markInterruptedRuns().expiredApprovals, 0)
  })

  await check('deleteSession 清理三表且不影响其他会话', () => {
    const dir = workDir('delete')
    const store = createAiRunStore({ getWorkDir: () => dir })
    store.recordRunStart({ sessionId: 'keep', taskId: 'rK' })
    store.recordRunStart({ sessionId: 'drop', taskId: 'rD' })
    store.appendClientEvents({ taskId: 'rD', sessionId: 'drop', events: [{ type: 'proposal_created', payload: { requestId: 'req-d', opCount: 1 } }] })
    assert.equal(store.deleteSession('drop').ok, true)
    assert.deepEqual(store.listRuns('drop'), [])
    assert.deepEqual(store.listEvents('drop'), [])
    assert.deepEqual(store.listApprovals('drop'), [])
    assert.equal(store.listRuns('keep').length, 1)
    assert.ok(store.listEvents('keep').length >= 1)
    const info = openDatabase(dir)
    assert.equal(info.db.prepare("SELECT COUNT(*) AS n FROM ai_run_events WHERE session_id = 'drop'").get().n, 0)
    assert.equal(info.db.prepare("SELECT COUNT(*) AS n FROM ai_approvals WHERE session_id = 'drop'").get().n, 0)
    assert.equal(info.db.prepare("SELECT COUNT(*) AS n FROM ai_runs WHERE session_id = 'drop'").get().n, 0)
  })

  await check('渲染层路由契约：按 sessionId 过滤、无正文回写、切会话不 abort', () => {
    const root = path.resolve(import.meta.dirname, '..')
    const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '')
    const listStore = read('src/features/ai-agent/model/agentSessionListStore.ts')
    const adapter = read('src/features/ai-agent/pi/piEventAdapter.ts')
    const endpoint = read('src/features/ai-agent/pi/piToolEndpoint.ts')
    const patchActions = read('src/features/ai-agent/model/patchActions.ts')
    const sessionStore = read('src/features/ai-agent/model/agentSessionStore.ts')
    const actions = read('src/features/ai-agent/AgentPanel.parts/useAgentPanelActions.ts')

    assert.ok(adapter.includes('event.sessionId !== activeSessionId'), '事件必须按 sessionId 路由')
    assert.ok(adapter.includes('store.taskId !== taskId'), '并发 run 不得污染当前气泡')
    assert.ok(endpoint.includes('isActiveSession(sessionId)'), '工具结果只写当前活跃会话投影')
    assert.ok(endpoint.includes('reportRunEvents') && endpoint.includes('sessionBackend.appendEvents'))
    assert.ok(patchActions.includes('approval_resolved'))
    assert.ok(sessionStore.includes('hydrate:') && sessionStore.includes('assistant-archived-') && sessionStore.includes('assistant-live-'))
    assert.ok(listStore.includes('sessionBackend.view('))
    assert.ok(!listStore.includes('useAgentSessionStore.subscribe('), '不得再监听正文变化回写整篇快照')
    assert.ok(!listStore.includes('scheduleSave') && !listStore.includes('SAVE_MAX_WAIT_MS'))
    assert.ok(listStore.includes('if (deletingActive) await abortCurrentRun()'))
    assert.ok(listStore.includes('appendUserTurn'), '无 Key 降级路径改为正式 appendUserTurn 命令')
    assert.ok(!listStore.includes('persistUserTurn') && !listStore.includes('compatChain'), 'D3 过渡必须已清理')
    assert.ok(listStore.includes('createSession') && listStore.includes('appendUserMessage'))
    assert.ok(actions.includes('const boundSessionId = useAgentSessionListStore.getState().activeSessionId'), '发送必须绑定点击时的会话')
    assert.ok(actions.includes('abortIfSwitched') && actions.includes('stillOnBoundSession'), 'await 后会话被切走必须放弃本轮并回填草稿')
    assert.ok(actions.includes('}, boundSessionId)'), '失败落盘必须显式指向冻结的会话')
    assert.ok(listStore.includes('appendUserTurn: async (message, sessionId)'), 'appendUserTurn 必须支持显式 sessionId')
    assert.ok(listStore.includes('inflight !== loadPromise') && listStore.includes('if (!isCurrent()) return'), '工作区 reset 与加载的竞态必须按代际收口')
  })

  console.log(`\nAI_RUNTIME_PHASE0_VERIFIED (${checks} checks)`)
} finally {
  closeAllDatabases()
  for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true })
}
