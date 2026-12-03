#!/usr/bin/env node
/**
 * 阶段 2B 准入门槛：真实 Electron 主进程 + 本地 OpenAI-compatible HTTP mock，
 * 验证物理删除旧链路后新写的两段逻辑确实成立：
 *
 *  D1/D2 轮次上限不硬截断：第一轮回灌工具结果后，还会发一次收尾请求让模型作答，
 *      且收尾轮由 beforeToolCall 拦掉全部幻觉工具（pi 1.7.0 改不动 transcript 的工具声明）；
 *  D3 收尾说明以 notice 事件接在当前气泡，settled 正常；
 *  D4/D5 子委托走一次性 inMemory 会话：返回文本、不落盘、不推 UI 流式事件；
 *  D6 测试连接（testPiConnection）在非流式探测下可用；
 *  D7 写闸门优先级高于收尾：写工具出现仍然只发一次请求。
 *  D10 用户配置的 temperature 真的进了请求体（pi 不下发 Model.temperature）。
 *  D11~D13 provider 返回 500 时必须显式推 error 事件，不能「空正文 + settled」静默收尾
 *      （pi 1.7.0 的 session.prompt() 不 reject 请求失败，只留 stopReason:'error'）。
 *  D14~D16 同一会话连发两轮：pi-ai 的 clampMaxTokensToContext 会用
 *      contextWindow - estimatedInput - 4096 夹输出预算（最小 1）。把业务侧
 *      contextBudget(8000) 当 contextWindow 时，第二轮重放带 toolsAdded 的
 *      system message 就会把 max_tokens 压到 1，模型只吐 1 个思考 token 就
 *      stopReason:'length'，UI 完全静默。这里用长 systemPrompt 复现该输入规模，
 *      断言两轮请求体都有足够输出预算且都产出正文。
 *
 * 零外网：mock 只监听 127.0.0.1 随机端口。运行：npm run poc:pi:phase2b
 * 成功输出 PI_AGENT_PHASE2B_VERIFIED。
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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-pi-phase2b-'))

fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({
  name: 'tm-pi-phase2b', version: '1.0.0', type: 'module', main: 'main.mjs',
}))

fs.writeFileSync(path.join(tmp, 'main.mjs'), `import { app } from 'electron'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-pi-phase2b-userdata-'))
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-pi-phase2b-workdir-'))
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
let mode = 'main'

function report(result) {
  console.log('PI_PHASE2B_RESULT=' + JSON.stringify(result))
  try { server?.close() } catch {}
  try { fs.rmSync(userData, { recursive: true, force: true }) } catch {}
  try { fs.rmSync(workDir, { recursive: true, force: true }) } catch {}
  app.exit(result && result.ok ? 0 : 1)
}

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
        try { body = JSON.parse(raw || '{}') } catch { }
        const seq = requests.length
        requests.push({
          seq,
          mode,
          stream: body.stream,
          toolNames: (body.tools ?? []).map((item) => item?.function?.name).filter(Boolean),
          toolResultCount: (body.messages ?? []).filter((item) => item.role === 'tool').length,
          systemCount: (body.messages ?? []).filter((item) => item.role === 'system').length,
          firstUser: String((body.messages ?? []).find((item) => item.role === 'user')?.content ?? ''),
          temperature: body.temperature,
          maxTokens: body.max_completion_tokens ?? body.max_tokens ?? null,
          systemChars: String((body.messages ?? []).find((item) => item.role === 'system')?.content ?? '').length,
          rawKeys: Object.keys(body).sort(),
        })
        // testPiConnection 的非流式探测：回一个最小合法 JSON。
        if (body.stream === false) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'pong' } }] }))
          return
        }
        if (mode === 'fail') {
          // 构造 provider 失败：pi 不会让 prompt() reject，只会留下
          // stopReason:'error' 的 assistant message 和 auto_retry_* 事件。
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'PHASE2B_UPSTREAM_500' } }))
          return
        }
        if (mode === 'repeat') {
          writeSse(res, textFrames('PHASE2B_REPEAT_OK'))
          return
        }
        if (mode === 'main' && seq === 0) {
          // 第一轮：只读工具。maxToolRounds=1，跑完这一轮应触发收尾而非直接 end。
          writeSse(res, toolCallFrames([{ id: 'call_read', name: 'graph_read', arguments: { roomPath: 'room-1' } }]))
          return
        }
        if (mode === 'main' && seq === 1) {
          // 收尾轮：模型只能基于已有结果作答，不应再带任何 tools。
          writeSse(res, textFrames('PHASE2B_FINAL_ANSWER'))
          return
        }
        if (mode === 'write') {
          // 写闸门场景：一批里同时有读 + 写，只应产生这一次请求。
          writeSse(res, toolCallFrames([
            { id: 'call_read', name: 'graph_read', arguments: { roomPath: 'room-1' } },
            { id: 'call_write', name: 'node_rename', arguments: { nodeId: 'n1', title: '改名' } },
          ]))
          return
        }
        // 子委托：直接给出结论文本，验证一次性会话能收敛并返回正文。
        writeSse(res, textFrames('PHASE2B_DELEGATE_OK'))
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
    host.initPiHost({
      keyStore: {
        resolveModel: () => ({
          config: {
            baseURL: 'http://127.0.0.1:' + port + '/v1',
            model: 'phase2b-mock-model',
            contextBudget: 8000,
            maxTokens: 2048,
            temperature: 0.7,
          },
          apiKey: 'phase2b-runtime-key',
        }),
      },
      getWorkDir: () => workDir,
      send,
    })

    const toolDefinitions = [
      { type: 'function', function: { name: 'graph_read', description: '读取图数据', parameters: { type: 'object', properties: { roomPath: { type: 'string' } } } } },
      { type: 'function', function: { name: 'node_rename', description: '重命名节点', parameters: { type: 'object', properties: { nodeId: { type: 'string' } } } } },
    ]

    // ---- 1) 轮次上限 → 收尾请求 ----
    const started = await host.startPiRun({
      taskId: 'task-phase2b-1', sessionId: 'sess-phase2b-1',
      text: '请概括图谱', outboundText: '请概括图谱',
      agentSnapshot: { systemPrompt: 'You are TopoMind phase2b probe.', reasoning: { mode: 'off' } },
      modelId: 'model.phase2b',
      toolDefinitions,
      allowedToolIds: ['graph.read'],
      maxToolRounds: 1,
    })
    await Promise.race([
      settledPromise,
      new Promise((resolve) => setTimeout(() => resolve({ type: 'timeout' }), 45000)),
    ])

    const mainRequests = requests.filter((item) => item.mode === 'main')
    const mainToolCount = toolRequests.length
    const mainEvents = events.filter((event) => event.taskId === 'task-phase2b-1')
    const jsonlDir = path.join(workDir, '.topomind', 'ai', 'pi-sessions')
    const jsonlBefore = fs.existsSync(jsonlDir)
      ? fs.readdirSync(jsonlDir).filter((name) => name.endsWith('.jsonl')) : []

    // ---- 2) 子委托一次性会话 ----
    mode = 'delegate'
    const delegate = await host.runPiDelegate({
      taskId: 'task-phase2b-delegate',
      text: '请概括这个子任务',
      agentSnapshot: { systemPrompt: 'You are a read-only sub agent.', reasoning: { mode: 'off' } },
      modelId: 'model.phase2b',
      toolDefinitions: [toolDefinitions[0]],
      allowedToolIds: ['graph.read'],
      maxToolRounds: 2,
    })
    const delegateEvents = events.filter((event) => event.taskId === 'task-phase2b-delegate')
    const jsonlAfter = fs.existsSync(jsonlDir)
      ? fs.readdirSync(jsonlDir).filter((name) => name.endsWith('.jsonl')) : []

    // ---- 3) 测试连接（非流式） ----
    const connection = await host.testPiConnection('model.phase2b')

    // ---- 4) 写闸门优先级 ----
    mode = 'write'
    // 复用 events：写闸门 run 的 settled 也会进 events，这里只按请求序号统计。
    await host.startPiRun({
      taskId: 'task-phase2b-write', sessionId: 'sess-phase2b-2',
      text: '请把节点改名', outboundText: '请把节点改名',
      agentSnapshot: { systemPrompt: 'You are TopoMind phase2b probe.', reasoning: { mode: 'off' } },
      modelId: 'model.phase2b',
      toolDefinitions,
      allowedToolIds: ['graph.read', 'node.rename'],
      maxToolRounds: 1,
    })
    // 等写闸门 run 收敛：轮询 patchRequest / settled 事件即可，避免依赖第二个 promise。
    for (let i = 0; i < 100; i += 1) {
      if (events.some((event) => event.taskId === 'task-phase2b-write' && event.type === 'settled')) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    const writeRequests = requests.filter((item) => item.mode === 'write')

    // ---- 5) provider 失败：必须显式报错，不能「空正文 + settled」静默收尾 ----
    mode = 'fail'
    await host.startPiRun({
      taskId: 'task-phase2b-fail', sessionId: 'sess-phase2b-3',
      text: '你好', outboundText: '你好',
      agentSnapshot: { systemPrompt: 'You are TopoMind phase2b probe.', reasoning: { mode: 'off' } },
      modelId: 'model.phase2b',
      toolDefinitions: [toolDefinitions[0]],
      allowedToolIds: ['graph.read'],
      maxToolRounds: 1,
    })
    for (let i = 0; i < 600; i += 1) {
      if (events.some((event) => event.taskId === 'task-phase2b-fail'
        && (event.type === 'error' || event.type === 'settled'))) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    const failEvents = events.filter((event) => event.taskId === 'task-phase2b-fail')
    const failError = failEvents.find((event) => event.type === 'error')

    // ---- 6) 同会话连续两轮：守住 contextWindow 夹取（用户现场「第二句没反应」） ----
    mode = 'repeat'
    const longSystem = 'You are TopoMind AI assistant. '.repeat(560) // ≈17k 字符，模拟工具声明 / 项目指令规模
    const repeatTaskIds = ['task-phase2b-repeat-0', 'task-phase2b-repeat-1']
    for (const [index, taskId] of repeatTaskIds.entries()) {
      await host.startPiRun({
        taskId, sessionId: 'sess-phase2b-repeat',
        text: '你好', outboundText: '你好',
        agentSnapshot: { systemPrompt: longSystem, reasoning: { mode: 'off' } },
        modelId: 'model.phase2b',
        toolDefinitions: [toolDefinitions[0]],
        allowedToolIds: ['graph.read'],
        maxToolRounds: 3,
      })
      for (let t = 0; t < 300; t += 1) {
        if (events.some((event) => event.taskId === taskId
          && (event.type === 'settled' || event.type === 'error'))) break
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      void index
    }
    const repeatRequests = requests.filter((item) => item.mode === 'repeat')
    const repeatAnswers = repeatTaskIds.map((taskId) => events.filter((event) => event.taskId === taskId
      && event.type === 'delta' && String(event.delta).includes('PHASE2B_REPEAT_OK')).length)

    const checks = {
      D1_start_ok: started.ok === true && started.engine === 'pi',
      // pi 1.7.0 收尾请求的 system message 仍带工具声明（改不动 transcript），
      // 但 beforeToolCall 会把幻觉工具全部 block + terminate —— 产品语义是
      // 「回灌最后一轮结果后作答，且不再执行任何工具」。
      D2_finalizing_request: mainRequests.length === 2
        && mainRequests[0].toolNames.includes('graph_read')
        && mainToolCount === 1,
      D3_tool_result_replayed: mainRequests[1].toolResultCount >= 1,
      D4_notice_and_settled: mainEvents.some((event) => event.type === 'notice')
        && mainEvents.some((event) => event.type === 'settled'),
      D5_final_answer: events.some((event) => event.type === 'delta'
        && String(event.delta).includes('PHASE2B_FINAL_ANSWER')),
      D6_delegate_result: delegate.ok === true
        && String(delegate.text).includes('PHASE2B_DELEGATE_OK')
        && delegateEvents.length === 0,
      D7_delegate_no_disk_session: jsonlAfter.length === jsonlBefore.length,
      D8_test_connection: connection.ok === true,
      D9_write_gate_priority: writeRequests.length === 1
        && Array.isArray(patchRequest?.ops) && patchRequest.ops.length === 1,
      // 2B 真实回归：pi-coding-agent 不下发 Model.temperature，必须靠
      // samplingParams 把用户配置的温度合并进请求体，否则设置页形同虚设。
      D10_temperature_in_body: mainRequests.length === 2
        && mainRequests.every((item) => item.rawKeys.includes('temperature'))
        && mainRequests[0].temperature === 0.7,
      // 用户现场回归：发「你好」后完全没响应、也没报错。根因是 pi 的请求失败
      // 不抛异常，宿主旧实现无条件 settled，renderer 删掉空气泡回到 idle。
      D11_failure_error_event: Boolean(failError) && String(failError.message || '').length > 0,
      D12_no_silent_settled: !failEvents.some((event) => event.type === 'settled')
        && !failEvents.some((event) => event.type === 'delta'),
      D13_failure_code: failError?.code === 'bad_response',
      // 现场回归：同一会话第二轮重放 transcript 后输出预算被夹到 1，模型只吐
      // 1 个思考 token 就 stopReason:'length'，UI 收不到任何正文也不报错。
      D14_repeat_two_requests: repeatRequests.length === 2,
      D15_output_budget_not_squeezed: repeatRequests.length === 2
        && repeatRequests.every((item) => Number(item.maxTokens) >= 1024),
      D16_both_turns_have_text: repeatAnswers.length === 2
        && repeatAnswers.every((count) => count > 0)
        && repeatTaskIds.every((taskId) => events.some((event) => event.taskId === taskId
          && event.type === 'settled'))
        && !repeatTaskIds.some((taskId) => events.some((event) => event.taskId === taskId
          && event.type === 'error')),
    }
    result = {
      ok: Object.values(checks).every(Boolean),
      checks,
      detail: {
        requests: requests.map((item) => ({ seq: item.seq, mode: item.mode, tools: item.toolNames, toolResults: item.toolResultCount })),
        mainEventTypes: [...new Set(mainEvents.map((event) => event.type))],
        failEventTypes: [...new Set(failEvents.map((event) => event.type))],
        failError,
        repeatRequests: repeatRequests.map((item) => ({ seq: item.seq, maxTokens: item.maxTokens, systemChars: item.systemChars })),
        repeatAnswers,
        delegate,
        delegateEventCount: delegateEvents.length,
        jsonlBefore, jsonlAfter,
        patchOps: patchRequest?.ops ?? [],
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

const env = { ...process.env }
delete env.TOPOMIND_PI_AGENT
delete env.ELECTRON_RUN_AS_NODE

const child = spawn(electronBin, [tmp, '--no-sandbox'], {
  env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
})
let output = ''
let result = null
const timer = setTimeout(() => { child.kill() }, 180_000)
child.stdout.on('data', (chunk) => { output += chunk.toString() })
child.stderr.on('data', (chunk) => { output += chunk.toString() })
child.on('close', (code) => {
  clearTimeout(timer)
  const match = output.match(/PI_PHASE2B_RESULT=(\{.*\})/)
  if (match) {
    try { result = JSON.parse(match[1]) } catch { /* 下面统一报错 */ }
  }
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}

  console.log('\n=== 阶段 2B：收尾请求 / 子委托 / 写闸门端到端验证 ===')
  console.log('exitCode:', code)
  if (result) {
    for (const [name, passed] of Object.entries(result.checks ?? {})) {
      console.log(`  ${passed ? 'PASS' : 'FAIL'}  ${name}`)
    }
    if (!result.ok) console.log('detail:', JSON.stringify(result.detail ?? result.error, null, 2))
  } else {
    console.log('未能解析结果，原始输出:\n' + output.slice(-4000))
  }
  console.log(result?.ok ? '\nPI_AGENT_PHASE2B_VERIFIED' : '\nPI_AGENT_PHASE2B_FAILED')
  process.exit(result?.ok ? 0 : 1)
})
