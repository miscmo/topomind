/**
 * 历史会话存储门禁（阶段 2B：真源 = pi JSONL；Phase 0 清理后：两个正式写入命令）。
 *
 * 旧 ai-session-store.js 已删除，这里直接驱动主进程
 * electron/services/pi-session-store.js（不启动 Electron），覆盖：
 *  - 新建空会话（createSession）/ 无 Key 降级追加用户提问（appendUserMessage）；
 *  - 正文 append-only 持久化、重新打开读回、删除会话；
 *  - 旧 sessions.json 的一次性导入（原文件保留作归档）；
 *  - 归一化 / 容量上限 / 非法 id / 按工作目录隔离。
 *
 * pi JSONL 是 append-only，不再提供整篇 upsert：对外只保留两个窄命令 ——
 * createSession 只登记空会话元数据（写 sessions-index.json，不创建 JSONL）；
 * appendUserMessage 只写 user 消息（供无 Key / 启动失败等 pi 未接管路径），
 * 按消息 id（topomindId）幂等去重。assistant 正文只由 getSessionManager() 的
 * 同一个 manager append —— 这正是产品运行时 AgentSession 的写盘方式。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPiSessionStore } from '../electron/services/pi-session-store.js'

const loadSdk = () => import('@earendil-works/pi-coding-agent')

let checks = 0
async function check(name, fn) {
  await fn()
  checks += 1
  console.log(`  OK  ${name}`)
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-pi-sessions-'))
const sessionDir = path.join(workDir, '.topomind', 'ai', 'pi-sessions')
const indexPath = path.join(sessionDir, 'sessions-index.json')
const reopen = () => createPiSessionStore({ getWorkDir: () => workDir, loadSdk })
const store = reopen()

const jsonlFiles = () => fs.existsSync(sessionDir)
  ? fs.readdirSync(sessionDir).filter((name) => name.endsWith('.jsonl'))
  : []
const readIndex = () => JSON.parse(fs.readFileSync(indexPath, 'utf8'))

function record(id, overrides = {}) {
  return {
    id,
    title: `会话 ${id}`,
    createdAt: 1700000000000,
    updatedAt: 1700000001000,
    messages: [
      { id: 'u1', role: 'user', content: '第一条问题' },
      { id: 'a1', role: 'assistant', content: '历史回答内容' },
    ],
    ...overrides,
  }
}

/** 与运行时 AgentSession 写盘同款的最小合法 pi 消息。 */
function appendConversation(manager, userText, assistantText) {
  const timestamp = Date.now()
  manager.appendMessage({ role: 'user', content: userText, timestamp })
  manager.appendMessage({
    role: 'assistant',
    content: [{ type: 'text', text: assistantText }],
    api: 'openai-completions',
    provider: 'topomind-test',
    model: 'test-model',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop',
    timestamp: timestamp + 1,
  })
}

