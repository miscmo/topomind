/**
 * 一键门禁总入口。
 *
 * 为什么不用 package.json 里的 `"a && b && c"`：Windows 上 npm 脚本由
 * PowerShell 5.1 / cmd 执行，`&&` 在 PowerShell 5.1 不是有效语句分隔符，
 * 会直接 ParserError。改成 Node 调度 spawn，跨平台行为一致，且任一步失败即停。
 *
 * 减负：`node ...` / `tsc ...` 脚本直接从 package.json 解析后由当前 Node 执行，
 * 不再每一步都经 `npm.cmd → cmd → node` 三层嵌套（40+ 步省下的冷启动很可观）；
 * STEPS 仍保留脚本字面量，供各门禁的「verify-all 已登记」源码断言读取。
 *
 * 并发（2026-12-19）：这些步骤只读源码 / 各用独立临时目录，互不依赖，按固定并发度
 * 同时运行（默认 3；`TOPOMIND_VERIFY_CONCURRENCY=1` 可退回严格串行排查互扰）。
 * 输出语义与串行一致：每步输出按到达顺序缓存，再按 STEPS 顺序整段回放，
 * `=== step ===` 标题、`STEP_FAILED: step (exit N)` 与 `ALL_VERIFY_PASSED` 原样保留；
 * 任一步失败即不再启动新步骤、终止排在它之后的在跑步骤，等更早的步骤收尾后
 * 打印到失败步为止的日志，并以该步退出码退出。
 * 设 `TOPOMIND_VERIFY_TIMINGS=1` 会在结束时把各步耗时打到 stderr（排查慢门禁用）。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

const STEPS = [
  'verify:design',
  'verify:contrast',
  'verify:ai:markdown',
  'verify:markdown:table:paste',
  'verify:ai:models',
  'typecheck',
  'typecheck:electron',
  'typecheck:electron:services',
  'verify:critical',
  'verify:db:contracts',
  'verify:ipc:contracts',
  'verify:arch:boundaries',
  'verify:db:core',
  'verify:db:v3',
  'verify:layout:settlement',
  'verify:fixture:contracts',
  'verify:room:summary',
  'verify:storage',
  'verify:storage:credentials',
  'verify:storage:config:persistence',
  'verify:batch:delete',
  'verify:zoom:mode',
  'verify:canvas:grid',
  'verify:canvas:delete-shortcut',
  'verify:canvas:new-node-size',
  'verify:canvas:cell-region-shift',
  'verify:canvas:cell-range-selection',
  'verify:node:groups',
  'verify:overlay:dismiss',
  'verify:input:contracts',
  'verify:canvas:pan',
  'verify:canvas:reading',
  'verify:canvas:zoom:persistence',
  'verify:canvas:ruler',
  'verify:canvas:scrollbar',
  'verify:canvas:detail-budget',
  'verify:canvas:edge-batch-layer',
  'verify:canvas:frame-performance',
  'verify:graph:save-cache',
  'verify:contracts',
  // 节点样式模板化 P0~P4 专项（纯函数 + 静态契约，GUI 冒烟另跑，不进全量清单）。
  'verify:node:decoration:scale',
  'verify:node:template',
  'verify:node:template:settings',
  'verify:node:template:render',
  'verify:node:template:cleanup',
  'verify:ai:sessions',
  'verify:ai:runtime:phase0',
  'verify:ai:runtime:phase1',
  'verify:ai:runtime:phase2',
  'verify:ai:runtime:phase3',
  'verify:ai:runtime:phase4',
  'verify:ai:context:meter',
  'verify:display:labels',
  'verify:document:session:flush',
  'verify:html:import',
  'verify:markdown:import',
  'verify:plugins',
  'verify:logging',
  'verify:agent:docs',
  'verify:lint:baseline',
]

/** 把 npm script 解析为可直接 spawn 的命令；无法识别的命令退回 `npm run`。 */
function resolveStep(scriptName) {
  const script = pkg.scripts?.[scriptName]
  if (!script) throw new Error(`package.json 缺少脚本: ${scriptName}`)
  if (/^node\s+/.test(script)) {
    return {
      command: process.execPath,
      args: script.replace(/^node\s+/, '').trim().split(/\s+/),
      shell: false,
    }
  }
  if (/^tsc\s+/.test(script)) {
    const tsc = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
    return {
      command: process.execPath,
      args: [tsc, ...script.replace(/^tsc\s+/, '').trim().split(/\s+/)],
      shell: false,
    }
  }
  return { command: 'npm', args: ['run', scriptName], shell: true }
}

