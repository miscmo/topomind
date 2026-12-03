/**
 * 阶段 1 增量 PoC：pi JSONL 会话真源 / 真实 provider 注册 / 写闸门 / 信封隔离。
 *
 * 纯 Node、完全离线、零 Key、临时目录自动清理。与 pi-agent-poc.mjs（阶段 0）
 * 互补：这里验证的是 docs/design/pi-coding-agent-integration.md §9.4 的 A9/A10，
 * 以及 §5.4 / §5.5 的两条实现决策。
 *
 * 运行：npm run poc:pi:phase1
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const {
  createAgentSession,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  DefaultResourceLoader,
  defineTool,
  VERSION,
} = await import('@earendil-works/pi-coding-agent')
const { fauxProvider, fauxAssistantMessage, fauxToolCall } = await import('@earendil-works/pi-ai')

const verbose = process.argv.includes('--verbose')
const log = (...args) => { if (verbose) console.log('[phase1]', ...args) }
const checks = []
const homePi = path.join(os.homedir(), '.pi', 'agent')
const homePiBefore = fs.existsSync(homePi)
  ? fs.readdirSync(homePi).sort().join('|') : null

function plainText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.filter((part) => part?.type === 'text').map((part) => part.text).join('')
  return ''
}

function check(name, fn) {
  try {
    const detail = fn()
    checks.push({ name, ok: true, detail })
    console.log(`  ✅ ${name}${detail ? ` — ${detail}` : ''}`)
  } catch (error) {
    checks.push({ name, ok: false, error: error.message })
    console.error(`  ❌ ${name} — ${error.message}`)
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-pi-phase1-'))
const cwd = path.join(tmp, 'workspace')
const agentDir = path.join(tmp, 'agent-dir')
const sessionDir = path.join(cwd, '.topomind', 'ai', 'pi-sessions')
fs.mkdirSync(cwd, { recursive: true })
fs.mkdirSync(agentDir, { recursive: true })

const USER_TEXT = '把选中的节点改成红色'
const ENVELOPE = '[选中] nodeId=card-1\n[blockId] blk-9 (paragraph) 文本'
const OUTBOUND = `${USER_TEXT}\n\n${ENVELOPE}`
const SECOND_ROUND_MARK = 'SECOND_ROUND_SHOULD_NOT_HAPPEN'

let disposed = []
try {
  // -------------------------------------------------------------------------
  // B1：SessionManager.create/open/list/getEntries —— pi JSONL 真源往返
  // -------------------------------------------------------------------------
  const sessionId = 'sess-phase1-probe'
  const created = SessionManager.create(cwd, sessionDir, { id: sessionId })
  created.appendSessionInfo('阶段 1 探针会话')
  created.appendMessage({ role: 'user', content: USER_TEXT, timestamp: Date.now(), topomindId: `user-${Date.now().toString(36)}-legacy1` })
  created.appendMessage({
    role: 'assistant',
    content: [{ type: 'text', text: '已记录' }],
    api: 'openai-completions',
    provider: 'topomind-legacy',
    model: 'phase1',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop',
    timestamp: Date.now(),
  })
  const sessionFile = created.getSessionFile()
  const infos = await SessionManager.list(cwd, sessionDir)
  const reopened = SessionManager.open(sessionFile, sessionDir, cwd)
  const entries = reopened.getEntries()

  check('B1a JSONL 文件落在指定 sessionDir、list 能发现', () => {
    assert.ok(fs.existsSync(sessionFile), '会话文件未创建')
    assert.ok(sessionFile.startsWith(sessionDir), `落盘路径越界：${sessionFile}`)
    assert.equal(infos.length, 1)
    assert.equal(infos[0].id, sessionId)
    return path.basename(sessionFile)
  })

  check('B1b open 后能读回 header / session_info / 两条消息', () => {
    assert.equal(reopened.getSessionName(), '阶段 1 探针会话')
    assert.equal(reopened.getHeader().id, sessionId)
    const messages = entries.filter((entry) => entry.type === 'message')
    assert.equal(messages.length, 2)
    assert.equal(messages[0].message.role, 'user')
    assert.equal(messages[0].message.content, USER_TEXT)
    return `${entries.length} 个 entry / ${messages.length} 条消息`
  })

  check('B1c 投影 id 兼容 AgentQuestionRail 的 base36 时间解析', () => {
    const first = entries.find((entry) => entry.type === 'message')
    const ts = Date.parse(first.timestamp)
    const generated = `user-${ts.toString(36)}-abc123`
    const match = /^(?:user|assistant|msg)-([0-9a-z]+)-/.exec(generated)
    assert.ok(match, '生成的 id 不匹配现有正则')
    const parsed = Number.parseInt(match[1], 36)
    assert.equal(parsed, ts)
    // 迁移消息优先保留原 id（其中同样编码着历史时间）
    assert.match(first.message.topomindId, /^user-[0-9a-z]+-/)
    return `timestamp=${ts} -> base36=${match[1]}`
  })

  // -------------------------------------------------------------------------
  // B2：ModelRuntime.registerProvider + setRuntimeApiKey —— 真实模型配置注入
  // -------------------------------------------------------------------------
  const runtime = await ModelRuntime.create({
    authPath: path.join(agentDir, 'auth.json'),
    modelsPath: null,
    modelsStorePath: path.join(agentDir, 'models'),
    allowModelNetwork: false,
    refreshOnCreate: false,
  })
  const providerId = 'topomind-phase1'
  const modelName = 'qwen-plus'
  runtime.registerProvider(providerId, {
    name: `TopoMind ${modelName}`,
    baseUrl: 'https://example.invalid/v1',
    api: 'openai-completions',
    authHeader: true,
    models: [{
      id: modelName,
      name: modelName,
      api: 'openai-completions',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: false,
      contextWindow: 8000,
      maxTokens: 2048,
      baseUrl: 'https://example.invalid/v1',
    }],
  })
  await runtime.setRuntimeApiKey(providerId, 'phase1-in-memory-key')
  const registeredModel = runtime.getModel(providerId, modelName)

  check('B2 自定义 OpenAI-compatible provider 注册 + 内存 Key 注入', () => {
    assert.ok(registeredModel, 'getModel 返回空')
    assert.equal(registeredModel.provider, providerId)
    assert.equal(registeredModel.baseUrl, 'https://example.invalid/v1')
    assert.equal(registeredModel.api, 'openai-completions')
    assert.equal(runtime.hasConfiguredAuth(providerId), true)
    // Key 只在内存：auth.json 要么是空对象，要么不存在
    const authText = fs.existsSync(path.join(agentDir, 'auth.json'))
      ? fs.readFileSync(path.join(agentDir, 'auth.json'), 'utf8') : ''
    assert.ok(!authText.includes('phase1-in-memory-key'), '明文 Key 落盘了')
    return `model=${registeredModel.id} auth=runtime`
  })

  // -------------------------------------------------------------------------
  // B3 + B4：写闸门（混合读+写批次） + context 信封隔离
  // -------------------------------------------------------------------------
  const gateSessionId = 'sess-phase1-gate'
  const gateManager = SessionManager.create(cwd, sessionDir, { id: gateSessionId })
  const gateSessionFile = gateManager.getSessionFile()
  const faux = fauxProvider({ provider: 'topomind-phase1-faux' })
  const gateRuntime = await ModelRuntime.create({
    authPath: path.join(agentDir, 'gate-auth.json'),
    modelsPath: null,
    modelsStorePath: path.join(agentDir, 'gate-models'),
    allowModelNetwork: false,
    refreshOnCreate: false,
  })
  gateRuntime.registerNativeProvider(faux.provider)
  faux.setResponses([
    fauxAssistantMessage([
      fauxToolCall('graph_read', { query: '读' }),
      fauxToolCall('graph_write', { query: '写' }),
    ], { stopReason: 'toolUse' }),
    fauxAssistantMessage(SECOND_ROUND_MARK, { stopReason: 'stop' }),
  ])

  const executed = []
  let writeGateHit = false
  let injectedContent = ''
  let settleCount = 0
  const eventTypes = []
  const schema = { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false }
  const readTool = defineTool({
    name: 'graph_read', label: '读', description: '读图', parameters: schema,
    execute: async (toolCallId, params) => {
      executed.push({ name: 'graph_read', params })
      log('graph_read', toolCallId, params)
      return { content: [{ type: 'text', text: '{"nodes":[]}' }], details: {} }
    },
  })
  const writeTool = defineTool({
    name: 'graph_write', label: '写', description: '写图', parameters: schema,
    execute: async (toolCallId, params) => {
      executed.push({ name: 'graph_write', params })
      // 模拟 renderer 回传 Patch ops：主进程看到 ops 即置位写闸门
      writeGateHit = true
      log('graph_write', toolCallId, params)
      return { content: [{ type: 'text', text: '{"ops":[{"kind":"node.update"}]}' }], details: { ops: [{ kind: 'node.update' }] } }
    },
  })

  const settings = SettingsManager.inMemory({}, { projectTrusted: true })
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPromptOverride: () => 'TopoMind phase1 gate probe.',
    extensionFactories: [(pi) => {
      // 与 pi-agent-host.js 的 buildResourceLoader 同构：信封只在 LLM 请求里注入一次
      let envelope = OUTBOUND
      pi.on('context', (event) => {
        if (!envelope || !Array.isArray(event.messages)) return undefined
        const messages = [...event.messages]
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (messages[i]?.role !== 'user') continue
          messages[i] = { ...messages[i], content: envelope }
          break
        }
        envelope = ''
        injectedContent = messages.findLast((item) => item.role === 'user')?.content ?? ''
        return { messages }
      })
    }],
  })
  await loader.reload()

  const gate = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime: gateRuntime,
    model: faux.getModel(),
    noTools: 'all',
    tools: ['graph_read', 'graph_write'],
    customTools: [readTool, writeTool],
    resourceLoader: loader,
    sessionManager: gateManager,
    settingsManager: settings,
  })
  disposed.push(() => gate.session.dispose())
  const unsubscribe = gate.session.subscribe((event) => {
    if (!eventTypes.includes(event.type)) eventTypes.push(event.type)
    if (event.type === 'agent_settled') settleCount += 1
  })

  // 用户拍板：写工具出现即停。覆盖 Agent.finishTurn 是 1.7.0 唯一干净的正规终止口。
  const previousFinishTurn = gate.session.agent.finishTurn
  let finishTurnCalls = 0
  gate.session.agent.finishTurn = async (turn, signal) => {
    finishTurnCalls += 1
    if (writeGateHit) return { action: 'end' }
    return previousFinishTurn ? previousFinishTurn(turn, signal) : undefined
  }

  await gate.session.prompt(USER_TEXT)
  await gate.session.waitForIdle()
  unsubscribe()
  const finalText = gate.session.getLastAssistantText() ?? ''

  check('B3a 混合读+写批次：两个工具都执行（不 block、不 abort）', () => {
    assert.deepEqual(executed.map((item) => item.name).sort(), ['graph_read', 'graph_write'])
    return `${executed.length} 次执行`
  })

  check('B3b 写工具 ops 出现后 finishTurn 返回 end，loop 没有第二轮', () => {
    assert.equal(writeGateHit, true)
    assert.equal(finishTurnCalls, 1, `finishTurn 被调用 ${finishTurnCalls} 次`)
    assert.ok(!finalText.includes(SECOND_ROUND_MARK), '发起了第二轮 provider 请求')
    assert.equal(settleCount, 1, '未收敛到 agent_settled')
    assert.ok(eventTypes.includes('tool_execution_end'))
    return `事件类型 ${eventTypes.length} 种 / settle=1`
  })

  check('B4a 信封只在 LLM 请求里注入，JSONL 里 user 正文仍是原文', () => {
    assert.ok(plainText(injectedContent).includes(ENVELOPE), 'context 钩子未注入信封')
    const onDisk = fs.readFileSync(gateSessionFile, 'utf8')
    const userLine = onDisk.split('\n').filter(Boolean).map((line) => JSON.parse(line))
      .find((entry) => entry.type === 'message' && entry.message?.role === 'user')
    assert.ok(userLine, 'JSONL 里没有 user 消息')
    // pi 会把 user content 规范化成 TextContent[]，取纯文本比较
    assert.equal(plainText(userLine.message.content), USER_TEXT)
    assert.ok(!onDisk.includes('nodeId=card-1'), '信封写进了会话正文')
    return 'outbound=含信封 / jsonl=原文'
  })

  check('B4b 写闸门命中后会话仍可重开（JSONL 保持可读）', () => {
    const reopenedGate = SessionManager.open(gateSessionFile, sessionDir, cwd)
    const messages = reopenedGate.getEntries().filter((entry) => entry.type === 'message')
    assert.ok(messages.length >= 3, `消息条目过少：${messages.length}`)
    return `${messages.length} 条消息条目（含 toolResult）`
  })

  check('B5 版本与零外联 / 零 ~/.pi 改动', () => {
    assert.equal(VERSION, '1.7.0')
    const homePiAfter = fs.existsSync(homePi)
      ? fs.readdirSync(homePi).sort().join('|') : null
    assert.equal(homePiAfter, homePiBefore, '本次运行改动了 ~/.pi/agent')
    return `pi ${VERSION} / node ${process.version}`
  })
} finally {
  for (const dispose of disposed) {
    try { dispose() } catch { /* 已释放 */ }
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 })
}

const failed = checks.filter((item) => !item.ok)
console.log(`\nPI_PHASE1_POC_RESULT ${checks.length - failed.length}/${checks.length}`)
if (failed.length > 0) process.exitCode = 1
else console.log('PI_AGENT_PHASE1_POC_VERIFIED')
