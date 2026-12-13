/**
 * 右键菜单首次弹出延迟诊断（只读，不修改应用源码 / 不碰用户工作区）。
 *
 *   node scripts/diag-context-menu-latency.mjs
 *
 * 独立 CDP 端口 9271 + 独立临时工作区 + 独立 Electron profile。
 * 把一次右键拆成三段计时：
 *   rightdown -> contextmenu-capture  （浏览器派发 contextmenu，含原生 spellcheck / GPU 初始化）
 *   contextmenu-capture -> menu-dom   （React 事件处理 + 菜单 DOM 挂载）
 *   menu-dom -> menu-raf             （首帧合成）
 * 并同时记录 longtask。对照「真实鼠标右键」与「合成 contextmenu 事件」，
 * 以及「冷启动首次 / 后续」与「画布菜单 / 节点菜单」两个维度。
 */
import puppeteer from 'puppeteer'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createRepository } from '../electron/db/repository.js'
import { closeAllDatabases } from '../electron/db/connection.js'

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.TOPOMIND_CDP_PORT || 9271)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-diag-context-menu')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = '延迟诊断库'
const NODE_ID = 'probe-node'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function setupWorkDir() {
  if (!ROOT.includes('tm-diag-context-menu')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  fs.mkdirSync(WORKDIR, { recursive: true })
  fs.mkdirSync(path.join(WORKDIR, 'logs'), { recursive: true })
  fs.writeFileSync(path.join(WORKDIR, '_config.json'), JSON.stringify({ version: 1 }), 'utf8')
  const nodeCount = Math.max(1, Number(process.env.TM_DIAG_NODES || 1))
  const children = { [NODE_ID]: { name: '探针节点', kind: 'knowledge', x: 600, y: 300, width: 120, height: 72 } }
  for (let i = 1; i < nodeCount; i += 1) {
    children[`bulk-${i}`] = {
      name: `节点 ${i}`, kind: 'knowledge',
      x: 600 + (i % 25) * 150, y: 300 + Math.floor(i / 25) * 110,
      width: 120, height: 72,
    }
  }
  // 直接按 SQLite 唯一真源装配测试知识库：旧档自动迁移已下线，
  // 夹具不再造 kbs/ 目录树与 _graph.json，也不再依赖进入工作区时的迁移钩子。
  const core = createRepository({ getStorage: () => null, shell: {}, showDialog: async () => [] })
  core.createWorkDir(WORKDIR)
  core.createKbsDir(WORKDIR, KB_NAME)
  core.setGraphMeta(WORKDIR, KB_NAME, { children, edges: [], zoom: 1, pan: { x: 0, y: 0 } })
  closeAllDatabases()
}

async function cdpReachable() {
  try {
    const r = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1200) })
    return r.ok
  } catch { return false }
}

async function connectOrLaunch() {
  if (await cdpReachable()) return { spawned: null }
  const electronRoot = path.join(PROJECT, 'node_modules', 'electron')
  const exe = path.join(electronRoot, 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
  if (!fs.existsSync(exe)) throw new Error('找不到 electron 可执行文件: ' + exe)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const spawned = spawn(exe, ['.', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows'], {
    cwd: PROJECT, env, stdio: 'ignore', detached: false,
  })
  for (let i = 0; i < 90; i += 1) {
    if (await cdpReachable()) return { spawned }
    await sleep(500)
  }
  spawned.kill()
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
    await sleep(300)
  }
  throw new Error('找不到 renderer 页面')
}

async function waitFor(page, fn, timeout = 12000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    try { if (await page.evaluate(fn)) return true } catch { /* reload 中的执行上下文 */ }
    await sleep(60)
  }
  return false
}