const TIMINGS = process.env.TOPOMIND_VERIFY_TIMINGS === '1'

function resolveConcurrency() {
  const raw = Number.parseInt(process.env.TOPOMIND_VERIFY_CONCURRENCY ?? '', 10)
  if (Number.isFinite(raw) && raw >= 1) return Math.min(raw, STEPS.length)
  return Math.min(3, STEPS.length)
}

/** 启动一步：stdout / stderr 按到达顺序记入 chunks，完成后回放顺序与串行一致。 */
function startStep(scriptName) {
  const startedAt = Date.now()
  const chunks = []
  let child = null
  try {
    const { command, args, shell } = resolveStep(scriptName)
    child = spawn(command, args, {
      cwd: ROOT,
      shell,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    return {
      child: null,
      done: Promise.resolve({
        name: scriptName,
        ok: false,
        code: 1,
        error,
        chunks,
        durationMs: Date.now() - startedAt,
      }),
    }
  }
  const done = new Promise((resolve) => {
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      resolve({ name: scriptName, ...result, chunks, durationMs: Date.now() - startedAt })
    }
    child.stdout.on('data', (chunk) => chunks.push({ stream: 'stdout', chunk }))
    child.stderr.on('data', (chunk) => chunks.push({ stream: 'stderr', chunk }))
    child.once('error', (error) => finish({ ok: false, code: 1, error }))
    child.once('close', (code) => finish({ ok: code === 0, code: code ?? 1 }))
  })
  return { child, done }
}

const concurrency = resolveConcurrency()
const results = new Array(STEPS.length)
/** 已启动未结束的步骤：index → ChildProcess，用于失败时终止后续步骤。 */
const children = new Map()
let nextIndex = 0
let activeCount = 0
let printed = 0
let stopIndex = -1
let abortRequested = false
let exitCode = 0

/** 终止排在失败步之后的在跑步骤（更早的步骤保留，好让日志按原顺序打印完整）。 */
function killAfter(index) {
  for (const [childIndex, child] of children) {
    if (childIndex > index && child && child.exitCode === null) {
      try { child.kill() } catch { /* 进程可能已退出 */ }
    }
  }
}

/** 按 STEPS 顺序整段回放已完成的步骤；遇到第一个失败步后停止回放。 */
function flush() {
  while (stopIndex === -1 && printed < STEPS.length) {
    const result = results[printed]
    if (!result) break
    console.log(`\n=== ${result.name} ===`)
    for (const { stream, chunk } of result.chunks) {
      ;(stream === 'stdout' ? process.stdout : process.stderr).write(chunk)
    }
    if (!result.ok) {
      stopIndex = printed
      if (result.error) {
        console.error(`STEP_FAILED: ${result.name} (${result.error.message})`)
        exitCode = 1
      } else {
        console.error(`STEP_FAILED: ${result.name} (exit ${result.code})`)
        exitCode = result.code ?? 1
      }
    }
    printed += 1
  }
}

function onSettled(index, result) {
  activeCount -= 1
  children.delete(index)
  results[index] = result
  if (!result.ok) {
    abortRequested = true
    killAfter(index)
  }
  flush()
}

await new Promise((resolveAll) => {
  const maybeFinish = () => {
    if (stopIndex !== -1) {
      if (activeCount === 0) resolveAll()
      return
    }
    if (activeCount === 0 && nextIndex >= STEPS.length) resolveAll()
  }
  const pump = () => {
    while (!abortRequested && activeCount < concurrency && nextIndex < STEPS.length) {
      const index = nextIndex
      nextIndex += 1
      activeCount += 1
      const { child, done } = startStep(STEPS[index])
      children.set(index, child)
      done.then((result) => {
        onSettled(index, result)
        if (stopIndex === -1 && !abortRequested) pump()
        maybeFinish()
      })
    }
    maybeFinish()
  }
  pump()
})

if (TIMINGS) {
  const rows = results
    .map((result, index) => (result ? { name: STEPS[index], ms: result.durationMs, ok: result.ok } : null))
    .filter(Boolean)
    .sort((a, b) => b.ms - a.ms)
  console.error(
    `\n[verify timings] concurrency=${concurrency}\n` +
      rows.map((row) => `${String(row.ms).padStart(7)}ms  ${row.ok ? 'ok  ' : 'FAIL'} ${row.name}`).join('\n')
  )
}

if (stopIndex === -1) {
  console.log('\nALL_VERIFY_PASSED')
  process.exit(0)
}
process.exit(exitCode)
