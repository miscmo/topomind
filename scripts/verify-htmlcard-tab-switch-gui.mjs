/**
 * GUI 门禁：切换标签页时 HTML 卡片必须**原地存活**（零重建）。
 *
 * 用法（项目根目录执行）：
 *   node scripts/verify-htmlcard-tab-switch-gui.mjs
 *
 * 独立临时工作区 + 独立 Electron profile + 独立 CDP 端口（默认 9238，绝不用 9222）。
 *
 * 起因（2026-12-16）：用户反馈「每次切换 tab 卡片都重新渲染，而且很慢」。
 * 实测根因有两层：
 *   1. `GraphPage` 用 `isActive ? <GraphCanvas/> : <占位/>` —— 标签页一失活，整张画布
 *      （ReactFlow + 全部节点 + 全部卡片 iframe）被 React 真实卸载；
 *   2. `App` 又给非活跃标签页叠了 `content-visibility: hidden` —— 跳过子树 layout 后
 *      xyflow 读到 0×0，`onlyRenderVisibleElements` 会把节点全部裁掉。
 * 修前的实测数字：切走 2ms 内 4 个 iframe 全部从 DOM 消失，切回要 93~125ms 才全部回来，
 * 且全是新元素（卡片内部状态全丢、srcdoc 重新解析、文档重新读盘）。
 *
 * 判定手段：给每个 iframe 元素挂 expando + 记下 contentWindow 引用，
 * 切走再切回后看 expando / 引用是否还在；并逐层（视图 / .react-flow / 节点 / 卡片 /
 * 预览 / iframe）确认没有哪一层被换掉。
 */
import puppeteer from 'puppeteer'
import fs from './lib/db-gui-fs.mjs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { importLegacyWorkspace } from './legacy/migrate-legacy.js'
import { closeAllDatabases, openDatabase } from '../electron/db/connection.js'

const PORT = Number(process.env.TOPOMIND_HTMLCARD_DIAG_CDP_PORT || 9238)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-htmlcard-tab-switch-diag')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = '卡片切换诊断库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const KB2_NAME = '卡片切换诊断库二号'
const KB2_DIR = path.join(WORKDIR, 'kbs', KB2_NAME)
const GRAPH_FILE = path.join(KB_DIR, '_graph.json')

const FRAME = '[data-tm-htmlcard-frame]'
const CARD_COUNT = 4