/** 在每次文档创建时就注入：reload 后依然生效，且能抓到启动期的 longtask。 */
const INSTRUMENT = () => {
  const state = { ev: [], hasMenu: false, mutations: 0 }
  window.__tmDiag = state
  const push = (type, extra = {}) => {
    state.ev.push({ type, at: Math.round(performance.now() * 100) / 100, ...extra })
  }
  window.__tmDiagPush = push
  document.addEventListener('mousedown', (e) => {
    if (e.button === 2) push('rightdown')
  }, true)
  document.addEventListener('contextmenu', (e) => {
    push('contextmenu-capture', {
      eventTs: Math.round(e.timeStamp * 100) / 100,
      target: String(e.target && e.target.className || '').slice(0, 60),
    })
  }, true)
  try {
    new PerformanceObserver((list) => {
      for (const en of list.getEntries()) {
        push('longtask', { duration: Math.round(en.duration), startTime: Math.round(en.startTime) })
      }
    }).observe({ entryTypes: ['longtask'] })
  } catch { /* 不支持则忽略 */ }
  // 统计 getBoundingClientRect 的调用次数与同步耗时（只包装，不改语义）。
  state.rect = { calls: 0, totalMs: 0, maxMs: 0, maxTag: '' }
  state.fakeRect = false
  state.portalRect = false
  state.portalMoved = 0
  const fakeBox = (w, h) => ({
    x: 0, y: 0, width: w, height: h, left: 0, top: 0, right: w, bottom: h,
    toJSON() { return {} },
  })
  const origRect = Element.prototype.getBoundingClientRect
  Element.prototype.getBoundingClientRect = function (...args) {
    // 实验：在第一次测量菜单前把菜单根节点移出主布局树（模拟 portal 到 body）。
    if (state.portalRect && this instanceof HTMLElement
      && typeof this.className === 'string' && this.className.includes('tm-popover-enter')
      && this.querySelector('[data-context-menu-item]')
      && this.parentElement && this.parentElement.id === 'graph-page') {
      document.body.appendChild(this)
      state.portalMoved += 1
    }
    if (state.fakeRect) {
      const cls = typeof this.className === 'string' ? this.className : ''
      if (cls.includes('tm-popover-enter')) return fakeBox(220, 320)
      if (cls.includes('tm-window-content')) return fakeBox(window.innerWidth, window.innerHeight)
    }
    const t0 = performance.now()
    const result = origRect.apply(this, args)
    const dt = performance.now() - t0
    state.rect.calls += 1
    state.rect.totalMs += dt
    if (dt > state.rect.maxMs) {
      state.rect.maxMs = dt
      state.rect.maxTag = String(this.className || this.tagName || '').slice(0, 90)
    }
    return result
  }
  const mo = new MutationObserver((records) => {
    state.mutations += records.length
    const has = !!document.querySelector('[data-context-menu-item]')
    if (has && !state.hasMenu) {
      push('menu-dom')
      requestAnimationFrame(() => push('menu-raf'))
    }
    state.hasMenu = has
  })
  mo.observe(document, { childList: true, subtree: true })
}

async function enterWorkspace(page) {
  await page.setViewport({ width: 1400, height: 900 })
  await page.evaluate((dir) => {
    localStorage.setItem('topomind_last_workspace', dir)
    localStorage.setItem('topomind_recent_workspaces', JSON.stringify([{ path: dir, lastOpened: Date.now() }]))
  }, WORKDIR)
  await page.reload({ waitUntil: 'networkidle2' })
  await sleep(2000)
  await page.evaluate((name) => {
    const els = [...document.querySelectorAll('*')].filter((e) =>
      e.children.length === 0 && (e.textContent || '').includes(name))
    if (els.length) els[0].parentElement?.click()
  }, KB_NAME)
  return waitFor(page, () => !!document.querySelector('.react-flow__node[data-id="probe-node"]'), 20000)
}

