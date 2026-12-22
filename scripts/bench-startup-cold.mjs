/**
 * 冷启动 / 进房间基准：连续 N 次冷启动，记录启动归位与房间加载各 phase 的 P50 / P95。
 *
 *   node scripts/bench-startup-cold.mjs
 *   TM_BENCH_DB=<真实库副本>/topomind.db node scripts/bench-startup-cold.mjs
 *   TM_BENCH_ASSERT=1 node scripts/bench-startup-cold.mjs   # 固定阈值门禁（失败退出 1）
 *
 * 独立 CDP 端口（默认 9281，绝不复用 9271/9272）+ 独立临时工作区 + 独立 Electron profile。
 * 工作区在第一次启动前建好（千节点以下的夹具库，或 `TM_BENCH_DB` 指向的真实库副本），
 * 之后每次只重启 Electron 进程，工作区与 profile 保留 —— 与用户「重启应用再进房间」一致。
 *
 * 每次冷启动采集：
 *   - enterWall        spawn -> 房间画布 `.react-flow__node` 可见（用户视角的进房间）
 *   - settlement       window.__tmStartupLayoutSettlement（与性能日志 app_startup/layout-settlement 对照）
 *   - 性能日志新增条目：app_startup(first-frame/layout-settlement)、room_load(read/apply/layout)、
 *     kb_list_load、long_task 以及其它所有带 durationMs 的 metric(+phase)。
 *
 * 固定阈值只拦「多秒级回归」（12-19/12-20 的 layout-settlement 慢样本 2.4~5.6s 形态）：
 * 见 LIMITS。断言时序：归位不得走超时兜底、各 phase P95 与 longtask 峰值不得跨过阈值。
 */
import puppeteer from 'puppeteer'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createRepository } from '../electron/db/repository.js'
import { closeAllDatabases } from '../electron/db/connection.js'

const require = createRequire(import.meta.url)
const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.TOPOMIND_BENCH_CDP_PORT || 9281)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-bench-startup-cold')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const FIXTURE_KB = '冷启动基准库'
const FIXTURE_NODE = 'probe-node'
const RUNS = Math.max(1, Number(process.env.TM_BENCH_RUNS || 20))
const ASSERT = process.env.TM_BENCH_ASSERT === '1' || process.argv.includes('--assert')

/**
 * 固定阈值（毫秒），只拦多秒级回归：
 * 基线（真实库副本 人工智能AIGC 104 节点，20 次冷启动）：
 *   layout-settlement P95 = 20ms（首次冷 profile 71ms）、room_load P95 = 60ms、
 *   long_task 单次峰值 110ms、进房间 P95 = 3861ms；
 * 回归形态（12-19/12-20）：单次 2400~5600ms 的 longtask 与等长 layout-settlement。
 * room_load 另有一笔既有主进程冷态成本：首次 pi:sessions:list 触发
 * import('@earendil-works/pi-coding-agent')（独立实测 1.7~1.9s，主进程内约 800ms
 * 同步阻塞事件循环），快速点开知识库时会与 db:readGraphMeta 排队，故给到 2500ms 余量。
 */
const LIMITS = {
  enterWallP95Ms: 12000,
  settlementP95Ms: 400,
  settlementMaxMs: 1500,
  roomLoadP95Ms: 2500,
  longTaskMaxMs: 1200,
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function detectTopKbName(dbPath) {
  try {
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const row = db.prepare(`
        SELECT k.name AS name, COUNT(n.node_id) AS c
        FROM kbs k
        JOIN rooms r ON r.kb_id = k.id AND r.parent_node_id IS NULL
        LEFT JOIN nodes n ON n.room_id = r.id AND n.deleted_at IS NULL
        GROUP BY k.id
        ORDER BY c DESC
        LIMIT 1
      `).get()
      return row && typeof row.name === 'string' ? row.name : null
    } finally {
      db.close()
    }
  } catch {
    return null
  }
}

