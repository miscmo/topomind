/**
 * 历史会话存储门禁（阶段 2B：真源 = pi JSONL）。
 *
 * 旧 ai-session-store.js 已删除，这里直接驱动主进程
 * electron/services/pi-session-store.js（不启动 Electron），覆盖：
 *  - 新建 / 删除会话、空会话索引、正文 append-only 持久化、重新打开读回；
 *  - 旧 sessions.json 的一次性导入（原文件保留作归档）；
 *  - 归一化 / 容量上限 / 非法 id / 按工作目录隔离。
 *
 * 与旧脚本的差异：pi JSONL 是 append-only，渲染层的整篇 upsert 被降成
 * 「写元数据索引 + 去重写标题 + 补写缺失的 user 消息」，正文必须由
 * getSessionManager() 的同一个 manager append —— 这正是产品运行时
 * AgentSession 的写盘方式。无 Key 降级时 pi 完全不启动，后续追问只能靠
 * upsert 补写，否则切会话 / 重启后历史正文只剩第一条。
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
    const index = fs.existsSync(indexPath)
      ? JSON.parse(fs.readFileSync(indexPath, 'utf8'))
      : { sessions: [] }
    assert.equal(index.sessions.length, 0)
  })

  await check('新建空会话：只写元数据索引，正文不落盘', async () => {
    const summary = await store.upsert(record('sess-a', { messages: [] }))
    assert.equal(summary.id, 'sess-a')
    assert.equal(summary.messageCount, 0)
    assert.equal(fs.existsSync(indexPath), true)
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'))
    assert.equal(index.version, 1)
    assert.equal(index.sessions.length, 1)
    assert.ok(!JSON.stringify(index).includes('第一条问题'), '索引绝不存会话正文')
    assert.deepEqual(jsonlFiles(), [], '空会话不应产生 JSONL')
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

  await check('更新标题保留 createdAt，且不整篇覆盖已有正文', async () => {
    const before = await store.get('sess-a')
    await store.upsert(record('sess-a', { title: '改过的标题', messages: [] }))
    const after = await store.get('sess-a')
    assert.equal(after.title, '改过的标题')
    assert.equal(after.createdAt, before.createdAt)
    assert.equal(after.messages.length, 2, 'upsert 绝不抹掉 pi 自己 append 的正文 / toolResult')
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
      await store.upsert(record(`sess-n${i}`, { updatedAt: 1700000100000 + i, messages: [] }))
    }
    const list = await store.list()
    assert.ok(list.sessions.length <= 60)
  })

  await check('删除会话：JSONL 与索引一起清掉，重开后读不到', async () => {
    await store.upsert(record('sess-a', { updatedAt: Date.now(), messages: [] }))
    assert.deepEqual(await store.remove('sess-a'), { ok: true, removed: true })
    assert.equal(await reopen().get('sess-a'), null)
    assert.equal((await store.list()).sessions.some((item) => item.id === 'sess-a'), false)
    assert.deepEqual(await store.remove('sess-a'), { ok: true, removed: false })
  })

  await check('非法会话 id 不落盘、不读、不删', async () => {
    assert.equal(await store.get('../escape'), null)
    assert.deepEqual(await store.remove('../escape'), { ok: true, removed: false })
    await assert.rejects(store.upsert(record('../escape')), /会话标识不合法/)
    await assert.rejects(store.getSessionManager('../escape'), /会话标识不合法/)
  })

  await check('未配置 Key 的降级路径：upsert 快照在 JSONL 缺失时把用户消息落盘且不重复', async () => {
    const snapshot = { messages: [{ id: 'u-degrade', role: 'user', content: '没有 Key 也要留住的问题' }] }
    await store.upsert(record('sess-degrade', snapshot))
    const got = await store.get('sess-degrade')
    assert.equal(got.messages.length, 1)
    assert.equal(got.messages[0].content, '没有 Key 也要留住的问题')
    await store.upsert(record('sess-degrade', snapshot))
    assert.equal((await store.get('sess-degrade')).messages.length, 1, '二次 upsert 不得重复 append')
  })

  await check('降级路径连续追问：JSONL 已存在时后续用户提问继续 append，重开不丢', async () => {
    const first = { messages: [{ id: 'u-m1', role: 'user', content: '第一条提问' }] }
    const second = { messages: [
      { id: 'u-m1', role: 'user', content: '第一条提问' },
      { id: 'u-m2', role: 'user', content: '第二条提问' },
    ] }
    // 故意重复同一句话：最长公共前缀比对必须能留住第三次追问，而不是按内容去重。
    const third = { messages: [
      ...second.messages,
      { id: 'u-m3', role: 'user', content: '第二条提问' },
    ] }
    await store.upsert(record('sess-continuation', first))
    await store.upsert(record('sess-continuation', second))
    await store.upsert(record('sess-continuation', third))
    const got = await reopen().get('sess-continuation')
    assert.deepEqual(got.messages.map((item) => item.content),
      ['第一条提问', '第二条提问', '第二条提问'])
  })

  await check('正常路径：pi 已写的 user 不被 upsert 重复 append，assistant 正文不被快照覆盖', async () => {
    const manager = await store.getSessionManager('sess-normal')
    appendConversation(manager, '已由 pi 写入的问题', '模型回答')
    await store.upsert(record('sess-normal', { messages: [
      { id: 'u-normal', role: 'user', content: '已由 pi 写入的问题' },
      { id: 'a-normal', role: 'assistant', content: '模型回答（渲染层额外拼了 notice）' },
    ] }))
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