async function getPoints(page) {
  return page.evaluate((id) => {
    const n = document.querySelector(`.react-flow__node[data-id="${id}"]`)
    if (!n) return null
    const r = n.getBoundingClientRect()
    const node = { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
    const paneCandidates = [
      { x: Math.round(r.right + 180), y: Math.round(r.top + 30) },
      { x: Math.round(r.left - 180), y: Math.round(r.bottom + 120) },
      { x: 900, y: 600 },
    ]
    const pane = paneCandidates.find((p) => {
      const el = document.elementFromPoint(p.x, p.y)
      return p.x > 0 && p.y > 0 && p.x < window.innerWidth - 20 && p.y < window.innerHeight - 20
        && el && el.closest('.react-flow__pane')
    }) || { x: 900, y: 600 }
    return { node, pane }
  }, NODE_ID)
}

async function closeMenu(page) {
  await page.keyboard.press('Escape')
  if (!await waitFor(page, () => !document.querySelector('[data-context-menu-item]'), 3000)) {
    await page.mouse.click(1200, 780)
    await waitFor(page, () => !document.querySelector('[data-context-menu-item]'), 3000)
  }
  await sleep(250)
}

async function trial(page, label, kind, point) {
  await page.evaluate(() => {
    window.__tmDiag.ev = []
    window.__tmDiag.hasMenu = false
    window.__tmDiag.rect = { calls: 0, totalMs: 0, maxMs: 0, maxTag: '' }
    window.__tmDiag.mutations = 0
  })
  const wallStart = Date.now()
  if (kind === 'native') {
    await page.mouse.click(point.x, point.y, { button: 'right' })
  } else {
    await page.evaluate((p) => {
      window.__tmDiagPush('dispatch-before')
      const el = document.elementFromPoint(p.x, p.y)
      ;(el || document.body).dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, button: 2, buttons: 2,
        clientX: p.x, clientY: p.y,
      }))
    }, point)
  }
  const appeared = await waitFor(page, () => !!document.querySelector('[data-context-menu-item]'), 15000)
  const wall = Date.now() - wallStart
  const evs = await page.evaluate(() => window.__tmDiag.ev.slice())
  const rect = await page.evaluate(() => window.__tmDiag.rect)
  const mutations = await page.evaluate(() => window.__tmDiag.mutations)
  const menuStyle = await page.evaluate(() => {
    const el = document.querySelector('[data-context-menu-item]')?.parentElement
    if (!el) return null
    const cs = getComputedStyle(el)
    return { backdropFilter: cs.backdropFilter || cs.webkitBackdropFilter || '', animation: cs.animationName || '' }
  })
  const at = (t, idx = 0) => {
    const hits = evs.filter((e) => e.type === t)
    return hits[idx]?.at ?? null
  }
  const delta = (a, b) => (a != null && b != null ? Math.round((b - a) * 100) / 100 : null)
  const start = at(kind === 'native' ? 'rightdown' : 'dispatch-before')
  const ctx = at('contextmenu-capture')
  const dom = at('menu-dom')
  const raf = at('menu-raf')
  const longtasks = evs.filter((e) => e.type === 'longtask')
  const row = {
    label, kind, point,
    appeared, wall,
    browserDispatchMs: delta(start, ctx),
    reactMs: delta(ctx, dom),
    frameMs: delta(dom, raf),
    totalInPageMs: delta(start, dom),
    longtasks: longtasks.map((e) => ({ durationMs: e.duration, atMs: e.startTime })),
    evs,
  }
  console.log(`\n[${label}] ${kind} @ (${point.x},${point.y})  appeared=${appeared}`)
  console.log(`  wall=${wall}ms  浏览器派发=${row.browserDispatchMs}ms  React→DOM=${row.reactMs}ms  首帧=${row.frameMs}ms  页内合计=${row.totalInPageMs}ms`)
  console.log(`  longtask(${longtasks.length}): ${JSON.stringify(row.longtasks)}`)
  console.log(`  getBoundingClientRect: calls=${rect.calls} total=${rect.totalMs.toFixed(1)}ms max=${rect.maxMs.toFixed(1)}ms on="${rect.maxTag}"  DOM变动记录=${mutations}`)
  console.log(`  菜单样式: ${JSON.stringify(menuStyle)}`)
  row.rect = rect
  row.mutations = mutations
  row.menuStyle = menuStyle
  console.log(`  events: ${evs.map((e) => `${e.type}@${e.at}`).join('  ')}`)
  await closeMenu(page)
  return row
}