try {
  await check('空工作目录：列表为空，不产生 JSONL，索引里也没有任何会话', async () => {
    assert.deepEqual((await store.list()).sessions, [])
    assert.deepEqual(jsonlFiles(), [])
    // list() 会跑一次性迁移并留下空的元数据索引；允许它存在，但绝不能有会话行。
    const index = fs.existsSync(indexPath) ? readIndex() : { sessions: [] }
    assert.equal(index.sessions.length, 0)
  })

  await check('新建空会话：createSession 只写元数据索引，正文不落盘（空正文 append 同样只登记索引）', async () => {
    const summary = await store.createSession({ id: 'sess-a', title: '会话 sess-a' })
    assert.equal(summary.id, 'sess-a')
    assert.equal(summary.title, '会话 sess-a')
    assert.equal(summary.messageCount, 0)
    assert.equal(typeof summary.createdAt, 'number')
    assert.equal(typeof summary.updatedAt, 'number')
    // 只发图不打字等空正文：不得产生 JSONL，也不得把空内容写进索引。
    const blank = await store.appendUserMessage({ sessionId: 'sess-a', message: { id: 'u-blank', content: '   ' } })
    assert.equal(blank.id, 'sess-a')
    assert.equal(blank.messageCount, 0)
    assert.deepEqual(jsonlFiles(), [], '空会话不应产生 JSONL')
    assert.equal(fs.existsSync(indexPath), true)
    const index = readIndex()
    assert.equal(index.version, 1)
    assert.equal(index.sessions.length, 1)
    assert.ok(!JSON.stringify(index).includes('u-blank'), '索引绝不存会话正文')
    const got = await store.get('sess-a')
    assert.equal(got.messages.length, 0)
    assert.equal(got.title, '会话 sess-a')
  })

  await check('正文由 getSessionManager 的同一个 manager append，投影回 UI 形状', async () => {
    const manager = await store.getSessionManager('sess-a')
    appendConversation(manager, '第一条问题', '历史回答内容')
    assert.equal(jsonlFiles().length, 1)
    const got = await store.get('sess-a')
    assert.equal(got.schema, 'topomind.ai-session-file')
    assert.equal(got.version, 1)
    assert.equal(got.messages.length, 2)
    assert.equal(got.messages[0].role, 'user')
    assert.equal(got.messages[0].content, '第一条问题')
    assert.equal(got.messages[1].content, '历史回答内容')
    // AgentQuestionRail 依赖 id 的 base36 时间解析：必须是 <role>-<base36>-<hash>。
    assert.match(got.messages[0].id, /^user-[0-9a-z]+-[0-9a-z]+$/)
    assert.match(got.messages[1].id, /^assistant-[0-9a-z]+-[0-9a-z]+$/)
  })

  await check('重新打开软件：新实例仍从 JSONL 读回完整正文', async () => {
    const reopened = reopen()
    const list = await reopened.list()
    assert.equal(list.sessions.length, 1)
    assert.equal(list.sessions[0].id, 'sess-a')
    assert.ok(!('messages' in list.sessions[0]), '列表只回摘要')
    const got = await reopened.get('sess-a')
    assert.equal(got.messages.length, 2)
    assert.equal(got.messages[1].content, '历史回答内容')
    assert.equal('streaming' in got.messages[0], false)
  })

  await check('重复登记同一 id：createSession 保留索引 createdAt，且不抹掉 pi 已 append 的正文', async () => {
    const before = await store.get('sess-a')
    const beforeIndex = readIndex().sessions.find((row) => row.id === 'sess-a')
    const summary = await store.createSession({ id: 'sess-a', title: '改过的标题' })
    assert.equal(summary.title, '改过的标题')
    assert.equal(summary.createdAt, beforeIndex.createdAt, '索引里已有 createdAt 时不得重置')
    assert.equal(summary.messageCount, 2, 'JSONL 已存在时摘要条数取真实正文')
    const after = await store.get('sess-a')
    assert.equal(after.createdAt, before.createdAt)
    assert.equal(after.messages.length, 2, 'createSession 只登记元数据，绝不抹掉 pi 自己 append 的正文 / toolResult')
  })

  await check('容量上限：消息条数 100 / 单条正文 12000，且列表最多 60 条', async () => {
    const manager = await store.getSessionManager('sess-big')
    const timestamp = Date.now()
    for (let i = 0; i < 140; i += 1) {
      manager.appendMessage({ role: 'user', content: `正文 ${i} ${'x'.repeat(13000)}`, timestamp: timestamp + i })
    }
    const got = await store.get('sess-big')
    assert.equal(got.messages.length, 100)
    assert.ok(got.messages.every((item) => item.content.length <= 12000))
    for (let i = 0; i < 70; i += 1) {
      await store.createSession({ id: `sess-n${i}`, title: `会话 sess-n${i}` })
    }
    const list = await store.list()
    assert.ok(list.sessions.length <= 60)
  })

  await check('删除会话：JSONL 与索引一起清掉，重开后读不到', async () => {
    await store.createSession({ id: 'sess-a', title: '会话 sess-a' })
    assert.deepEqual(await store.remove('sess-a'), { ok: true, removed: true })
    assert.equal(await reopen().get('sess-a'), null)
    assert.equal((await store.list()).sessions.some((item) => item.id === 'sess-a'), false)
    assert.equal(readIndex().sessions.some((row) => row.id === 'sess-a'), false)
    assert.deepEqual(await store.remove('sess-a'), { ok: true, removed: false })
  })

  await check('非法会话 id 不落盘、不读、不删', async () => {
    assert.equal(await store.get('../escape'), null)
    assert.deepEqual(await store.remove('../escape'), { ok: true, removed: false })
    await assert.rejects(store.createSession({ id: '../escape' }), /会话标识不合法/)
    await assert.rejects(store.appendUserMessage({ sessionId: '../escape', message: { id: 'u-x', content: '不该落盘' } }), /会话标识不合法/)
    await assert.rejects(store.getSessionManager('../escape'), /会话标识不合法/)
  })

  await check('无 Key 降级路径：appendUserMessage 把用户提问落盘并保留消息 id，二次调用不重复', async () => {
    const message = {
      id: 'u-degrade',
      content: '没有 Key 也要留住的问题',
      agentId: 'agent-default',
      reasoningMode: 'on',
    }
    const summary = await store.appendUserMessage({ sessionId: 'sess-degrade', message })
    assert.equal(summary.id, 'sess-degrade')
    assert.equal(summary.title, '没有 Key 也要留住的问题', '标题从首条用户提问派生')
    assert.equal(summary.messageCount, 1)
    const got = await store.get('sess-degrade')
    assert.equal(got.messages.length, 1)
    assert.equal(got.messages[0].content, '没有 Key 也要留住的问题')
    assert.equal(got.messages[0].id, 'u-degrade', '消息 id 以 topomindId 原样保留')
    assert.equal(got.messages[0].agentId, 'agent-default')
    assert.equal(got.messages[0].reasoningMode, 'on')
    const again = await store.appendUserMessage({ sessionId: 'sess-degrade', message })
    assert.equal(again.messageCount, 1, '同消息 id 幂等，不得重复 append')
    assert.equal((await store.get('sess-degrade')).messages.length, 1)
  })

  await check('降级路径连续追问：后续用户提问继续 append，同一句话不同消息 id 不被误去重', async () => {
    await store.appendUserMessage({ sessionId: 'sess-continuation', message: { id: 'u-m1', content: '第一条提问' } })
    await store.appendUserMessage({ sessionId: 'sess-continuation', message: { id: 'u-m2', content: '第二条提问' } })
    // 故意重复同一句话：去重必须按消息 id，不能按内容，否则第三次追问会被吞掉。
    await store.appendUserMessage({ sessionId: 'sess-continuation', message: { id: 'u-m3', content: '第二条提问' } })
    const got = await reopen().get('sess-continuation')
    assert.deepEqual(got.messages.map((item) => item.content),
      ['第一条提问', '第二条提问', '第二条提问'])
    assert.deepEqual(got.messages.map((item) => item.id), ['u-m1', 'u-m2', 'u-m3'])
  })

  await check('正常路径：pi 已写的 user 不被 appendUserMessage 重复 append，assistant 正文不被覆盖', async () => {
    const manager = await store.getSessionManager('sess-normal')
    appendConversation(manager, '已由 pi 写入的问题', '模型回答')
    const piUser = (await store.get('sess-normal')).messages[0]
    const summary = await store.appendUserMessage({
      sessionId: 'sess-normal',
      message: { id: piUser.id, content: '已由 pi 写入的问题' },
    })
    assert.equal(summary.messageCount, 2)
    const got = await store.get('sess-normal')
    assert.equal(got.messages.length, 2)
    assert.equal(got.messages[0].content, '已由 pi 写入的问题')
    assert.equal(got.messages[1].content, '模型回答', 'assistant 正文只认 pi 写进 JSONL 的版本')
  })

  await check('旧 sessions.json 一次性导入：正文 / 标题 / id 都保留，原文件不删', async () => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-pi-legacy-'))
    try {
      const legacy = path.join(legacyDir, '.topomind', 'ai', 'sessions.json')
      fs.mkdirSync(path.dirname(legacy), { recursive: true })
      fs.writeFileSync(legacy, JSON.stringify({
        schema: 'topomind.ai-session-file', version: 1,
        sessions: [record('legacy-1')],
      }), 'utf8')
      const migrated = createPiSessionStore({ getWorkDir: () => legacyDir, loadSdk })
      const list = await migrated.list()
      assert.equal(list.sessions.some((item) => item.id === 'legacy-1'), true)
      const got = await migrated.get('legacy-1')
      assert.equal(got.messages.length, 2)
      assert.equal(got.messages[0].id, 'u1', '历史消息 id 原样保留')
      assert.equal(got.messages[1].content, '历史回答内容')
      assert.equal(fs.existsSync(legacy), true, '归档文件必须保留')
      // 二次进入不重复导入。
      assert.equal((await migrated.migrateFromLegacy()).skipped, true)
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true })
    }
  })

  await check('按工作目录隔离：另一个工作目录看不到前一个的会话', async () => {
    const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-pi-sessions-other-'))
    try {
      const other = createPiSessionStore({ getWorkDir: () => otherDir, loadSdk })
      assert.deepEqual((await other.list()).sessions, [])
      assert.equal(await other.get('sess-big'), null)
    } finally {
      fs.rmSync(otherDir, { recursive: true, force: true })
    }
  })

  console.log(`\nAI_SESSION_STORE_VERIFIED (${checks} checks)`)
} finally {
  fs.rmSync(workDir, { recursive: true, force: true })
}