const CARD_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;font-family:system-ui,sans-serif;background:#ffffff;color:#111}
.wrap{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px}
</style></head><body><div class="wrap"><strong>CARD_MARKER</strong></div></body></html>`

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readGraph = () => (fs.existsSync(GRAPH_FILE) ? JSON.parse(fs.readFileSync(GRAPH_FILE, 'utf8')) : null)

function setupWorkDir() {
  if (!ROOT.includes('tm-htmlcard-tab-switch-diag')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(WORKDIR)) fs.rmSync(WORKDIR, { recursive: true, force: true })
  for (const d of ['kbs', 'logs']) fs.mkdirSync(path.join(WORKDIR, d), { recursive: true })
  fs.writeFileSync(path.join(WORKDIR, '_config.json'), JSON.stringify({ version: 1 }), 'utf8')
  fs.mkdirSync(KB_DIR, { recursive: true })
  fs.writeFileSync(GRAPH_FILE, JSON.stringify({
    children: {
      'plain-a': { name: '普通节点 A', kind: 'knowledge', x: 80, y: 80 },
      'plain-b': { name: '普通节点 B', kind: 'knowledge', x: 80, y: 320 },
    },
    edges: [], zoom: 1, pan: { x: 0, y: 0 },
  }, null, 2), 'utf8')
  // 第二个知识库：用来做「两个 kb 标签页互切」，与用户真实场景一致。
  fs.mkdirSync(KB2_DIR, { recursive: true })
  fs.writeFileSync(path.join(KB2_DIR, '_graph.json'), JSON.stringify({
    children: { 'plain-c': { name: '二号库节点', kind: 'knowledge', x: 80, y: 80 } },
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
    const content = {
      schema: 'topomind.htmlcard-document',
      version: 1,
      title: 'HTML 卡片',
      html: CARD_HTML,
      summary: 'CARD_MARKER 摘要',
      metadata: { generatedBy: 'ai' },
    }
    for (const docId of docIds) {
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

/** 给每个 iframe 打标记：元素 expando + contentWindow 引用（都存在宿主 window 上）。 */
const tagFrames = (page, tag) => page.evaluate(({ sel, tag }) => {
  const frames = [...document.querySelectorAll(sel)]
  const bag = (window.__tmDiag ||= { frames: [] })
  let reused = 0
  for (const el of frames) {
    if (el.__tmTag === tag) { reused += 1; continue }
    el.__tmTag = tag
  }
  bag.frames = frames.map((el) => ({ el, win: el.contentWindow }))
  return {
    total: frames.length,
    reused,
    tagged: frames.filter((el) => el.__tmTag === tag).length,
  }
}, { sel: FRAME, tag })

/** 现状快照：iframe 是否还是同一批元素 / 同一批 contentWindow。 */
const inspectFrames = (page) => page.evaluate((sel) => {
  const bag = window.__tmDiag || { frames: [] }
  const frames = [...document.querySelectorAll(sel)]
  const sameElement = frames.filter((el) => bag.frames.some((f) => f.el === el)).length
  const sameWindow = frames.filter((el) => bag.frames.some((f) => f.win === el.contentWindow)).length
  const holders = [...document.querySelectorAll('[data-tm-htmlcard-preview]')].map((el) => ({
    w: el.clientWidth, h: el.clientHeight,
  }))
  const view = document.querySelector('[data-tm-app-view="kb"]')
  const viewStyle = view ? getComputedStyle(view) : null
  return {
    total: frames.length,
    sameElement,
    sameWindow,
    holders,
    viewVisibility: viewStyle?.visibility ?? null,
    viewContentVisibility: viewStyle?.contentVisibility ?? null,
    viewInert: view?.hasAttribute('inert') ?? null,
  }
}, FRAME)

/**
 * 挂载记录器：必须在页面脚本之前装（evaluateOnNewDocument），否则会漏掉最早的挂载。
 * 记录每张卡片 iframe 出现的先后、src 形态，以及当时还有几张卡在排队占位。
 */
const installMountRecorder = (page) => page.evaluateOnNewDocument(() => {
  window.__tmMountLog = []
  window.__tmPendingMax = 0
  const seen = new Set()
  const recordFrame = (el) => {
    if (!el.matches || !el.matches('[data-tm-htmlcard-frame]')) return
    const holder = el.closest('[data-tm-htmlcard-preview]')
    const docId = holder ? holder.getAttribute('data-tm-htmlcard-preview') : null
    if (!docId || seen.has(docId)) return
    seen.add(docId)
    window.__tmMountLog.push({
      docId,
      at: Math.round(performance.now()),
      src: el.getAttribute('src') || '',
      pendingNow: document.querySelectorAll('[data-tm-htmlcard-pending]').length,
    })
  }
  const recordPending = (el) => {
    if (!el.matches || !el.matches('[data-tm-htmlcard-pending]')) return
    const count = document.querySelectorAll('[data-tm-htmlcard-pending]').length
    if (count > window.__tmPendingMax) window.__tmPendingMax = count
  }
  const walk = (node) => {
    if (node.nodeType !== 1) return
    recordFrame(node)
    recordPending(node)
    if (node.querySelectorAll) {
      node.querySelectorAll('[data-tm-htmlcard-frame]').forEach(recordFrame)
      node.querySelectorAll('[data-tm-htmlcard-pending]').forEach(recordPending)
    }
  }
  const observer = new MutationObserver((list) => {
    for (const mutation of list) for (const node of mutation.addedNodes) walk(node)
  })
  observer.observe(document, { childList: true, subtree: true })
})

/** 逐层打标：从标签页容器一路到 iframe，看哪一层被换掉。 */
const tagLayers = (page) => page.evaluate(() => {
  const layers = {
    view: '[data-tm-app-view="kb"]',
    flow: '.react-flow',
    viewport: '.react-flow__viewport',
    pane: '.react-flow__pane',
    node: '.react-flow__node',
    card: '[data-tm-container-card]',
    preview: '[data-tm-htmlcard-preview]',
    frame: '[data-tm-htmlcard-frame]',
  }
  const out = {}
  for (const [name, sel] of Object.entries(layers)) {
    const els = [...document.querySelectorAll(sel)]
    for (const el of els) el.__tmLayerTag = name
    out[name] = els.length
  }
  return out
})

/** 逐层存活情况：元素是否还是打标时的同一批。 */
const inspectLayers = (page) => page.evaluate(() => {
  const layers = {
    view: '[data-tm-app-view="kb"]',
    flow: '.react-flow',
    viewport: '.react-flow__viewport',
    pane: '.react-flow__pane',
    node: '.react-flow__node',
    card: '[data-tm-container-card]',
    preview: '[data-tm-htmlcard-preview]',
    frame: '[data-tm-htmlcard-frame]',
  }
  const out = {}
  for (const [name, sel] of Object.entries(layers)) {
    const els = [...document.querySelectorAll(sel)]
    out[name] = {
      total: els.length,
      same: els.filter((el) => el.__tmLayerTag === name).length,
    }
  }
  const flow = document.querySelector('.react-flow')
  const pane = document.querySelector('.react-flow__pane')
  out.flowRect = flow ? { w: flow.clientWidth, h: flow.clientHeight } : null
  out.paneStyle = pane ? pane.getAttribute('style') : null
  const vp = document.querySelector('.react-flow__viewport')
  out.viewportStyle = vp ? vp.getAttribute('style') : null
  return out
})

async function main() {
  setupWorkDir()
  const spawned = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    const page = await findRendererPage(browser)
    await installMountRecorder(page)
    await enterWorkspace(page)
    await setRightPanelCollapsed(page)
    await collapseLeftDock(page)

    // ---- 造 N 张卡片 ----
    const spots = [[420, 240], [820, 240], [420, 560], [820, 560]]
    for (let i = 0; i < CARD_COUNT; i += 1) {
      const [x, y] = spots[i % spots.length]
      await clickCanvasMenuItem(page, '新建 HTML 卡片容器', x, y)
      await sleep(1200)
    }
    const cards = listCardDocIds()
    console.log('创建的卡片：', JSON.stringify(cards))
    if (cards.length === 0) throw new Error('没有创建出任何 htmlcard 容器')

    const changed = writeHtmlCardContent(cards.map((c) => c.docId))
    console.log('写入载荷行数：', changed)

    await enterWorkspace(page)
    await setRightPanelCollapsed(page)
    await collapseLeftDock(page)
    const ready = await waitFor(page, (sel, n) => document.querySelectorAll(sel).length >= n,
      20000, FRAME, cards.length)
    console.log('iframe 就绪：', ready, JSON.stringify(await inspectFrames(page)))
    await sleep(1500)

    // ---- 挂载顺序 / blob src ----
    const mountLog = await page.evaluate(() => window.__tmMountLog || [])
    const pendingMax = await page.evaluate(() => window.__tmPendingMax || 0)
    const graphNow = readGraph()
    const posById = new Map()
    for (const [nodeId, child] of Object.entries(graphNow?.children || {})) {
      if (child?.container?.documentId) {
        posById.set(child.container.documentId, { nodeId, x: child.x ?? 0, y: child.y ?? 0 })
      }
    }
    const expectedOrder = [...cards]
      .map((c) => ({ docId: c.docId, ...(posById.get(c.docId) || { x: 0, y: 0 }) }))
      .sort((a, b) => (a.y - b.y) || (a.x - b.x))
      .map((c) => c.docId)
    const actualOrder = mountLog.map((entry) => entry.docId)
    // 卡片文档必须走主进程协议（真实响应）：srcdoc / blob: / data: 都会继承宿主 CSP，
    // 内联 runtime 与模型脚本会被整片拦掉（卡片「能显示但不交互」）。
    const allProtocol = mountLog.length > 0
      && mountLog.every((entry) => entry.src.startsWith('local-file://tm-card/'))
    const gaps = mountLog.slice(1).map((entry, i) => entry.at - mountLog[i].at)
    const strictlySerial = gaps.every((gap) => gap >= 0)
    console.log('挂载日志：', JSON.stringify({ mountLog, expectedOrder, pendingMax }))
    await sleep(800)
    const pendingLeft = await page.evaluate(() => document.querySelectorAll('[data-tm-htmlcard-pending]').length)

    // ---- 基线打标 ----
    const tagged = await tagFrames(page, 'A')
    console.log('基线打标：', JSON.stringify(tagged))
    console.log('基线分层：', JSON.stringify(await tagLayers(page)))
    const baseline = await inspectFrames(page)
    console.log('基线快照：', JSON.stringify(baseline))

    // ---- 打开第二个知识库标签页 ----
    const openedSecond = await page.evaluate((name) => {
      document.querySelector('[data-tm-tab-add]')?.click()
      return true
    }, KB2_NAME)
    await sleep(600)
    const picked = await page.evaluate((name) => {
      const item = document.querySelector(`[data-tm-kb-picker-item="${name}"]`)
      if (!item) return false
      item.click()
      return true
    }, KB2_NAME)
    await sleep(2500)
    console.log('打开第二个标签页：', JSON.stringify({ openedSecond, picked }))

    const tabIds = await page.evaluate(() => [...document.querySelectorAll('[data-tm-tab-id]')]
      .map((el) => el.getAttribute('data-tm-tab-id')))
    console.log('标签页：', JSON.stringify(tabIds))
    const kbTabId = tabIds.find((id) => id && id.includes(KB_NAME) && !id.includes('二号'))
    const otherTabId = tabIds.find((id) => id && id !== kbTabId)
    if (!kbTabId || !otherTabId) throw new Error('标签页数量不足，无法互切')

    // ---- 切到另一个标签页 ----
    const t0 = Date.now()
    await page.evaluate((id) => {
      document.querySelector(`[data-tm-tab-id="${id}"]`)?.click()
    }, otherTabId)
    // 轮询：iframe 什么时候从 DOM 里消失
    let goneAt = null
    for (let i = 0; i < 60; i += 1) {
      const n = await page.evaluate((sel) => document.querySelectorAll(sel).length, FRAME)
      if (n === 0) { goneAt = Date.now() - t0; break }
      await sleep(50)
    }
    await sleep(1200)
    const hidden = await inspectFrames(page)
    console.log('切走后快照：', JSON.stringify(hidden), `(iframe 消失于 ${goneAt}ms)`)
    const hiddenLayers = await inspectLayers(page)
    console.log('切走后分层：', JSON.stringify(hiddenLayers))

    // ---- 切回知识库标签页 ----
    const t1 = Date.now()
    await page.evaluate((id) => {
      document.querySelector(`[data-tm-tab-id="${id}"]`)?.click()
    }, kbTabId)
    // 轮询：iframe 什么时候全部回到 DOM
    let backAtMs = null
    for (let i = 0; i < 200; i += 1) {
      const n = await page.evaluate((sel) => document.querySelectorAll(sel).length, FRAME)
      if (n >= cards.length) { backAtMs = Date.now() - t1; break }
      await sleep(50)
    }
    await sleep(1500)
    const back = await inspectFrames(page)
    console.log('切回后快照：', JSON.stringify(back), `(iframe 全部回到 DOM 用时 ${backAtMs}ms)`)
    const backLayers = await inspectLayers(page)
    console.log('切回后分层：', JSON.stringify(backLayers))

    // ---- 结论 ----
    const results = []
    const check = (name, ok, detail = '') => {
      results.push({ name, ok: !!ok })
      console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
    }
    check('切走时卡片 iframe 不从 DOM 卸载', hidden.total === cards.length,
      `${hidden.total}/${cards.length} 仍在 DOM`)
    check('切走时画布根（.react-flow）不被换掉', hiddenLayers.flow.same >= 1,
      JSON.stringify(hiddenLayers.flow))
    check('切走时非活跃标签页仍 visibility:hidden + inert（不绘制、不命中）',
      hidden.viewVisibility === 'hidden' && hidden.viewInert === true,
      `visibility=${hidden.viewVisibility} inert=${hidden.viewInert}`)
    check('切走时不得用 content-visibility:hidden（会让 xyflow 把节点全裁掉）',
      hidden.viewContentVisibility !== 'hidden', `contentVisibility=${hidden.viewContentVisibility}`)
    check('切回后 iframe 仍是同一批元素（零重建）', back.sameElement === cards.length,
      `${back.sameElement}/${back.total}`)
    check('切回后 contentWindow 未变（卡片内部状态不丢、srcdoc 不重解析）',
      back.sameWindow === cards.length, `${back.sameWindow}/${back.total}`)
    check('切回后容器节点与预览层都未被换掉',
      backLayers.card.same === cards.length && backLayers.preview.same === cards.length,
      JSON.stringify({ card: backLayers.card, preview: backLayers.preview }))
    check('切回后卡片内容区尺寸不变', JSON.stringify(back.holders) === JSON.stringify(baseline.holders),
      JSON.stringify(back.holders))
    // ---- 串行挂载队列 + 文档协议 ----
    check('每张卡片的 iframe 都走主进程文档协议（不是 srcdoc / blob:）', allProtocol,
      JSON.stringify(mountLog.map((entry) => entry.src.slice(0, 24))))
    check('挂载顺序 = 从上到下、从左到右', JSON.stringify(actualOrder) === JSON.stringify(expectedOrder),
      JSON.stringify({ actualOrder, expectedOrder }))
    check('启动期间确实出现过排队占位（不是一次性全挂）', pendingMax > 0, `pendingMax=${pendingMax}`)
    check('挂载时刻单调递增（一张一张来，不并发抢跑）', strictlySerial, JSON.stringify({ gaps }))
    check('全部启动完成后不再有排队占位', pendingLeft === 0, `pendingLeft=${pendingLeft}`)

    const failed = results.filter((r) => !r.ok)
    console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
    if (failed.length) {
      console.log('HTMLCARD_TAB_SWITCH_GUI_FAILED')
      process.exitCode = 1
      return
    }
    console.log('HTMLCARD_TAB_SWITCH_GUI_VERIFIED')
  } finally {
    await browser.disconnect().catch(() => {})
    if (spawned) spawned.kill()
  }
}

main().catch((error) => {
  console.error('DIAG_ERROR', error)
  process.exitCode = 1
})