function printProfile(profile) {
  const nodes = profile.nodes || []
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const selfMs = new Map()
  const samples = profile.samples || []
  const deltas = profile.timeDeltas || []
  for (let i = 0; i < samples.length; i += 1) {
    const dt = (deltas[i] ?? 1000) / 1000
    selfMs.set(samples[i], (selfMs.get(samples[i]) || 0) + dt)
  }
  const top = [...nodes]
    .map((n) => ({ node: n, ms: selfMs.get(n.id) || 0, hits: n.hitCount || 0 }))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 28)
  console.log(`\n===== CPU profile：冷启动首次右键 =====`)
  console.log(`samples=${samples.length}  nodes=${nodes.length}  window=${Math.round(((profile.endTime ?? 0) - (profile.startTime ?? 0)) / 1000)}ms`)
  for (const t of top) {
    const f = t.node.callFrame || {}
    const url = (f.url || '(no-url)').split('/').slice(-1)[0]
    console.log(`  self=${t.ms.toFixed(1).padStart(8)}ms  hits=${String(t.hits).padStart(6)}  ${(f.functionName || '(anonymous)').slice(0, 45).padEnd(45)}  ${url}:${f.lineNumber}:${f.columnNumber}`)
  }
  fs.writeFileSync(path.join(ROOT, 'cpu-profile.json'), JSON.stringify(profile), 'utf8')
  console.log('完整 profile:', path.join(ROOT, 'cpu-profile.json'))
}

function printTrace(events) {
  const timed = events
    .filter((e) => e.ph === 'X' && typeof e.dur === 'number')
    .sort((a, b) => b.dur - a.dur)
  console.log(`\n===== Blink 时间线：最长事件 =====`)
  for (const e of timed.slice(0, 22)) {
    const args = JSON.stringify(e.args || {}).slice(0, 180)
    console.log(`  ${(e.dur / 1000).toFixed(1).padStart(9)}ms  ${String(e.name).padEnd(28)} ${String(e.cat).slice(0, 42).padEnd(42)} ${args}`)
  }
  const longLayout = timed.find((e) => e.name === 'LocalFrameView::performLayout' || e.name === 'Layout')
  if (longLayout) {
    const end = longLayout.ts + longLayout.dur
    const inner = events
      .filter((e) => e.ph === 'X' && e !== longLayout && e.ts >= longLayout.ts && e.ts + e.dur <= end && e.dur > 2000)
      .sort((a, b) => b.dur - a.dur)
    console.log(`  最长 Layout 区间内子事件 (${inner.length} 个 >2ms):`)
    for (const e of inner.slice(0, 18)) {
      console.log(`    ${(e.dur / 1000).toFixed(1).padStart(8)}ms  ${String(e.name).padEnd(34)} ${JSON.stringify(e.args || {}).slice(0, 200)}`)
    }
  }
  const summary = {}
  for (const e of timed) {
    if (!summary[e.name]) summary[e.name] = { count: 0, totalMs: 0 }
    summary[e.name].count += 1
    summary[e.name].totalMs += e.dur / 1000
  }
  console.log('  按类型汇总(前 15):')
  for (const [name, s] of Object.entries(summary).sort((a, b) => b[1].totalMs - a[1].totalMs).slice(0, 15)) {
    console.log(`    ${name.padEnd(30)} count=${String(s.count).padStart(6)} total=${s.totalMs.toFixed(1)}ms`)
  }
  const invalidation = {}
  for (const e of events) {
    if (!/Invalidation|Recalc|Style/i.test(e.name || '')) continue
    const key = e.name
    if (!invalidation[key]) invalidation[key] = { count: 0, samples: [] }
    invalidation[key].count += 1
    if (invalidation[key].samples.length < 5) invalidation[key].samples.push(JSON.stringify(e.args || {}).slice(0, 220))
  }
  console.log('  样式失效事件:')
  for (const [name, v] of Object.entries(invalidation).slice(0, 12)) {
    console.log(`    ${name.padEnd(46)} count=${String(v.count).padStart(6)}  ${v.samples[0] || ''}`)
  }
  fs.writeFileSync(path.join(ROOT, 'trace-events.json'), JSON.stringify(events), 'utf8')
  console.log('完整 trace:', path.join(ROOT, 'trace-events.json'))
}

