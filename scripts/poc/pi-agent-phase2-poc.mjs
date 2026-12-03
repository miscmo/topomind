#!/usr/bin/env node
/**
 * 阶段 2 准入门槛：在**真实 Electron 主进程**里，用本地 OpenAI-compatible
 * HTTP mock 端到端驱动产品代码 electron/services/pi-agent-host.js 的 startPiRun()。
 *
 * 与阶段 0/1 的 fauxProvider 离线 PoC 不同，本脚本验证的是真实网络层：
 *   - ModelRuntime.registerProvider 注入的 baseURL / apiKey 是否真的发出请求；
 *   - pi-ai 的 openai-completions 流能否解析现有 GUI 冒烟同款 SSE 帧；
 *   - 混合「只读 + 写」工具批次下，finishTurn → end 是否在**真实 HTTP 请求**后依然生效；
 *   - 工具反向 IPC 与 Patch ops 回推、会话 JSONL 落盘、信封隔离。
 *
 * 零外网：mock server 只监听 127.0.0.1 随机端口；任何对外部地址的请求都会失败。
 * 运行：node scripts/poc/pi-agent-phase2-poc.mjs
 * 成功输出 PI_AGENT_PHASE2_VERIFIED。
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const electronBin = require('electron')
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const hostPath = path.join(projectRoot, 'electron', 'services', 'pi-agent-host.js')
const hostUrl = pathToFileURL(hostPath).href
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-pi-phase2-'))

fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({
  name: 'tm-pi-phase2',
  version: '1.0.0',
  type: 'module',
  main: 'main.mjs',
}))

// 内嵌主进程脚本用字符串生成，避免给产品代码加任何测试专用分支。
fs.writeFileSync(path.join(tmp, 'main.mjs'), `import { app } from 'electron'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-pi-phase2-userdata-'))
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-pi-phase2-workdir-'))
app.setPath('userData', userData)
fs.mkdirSync(path.join(workDir, '.topomind', 'ai'), { recursive: true })

let host = null
let server = null
const requests = []
const events = []
const toolRequests = []
let patchRequest = null
let settledResolve = null
const settledPromise = new Promise((resolve) => { settledResolve = resolve })

function report(result) {
  console.log('PI_PHASE2_RESULT=' + JSON.stringify(result))
  try { server?.close() } catch {}
  try { fs.rmSync(userData, { recursive: true, force: true }) } catch {}
  try { fs.rmSync(workDir, { recursive: true, force: true }) } catch {}
  app.exit(result && result.ok ? 0 : 1)
}

/** OpenAI-compatible SSE：与 verify-ai-agent-tools-gui.mjs 同款帧格式。 */
function toolCallFrames(calls) {
  const frames = [{ choices: [{ delta: { role: 'assistant', content: '' } }] }]
  calls.forEach((call, index) => {
    frames.push({ choices: [{ delta: { tool_calls: [{
      index, id: call.id, type: 'function',
      function: { name: call.name, arguments: '' },
    }] } }] })
  })
  calls.forEach((call, index) => {
    frames.push({ choices: [{ delta: { tool_calls: [{
      index, function: { arguments: JSON.stringify(call.arguments) },
    }] } }] })
  })
  frames.push({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
  return frames
}

function textFrames(text) {
  return [
    { choices: [{ delta: { role: 'assistant', content: '' } }] },
    { choices: [{ delta: { content: text } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ]
}

function writeSse(res, frames) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })
  for (const frame of frames) res.write('data: ' + JSON.stringify(frame) + '\\n\\n')
  res.write('data: [DONE]\\n\\n')
  res.end()
}

function startServer() {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      if (req.method !== 'POST' || !String(req.url).includes('/chat/completions')) {
        res.writeHead(404).end()
        return
      }
      let raw = ''
      req.on('data', (chunk) => { raw += chunk })
      req.on('end', () => {
        let body = {}
        try { body = JSON.parse(raw || '{}') } catch { /* 非法请求按空处理 */ }
        requests.push({
          url: String(req.url),
          authorization: String(req.headers.authorization ?? ''),
          model: body.model,
          stream: body.stream,
          toolNames: (body.tools ?? []).map((item) => item?.function?.name).filter(Boolean),
          systemCount: (body.messages ?? []).filter((item) => item.role === 'system').length,
          firstUser: String((body.messages ?? []).find((item) => item.role === 'user')?.content ?? ''),
          toolResultCount: (body.messages ?? []).filter((item) => item.role === 'tool').length,
        })
        if (requests.length === 1) {
          // 同批混合：一个只读工具 + 一个写工具。写工具出现即停，不应有第二次请求。
          writeSse(res, toolCallFrames([
            { id: 'call_read', name: 'graph_read', arguments: { roomPath: 'room-1' } },
            { id: 'call_write', name: 'node_rename', arguments: { nodeId: 'n1', title: '改名' } },
          ]))
        } else {
          // 若走到这里，说明 finishTurn 没能在真实链路里拦住下一轮。
          writeSse(res, textFrames('PHASE2_UNEXPECTED_SECOND_ANSWER'))
        }
      })
    })
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
}

