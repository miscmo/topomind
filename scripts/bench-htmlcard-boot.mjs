/**
 * 基准：HTML 卡片在**主进程文档协议**（`local-file://tm-card/<docId>`）下的启动延迟拆解。
 *
 * 用法（项目根目录执行）：
 *   node scripts/bench-htmlcard-boot.mjs
 *
 * 独立临时工作区 + 独立 Electron profile + 独立 CDP 端口（默认 9239，绝不用 9222）。
 *
 * 【为什么重写】旧版本量的是「裸页面里 srcdoc vs blob 的启动延迟」（srcdoc ~80ms /
 * blob p50 ~11ms）。12-16 起卡片文档改走主进程协议（srcdoc / blob / data 都会继承宿主
 * CSP，内联脚本整片被拦），旧结论已经不代表线上传输方式，必须重测。
 *
 * 【量什么】每张卡片一条时间线，把「用户看到的延迟」拆成四段：
 *   1. tPending  读盘完成、进入串行挂载队列排队（此时显示摘要占位）
 *   2. tMount    队列放行，iframe 元素挂上（占位被撤掉 → 从这一刻起是**空白**）
 *   3. tLoad     协议响应到达、文档解析完、iframe load 触发（内容已绘制）
 *   4. tBoot     卡片 runtime 跑起来并回传 boot（宿主开始推入参）
 * 由此得到：
 *   - queueWait  = tMount - tPending  → 串行队列排了多久
 *   - blankMs    = tLoad  - tMount    → **用户看到空白的时间**（占位被过早撤掉的代价）
 *   - bootLag    = tBoot  - tLoad     → runtime 起跑相对 load 的滞后
 *   - 任何 ≥ HTMLCARD_MOUNT_TIMEOUT_MS(1500) 的挂载间隔 = 队列超时兜底被触发（异常）
 * 另外单独量「协议往返」本身（脱离队列的裸 iframe，append → load），用来区分
 * 「主进程 handler + 文档拼装 + 网络栈」与「排队等待」。
 */
import puppeteer from 'puppeteer'
import fs from './lib/db-gui-fs.mjs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { importLegacyWorkspace } from './legacy/migrate-legacy.js'
import { closeAllDatabases, openDatabase } from '../electron/db/connection.js'

const PORT = Number(process.env.TOPOMIND_BENCH_CDP_PORT || 9239)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-htmlcard-protocol-bench')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = '卡片协议基准库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const GRAPH_FILE = path.join(KB_DIR, '_graph.json')

const FRAME = '[data-tm-htmlcard-frame]'
const PENDING = '[data-tm-htmlcard-pending]'
const CARD_COUNT = 6
/** 与 `htmlCardMountQueue.HTMLCARD_MOUNT_TIMEOUT_MS` 对齐；只用于判定「超时兜底被触发」。 */
const MOUNT_TIMEOUT_MS = 1500
/** 造一份接近真实上限的卡片源码：CSS + 内联 SVG + 一段脚本，约 30KB。 */
function buildCardHtml(seed) {
  const shapes = []
  for (let i = 0; i < 120; i += 1) {
    shapes.push(`<rect x="${(i * 7) % 300}" y="${(i * 13) % 200}" width="18" height="12" rx="2" fill="#${((i * 37 + seed) % 256).toString(16).padStart(2, '0')}88"/>`)
  }
  const css = []
  for (let i = 0; i < 60; i += 1) {
    css.push(`.c${i}{display:flex;gap:${i % 9}px;padding:${i % 5}px;color:#${(i * 91) % 256}}`)
  }
  return '<!doctype html><html><head><meta charset="utf-8"><style>'
    + 'html,body{margin:0;height:100%;font-family:system-ui,sans-serif;background:#fff;color:#111}'
    + css.join('')
    + '</style></head><body><div class="wrap"><svg viewBox="0 0 320 220" width="320" height="220">'
    + shapes.join('')
    + '</svg><div id="out"></div></div><script>'
    + 'var out=document.getElementById("out");var t=0;'
    + `for(var i=0;i<3000;i+=1){t+=(i*${seed + 1})%7;}`
    + 'out.textContent="sum="+t;'
    + '<\/script></body></html>'
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readGraph = () => (fs.existsSync(GRAPH_FILE) ? JSON.parse(fs.readFileSync(GRAPH_FILE, 'utf8')) : null)

function setupWorkDir() {
  if (!ROOT.includes('tm-htmlcard-protocol-bench')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(WORKDIR)) fs.rmSync(WORKDIR, { recursive: true, force: true })
  for (const d of ['kbs', 'logs']) fs.mkdirSync(path.join(WORKDIR, d), { recursive: true })
  fs.writeFileSync(path.join(WORKDIR, '_config.json'), JSON.stringify({ version: 1 }), 'utf8')
  fs.mkdirSync(KB_DIR, { recursive: true })
  fs.writeFileSync(GRAPH_FILE, JSON.stringify({
    children: { 'plain-a': { name: '普通节点 A', kind: 'knowledge', x: 80, y: 80 } },
    edges: [], zoom: 1, pan: { x: 0, y: 0 },
  }, null, 2), 'utf8')
  importLegacyWorkspace(WORKDIR)
  closeAllDatabases()
}

async function cdpReachable() {
  try {
    const r = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1200) })
    return r.ok
  } catch { return false }
}