function setupWorkDir() {
  if (!ROOT.includes('tm-bench-startup-cold')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  fs.mkdirSync(WORKDIR, { recursive: true })
  fs.mkdirSync(path.join(WORKDIR, 'logs'), { recursive: true })
  fs.writeFileSync(path.join(WORKDIR, '_config.json'), JSON.stringify({
    version: 1,
    windowState: { x: 119, y: 0, width: 1404, height: 901, isMaximized: false },
  }, null, 2), 'utf8')

  const seedDb = process.env.TM_BENCH_DB
  if (seedDb) {
    if (!fs.existsSync(seedDb)) throw new Error('找不到 TM_BENCH_DB: ' + seedDb)
    fs.copyFileSync(seedDb, path.join(WORKDIR, 'topomind.db'))
    return process.env.TM_BENCH_KB || detectTopKbName(path.join(WORKDIR, 'topomind.db')) || '人工智能AIGC'
  }

  const nodeCount = Math.max(1, Number(process.env.TM_BENCH_NODES || 100))
  const children = { [FIXTURE_NODE]: { name: '探针节点', kind: 'knowledge', x: 600, y: 300, width: 120, height: 72 } }
  for (let i = 1; i < nodeCount; i += 1) {
    children[`bulk-${i}`] = {
      name: `节点 ${i}`, kind: 'knowledge',
      x: 600 + (i % 25) * 150, y: 300 + Math.floor(i / 25) * 110,
      width: 120, height: 72,
    }
  }
  const core = createRepository({ getStorage: () => null, shell: {}, showDialog: async () => [] })
  core.createWorkDir(WORKDIR)
  core.createKbsDir(WORKDIR, FIXTURE_KB)
  core.setGraphMeta(WORKDIR, FIXTURE_KB, { children, edges: [], zoom: 1, pan: { x: 0, y: 0 } })
  closeAllDatabases()
  return process.env.TM_BENCH_KB || FIXTURE_KB
}

async function cdpReachable() {
  try {
    const r = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1000) })
    return r.ok
  } catch {
    return false
  }
}

async function waitPortDown(timeoutMs = 6000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (!(await cdpReachable())) return true
    await sleep(150)
  }
  return false
}

async function launch() {
  const electronRoot = path.join(PROJECT, 'node_modules', 'electron')
  const exe = path.join(electronRoot, 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
  if (!fs.existsSync(exe)) throw new Error('找不到 electron 可执行文件: ' + exe)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const spawnedAt = Date.now()
  const child = spawn(exe, ['.', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows'], {
    cwd: PROJECT, env, stdio: 'ignore', detached: false,
  })
  for (let i = 0; i < 160; i += 1) {
    if (child.exitCode !== null) throw new Error('Electron 启动即退出: ' + child.exitCode)
    if (await cdpReachable()) return { child, spawnedAt }
    await sleep(250)
  }
  try { child.kill() } catch { /* ignore */ }
  throw new Error('Electron 调试端口未就绪: ' + CDP_URL)
}

async function findRendererPage(browser, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let pages = []
    try { pages = await browser.pages() } catch { /* 启动期页面列表可能短暂不可用 */ }
    for (const p of pages) {
      try { if (p.url().includes('index.html')) return p } catch { /* ignore */ }
    }
    await sleep(150)
  }
  throw new Error('找不到 renderer 页面')
}

async function waitFor(page, fn, timeout = 12000, ...args) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    try { if (await page.evaluate(fn, ...args)) return true } catch { /* 页面导航中 */ }
    await sleep(50)
  }
  return false
}

async function clickKb(page, name, timeout = 30000) {
  return waitFor(page, (n) => {
    const els = [...document.querySelectorAll('*')].filter((e) =>
      e.children.length === 0 && (e.textContent || '').includes(n))
    if (!els.length) return false
    els[0].parentElement?.click()
    return true
  }, timeout, name)
}

function listPerfLogs() {
  const root = path.join(WORKDIR, 'logs')
  const out = []
  if (!fs.existsSync(root)) return out
  for (const dateDir of fs.readdirSync(root)) {
    const f = path.join(root, dateDir, 'performance.log')
    if (fs.existsSync(f)) out.push(f)
  }
  return out
}