function send(channel, payload) {
  if (channel === 'pi:agent:event') {
    events.push(payload)
    if (payload.type === 'settled' || payload.type === 'error') settledResolve(payload)
    return
  }
  if (channel === 'pi:tool:request') {
    toolRequests.push({ name: payload.name, params: payload.params })
    const isWrite = payload.name === 'node_rename'
    // 模拟 renderer 侧 piToolEndpoint：读工具返回数据，写工具只产 Patch ops 不落盘。
    host.resolveToolResponse({
      requestId: payload.requestId,
      content: isWrite ? '已生成改名建议（未写盘）' : JSON.stringify({ roomPath: 'room-1', nodes: [] }),
      isError: false,
      ops: isWrite ? [{ type: 'node.rename', nodeId: 'n1', title: '改名' }] : [],
    })
    return
  }
  if (channel === 'pi:patch:request') patchRequest = payload
}

app.whenReady().then(async () => {
  let result = null
  try {
    const port = await startServer()
    host = await import(${JSON.stringify(hostUrl)})
    const status = host.getPiAgentStatus()
    // 不设任何 env：阶段 2B 起 pi 是唯一引擎，旧 native 链路已物理删除。
    // 即便残留 TOPOMIND_PI_AGENT=0，也不得再出现任何 native 分支。
    process.env.TOPOMIND_PI_AGENT = '0'
    const noFallback = host.isPiAgentEnabled() === true
      && host.getPiAgentStatus().engine === 'pi'
    delete process.env.TOPOMIND_PI_AGENT
    const stillPi = host.isPiAgentEnabled() === true
    host.initPiHost({
      keyStore: {
        resolveModel: () => ({
          config: {
            baseURL: 'http://127.0.0.1:' + port + '/v1',
            model: 'phase2-mock-model',
            contextBudget: 8000,
            maxTokens: 2048,
          },
          apiKey: 'phase2-runtime-key',
        }),
      },
      getWorkDir: () => workDir,
      send,
    })

    const started = await host.startPiRun({
      taskId: 'task-phase2-1',
      sessionId: 'sess-phase2-1',
      text: '请把节点改名',
      outboundText: '[选中清单]\\n[graph_read] 节点 n1\\n请把节点改名',
      agentSnapshot: { systemPrompt: 'You are TopoMind phase2 probe.', reasoning: { mode: 'off' } },
      modelId: 'model.phase2',
      toolDefinitions: [
        { type: 'function', function: { name: 'graph_read', description: '读取图数据', parameters: { type: 'object', properties: { roomPath: { type: 'string' } } } } },
        { type: 'function', function: { name: 'node_rename', description: '重命名节点', parameters: { type: 'object', properties: { nodeId: { type: 'string' }, title: { type: 'string' } } } } },
      ],
      allowedToolIds: ['graph.read', 'node.rename'],
      maxToolRounds: 20,
    })

    await Promise.race([
      settledPromise,
      new Promise((resolve) => setTimeout(() => resolve({ type: 'timeout' }), 45000)),
    ])

    const store = host.getPiSessionStore()
    const record = await store.get('sess-phase2-1')
    const info = await store.getSessionManager('sess-phase2-1')
    const sessionFile = info.getSessionFile()
    const jsonl = sessionFile && fs.existsSync(sessionFile) ? fs.readFileSync(sessionFile, 'utf8') : ''
    const eventTypes = [...new Set(events.map((event) => event.type))]

    const checks = {
      C1_start_ok: started.ok === true && started.engine === 'pi',
      C2_default_engine_pi: status.enabled === true && status.engine === 'pi',
      C11_single_engine_no_fallback: noFallback && stillPi,
      C3_single_http_request: requests.length === 1,
      C4_openai_compatible_request: requests[0]?.url?.includes('/chat/completions') === true
        && requests[0]?.model === 'phase2-mock-model'
        && requests[0]?.stream === true
        && requests[0]?.authorization.includes('phase2-runtime-key') === true
        && requests[0]?.systemCount === 1
        && requests[0]?.toolNames.length === 2
        && requests[0]?.toolNames.includes('graph_read')
        && requests[0]?.toolNames.includes('node_rename'),
      C5_envelope_outbound_only: requests[0]?.firstUser.includes('[选中清单]') === true
        && jsonl.includes('请把节点改名') === true
        && jsonl.includes('[选中清单]') === false,
      C6_both_tools_executed: toolRequests.length === 2
        && toolRequests.some((item) => item.name === 'graph_read')
        && toolRequests.some((item) => item.name === 'node_rename'),
      C7_write_gate_ops: Array.isArray(patchRequest?.ops) && patchRequest.ops.length === 1
        && patchRequest.ops[0].type === 'node.rename',
      C8_settled_without_error: events.some((event) => event.type === 'settled' && event.writeGate === true)
        && !events.some((event) => event.type === 'error'),
      C9_session_jsonl: Boolean(record) && jsonl.includes('sess-phase2-1') === true
        && jsonl.includes('"role":"assistant"') === true,
      C10_event_stream: eventTypes.includes('started') && eventTypes.includes('tool_start')
        && eventTypes.includes('tool_end') && eventTypes.includes('settled'),
    }
    result = {
      ok: Object.values(checks).every(Boolean),
      checks,
      detail: {
        requestCount: requests.length,
        firstRequest: requests[0] ?? null,
        toolRequests,
        patchOps: patchRequest?.ops ?? [],
        eventTypes,
        recordMessages: record?.messages?.length ?? -1,
        jsonlBytes: jsonl.length,
        node: process.versions.node,
        electron: process.versions.electron,
      },
    }
    host.disposePiHost()
  } catch (error) {
    result = { ok: false, error: String(error && error.stack || error), checks: {} }
  }
  report(result)
})
`)

// 刻意不设 TOPOMIND_PI_AGENT：验证默认引擎就是 pi，而不是靠环境变量「开」出来的。
const env = { ...process.env }
delete env.TOPOMIND_PI_AGENT
delete env.ELECTRON_RUN_AS_NODE

const child = spawn(electronBin, [tmp, '--no-sandbox'], {
  env,
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
})
let output = ''
let result = null
const timer = setTimeout(() => { child.kill() }, 120_000)
child.stdout.on('data', (chunk) => { output += chunk.toString() })
child.stderr.on('data', (chunk) => { output += chunk.toString() })
child.on('close', (code) => {
  clearTimeout(timer)
  const match = output.match(/PI_PHASE2_RESULT=(\{.*\})/)
  if (match) {
    try { result = JSON.parse(match[1]) } catch { /* 下面统一报错 */ }
  }
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}

  console.log('\n=== 阶段 2：真实 HTTP 端到端 Pi 宿主验证 ===')
  console.log('exitCode:', code)
  if (result) {
    for (const [name, passed] of Object.entries(result.checks ?? {})) {
      console.log(`  ${passed ? 'PASS' : 'FAIL'}  ${name}`)
    }
    if (!result.ok) console.log('detail:', JSON.stringify(result.detail ?? result.error, null, 2))
  } else {
    console.log('未捕获探针结果，原始输出：\n' + output.slice(-3000))
  }
  if (result?.ok && code === 0) {
    console.log('\nPI_AGENT_PHASE2_VERIFIED')
  } else {
    console.error('\nPI_AGENT_PHASE2_FAILED')
    process.exitCode = 1
  }
})