async function connectOrLaunch() {
  if (await cdpReachable()) return null
  const electronRoot = path.join(process.cwd(), 'node_modules', 'electron')
  const exe = path.join(electronRoot, 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
  if (!fs.existsSync(exe)) throw new Error('找不到 electron 可执行文件: ' + exe)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const spawned = spawn(exe, ['.', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows'], {
    cwd: process.cwd(), env, stdio: 'ignore', detached: false,
  })
  for (let i = 0; i < 60; i += 1) {
    if (await cdpReachable()) return spawned
    await sleep(500)
  }
  spawned.kill()
  throw new Error('Electron 调试端口未就绪: ' + CDP_URL)
}

async function waitFor(page, fn, timeout = 10000, ...args) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await page.evaluate(fn, ...args)) return true
    await sleep(200)
  }
  return false
}

async function findRendererPage(browser, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let pages = []
    try { pages = await browser.pages() } catch { /* 启动期偶发 */ }
    for (const candidate of pages) {
      try { if (candidate.url().includes('index.html')) return candidate } catch { /* 忽略 */ }
    }
    await sleep(300)
  }
  throw new Error('找不到 renderer 页面')
}

async function openKnowledgeBase(page) {
  return page.evaluate((name) => {
    const els = [...document.querySelectorAll('*')].filter((e) =>
      e.children.length === 0 && (e.textContent || '').includes(name))
    if (!els.length) return false
    els[0].parentElement?.click()
    return true
  }, KB_NAME)
}

async function enterWorkspace(page) {
  await page.setViewport({ width: 1400, height: 900 })
  await page.evaluate((dir) => {
    localStorage.setItem('topomind_last_workspace', dir)
    localStorage.setItem('topomind_recent_workspaces', JSON.stringify([{ path: dir, lastOpened: Date.now() }]))
  }, WORKDIR)
  await page.reload({ waitUntil: 'networkidle2' })
  await sleep(2200)
  for (let i = 0; i < 3; i += 1) {
    if (await waitFor(page, () => !!document.querySelector('.react-flow__node'), 4000)) break
    await openKnowledgeBase(page)
    await sleep(1000)
  }
  return waitFor(page, () => !!document.querySelector('.react-flow__node[data-id="plain-a"]'), 12000)
}

async function setRightPanelCollapsed(page) {
  const alreadyHidden = await page.evaluate(() => {
    const right = document.querySelector('.right-panel-container')
    return !right || getComputedStyle(right).display === 'none'
  })
  if (!alreadyHidden) {
    await page.keyboard.down('Control')
    await page.keyboard.press('Tab')
    await page.keyboard.up('Control')
  }
  return waitFor(page, () => {
    const right = document.querySelector('.right-panel-container')
    return !!right && getComputedStyle(right).display === 'none'
  }, 6000)
}