function snapshotLogOffsets() {
  const map = {}
  for (const f of listPerfLogs()) map[f] = fs.statSync(f).size
  return map
}

function readNewLogEntries(offsets) {
  const entries = []
  for (const f of listPerfLogs()) {
    const start = offsets[f] ?? 0
    const buf = fs.readFileSync(f)
    if (buf.length <= start) continue
    const text = buf.slice(start).toString('utf8')
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      try { entries.push(JSON.parse(line)) } catch { /* 可能读到正在写入的半行 */ }
    }
  }
  return entries
}

function extractRun(entries) {
  const metrics = {}
  const longTasks = []
  for (const entry of entries) {
    const p = entry.params || {}
    const metric = p.metric || entry.metric
    const durationMs = typeof p.durationMs === 'number' ? p.durationMs : null
    if (!metric || durationMs === null) continue
    if (metric === 'long_task') {
      longTasks.push({
        durationMs,
        startTime: p.startTime ?? null,
        recentMetric: p.recentMetric ?? '',
      })
      continue
    }
    const key = p.phase ? `${metric}(${p.phase})` : metric
    if (!(key in metrics)) metrics[key] = durationMs
    if (metric === 'room_load') {
      if (typeof p.readMs === 'number') metrics['room_load.readMs'] = p.readMs
      if (typeof p.applyMs === 'number') metrics['room_load.applyMs'] = p.applyMs
      if (typeof p.layoutMs === 'number') metrics['room_load.layoutMs'] = p.layoutMs
      if (typeof p.nodeCount === 'number') metrics['room_load.nodeCount'] = p.nodeCount
    }
    if (metric === 'app_startup' && p.phase && typeof p.timedOut === 'boolean') {
      metrics[`app_startup(${p.phase}).timedOut`] = p.timedOut ? 1 : 0
    }
  }
  return { metrics, longTasks }
}

function round(n, digits = 1) {
  const m = 10 ** digits
  return Math.round(n * m) / m
}

function stats(values) {
  const sorted = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b)
  const n = sorted.length
  if (!n) return { n: 0, p50: null, p95: null, max: null, avg: null }
  const at = (p) => sorted[Math.min(n - 1, Math.max(0, Math.ceil(p * n) - 1))]
  return {
    n,
    p50: round(at(0.5)),
    p95: round(at(0.95)),
    max: round(sorted[n - 1]),
    avg: round(sorted.reduce((a, b) => a + b, 0) / n),
  }
}