async function main() {
  setupWorkDir()
  const { spawned } = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  const rows = []
  const traceEvents = []
  try {
    const page = await findRendererPage(browser)
    await page.evaluateOnNewDocument(INSTRUMENT)
    const entered = await enterWorkspace(page)
    console.log('进入工作空间:', entered)
    if (!entered) throw new Error('未能进入测试知识库')
    await sleep(1200)
    const settlement = await page.evaluate(() => window.__tmStartupLayoutSettlement || null)
    console.log('启动归位结算:', JSON.stringify(settlement))
    const strayMenu = await page.evaluate(() => ({
      interactive: document.querySelectorAll('[data-context-menu-item]').length,
      settlement: document.querySelectorAll('[data-tm-startup-settlement-item]').length,
    }))
    console.log('启动期残留菜单 DOM:', JSON.stringify(strayMenu))
    const points = await getPoints(page)
    console.log('右键坐标:', JSON.stringify(points))
    if (!points) throw new Error('拿不到节点坐标')

    const firstMode = process.env.TM_DIAG_FIRST || ''
    if (firstMode) {
      await page.evaluate(() => {
        window.__tmDiag.ev = []
        window.__tmDiag.hasMenu = false
        window.__tmDiag.rect = { calls: 0, totalMs: 0, maxMs: 0, maxTag: '' }
      })
      const firstStart = Date.now()
      if (firstMode === 'click-pane') {
        await page.mouse.click(points.pane.x, points.pane.y)
      } else if (firstMode === 'click-node') {
        await page.mouse.click(points.node.x, points.node.y)
      } else if (firstMode === 'css-var') {
        await page.evaluate(() => {
          const el = document.querySelector('#app-layout')
          const cur = el.style.getPropertyValue('--tm-right-panel-width')
          el.style.setProperty('--tm-right-panel-width', cur || '320px')
          void el.getBoundingClientRect()
          void document.body.offsetHeight
        })
      } else if (firstMode === 'real-menu') {
        // 冷启动后先把「真实菜单」打开再关掉：验证这笔成本能否被真实交互预付。
        await page.mouse.click(points.pane.x, points.pane.y, { button: 'right' })
        await waitFor(page, () => !!document.querySelector('[data-context-menu-item]'), 15000)
        await page.keyboard.press('Escape')
        await waitFor(page, () => !document.querySelector('[data-context-menu-item]'), 3000)
      } else if (firstMode === 'hidden-menu') {
        // 启动期静默结算的可行性：真实菜单组件完整挂载 + 测量，但用户完全看不见。
        const tag = await page.addStyleTag({ content: '#graph-page > .fixed{opacity:0!important;left:-99999px!important;top:-99999px!important;}' })
        await page.mouse.click(points.pane.x, points.pane.y, { button: 'right' })
        await waitFor(page, () => !!document.querySelector('[data-context-menu-item]'), 15000)
        await page.keyboard.press('Escape')
        await waitFor(page, () => !document.querySelector('[data-context-menu-item]'), 3000)
        await tag.evaluate((el) => el.remove())
      } else if (firstMode === 'emoji') {
        // 冷启动后第一个浮层改成表情选择器（portal + floating-ui 定位），
        // 它的状态在 KnowledgeCard 局部，不经过 GraphPage 顶层 setState。
        await page.evaluate(() => {
          document.dispatchEvent(new CustomEvent('topomind:add-emoji', {
            detail: { nodeId: 'probe-node', position: { x: 120, y: 120 } },
          }))
        })
        await waitFor(page, () => !!document.querySelector('[data-tm-emoji-picker]'), 15000)
        await page.keyboard.press('Escape')
        if (!await waitFor(page, () => !document.querySelector('[data-tm-emoji-picker]'), 3000)) {
          await page.mouse.click(1200, 800)
          await waitFor(page, () => !document.querySelector('[data-tm-emoji-picker]'), 3000)
        }
      } else {
        throw new Error('未知 TM_DIAG_FIRST: ' + firstMode)
      }
      const firstWall = Date.now() - firstStart
      const firstEvs = await page.evaluate(() => window.__tmDiag.ev.slice())
      const firstRect = await page.evaluate(() => window.__tmDiag.rect)
      console.log(`[first=${firstMode}] 首次交互耗时=${firstWall}ms  rect=${JSON.stringify(firstRect)}`)
      console.log(`[first=${firstMode}] longtask=${JSON.stringify(firstEvs.filter((e) => e.type === 'longtask'))}`)
      await sleep(350)
    }

    const resourcesBefore = await page.evaluate(() =>
      performance.getEntriesByType('resource').map((r) => r.name))
    const styleMode = process.env.TM_DIAG_STYLE || ''
    if (styleMode === 'no-blur') {
      await page.addStyleTag({ content: '.backdrop-blur-xl,.backdrop-blur-md,.backdrop-blur-sm{backdrop-filter:none!important;-webkit-backdrop-filter:none!important;}' })
      console.log('[style] 已运行时禁用 backdrop-filter')
    }
    if (styleMode === 'warm-inpage-empty' || styleMode === 'warm-inpage-full') {
      const warm = await page.evaluate(async (mode) => {
        const host = document.querySelector('#graph-page') || document.body
        const el = document.createElement('div')
        if (mode === 'warm-inpage-full') {
          el.className = 'fixed z-[50] min-w-[200px] bg-[var(--titlebar-menu-bg)] border border-[var(--color-border)] rounded-xl shadow-[var(--shadow-popover)] p-1.5 overflow-y-auto backdrop-blur-xl tm-popover-enter'
          el.style.cssText = 'left:900px;top:374px;max-height:892px;visibility:hidden;pointer-events:none;'
          const labels = ['新建节点', '粘贴文本导入…', '新建流程图容器', '新建知识卡片容器', '新建图片容器',
            '进入节点', '打开节点文档', '编辑节点正文', '让 AI 修改此节点', '删除节点']
          for (const label of labels) {
            const b = document.createElement('button')
            b.className = 'flex items-center gap-2.5 w-full h-8 px-2 border-none rounded-md text-left text-[length:var(--font-size-md)] font-medium'
            b.innerHTML = '<span class="flex items-center justify-center"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M5 12h14"/></svg></span><span class="flex-1">' + label + '</span>'
            el.appendChild(b)
          }
        } else {
          el.style.cssText = 'position:fixed;left:900px;top:374px;width:220px;height:320px;visibility:hidden;pointer-events:none;'
        }
        host.appendChild(el)
        const t0 = performance.now()
        void el.getBoundingClientRect()
        void host.closest('.tm-window-content')?.getBoundingClientRect()
        void document.body.offsetHeight
        const syncMs = performance.now() - t0
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
        const totalMs = performance.now() - t0
        return { host: host.id || host.tagName, syncMs: Math.round(syncMs * 100) / 100, totalMs: Math.round(totalMs * 100) / 100 }
      }, styleMode)
      console.log(`[style=${styleMode}] 在 #graph-page 内预挂载:`, JSON.stringify(warm))
      await sleep(200)
    }
    if (styleMode === 'warm-menu') {
      const warm = await page.evaluate(async () => {
        const el = document.createElement('div')
        el.className = 'fixed z-[50] min-w-[200px] bg-[var(--titlebar-menu-bg)] border border-[var(--color-border)] rounded-xl shadow-[var(--shadow-popover)] p-1.5 overflow-y-auto backdrop-blur-xl'
        el.style.cssText = 'left:0;top:0;visibility:hidden;pointer-events:none;'
        const labels = ['新建节点', '粘贴文本导入…', '新建流程图容器', '新建知识卡片容器', '新建图片容器',
          '进入节点', '打开节点文档', '编辑节点正文', '让 AI 修改此节点', '删除节点']
        for (const label of labels) {
          const b = document.createElement('button')
          b.className = 'flex items-center gap-2.5 w-full h-8 px-2 border-none rounded-md text-left text-[length:var(--font-size-md)] font-medium'
          b.innerHTML = '<span class="flex items-center justify-center"><svg width="16" height="16"></svg></span><span class="flex-1">' + label + '</span>'
          el.appendChild(b)
        }
        document.body.appendChild(el)
        const t0 = performance.now()
        void el.getBoundingClientRect()
        void document.body.offsetHeight
        const syncMs = performance.now() - t0
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
        const totalMs = performance.now() - t0
        el.remove()
        return { syncMs: Math.round(syncMs * 100) / 100, totalMs: Math.round(totalMs * 100) / 100 }
      })
      console.log('[style] 启动期预挂载同构菜单浮层:', JSON.stringify(warm))
      await sleep(200)
    }
    if (styleMode === 'warm-probe') {
      const probe = await page.evaluate(() => {
        const el = document.createElement('div')
        el.className = 'fixed z-[50] min-w-[200px] bg-[var(--titlebar-menu-bg)] border border-[var(--color-border)] rounded-xl shadow-[var(--shadow-popover)] p-1.5 overflow-y-auto backdrop-blur-xl tm-popover-enter'
        el.style.cssText = 'left:-99999px;top:-99999px;width:220px;height:300px;pointer-events:none;'
        document.body.appendChild(el)
        const t0 = performance.now()
        void el.getBoundingClientRect()
        void document.body.offsetHeight
        return { layoutMs: Math.round((performance.now() - t0) * 100) / 100 }
      })
      console.log('[style] 隐藏同款探针预热布局:', JSON.stringify(probe))
    }
    if (styleMode === 'visible-probe') {
      // 与 warm-inpage-full 唯一差别：不用 visibility:hidden（不跳过合成层建立）。
      const warm = await page.evaluate(async () => {
        const host = document.querySelector('#graph-page') || document.body
        const el = document.createElement('div')
        el.className = 'fixed z-[50] min-w-[200px] bg-[var(--titlebar-menu-bg)] border border-[var(--color-border)] rounded-xl shadow-[var(--shadow-popover)] p-1.5 overflow-y-auto backdrop-blur-xl tm-popover-enter'
        el.style.cssText = 'left:1100px;top:600px;max-height:280px;opacity:0.01;pointer-events:none;'
        for (const label of ['新建节点', '粘贴文本导入…', '进入节点', '打开节点文档', '删除节点']) {
          const b = document.createElement('button')
          b.className = 'flex items-center gap-2.5 w-full h-8 px-2 border-none rounded-md text-left text-[length:var(--font-size-md)] font-medium'
          b.textContent = label
          el.appendChild(b)
        }
        host.appendChild(el)
        const t0 = performance.now()
        void el.getBoundingClientRect()
        void host.closest('.tm-window-content')?.getBoundingClientRect()
        const syncMs = performance.now() - t0
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
        const totalMs = performance.now() - t0
        return { syncMs: Math.round(syncMs * 100) / 100, totalMs: Math.round(totalMs * 100) / 100 }
      })
      console.log('[style] 可见同构浮层预热:', JSON.stringify(warm))
      await sleep(200)
    }
    if (styleMode === 'no-scroll') {
      // 菜单是 fixed + overflow-y:auto + maxHeight：验证首次滚动容器建立是否是那笔成本。
      await page.addStyleTag({ content: '#graph-page > .fixed{overflow:visible!important;max-height:none!important;}' })
      console.log('[style] 已移除菜单自身滚动容器（overflow/max-height）')
    }
    if (styleMode === 'no-anim') {
      await page.addStyleTag({ content: '.tm-popover-enter{animation:none!important;transition:none!important;}' })
      console.log('[style] 已禁用菜单入场动画')
    }
    if (styleMode === 'contain-menu') {
      // 给覆盖层建立独立布局域：检验全文档布局能否被 containment 局部化。
      await page.addStyleTag({ content: '#graph-page > .fixed{contain:layout style paint;}' })
      console.log('[style] 已给菜单根节点注入 contain:layout style paint')
    }
    if (styleMode === 'portal-rect') {
      await page.evaluate(() => { window.__tmDiag.portalRect = true })
      console.log('[style] 首次测量前把菜单 DOM 移出主布局树（模拟 portal）')
    }
    const cdp = await page.createCDPSession()
    if (process.env.TM_DIAG_WARMUP === '1') {
      const warmStart = Date.now()
      const warm = await page.evaluate(() => {
        const t0 = performance.now()
        const el = document.querySelector('.tm-window-content') || document.body
        void el.getBoundingClientRect()
        void document.body.offsetHeight
        return Math.round((performance.now() - t0) * 100) / 100
      })
      console.log(`[warmup] 首次右键前主动读一次布局: 页内=${warm}ms 往返=${Date.now() - warmStart}ms`)
      await sleep(150)
    }
    const traceMode = process.env.TM_DIAG_TRACE === '1'
    await cdp.send('Profiler.enable')
    if (!traceMode) {
      await cdp.send('Profiler.setSamplingInterval', { interval: 100 })
      await cdp.send('Profiler.start')
    } else {
      cdp.on('Tracing.dataCollected', (e) => { traceEvents.push(...(e.value || [])) })
      await cdp.send('Tracing.start', {
        categories: 'devtools.timeline,blink,blink.debug,disabled-by-default-devtools.timeline,disabled-by-default-devtools.timeline.frame,disabled-by-default-devtools.timeline.invalidationTracking,disabled-by-default-blink.debug.layout,disabled-by-default-blink.debug',
        transferMode: 'ReportEvents',
      })
    }

    // 冷启动后的第一次右键必须保留给「画布真实右键」，后续才是各种对照。
    const fakeRect = process.env.TM_DIAG_FAKE_RECT === '1'
    if (fakeRect) {
      await page.evaluate(() => { window.__tmDiag.fakeRect = true })
      console.log('[fake-rect] 首次右键跳过 useLayoutEffect 的强制布局读取')
    }
    rows.push(await trial(page, '01 画布·冷启动首次', 'native', points.pane))
    if (styleMode === 'portal-rect') {
      console.log('[style] 菜单根节点移出主布局树次数:', await page.evaluate(() => window.__tmDiag.portalMoved))
    }
    if (fakeRect) {
      await page.evaluate(() => { window.__tmDiag.fakeRect = false })
      await sleep(1200)
      const late = await page.evaluate(() => window.__tmDiag.ev.filter((e) => e.type === 'longtask'))
      console.log('[fake-rect] 首次右键后 1.2s 内补做的 longtask:', JSON.stringify(late))
    }
    if (!traceMode) {
      const { profile } = await cdp.send('Profiler.stop')
      printProfile(profile)
    } else {
      const tracingComplete = new Promise((resolve) => cdp.once('Tracing.tracingComplete', resolve))
      await cdp.send('Tracing.end')
      await tracingComplete
      printTrace(traceEvents)
    }
    const resourcesAfter = await page.evaluate(() =>
      performance.getEntriesByType('resource').map((r) => r.name))
    const added = resourcesAfter.filter((r) => !resourcesBefore.includes(r))
    console.log('首次右键期间新增资源请求:', added.length, JSON.stringify(added.slice(0, 20)))

    rows.push(await trial(page, '02 画布·第二次', 'native', points.pane))
    rows.push(await trial(page, '03 节点·首次', 'native', points.node))
    rows.push(await trial(page, '04 节点·第二次', 'native', points.node))
    rows.push(await trial(page, '05 画布·合成事件', 'synthetic', points.pane))
    rows.push(await trial(page, '06 节点·合成事件', 'synthetic', points.node))
    rows.push(await trial(page, '07 画布·第三次', 'native', points.pane))

    console.log('\n===== 汇总 =====')
    for (const r of rows) {
      console.log(`${r.label.padEnd(22)} wall=${String(r.wall).padStart(5)}ms  browser=${String(r.browserDispatchMs).padStart(8)}ms  react=${String(r.reactMs).padStart(8)}ms  longtask=${r.longtasks.map((t) => t.durationMs).join(',') || '-'}`)
    }
    fs.writeFileSync(path.join(ROOT, 'result.json'), JSON.stringify({ rows }, null, 2), 'utf8')
    console.log('\n明细已写入:', path.join(ROOT, 'result.json'))
  } finally {
    await browser.disconnect()
    if (spawned) {
      try { spawned.kill() } catch { /* 已退出 */ }
    }
  }
}

main().catch((e) => { console.error('诊断失败:', e); process.exitCode = 1 })