async function collapseLeftDock(page) {
  await page.evaluate(() => { document.querySelector('[data-tm-left-dock-collapse]')?.click() })
  await sleep(400)
}

async function clickCanvasMenuItem(page, text, x, y) {
  await page.evaluate(({ x, y }) => {
    document.querySelector('.react-flow__pane')?.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, button: 2, buttons: 2, clientX: x, clientY: y,
    }))
  }, { x, y })
  await sleep(400)
  return page.evaluate((label) => {
    const leaf = [...document.querySelectorAll('*')].find((e) =>
      e.children.length === 0 && (e.textContent || '').trim() === label)
    const target = leaf?.closest('button,[role="menuitem"]') || leaf?.parentElement || leaf
    if (!target) return false
    target.click()
    return true
  }, text)
}

function listCardDocIds() {
  const graph = readGraph()
  return Object.entries(graph?.children || {})
    .filter(([, v]) => v?.container?.type === 'htmlcard' && typeof v.container?.documentId === 'string')
    .map(([id, v]) => ({ nodeId: id, docId: v.container.documentId }))
}

function writeHtmlCardContent(docIds) {
  const handle = openDatabase(WORKDIR)
  let changed = 0
  try {
    let index = 0
    for (const docId of docIds) {
      const content = {
        schema: 'topomind.htmlcard-document',
        version: 1,
        title: 'HTML 卡片',
        html: buildCardHtml(index),
        summary: `卡片 ${index} 摘要`,
        metadata: { generatedBy: 'ai' },
      }
      index += 1
      const info = handle.db.prepare(
        'UPDATE documents SET content_json = ?, version = version + 1, updated_at = ? WHERE id = ?',
      ).run(JSON.stringify(content), Date.now(), docId)
      changed += Number(info.changes ?? 0)
    }
  } finally {
    handle.close()
  }
  return changed
}

/**
 * 计时记录器：必须在页面脚本之前装（evaluateOnNewDocument），否则漏掉最早的事件。
 * 每张卡片一条时间线：tPending / tMount / tLoad / tBoot。
 */
const installRecorder = (page) => page.evaluateOnNewDocument(() => {
  const timeline = new Map() // docId -> { tPending, tMount, tLoad, tBoot, src, wall* }
  window.__tmBench = { timeline, order: [], longTasks: [], stalls: [] }
  const now = () => Math.round(performance.now())
  // renderer 主线程探针：长任务 + 5ms 定时器漂移（主线程被占住时 iframe 导航提交会被推迟）。
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        window.__tmBench.longTasks.push({ start: Math.round(entry.startTime), ms: Math.round(entry.duration) })
      }
    }).observe({ entryTypes: ['longtask'] })
  } catch { /* 旧内核不支持 */ }
  let lastTick = performance.now()
  setInterval(() => {
    const t = performance.now()
    const drift = t - lastTick - 5
    if (drift > 40) window.__tmBench.stalls.push({ at: Math.round(t), ms: Math.round(drift) })
    lastTick = t
  }, 5)
  const entryOf = (el) => {
    const holder = el.closest?.('[data-tm-htmlcard-preview]')
    const docId = holder ? holder.getAttribute('data-tm-htmlcard-preview') : null
    if (!docId) return null
    let entry = timeline.get(docId)
    if (!entry) {
      entry = { docId, tPending: null, tMount: null, tLoad: null, tBoot: null, src: '', wallMount: null, wallLoad: null }
      timeline.set(docId, entry)
    }
    return entry
  }
  const onFrame = (el) => {
    if (!el.matches?.('[data-tm-htmlcard-frame]')) return
    const entry = entryOf(el)
    if (!entry || entry.tMount !== null) return
    entry.tMount = now()
    entry.wallMount = Date.now()
    entry.src = el.getAttribute('src') || ''
    window.__tmBench.order.push(entry.docId)
    el.addEventListener('load', () => {
      const current = entryOf(el)
      if (current && current.tLoad === null) { current.tLoad = now(); current.wallLoad = Date.now() }
    }, { once: true })
  }
  const onPending = (el) => {
    if (!el.matches?.('[data-tm-htmlcard-pending]')) return
    const entry = entryOf(el)
    if (entry && entry.tPending === null) entry.tPending = now()
  }
  const walk = (node) => {
    if (node.nodeType !== 1) return
    onFrame(node)
    onPending(node)
    if (node.querySelectorAll) {
      node.querySelectorAll('[data-tm-htmlcard-frame]').forEach(onFrame)
      node.querySelectorAll('[data-tm-htmlcard-pending]').forEach(onPending)
    }
  }
  new MutationObserver((list) => {
    for (const mutation of list) for (const node of mutation.addedNodes) walk(node)
  }).observe(document, { childList: true, subtree: true })
  // boot 消息：按 event.source 反查是哪张卡片（opaque origin 下 origin 恒为 "null"，不能拿来鉴权）。
  window.addEventListener('message', (event) => {
    const data = event.data
    if (!data || data.__tm !== 1 || data.payload?.type !== 'boot') return
    for (const el of document.querySelectorAll('[data-tm-htmlcard-frame]')) {
      if (el.contentWindow !== event.source) continue
      const entry = entryOf(el)
      if (entry && entry.tBoot === null) entry.tBoot = now()
      return
    }
  }, true)
})