async function runOnce(index, kbName) {
  if (!(await waitPortDown())) throw new Error('上一轮 Electron 端口未释放: ' + CDP_URL)
  await sleep(250)
  const offsets = snapshotLogOffsets()
  const { child, spawnedAt } = await launch()
  let browser = null
  try {
    browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 120000 })
    const page = await findRendererPage(browser)
    await page.setViewport({ width: 1400, height: 900 })

    // 首轮（或 profile 里还没有工作区）：写入工作区并 reload；之后 profile 保留，直接冷启动进首页。
    const kbVisibleEarly = await waitFor(page, (n) => {
      return !!document.querySelector('.react-flow__node')
        || [...document.querySelectorAll('*')].some((e) =>
          e.children.length === 0 && (e.textContent || '').includes(n))
    }, 2500, kbName)
    if (!kbVisibleEarly) {
      await page.evaluate((dir) => {
        localStorage.setItem('topomind_last_workspace', dir)
        localStorage.setItem('topomind_recent_workspaces', JSON.stringify([{ path: dir, lastOpened: Date.now() }]))
      }, WORKDIR)
      await page.reload({ waitUntil: 'domcontentloaded' })
    }

    let entered = await waitFor(page, () => !!document.querySelector('.react-flow__node'), 800)
    if (!entered) {
      const clicked = await clickKb(page, kbName, 30000)
      if (!clicked) throw new Error(`首页看不到知识库「${kbName}」`)
      entered = await waitFor(page, () => !!document.querySelector('.react-flow__node'), 30000)
    }
    if (!entered) throw new Error('进入房间后画布节点未出现')
    const nodeVisibleAt = Date.now()

    const settled = await waitFor(page, () => !!window.__tmStartupLayoutSettlement, 15000)
    if (!settled) throw new Error('window.__tmStartupLayoutSettlement 未出现')
    const settlement = await page.evaluate(() => window.__tmStartupLayoutSettlement || null)

    // 等日志把本轮的 room_load / layout-settlement 落盘（性能日志是异步写，轮询新增内容）。
    let entries = []
    const logDeadline = Date.now() + 4000
    while (Date.now() < logDeadline) {
      entries = readNewLogEntries(offsets)
      const hasRoom = entries.some((e) => (e.params?.metric) === 'room_load')
      const hasSettle = entries.some((e) => e.params?.metric === 'app_startup' && e.params?.phase === 'layout-settlement')
      if (hasRoom && hasSettle) break
      await sleep(80)
    }
    const { metrics, longTasks } = extractRun(entries)
    const row = {
      index,
      enterWallMs: nodeVisibleAt - spawnedAt,
      settlement,
      metrics,
      longTasks,
      longTaskMaxMs: longTasks.length ? Math.max(...longTasks.map((t) => t.durationMs)) : 0,
    }
    row.settlementLogMs = metrics['app_startup(layout-settlement)'] ?? null
    row.roomLoadMs = metrics.room_load ?? null
    row.roomLoadReadMs = metrics['room_load.readMs'] ?? null
    row.roomLoadApplyMs = metrics['room_load.applyMs'] ?? null
    row.nodeCount = metrics['room_load.nodeCount'] ?? null
    row.settlementTimedOut = settlement ? !!settlement.timedOut : null

    const settleText = settlement ? `${round(settlement.durationMs, 1)}ms(log ${row.settlementLogMs ?? '-'}ms)` : '-'
    const roomText = row.roomLoadMs === null
      ? '-'
      : `${row.roomLoadMs}ms(read ${row.roomLoadReadMs ?? '-'}/apply ${row.roomLoadApplyMs ?? '-'}, nodes ${row.nodeCount ?? '-'})`
    console.log(`#${String(index + 1).padStart(2, '0')} enter=${String(row.enterWallMs).padStart(5)}ms settle=${settleText} room=${roomText} longtaskMax=${row.longTaskMaxMs}ms${row.longTasks.length ? ` (${row.longTasks.map((t) => t.durationMs).join(',')})` : ''}`)
    return row
  } finally {
    if (browser) {
      try { await browser.disconnect() } catch { /* ignore */ }
    }
    try { child.kill() } catch { /* ignore */ }
    for (let i = 0; i < 40 && child.exitCode === null; i += 1) await sleep(100)
    if (child.exitCode === null) {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
    }
  }
}

function printSummary(rows) {
  const allMetricKeys = new Set()
  for (const row of rows) for (const k of Object.keys(row.metrics)) allMetricKeys.add(k)
  // 先列核心 phase，再列其余，去掉 nodeCount 这类计数键。
  const primary = ['app_startup(first-frame)', 'app_startup(layout-settlement)', 'kb_list_load', 'room_load', 'room_load.readMs', 'room_load.applyMs', 'room_load.layoutMs']
  const skipSummary = new Set(['room_load.nodeCount', 'app_startup(layout-settlement).timedOut'])
  const extraKeys = [...allMetricKeys].filter((k) => !primary.includes(k) && !skipSummary.has(k)).sort()

  const lines = []
  const add = (label, values, indent = '') => {
    const s = stats(values)
    lines.push(`${indent}${label.padEnd(38)} n=${String(s.n).padStart(2)} p50=${String(s.p50 ?? '-').padStart(7)} p95=${String(s.p95 ?? '-').padStart(7)} max=${String(s.max ?? '-').padStart(7)} avg=${String(s.avg ?? '-').padStart(7)}`)
    return s
  }
  const result = { rows, summary: {} }
  console.log('\n===== P50 / P95（ms，最近秩分位）=====')
  result.summary.enterWall = add('enter_wall(spawn→node)', rows.map((r) => r.enterWallMs))
  result.summary.settlementInPage = add('settlement(页面内)', rows.map((r) => r.settlement?.durationMs ?? null))
  for (const key of [...primary, ...extraKeys]) {
    const label = key === 'room_load' ? 'room_load.total' : key
    result.summary[key] = add(label, rows.map((r) => r.metrics[key] ?? null))
  }
  result.summary.longTaskMax = add('long_task(单次最大)', rows.map((r) => r.longTaskMaxMs))
  result.summary.longTaskCount = add('long_task(次数)', rows.map((r) => r.longTasks.length))
  lines.forEach((l) => console.log(l))
  console.log(`\n知识库: ${KB_NAME_USED}  运行次数: ${rows.length}  归位超时次数: ${rows.filter((r) => r.settlementTimedOut).length}`)
  return result
}

