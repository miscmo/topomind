#!/usr/bin/env node
/**
 * 阶段 0 A8 运行时验证：在**真实 Electron 主进程**（不是 ELECTRON_RUN_AS_NODE）
 * 里调用 electron/services/pi-agent-host.js 的 probePiAgent()。
 *
 * 与 pi-agent-poc.mjs 的区别：这个脚本会启动一个临时 Electron app（无窗口），
 * 覆盖 app.getPath('userData')、ESM 主入口解析、以及打包后由 node_modules
 * 动态 import ESM-only 包的真实路径。
 *
 * 阶段 2B：pi 已是唯一引擎，`TOPOMIND_PI_AGENT` 回退开关随旧链路一并移除，
 * 因此本探针刻意不带该环境变量；探针仍能验证 electron 下动态 import pi 与
 * pi JSONL 会话真源（含 sessions.json 一次性迁移）。
 *
 * 运行：node scripts/poc/pi-agent-electron-probe.mjs
 * 成功输出 PI_AGENT_ELECTRON_PROBE_VERIFIED。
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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-pi-electron-probe-'))

fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({
  name: 'tm-pi-electron-probe',
  version: '1.0.0',
  type: 'module',
  main: 'main.mjs',
}))

fs.writeFileSync(path.join(tmp, 'main.mjs'), `import { app } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-pi-probe-userdata-'))
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-pi-probe-workdir-'))
app.setPath('userData', userData)
delete process.env.TOPOMIND_PI_AGENT

function report(result) {
  console.log('PI_ELECTRON_PROBE_RESULT=' + JSON.stringify(result))
  try { fs.rmSync(userData, { recursive: true, force: true }) } catch {}
  try { fs.rmSync(workDir, { recursive: true, force: true }) } catch {}
  app.exit(result && result.ok ? 0 : 1)
}

app.whenReady().then(async () => {
  try {
    const host = await import(${JSON.stringify(hostUrl)})
    const probe = await host.probePiAgent()
    if (!probe.ok) { report(probe); return }

    // 阶段 1：pi JSONL 会话真源 + sessions.json 一次性迁移（真实 app.getPath 环境）
    const aiDir = path.join(workDir, '.topomind', 'ai')
    fs.mkdirSync(aiDir, { recursive: true })
    fs.writeFileSync(path.join(aiDir, 'sessions.json'), JSON.stringify({
      schema: 'topomind.ai-session-file', version: 1,
      sessions: [{
        id: 'sess-legacy-1', title: '历史会话',
        createdAt: Date.now(), updatedAt: Date.now(),
        messages: [
          { id: 'user-mx5qidhr-abc', role: 'user', content: '历史提问' },
          { id: 'assistant-mx5qidhr-def', role: 'assistant', content: '历史回答' },
        ],
      }],
    }))
    host.initPiHost({
      keyStore: { resolveModel: () => ({ config: { baseURL: 'https://example.invalid/v1', model: 'faux', contextBudget: 8000, maxTokens: 2048 }, apiKey: 'dummy' }) },
      getWorkDir: () => workDir,
      send: () => {},
    })
    const store = host.getPiSessionStore()
    const listed = await store.list()
    const legacy = await store.get('sess-legacy-1')
    const created = await store.upsert({ id: 'sess-electron-probe', title: 'Electron 探针', createdAt: Date.now(), updatedAt: Date.now(), messages: [] })
    const reopened = await store.get('sess-electron-probe')
    const listedAfter = await store.list()
    const manager = await store.getSessionManager('sess-electron-probe')
    // 模拟 pi 的第一次 prompt()：写 user message 后 JSONL 才真正落盘
    manager.appendMessage({ role: 'user', content: '探针提问', timestamp: Date.now() })
    const sessionFile = manager.getSessionFile()
    const status = host.getPiAgentStatus()
    const phase1 = {
      ok: listed.sessions.length === 1
        && listedAfter.sessions.length === 2
        && legacy !== null
        && legacy.messages.length === 2
        && legacy.messages[0].id === 'user-mx5qidhr-abc'
        && legacy.title === '历史会话'
        && created.id === 'sess-electron-probe'
        && reopened !== null
        && manager.getSessionId() === 'sess-electron-probe'
        && typeof sessionFile === 'string'
        && fs.existsSync(sessionFile)
        && status.enabled === true
        && status.engine === 'pi',
      listed: listed.sessions.length,
      listedAfter: listedAfter.sessions.length,
      legacyMessages: legacy ? legacy.messages.length : -1,
      legacyTitle: legacy ? legacy.title : null,
      createdId: created.id,
      sessionFile: typeof sessionFile === 'string' ? path.basename(sessionFile) : null,
      status,
    }
    host.disposePiHost()
    report({ ...probe, ok: Boolean(probe.ok) && phase1.ok, phase1 })
  } catch (error) {
    report({ ok: false, error: String(error && error.stack || error) })
  }
})
`)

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
const timer = setTimeout(() => {
  child.kill()
}, 90_000)
child.stdout.on('data', (chunk) => { output += chunk.toString() })
child.stderr.on('data', (chunk) => { output += chunk.toString() })
child.on('close', (code) => {
  clearTimeout(timer)
  const match = output.match(/PI_ELECTRON_PROBE_RESULT=(\{.*\})/)
  if (match) {
    try { result = JSON.parse(match[1]) } catch { /* 下面统一报错 */ }
  }
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}

  console.log('\n=== 真实 Electron 主进程 pi 宿主探针 ===')
  console.log('electron:', electronBin)
  console.log('exitCode:', code)
  if (result) {
    console.log('result:', JSON.stringify(result, null, 2))
  } else {
    console.log('未捕获探针结果，原始输出：\n' + output.slice(-2000))
  }
  if (result?.ok && result?.phase1?.ok && code === 0) {
    console.log('\nPI_AGENT_ELECTRON_PROBE_VERIFIED')
  } else {
    console.error('\nPI_AGENT_ELECTRON_PROBE_FAILED')
    process.exitCode = 1
  }
})