/** 协议往返本身：脱离串行队列，裸 iframe append → load，量 handler + 解析 + 网络栈。 */
const measureProtocolRoundtrip = (page, rounds) => page.evaluate(async (rounds) => {
  const holder = document.querySelector('[data-tm-htmlcard-preview]')
  const frame = holder?.querySelector('[data-tm-htmlcard-frame]')
  if (!frame) return { error: '没有已挂载的卡片 iframe' }
  const src = frame.getAttribute('src') || ''
  const sandbox = frame.getAttribute('sandbox') || ''
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;left:-9999px;top:0;width:360px;height:211px'
  document.body.appendChild(host)
  const samples = []
  for (let i = 0; i < rounds; i += 1) {
    const el = document.createElement('iframe')
    el.setAttribute('sandbox', sandbox)
    el.style.cssText = 'width:360px;height:211px;border:0'
    const t0 = performance.now()
    const done = new Promise((resolve) => {
      el.addEventListener('load', () => resolve(performance.now() - t0), { once: true })
      el.addEventListener('error', () => resolve(-1), { once: true })
    })
    // 每轮换一个 v，避免命中任何缓存层（响应本来就是 no-store）。
    el.src = src.replace(/([?&]v=)\d+/, `$1${1000 + i}`)
    host.appendChild(el)
    const dt = await done
    if (dt >= 0) samples.push(Math.round(dt))
    el.remove()
    await new Promise((r) => setTimeout(r, 60))
  }
  host.remove()
  samples.sort((a, b) => a - b)
  const pick = (p) => (samples.length ? samples[Math.min(samples.length - 1, Math.floor(samples.length * p))] : null)
  return { src: src.slice(0, 40), rounds: samples.length, p50: pick(0.5), p90: pick(0.9), min: samples[0] ?? null, max: samples[samples.length - 1] ?? null }
}, rounds)

/**
 * 稳定后并发重载：所有卡片同时换 v 重新导航，量每张的 append → load。
 *
 * 【为什么必须有】启动期出现过单张 2s 的 mount→load，而孤立往返只有 11ms。
 * 这个对照把「协议 / 并发本身慢」与「启动期主进程主线程被别的活占住」区分开：
 * 稳定后并发也慢 ⇒ 协议或并发是瓶颈；稳定后并发很快 ⇒ 启动期的 2s 是主线程争用。
 */