let KB_NAME_USED = ''

async function main() {
  KB_NAME_USED = setupWorkDir()
  console.log(`冷启动基准：${RUNS} 次，知识库「${KB_NAME_USED}」，端口 ${PORT}，工作区 ${WORKDIR}`)
  const rows = []
  for (let i = 0; i < RUNS; i += 1) {
    rows.push(await runOnce(i, KB_NAME_USED))
  }
  const result = printSummary(rows)
  const outFile = process.env.TM_BENCH_OUT || path.join(ROOT, 'bench-result.json')
  fs.writeFileSync(outFile, JSON.stringify(result, null, 2), 'utf8')
  console.log('结果已写入:', outFile)

  const checks = []
  const check = (name, ok, detail) => {
    checks.push({ name, ok, detail })
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`)
  }
  const timedOut = rows.filter((r) => r.settlementTimedOut || r.settlement?.timedOut).length
  check('归位全部在超时兜底前完成', timedOut === 0, `timedOut=${timedOut}/${rows.length}`)
  const settleStats = result.summary['app_startup(layout-settlement)']
  check('layout-settlement 日志样本齐全', settleStats.n === rows.length, `${settleStats.n}/${rows.length}`)
  check('layout-settlement P95', settleStats.p95 !== null && settleStats.p95 <= LIMITS.settlementP95Ms,
    `${settleStats.p95}ms <= ${LIMITS.settlementP95Ms}ms`)
  check('layout-settlement 最大值', settleStats.max !== null && settleStats.max <= LIMITS.settlementMaxMs,
    `${settleStats.max}ms <= ${LIMITS.settlementMaxMs}ms`)
  const roomStats = result.summary.room_load
  check('room_load 日志样本齐全', roomStats.n === rows.length, `${roomStats.n}/${rows.length}`)
  check('room_load P95', roomStats.p95 !== null && roomStats.p95 <= LIMITS.roomLoadP95Ms,
    `${roomStats.p95}ms <= ${LIMITS.roomLoadP95Ms}ms`)
  check('long_task 峰值', result.summary.longTaskMax.max <= LIMITS.longTaskMaxMs,
    `${result.summary.longTaskMax.max}ms <= ${LIMITS.longTaskMaxMs}ms`)
  check('进房间耗时 P95', result.summary.enterWall.p95 <= LIMITS.enterWallP95Ms,
    `${result.summary.enterWall.p95}ms <= ${LIMITS.enterWallP95Ms}ms`)
  const failed = checks.filter((c) => !c.ok)
  if (ASSERT && failed.length) {
    console.error(`STARTUP_COLD_BENCH_FAILED (${failed.length} 项阈值未通过)`)
    process.exitCode = 1
    return
  }
  if (ASSERT) {
    console.log(`STARTUP_COLD_BENCH_PASSED (${rows.length} 次冷启动，归位 P95 ${result.summary['app_startup(layout-settlement)'].p95}ms，峰值 long_task ${result.summary.longTaskMax.max}ms)`)
  } else if (failed.length) {
    console.log('（未开启 TM_BENCH_ASSERT，仅记录阈值偏差，不判失败）')
  }
}

main().catch((e) => {
  console.error('冷启动基准失败:', e)
  process.exitCode = 1
})
