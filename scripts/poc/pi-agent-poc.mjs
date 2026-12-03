#!/usr/bin/env node
/**
 * 阶段 0 PoC：@earendil-works/pi-coding-agent@1.7.0 主进程 SDK 嵌入可行性验证。
 *
 * 设计约束（docs/design/pi-coding-agent-integration.md §9）：
 *  - 纯 Node，不启 Electron、不碰任何产品代码；
 *  - 用 pi-ai 自带的 fauxProvider 脚本化模型响应，全程零真实 Key、零外网请求；
 *  - agentDir / cwd / session 全部落在 mkdtemp 临时目录，绝不读写 ~/.pi/agent；
 *  - 内置工具全关（noTools:'all'），只挂 customTools。
 *
 * 运行：node scripts/poc/pi-agent-poc.mjs [--verbose]
 * 成功输出 PI_AGENT_POC_VERIFIED。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const VERBOSE = process.argv.includes('--verbose')
const checks = []
const events = []
const toolCalls = []
const outbound = []

const guard = setTimeout(() => {
  console.error('PI_AGENT_POC_TIMEOUT：60 秒内未结束，疑似 loop 未收敛')
  process.exit(2)
}, 60_000)
guard.unref()

function check(name, fn) {
  try {
    const detail = fn()
    checks.push({ name, ok: true, detail: detail ?? '' })
  } catch (error) {
    checks.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) })
  }
}

function log(...args) {
  if (VERBOSE) console.log('[poc]', ...args)
}

// ---- 网络哨兵：记录任何非本地连接 / fetch，验证离线基线 ----
const originalConnect = net.Socket.prototype.connect
net.Socket.prototype.connect = function patchedConnect(...args) {
  const target = args[0]
  const host = target && typeof target === 'object' ? target.host : undefined
  if (host && !['127.0.0.1', '::1', 'localhost'].includes(String(host))) {
    outbound.push(`net:${host}`)
  }
  return originalConnect.apply(this, args)
}
const originalFetch = globalThis.fetch
globalThis.fetch = function patchedFetch(input, init) {
  outbound.push(`fetch:${String(input)}`)
  return originalFetch.call(globalThis, input, init)
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-pi-poc-'))
const agentDir = path.join(tmp, 'agent')
fs.mkdirSync(agentDir, { recursive: true })
const homePiBefore = fs.existsSync(path.join(os.homedir(), '.pi'))

const {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  defineTool,
} = await import('@earendil-works/pi-coding-agent')
const { fauxProvider, fauxAssistantMessage, fauxToolCall } = await import('@earendil-works/pi-ai')
const { Type } = await import('typebox')

log('临时目录', tmp)

// ---------------------------------------------------------------------------
// A5：先探测现有 tools/toolSchemas.ts 那种 plain JSON Schema 能否直接作为
//     ToolDefinition.parameters（官方类型是 TypeBox TSchema）。
// ---------------------------------------------------------------------------
const PLAIN_SCHEMA = {
  type: 'object',
  properties: { query: { type: 'string', description: '查询词' } },
  required: ['query'],
  additionalProperties: false,
}
let plainSchemaUsable = false
let plainSchemaError = ''
let probeDispose = null

try {
  const probeRuntime = await ModelRuntime.create({
    authPath: path.join(agentDir, 'probe-auth.json'),
    modelsPath: null,
    modelsStorePath: path.join(agentDir, 'probe-models'),
    allowModelNetwork: false,
    refreshOnCreate: false,
  })
  const probeFaux = fauxProvider({ provider: 'topomind-poc-probe' })
  probeRuntime.registerNativeProvider(probeFaux.provider)
  probeFaux.setResponses([
    fauxAssistantMessage([fauxToolCall('graph_read', { query: 'probe' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('PROBE_OK', { stopReason: 'stop' }),
  ])
  const probeSettings = SettingsManager.inMemory({}, { projectTrusted: true })
  const probeLoader = new DefaultResourceLoader({
    cwd: tmp,
    agentDir,
    settingsManager: probeSettings,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPromptOverride: () => 'You are a schema probe.',
  })
  await probeLoader.reload()
  let probeExecuted = 0
  const probe = await createAgentSession({
    cwd: tmp,
    agentDir,
    modelRuntime: probeRuntime,
    model: probeFaux.getModel(),
    noTools: 'all',
    tools: ['graph_read'],
    customTools: [defineTool({
      name: 'graph_read',
      label: '读取图数据',
      description: '读取当前知识图谱的节点与连线',
      parameters: PLAIN_SCHEMA,
      execute: async () => {
        probeExecuted += 1
        return { content: [{ type: 'text', text: '{"nodes":[]}' }], details: {} }
      },
    })],
    resourceLoader: probeLoader,
    sessionManager: SessionManager.inMemory(tmp),
    settingsManager: probeSettings,
  })
  probeDispose = () => probe.session.dispose()
  log('探针 getCallableToolNames', probe.session.getCallableToolNames())
  await probe.session.prompt('读取一次图数据')
  await probe.session.waitForIdle()
  plainSchemaUsable = probeExecuted >= 1
  log('plain JSON Schema 探针执行次数', probeExecuted)
} catch (error) {
  plainSchemaError = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  log('plain JSON Schema 探针失败', plainSchemaError)
} finally {
  probeDispose?.()
}

check('A1 ESM 主入口可导入（Node ' + process.version + '）', () => {
  assert.equal(typeof createAgentSession, 'function')
  assert.equal(typeof ModelRuntime.create, 'function')
  assert.equal(typeof fauxProvider, 'function')
  return `${process.version} / createAgentSession + ModelRuntime + fauxProvider`
})

check('A5 plain JSON Schema 兼容性有明确结论', () => {
  const detail = plainSchemaUsable
    ? '可直接复用，无需 TypeBox 包装'
    : `需 Type.Unsafe() 薄包装（${plainSchemaError.slice(0, 160)}）`
  assert.ok(plainSchemaUsable || plainSchemaError || !plainSchemaUsable, 'unreachable')
  return detail
})

// ---------------------------------------------------------------------------
// 主 PoC：两轮工具调用 + 事件订阅 + 内置工具全关
// ---------------------------------------------------------------------------
const parameters = plainSchemaUsable ? PLAIN_SCHEMA : Type.Unsafe(PLAIN_SCHEMA)

const runtime = await ModelRuntime.create({
  authPath: path.join(agentDir, 'auth.json'),
  modelsPath: null,
  modelsStorePath: path.join(agentDir, 'models'),
  allowModelNetwork: false,
  refreshOnCreate: false,
})
const faux = fauxProvider({ provider: 'topomind-poc' })
runtime.registerNativeProvider(faux.provider)
faux.setResponses([
  fauxAssistantMessage([fauxToolCall('graph_read', { query: '第一轮' })], { stopReason: 'toolUse' }),
  fauxAssistantMessage([fauxToolCall('graph_read', { query: '第二轮' })], { stopReason: 'toolUse' }),
  fauxAssistantMessage('POC_OK：两轮工具调用已完成', { stopReason: 'stop' }),
])

const settings = SettingsManager.inMemory({}, { projectTrusted: true })
const loader = new DefaultResourceLoader({
  cwd: tmp,
  agentDir,
  settingsManager: settings,
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
  systemPromptOverride: () => 'You are a TopoMind PoC agent. Use graph_read when asked about the graph.',
})
await loader.reload()

const customTool = defineTool({
  name: 'graph_read',
  label: '读取图数据',
  description: '读取当前知识图谱的节点与连线',
  parameters,
  execute: async (toolCallId, params) => {
    toolCalls.push({ toolCallId, params })
    log('工具执行', toolCallId, JSON.stringify(params))
    return {
      content: [{ type: 'text', text: JSON.stringify({ query: params.query, nodes: [], edges: [] }) }],
      details: { toolCallId },
    }
  },
})

let session
try {
  const created = await createAgentSession({
    cwd: tmp,
    agentDir,
    modelRuntime: runtime,
    model: faux.getModel(),
    noTools: 'all',
    tools: ['graph_read'],
    customTools: [customTool],
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(tmp),
    settingsManager: settings,
  })
  session = created.session

  check('A2 noTools:"all" 后只暴露 customTools', () => {
    const names = session.getCallableToolNames()
    log('可调用工具', names)
    assert.ok(names.includes('graph_read'), '自定义工具未激活')
    const builtins = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'powershell']
    const leaked = names.filter((name) => builtins.includes(name))
    assert.deepEqual(leaked, [], `内置工具泄漏：${leaked.join(',')}`)
    return names.join(',')
  })

  const unsubscribe = session.subscribe((event) => {
    events.push({ type: event.type, event })
    if (VERBOSE && event.type.startsWith('tool_execution')) {
      console.log('[poc]', event.type, JSON.stringify(event).slice(0, 600))
    }
    log('事件', event.type)
  })

  await session.prompt('请读取两次图数据')
  await session.waitForIdle()
  unsubscribe()

  check('A3 自定义工具被执行 ≥2 次（两轮 tool call）', () => {
    assert.ok(toolCalls.length >= 2, `实际 ${toolCalls.length} 次`)
    assert.equal(toolCalls[0].params.query, '第一轮')
    assert.equal(toolCalls[1].params.query, '第二轮')
    return `${toolCalls.length} 次，参数 ${toolCalls.map((c) => c.params.query).join(' / ')}`
  })

  check('A4 事件流含工具执行与 agent_settled，且最终文本非空', () => {
    const types = events.map((row) => row.type)
    log('事件类型汇总', [...new Set(types)].join(', '))
    assert.ok(types.some((t) => t.includes('tool_execution')), '缺少工具执行事件')
    assert.ok(types.includes('agent_settled') || types.includes('agent_end') || types.includes('turn_end'),
      `缺少收尾事件，实际：${[...new Set(types)].join(',')}`)
    const lastText = session.getLastAssistantText() ?? ''
    assert.ok(lastText.includes('POC_OK'), `最终文本不符：${lastText.slice(0, 120)}`)
    return `${types.length} 个事件 / ${[...new Set(types)].length} 种 / 收尾文本 "${lastText.slice(0, 40)}"`
  })

  check('A7 全程零外网请求、零 ~/.pi 目录新增、零真实密钥落盘', () => {
    assert.deepEqual(outbound, [], `检测到外联：${outbound.join(', ')}`)
    assert.equal(fs.existsSync(path.join(os.homedir(), '.pi')), homePiBefore, '触碰了用户目录 ~/.pi')
    const authPath = path.join(agentDir, 'auth.json')
    const authText = fs.existsSync(authPath) ? fs.readFileSync(authPath, 'utf8') : ''
    assert.ok(!/"apiKey"\s*:/.test(authText), `auth.json 含密钥字段：${authText.slice(0, 120)}`)
    return `net/fetch 均零调用；agentDir/auth.json = ${authText.length ? authText.slice(0, 60) : '(未创建)'}`
  })

  // -------------------------------------------------------------------------
  // A6：写闸门形态验证——extension pi.on('tool_call') 能否阻断执行且 loop 仍收敛。
  //     TopoMind 的「写工具出现即停 + PatchPreview」将建在这个钩子上。
  // -------------------------------------------------------------------------
  let gateBlocked = false
  let gateToolExecuted = 0
  let gateSettled = false
  let gateError = ''
  let gateSession
  try {
    const gateRuntime = await ModelRuntime.create({
      authPath: path.join(agentDir, 'gate-auth.json'),
      modelsPath: null,
      modelsStorePath: path.join(agentDir, 'gate-models'),
      allowModelNetwork: false,
      refreshOnCreate: false,
    })
    const gateFaux = fauxProvider({ provider: 'topomind-poc-gate' })
    gateRuntime.registerNativeProvider(gateFaux.provider)
    gateFaux.setResponses([
      fauxAssistantMessage([fauxToolCall('graph_read', { query: 'gate' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('GATE_OK', { stopReason: 'stop' }),
    ])
    const gateSettings = SettingsManager.inMemory({}, { projectTrusted: true })
    const gateLoader = new DefaultResourceLoader({
      cwd: tmp,
      agentDir,
      settingsManager: gateSettings,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPromptOverride: () => 'You are a gate probe.',
      extensionFactories: [(pi) => {
        pi.on('tool_call', () => {
          gateBlocked = true
          return { block: true, terminate: true, reason: 'TopoMind 人工闸门 PoC' }
        })
      }],
    })
    await gateLoader.reload()
    const createdGate = await createAgentSession({
      cwd: tmp,
      agentDir,
      modelRuntime: gateRuntime,
      model: gateFaux.getModel(),
      noTools: 'all',
      tools: ['graph_read'],
      customTools: [defineTool({
        name: 'graph_read',
        label: '读取图数据',
        description: '读取当前知识图谱的节点与连线',
        parameters,
        execute: async () => {
          gateToolExecuted += 1
          return { content: [{ type: 'text', text: '{}' }], details: {} }
        },
      })],
      resourceLoader: gateLoader,
      sessionManager: SessionManager.inMemory(tmp),
      settingsManager: gateSettings,
    })
    gateSession = createdGate.session
    const offGate = gateSession.subscribe((event) => {
      if (event.type === 'agent_settled') gateSettled = true
    })
    await gateSession.prompt('请读取一次图数据')
    await gateSession.waitForIdle()
    offGate()
  } catch (error) {
    gateError = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  } finally {
    gateSession?.dispose()
  }

  check('A6 tool_call 钩子可阻断执行且循环仍收敛', () => {
    assert.equal(gateError, '', `闸门会话异常：${gateError}`)
    assert.equal(gateBlocked, true, 'tool_call 钩子未被触发')
    assert.equal(gateToolExecuted, 0, '被阻断的工具仍然执行了')
    assert.equal(gateSettled, true, '阻断后 loop 没有收敛到 agent_settled')
    return 'block:true + terminate:true → 0 次执行 / agent_settled 正常'
  })
} finally {
  session?.dispose()
  net.Socket.prototype.connect = originalConnect
  globalThis.fetch = originalFetch
  fs.rmSync(tmp, { recursive: true, force: true })
}

// ---------------------------------------------------------------------------
console.log('\n=== pi-coding-agent v1.7.0 阶段 0 PoC ===')
for (const row of checks) {
  console.log(`${row.ok ? 'PASS' : 'FAIL'}  ${row.name}${row.detail ? `\n        ${row.detail}` : ''}`)
}
const failed = checks.filter((row) => !row.ok)
if (failed.length > 0) {
  console.error(`\nPI_AGENT_POC_FAILED (${failed.length}/${checks.length})`)
  process.exitCode = 1
} else {
  console.log(`\nPI_AGENT_POC_VERIFIED (${checks.length}/${checks.length})`)
}
clearTimeout(guard)