const measureConcurrentReload = (page) => page.evaluate(async () => {
  const holders = [...document.querySelectorAll('[data-tm-htmlcard-preview]')]
  const srcs = holders
    .map((h) => h.querySelector('[data-tm-htmlcard-frame]')?.getAttribute('src') || '')
    .filter(Boolean)
  if (!srcs.length) return { error: '没有已挂载的卡片 iframe' }
  const sandbox = holders[0].querySelector('[data-tm-htmlcard-frame]')?.getAttribute('sandbox') || ''
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;left:-9999px;top:0;width:360px;height:211px'
  document.body.appendChild(host)
  const t0 = performance.now()
  const results = await Promise.all(srcs.map((src, i) => new Promise((resolve) => {
    const el = document.createElement('iframe')
    el.setAttribute('sandbox', sandbox)
    el.style.cssText = 'width:360px;height:211px;border:0'
    el.addEventListener('load', () => resolve(Math.round(performance.now() - t0)), { once: true })
    el.addEventListener('error', () => resolve(-1), { once: true })
    el.src = src.replace(/([?&]v=)\d+/, `$1${2000 + i}`)
    host.appendChild(el)
  })))
  host.remove()
  const ok = results.filter((v) => v >= 0).sort((a, b) => a - b)
  return {
    count: srcs.length,
    allMs: results,
    p50: ok.length ? ok[Math.floor(ok.length * 0.5)] : null,
    max: ok.length ? ok[ok.length - 1] : null,
  }
})

/**
 * 读每张卡片 iframe **自己**的 navigation timing（跨源也能通过 CDP 拿到）。
 *
 * 这是把「handler 已返回、iframe 却迟迟不 load」拆开的唯一办法：
 *   - responseEnd - requestStart 大 ⇒ 时间花在响应到达之前（网络栈 / browser 进程 / 进程创建）；
 *   - domInteractive - responseEnd 大 ⇒ 响应早就到了，慢在文档解析或脚本执行；
 *   - loadEventEnd - domComplete 大 ⇒ 慢在 load 事件派发（宿主主线程被占）。
 * 注意各 iframe 的时间基准是它自己的 timeOrigin，只能比**时长**，不能比绝对时刻。
 */
const readFrameTimings = async (page) => {
  const out = []
  for (const frame of page.frames()) {
    let url = ''
    try { url = frame.url() } catch { /* 帧已销毁 */ }
    if (!url.startsWith('local-file://tm-card/')) continue
    try {
      const timing = await frame.evaluate(() => {
        const nav = performance.getEntriesByType('navigation')[0]
        // domComplete 会被未完成的子资源拖住：把 resource entries 一并带出来，
        // 才能回答「load 到底在等什么」，而不是靠猜。
        const resources = performance.getEntriesByType('resource').map((r) => ({
          name: String(r.name).slice(0, 70),
          type: r.initiatorType,
          start: Math.round(r.startTime),
          dur: Math.round(r.duration),
        }))
        if (!nav) {
          return { missing: true, entries: performance.getEntriesByType('navigation').length, timeOrigin: Math.round(performance.timeOrigin), resources }
        }
        return {
          // timeOrigin 是这张 iframe 文档的墙钟起点：宿主挂上 iframe 元素到它开始计时之间的差
          // 就是「导航启动延迟」，进程创建 / 导航提交排队全落在这里。
          timeOrigin: Math.round(performance.timeOrigin),
          requestStart: Math.round(nav.requestStart),
          responseEnd: Math.round(nav.responseEnd),
          domInteractive: Math.round(nav.domInteractive),
          domComplete: Math.round(nav.domComplete),
          loadEventEnd: Math.round(nav.loadEventEnd),
          resources,
        }
      })
      out.push({ doc: url.slice(21, 33), timing })
    } catch (error) {
      out.push({ doc: url.slice(21, 33), error: String(error) })
    }
  }
  return out
}

/** renderer 主线程归因：慢卡片各自的窗口里，宿主主线程在忙什么。 */
function analyzeRenderer(raw) {
  const slow = raw.timeline
    .filter((e) => e.tMount !== null && e.tLoad !== null && e.tLoad - e.tMount > 300)
    .map((e) => {
      const from = e.tMount
      const to = e.tLoad
      const longTasks = raw.longTasks
        .filter((t) => t.start + t.ms > from && t.start < to)
        .map((t) => ({ start: t.start, ms: t.ms }))
      const stalls = raw.stalls.filter((s) => s.at >= from && s.at <= to)
      return {
        docId: e.docId.slice(0, 12),
        windowMs: to - from,
        longTaskCount: longTasks.length,
        longTaskTotalMs: longTasks.reduce((sum, t) => sum + t.ms, 0),
        longTaskMaxMs: longTasks.reduce((max, t) => Math.max(max, t.ms), 0),
        stallCount: stalls.length,
        stallTotalMs: stalls.reduce((sum, s) => sum + s.ms, 0),
        stallMaxMs: stalls.reduce((max, s) => Math.max(max, s.ms), 0),
      }
    })
  const all = raw.longTasks.map((t) => t.ms).sort((a, b) => b - a)
  return {
    slowCards: slow,
    startupLongTasks: { count: all.length, totalMs: all.reduce((s, v) => s + v, 0), topMs: all.slice(0, 10) },
    startupStalls: { count: raw.stalls.length, topMs: raw.stalls.map((s) => s.ms).sort((a, b) => b - a).slice(0, 10) },
  }
}

const stats = (values) => {
  const list = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b)
  if (!list.length) return { n: 0, p50: null, p90: null, min: null, max: null }
  const pick = (p) => list[Math.min(list.length - 1, Math.floor(list.length * p))]
  return { n: list.length, p50: pick(0.5), p90: pick(0.9), min: list[0], max: list[list.length - 1] }
}

async function main() {
  setupWorkDir()
  const spawned = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    const page = await findRendererPage(browser)
    await installRecorder(page)
    await enterWorkspace(page)
    await setRightPanelCollapsed(page)
    await collapseLeftDock(page)

    // ---- 造 N 张卡片 ----
    const spots = [[420, 240], [820, 240], [420, 520], [820, 520], [420, 800], [820, 800]]
    for (let i = 0; i < CARD_COUNT; i += 1) {
      const [x, y] = spots[i % spots.length]
      await clickCanvasMenuItem(page, '新建 HTML 卡片容器', x, y)
      await sleep(1100)
    }
    const cards = listCardDocIds()
    if (cards.length === 0) throw new Error('没有创建出任何 htmlcard 容器')
    const changed = writeHtmlCardContent(cards.map((c) => c.docId))
    console.error(`卡片 ${cards.length} 张，写入载荷行数 ${changed}`)

    // ---- 可选：模拟「上次用过卡片」----
    // 产品预热只发生在应用启动期，且要靠上次记住的卡片文档 id（`htmlCardProcessWarmup.ts`）。
    // 这里在 measured 阶段之前把 key 写进 localStorage，模拟一个已经用过卡片的用户。
    // `TOPOMIND_BENCH_NO_WARMUP=1` 则清掉它，用来对照「不预热」的真实代价。
    if (process.env.TOPOMIND_BENCH_NO_WARMUP) {
      await page.evaluate(() => { localStorage.removeItem('topomind_htmlcard_warmup_doc') })
    } else {
      await page.evaluate((docId) => {
        localStorage.setItem('topomind_htmlcard_warmup_doc', docId)
      }, cards[0].docId)
    }

    // ---- 重新进工作区：这一轮才是被测的启动 ----
    await enterWorkspace(page)
    await setRightPanelCollapsed(page)
    await collapseLeftDock(page)
    const ready = await waitFor(page, (sel, n) => document.querySelectorAll(sel).length >= n, 30000, FRAME, cards.length)
    if (!ready) throw new Error('卡片 iframe 未在 30s 内全部挂上')
    // 等 boot 全部到齐（协议文档 load 之后 runtime 才发 boot）。
    await waitFor(page, () => {
      const bag = window.__tmBench
      if (!bag) return false
      return [...bag.timeline.values()].filter((e) => e.tBoot !== null).length >= bag.timeline.size
        && bag.timeline.size > 0
    }, 15000)
    await sleep(800)

    const raw = await page.evaluate(() => ({
      timeline: [...(window.__tmBench?.timeline.values() ?? [])],
      order: window.__tmBench?.order ?? [],
      longTasks: window.__tmBench?.longTasks ?? [],
      stalls: window.__tmBench?.stalls ?? [],
    }))
    const gaps = raw.order.slice(1).map((_, i) => raw.timeline.find((e) => e.docId === raw.order[i + 1]).tMount - raw.timeline.find((e) => e.docId === raw.order[i]).tMount)

    const rows = raw.timeline.map((entry) => ({
      docId: entry.docId.slice(0, 12),
      src: entry.src.slice(0, 30),
      queueWaitMs: entry.tPending !== null && entry.tMount !== null ? entry.tMount - entry.tPending : null,
      blankMs: entry.tLoad !== null && entry.tMount !== null ? entry.tLoad - entry.tMount : null,
      bootLagMs: entry.tBoot !== null && entry.tLoad !== null ? entry.tBoot - entry.tLoad : null,
      mountToBootMs: entry.tBoot !== null && entry.tMount !== null ? entry.tBoot - entry.tMount : null,
    }))

    const roundtrip = await measureProtocolRoundtrip(page, 8)
    const concurrentReload = await measureConcurrentReload(page)
    // 只读一次：iframe 的 navigation timing 是历史记录，读第二次没有额外信息。
    const frameTimings = await readFrameTimings(page)

    const result = {
      cardCount: raw.timeline.length,
      cardSizeKb: Math.round(Buffer.byteLength(buildCardHtml(0), 'utf8') / 1024),
      mountOrder: raw.order.map((id) => id.slice(0, 12)),
      mountGapsMs: gaps,
      // 任何 ≥ 1500ms 的间隔 = 队列超时兜底被触发（正常情况下一张的启动远小于此）。
      timeoutFallbackTriggered: gaps.some((gap) => gap >= MOUNT_TIMEOUT_MS),
      queueWaitMs: stats(rows.map((r) => r.queueWaitMs)),
      blankMs: stats(rows.map((r) => r.blankMs)),
      bootLagMs: stats(rows.map((r) => r.bootLagMs)),
      mountToBootMs: stats(rows.map((r) => r.mountToBootMs)),
      protocolRoundtripMs: roundtrip,
      concurrentReloadMs: concurrentReload,
      frameNavTimings: frameTimings,
      frameStartup: frameTimings.map((f) => {
        const entry = raw.timeline.find((e) => e.docId.startsWith(f.doc))
        if (!f.timing || f.timing.missing || !entry || entry.wallMount === null) {
          return { doc: f.doc, error: f.error ?? 'no navigation entry', navStartDelayMs: f.timing?.timeOrigin ? f.timing.timeOrigin - entry?.wallMount : null }
        }
        return {
          doc: f.doc,
          // 宿主挂上 iframe 元素 → 这张文档自己的时钟起点：导航启动 + 进程创建的全代价。
          navStartDelayMs: f.timing.timeOrigin - entry.wallMount,
          requestToResponseMs: f.timing.responseEnd - f.timing.requestStart,
          responseToDomMs: f.timing.domInteractive - f.timing.responseEnd,
          domToLoadMs: f.timing.loadEventEnd - f.timing.domComplete,
          // 宿主侧看到的 load 相对文档自身 loadEventEnd 的滞后（跨进程事件派发）。
          hostLoadLagMs: entry.wallLoad !== null ? entry.wallLoad - (f.timing.timeOrigin + f.timing.loadEventEnd) : null,
        }
      }),
      rendererDiag: analyzeRenderer(raw),
      perCard: rows,
      userAgent: await page.evaluate(() => navigator.userAgent),
    }
    console.log(JSON.stringify(result, null, 2))
  } finally {
    await browser.disconnect().catch(() => {})
    if (spawned) spawned.kill()
  }
}

main().catch((error) => {
  console.error('BENCH_ERROR', error)
  process.exitCode = 1
})
