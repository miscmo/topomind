/**
 * 画布大房间性能采样工具（P0 基线固化，不纳入 verify 门禁）。
 *
 * 用法：
 *   node scripts/profile-canvas-large-room.mjs
 *   node scripts/profile-canvas-large-room.mjs --scenario=pan30
 *   node scripts/profile-canvas-large-room.mjs --ablate=grid,edges
 *
 * 默认生成临时工作区：40×40 网格（1600 节点 / 3120 边），生产构建 Electron，
 * 分别录平移 100%、平移 30%、缩放 100%→30% 的 Chrome trace，并把主线程活跃时间
 * 按 JS / Recalc / Layout / Paint / Composite / Other 分桶输出。
 *
 * 说明：Composite 桶包含 PrePaint / Layerize / UpdateLayerTree / Commit / DrawFrame。
 * 占比分母是主线程活跃时间（主线程 busy 时间），不是 trace 总墙钟时长。
 */
import puppeteer from 'puppeteer'
import fs from './lib/db-gui-fs.mjs'
import path from 'node:path'
import os from 'node:os'
import { spawn, execSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { importLegacyWorkspace } from './legacy/migrate-legacy.js'
import { closeAllDatabases } from '../electron/db/connection.js'

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.TOPOMIND_PROFILE_CDP_PORT || 9281)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-profile-large-room')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const TRACE_DIR = path.join(ROOT, 'traces')
const KB_NAME = '性能分析大房间'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const GRAPH_FILE = path.join(KB_DIR, '_graph.json')
const CONFIG_FILE = path.join(WORKDIR, '_config.json')

const COLS = 40
const ROWS = 40
const STEP_X = 150
const STEP_Y = 110

const argv = process.argv.slice(2)
const argValue = (name, fallback = '') => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : fallback
}
const SCENARIOS = (argValue('scenario', 'all'))
const ABLATE = new Set(argValue('ablate', '').split(',').map((s) => s.trim()).filter(Boolean))
const KEEP_TRACE = argv.includes('--keep-trace')
const HYBRID_BATCH = Math.max(1, Number(argValue('batch', '8')) || 8)
const PAN_INPUT = argValue('input', 'scroll')
const POOL_RATIOS = argValue('pool-ratios', '0.06,0.2,0.5')
  .split(',')
  .map((value) => Number(value))
  .filter((value) => Number.isFinite(value) && value >= 0)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function setupWorkDir() {
  if (!ROOT.includes('tm-profile-large-room')) throw new Error('refuse to clean: ' + ROOT)
  fs.mkdirSync(TRACE_DIR, { recursive: true })
  if (!fs.existsSync(path.join(WORKDIR, '_config.json'))) {
    for (const d of [path.join(WORKDIR, 'kbs'), path.join(WORKDIR, 'logs')]) fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(CONFIG_FILE, JSON.stringify({ version: 1 }), 'utf8')
  }
  if (!fs.existsSync(GRAPH_FILE)) {
    fs.mkdirSync(KB_DIR, { recursive: true })
    const children = {}
    for (let r = 0; r < ROWS; r += 1) {
      for (let c = 0; c < COLS; c += 1) {
        children[`n-${r}-${c}`] = { name: `节点 ${r + 1}-${c + 1}`, kind: 'knowledge', x: 60 + c * STEP_X, y: 48 + r * STEP_Y }
      }
    }
    const edges = []
    for (let r = 0; r < ROWS; r += 1) {
      for (let c = 0; c < COLS; c += 1) {
        if (c + 1 < COLS) edges.push({ id: `eh-${r}-${c}`, source: `n-${r}-${c}`, target: `n-${r}-${c + 1}`, relation: 'related', weight: 'minor' })
        if (r + 1 < ROWS) edges.push({ id: `ev-${r}-${c}`, source: `n-${r}-${c}`, target: `n-${r + 1}-${c}`, relation: 'related', weight: 'minor' })
      }
    }
    fs.writeFileSync(GRAPH_FILE, JSON.stringify({ children, edges, zoom: 1, pan: { x: 0, y: 0 } }), 'utf8')
    importLegacyWorkspace(WORKDIR)
    closeAllDatabases()
  }
}

async function cdpReachable() {
  try {
    const r = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1200) })
    return r.ok
  } catch { return false }
}

/** 复用残留实例会让 A/B 互相污染（上一轮 145s 单帧卡顿的直接原因）：一律新起进程。 */
async function killPortOwner() {
  try {
    const out = execSync(`netstat -ano | findstr :${PORT}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    const pids = new Set()
    for (const line of out.split('\n')) {
      if (!line.includes('LISTENING')) continue
      const parts = line.trim().split(/\s+/)
      const pid = parts[parts.length - 1]
      if (pid && /^\d+$/.test(pid)) pids.add(pid)
    }
    for (const pid of pids) {
      try { execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' }) } catch { /* 已退出 */ }
    }
    if (pids.size > 0) await sleep(800)
  } catch { /* 端口空闲 */ }
}

let spawnedProcess = null
const killSpawned = () => {
  if (!spawnedProcess) return
  try { spawnedProcess.kill() } catch { /* 已退出 */ }
  spawnedProcess = null
}
process.on('exit', killSpawned)
process.on('SIGINT', () => { killSpawned(); process.exit(130) })
process.on('SIGTERM', () => { killSpawned(); process.exit(143) })

async function connectOrLaunch() {
  await killPortOwner()
  const electronRoot = path.join(PROJECT, 'node_modules', 'electron')
  const exe = path.join(electronRoot, 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const spawned = spawn(exe, ['.', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows'], {
    cwd: PROJECT, env, stdio: 'ignore', detached: false,
  })
  spawnedProcess = spawned
  for (let i = 0; i < 60; i += 1) {
    if (await cdpReachable()) return { spawned }
    await sleep(500)
  }
  spawned.kill()
  throw new Error('Electron CDP not ready')
}

async function findRendererPage(browser, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let pages = []
    try { pages = await browser.pages() } catch { /* starting */ }
    for (const candidate of pages) {
      try { if (candidate.url().includes('index.html')) return candidate } catch { /* closed */ }
    }
    await sleep(300)
  }
  throw new Error('renderer page not found')
}

async function waitFor(page, fn, timeout = 15000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await page.evaluate(fn)) return true
    await sleep(200)
  }
  return false
}

async function enterWorkspace(page) {
  await page.setViewport({ width: 1400, height: 900 })
  await page.evaluate((dir) => {
    localStorage.setItem('topomind_last_workspace', dir)
    localStorage.setItem('topomind_recent_workspaces', JSON.stringify([{ path: dir, lastOpened: Date.now() }]))
  }, WORKDIR)
  await page.reload({ waitUntil: 'networkidle2' })
  await sleep(2200)
  const clickKb = () => page.evaluate((name) => {
    const els = [...document.querySelectorAll('*')].filter((e) =>
      e.children.length === 0 && (e.textContent || '').includes(name))
    if (els.length) els[0].parentElement?.click()
  }, KB_NAME)
  await clickKb()
  for (let attempt = 0; attempt < 6; attempt += 1) {
    if (await waitFor(page, () => !!document.querySelector('.react-flow__pane')
      && document.querySelectorAll('.react-flow__node').length >= 10, 6000)) return true
    await clickKb()
    await sleep(1000)
  }
  return false
}

async function applyAblation(page) {
  if (ABLATE.size === 0) return
  const rules = []
  if (ABLATE.has('grid')) rules.push('.react-flow__background{display:none!important}')
  if (ABLATE.has('edges')) rules.push('.react-flow__edges{display:none!important}')
  if (ABLATE.has('node-stroke')) rules.push('[data-tm-node-stroke]{display:none!important}')
  if (ABLATE.has('node-stroke-paint')) rules.push('[data-tm-node-stroke]{box-shadow:none!important;clip-path:none!important}')
  if (ABLATE.has('ruler')) {
    rules.push('[data-tm-canvas-ruler-column],[data-tm-canvas-ruler-row],[data-tm-canvas-ruler-corner]{display:none!important}')
  }
  if (ABLATE.has('scrollbar')) rules.push('[data-tm-canvas-scrollbar]{display:none!important}')
  if (ABLATE.has('nodes')) rules.push('.react-flow__nodes{display:none!important}')
  if (ABLATE.has('grid-vis')) rules.push('.react-flow__background{visibility:hidden!important}')
  if (ABLATE.has('edges-vis')) rules.push('.tm-canvas-edges-svg{visibility:hidden!important}')
  if (ABLATE.has('nodes-vis')) rules.push('.react-flow__nodes{visibility:hidden!important}')
  if (ABLATE.has('overlays-vis')) rules.push('[data-tm-canvas-ruler-column],[data-tm-canvas-ruler-row],[data-tm-canvas-ruler-corner],[data-tm-canvas-scrollbar]{visibility:hidden!important}')
  if (ABLATE.has('overlays')) rules.push('[data-tm-canvas-ruler-column],[data-tm-canvas-ruler-row],[data-tm-canvas-ruler-corner],[data-tm-canvas-scrollbar]{display:none!important}')
  if (ABLATE.has('sticky')) rules.push('.tm-canvas-scroll-sticky{position:fixed!important;top:0!important;left:0!important}')
  if (ABLATE.has('layeriso')) rules.push('.tm-canvas-edges-svg{will-change:transform!important}', '.react-flow__nodes{will-change:transform!important}')
  if (ABLATE.has('edgeiso')) rules.push('.tm-canvas-edges-svg{will-change:transform!important}')
  if (ABLATE.has('nodeiso')) rules.push('.react-flow__nodes{will-change:transform!important}')
  if (ABLATE.has('contain-viewport')) rules.push('.react-flow__viewport{contain:layout style!important}')
  if (ABLATE.has('contain-sticky')) rules.push('.tm-canvas-scroll-sticky{contain:layout style!important}')
  if (ABLATE.has('sticky-layer')) rules.push('.tm-canvas-scroll-sticky{will-change:transform!important}')
  if (ABLATE.has('ruler-layer')) rules.push('.tm-canvas-ruler-column,.tm-canvas-ruler-row,.tm-canvas-ruler-corner{will-change:transform!important}')
  if (ABLATE.has('sticky-ruler-layer')) rules.push('.tm-canvas-scroll-sticky{will-change:transform!important}', '.tm-canvas-ruler-column,.tm-canvas-ruler-row,.tm-canvas-ruler-corner{will-change:transform!important}')
  if (ABLATE.has('ruler-freeze')) rules.push('.tm-canvas-ruler-track{transform:none!important}')
  if (ABLATE.has('viewport-freeze')) rules.push('.react-flow__viewport{transform:none!important}')
  if (ABLATE.has('scrollbar-freeze')) rules.push('.tm-canvas-scrollbar-thumb{transform:none!important}')
  if (ABLATE.has('scrollbar-willchange')) rules.push('.tm-canvas-scrollbar-thumb{will-change:transform!important}')
  if (ABLATE.has('detach-overlays') || ABLATE.has('detach-ruler')) {
    await page.evaluate(({ detachRuler, detachOverlays }) => {
      const selectors = detachOverlays
        ? ['[data-tm-canvas-ruler-column]', '[data-tm-canvas-ruler-row]', '[data-tm-canvas-ruler-corner]', '[data-tm-canvas-scrollbar]']
        : detachRuler
          ? ['[data-tm-canvas-ruler-column]', '[data-tm-canvas-ruler-row]', '[data-tm-canvas-ruler-corner]']
          : []
      for (const selector of selectors) {
        for (const el of document.querySelectorAll(selector)) el.remove()
      }
    }, { detachRuler: ABLATE.has('detach-ruler'), detachOverlays: ABLATE.has('detach-overlays') })
  }
  if (rules.length) await page.addStyleTag({ content: rules.join('\n') })
  if (ABLATE.has('scrollattrs') || ABLATE.has('gridattr')) {
    await page.evaluate(({ skipScrollAttrs, skipGridAttrs }) => {
      const orig = Element.prototype.setAttribute
      Element.prototype.setAttribute = function (name, value) {
        if (skipScrollAttrs && (
          name === 'data-tm-canvas-scroll-left' || name === 'data-tm-canvas-scroll-top'
          || name === 'data-tm-canvas-ruler-offset' || name === 'data-tm-canvas-scrollbar-offset'
        )) return
        if (skipGridAttrs && (name === 'x' || name === 'y') && this.tagName.toLowerCase() === 'pattern') return
        return orig.call(this, name, value)
      }
    }, { skipScrollAttrs: ABLATE.has('scrollattrs'), skipGridAttrs: ABLATE.has('gridattr') })
  }
}

async function getCanvasStats(page) {
  return page.evaluate(() => {
    const host = document.querySelector('.tm-canvas-scroll-host')
    const control = document.querySelector('[data-tm-canvas-zoom-control]')
    return {
      nodes: document.querySelectorAll('.react-flow__node').length,
      edges: document.querySelectorAll('.react-flow__edge').length,
      zoom: control?.getAttribute('data-tm-canvas-zoom-control-percent') ?? null,
      scrollLeft: host?.scrollLeft ?? -1,
      scrollTop: host?.scrollTop ?? -1,
      scrollWidth: host?.scrollWidth ?? -1,
      scrollHeight: host?.scrollHeight ?? -1,
      clientWidth: host?.clientWidth ?? -1,
      clientHeight: host?.clientHeight ?? -1,
    }
  })
}

async function actPan(page, frames, dx, dy, inputMode = 'scroll') {
  return page.evaluate(({ frames, dx, dy, inputMode }) => new Promise((resolve) => {
    const host = document.querySelector('.tm-canvas-scroll-host')
    if (!host) { resolve({ error: 'no host' }); return }
    host.scrollLeft = 0
    host.scrollTop = 0
    const root = document.querySelector('.tm-canvas-scroll-host') || document.body
    const mutationCounts = new Map()
    const noteMutation = (key) => mutationCounts.set(key, (mutationCounts.get(key) || 0) + 1)
    const describe = (el) => {
      if (!el || el.nodeType !== 1) return String(el?.nodeName || '?')
      return `${el.tagName.toLowerCase()}.${String(el.getAttribute('class') || '').split(/\s+/).slice(0, 2).join('.')}`
    }
    const mutationObserver = new MutationObserver((records) => {
      for (const r of records) {
        if (r.type === 'attributes') {
          noteMutation(`attr ${describe(r.target)} @${r.attributeName}`)
        } else if (r.type === 'characterData') {
          noteMutation(`text ${describe(r.target.parentElement)}`)
        } else if (r.type === 'childList') {
          const tag = r.addedNodes.length ? describe(r.addedNodes[0]) : r.removedNodes.length ? describe(r.removedNodes[0]) : '?'
          noteMutation(`child ${describe(r.target)} +${r.addedNodes.length} -${r.removedNodes.length} ${tag}`)
        }
      }
    })
    mutationObserver.observe(root, { subtree: true, childList: true, attributes: true, characterData: true })
    let scrollEvents = 0
    const onScrollCount = () => { scrollEvents += 1 }
    host.addEventListener('scroll', onScrollCount, { passive: true })
    let edgeMutations = 0
    let nodeMutations = 0
    let pendingEdge = 0
    let pendingNode = 0
    const edgeSvg = document.querySelector('.tm-canvas-edges-svg')
    const nodeHost = document.querySelector('.react-flow__nodes')
    const observers = []
    if (edgeSvg) {
      const mo = new MutationObserver((records) => {
        for (const r of records) {
          const n = r.addedNodes.length + r.removedNodes.length
          edgeMutations += n
          pendingEdge += n
        }
      })
      mo.observe(edgeSvg, { childList: true })
      observers.push(mo)
    }
    if (nodeHost) {
      const mo = new MutationObserver((records) => {
        for (const r of records) {
          const n = r.addedNodes.length + r.removedNodes.length
          nodeMutations += n
          pendingNode += n
        }
      })
      mo.observe(nodeHost, { childList: true })
      observers.push(mo)
    }
    let i = 0
    const intervals = []
    const perFrame = []
    let last = performance.now()
    const tick = () => {
      const now = performance.now()
      intervals.push(now - last)
      last = now
      perFrame.push({ node: pendingNode, edge: pendingEdge })
      pendingNode = 0
      pendingEdge = 0
      if (i >= frames) {
        for (const mo of observers) mo.disconnect()
        mutationObserver.disconnect()
        host.removeEventListener('scroll', onScrollCount)
        const topMutations = [...mutationCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 18)
        const nodeBurstFrames = perFrame.filter((f) => f.node > 0).length
        const edgeBurstFrames = perFrame.filter((f) => f.edge > 0).length
        const maxNodeBurst = perFrame.reduce((m, f) => Math.max(m, f.node), 0)
        const maxEdgeBurst = perFrame.reduce((m, f) => Math.max(m, f.edge), 0)
        resolve({
          frames: i, intervals, edgeMutations, nodeMutations, scrollEvents, topMutations,
          nodeBurstFrames, edgeBurstFrames, maxNodeBurst, maxEdgeBurst,
          endScrollLeft: host.scrollLeft, endScrollTop: host.scrollTop,
        })
        return
      }
      if (inputMode === 'wheel') {
        const target = document.querySelector('.react-flow__pane') || host
        target.dispatchEvent(new WheelEvent('wheel', {
          bubbles: true, cancelable: true, deltaX: dx, deltaY: dy, deltaMode: 0,
        }))
      } else {
        host.scrollLeft += dx
        host.scrollTop += dy
      }
      i += 1
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  }), { frames, dx, dy, inputMode })
}

async function actFrozen(page, frames, dx, dy, updateOverlays) {
  return page.evaluate(({ frames, dx, dy, updateOverlays }) => new Promise((resolve) => {
    const vp = document.querySelector('.react-flow__viewport')
    const host = document.querySelector('.tm-canvas-scroll-host')
    if (!vp || !host) { resolve({ error: 'no viewport' }); return }
    const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)\s*scale\(([-\d.]+)\)/.exec(vp.style.transform || '')
    let tx = m ? Number(m[1]) : 0
    let ty = m ? Number(m[2]) : 0
    const zoom = m ? Number(m[3]) : 1
    const startScrollLeft = host.scrollLeft
    const startScrollTop = host.scrollTop
    const tracks = [...document.querySelectorAll('.tm-canvas-ruler-track')]
    const thumbs = [...document.querySelectorAll('[data-tm-canvas-scrollbar-thumb]')]
    const vThumb = thumbs.find((el) => el.getAttribute('data-tm-canvas-scrollbar-thumb') === 'vertical')
    const hThumb = thumbs.find((el) => el.getAttribute('data-tm-canvas-scrollbar-thumb') === 'horizontal')
    const vBase = vThumb ? Number.parseInt(vThumb.getAttribute('data-tm-canvas-scrollbar-offset') || '0', 10) : 0
    const hBase = hThumb ? Number.parseInt(hThumb.getAttribute('data-tm-canvas-scrollbar-offset') || '0', 10) : 0
    const vVertical = vThumb?.style.transform || ''
    const vHorizontal = hThumb?.style.transform || ''
    const vm = /translate3d\([^,]+,\s*([-\d.]+)px/.exec(vVertical)
    const hm = /translate3d\(([-\d.]+)px/.exec(vHorizontal)
    const vOff = vm ? Number(vm[1]) : 0
    const hOff = hm ? Number(hm[1]) : 0
    let i = 0
    const intervals = []
    let last = performance.now()
    const tick = () => {
      const now = performance.now()
      intervals.push(now - last)
      last = now
      if (i >= frames) { resolve({ frames: i, intervals }); return }
      const ddx = i * dx
      const ddy = i * dy
      vp.style.transform = `translate(${tx - ddx}px, ${ty - ddy}px) scale(${zoom})`
      if (updateOverlays) {
        if (tracks[0]) tracks[0].style.transform = `translate3d(${-(startScrollLeft + ddx)}px, 0, 0)`
        if (tracks[1]) tracks[1].style.transform = `translate3d(0, ${-(startScrollTop + ddy)}px, 0)`
        if (vThumb && vThumb.style.transform) vThumb.style.transform = `translate3d(0, ${vOff + ddy}px, 0)`
        if (hThumb && hThumb.style.transform) hThumb.style.transform = `translate3d(${hOff + ddx}px, 0, 0)`
      }
      i += 1
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  }), { frames, dx, dy, updateOverlays })
}

async function actHybrid(page, frames, dx, dy, batchEvery, updateOverlays) {
  return page.evaluate(({ frames, dx, dy, batchEvery, updateOverlays }) => new Promise((resolve) => {
    const vp = document.querySelector('.react-flow__viewport')
    const host = document.querySelector('.tm-canvas-scroll-host')
    if (!vp || !host) { resolve({ error: 'no viewport' }); return }
    const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)\s*scale\(([-\d.]+)\)/.exec(vp.style.transform || '')
    const baseTx = m ? Number(m[1]) : 0
    const baseTy = m ? Number(m[2]) : 0
    const zoom = m ? Number(m[3]) : 1
    const startScrollLeft = host.scrollLeft
    const startScrollTop = host.scrollTop
    const tracks = [...document.querySelectorAll('.tm-canvas-ruler-track')]
    const thumbs = [...document.querySelectorAll('[data-tm-canvas-scrollbar-thumb]')]
    const vThumb = thumbs.find((el) => el.getAttribute('data-tm-canvas-scrollbar-thumb') === 'vertical')
    const hThumb = thumbs.find((el) => el.getAttribute('data-tm-canvas-scrollbar-thumb') === 'horizontal')
    const vm = /translate3d\([^,]+,\s*([-\d.]+)px/.exec(vThumb?.style.transform || '')
    const hm = /translate3d\(([-\d.]+)px/.exec(hThumb?.style.transform || '')
    const vOff = vm ? Number(vm[1]) : 0
    const hOff = hm ? Number(hm[1]) : 0
    let i = 0
    const intervals = []
    let last = performance.now()
    const tick = () => {
      const now = performance.now()
      intervals.push(now - last)
      last = now
      if (i >= frames) { resolve({ frames: i, intervals }); return }
      const ddx = i * dx
      const ddy = i * dy
      // Coarse store sync: native scroll jumps every batchEvery frames; between batches
      // only the compositor transform changes (models direct transform + deferred store).
      if (i > 0 && i % batchEvery === 0) {
        host.scrollLeft = startScrollLeft + ddx
        host.scrollTop = startScrollTop + ddy
      }
      vp.style.transform = `translate(${baseTx - ddx}px, ${baseTy - ddy}px) scale(${zoom})`
      if (updateOverlays) {
        if (tracks[0]) tracks[0].style.transform = `translate3d(${-(startScrollLeft + ddx)}px, 0, 0)`
        if (tracks[1]) tracks[1].style.transform = `translate3d(0, ${-(startScrollTop + ddy)}px, 0)`
        if (vThumb && vThumb.style.transform) vThumb.style.transform = `translate3d(0, ${vOff + ddy}px, 0)`
        if (hThumb && hThumb.style.transform) hThumb.style.transform = `translate3d(${hOff + ddx}px, 0, 0)`
      }
      i += 1
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  }), { frames, dx, dy, batchEvery, updateOverlays })
}

/**
 * DOM 池化可行性实验：冻结 DOM 后按 poolRatio 把「窗口外已挂载节点」用
 * visibility:hidden 藏起来，再测纯 compositor 平移的 Layerize。
 *  - 若隐藏节点不产生 paint chunk：Layerize 应接近 frozen 基线，与 poolRatio 无关；
 *  - 若仍线性上升：说明隐藏节点照样参与分层，池化路线的前提不成立。
 * poolMode: 'hidden' 用 visibility:hidden；'display' 用 display:none（对照）。
 */
async function actPooled(page, frames, dx, dy, poolRatio, poolMode) {
  return page.evaluate(({ frames, dx, dy, poolRatio, poolMode }) => new Promise((resolve) => {
    const vp = document.querySelector('.react-flow__viewport')
    const host = document.querySelector('.tm-canvas-scroll-host')
    if (!vp || !host) { resolve({ error: 'no viewport' }); return }
    const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)\s*scale\(([-\d.]+)\)/.exec(vp.style.transform || '')
    const tx = m ? Number(m[1]) : 0
    const ty = m ? Number(m[2]) : 0
    const zoom = m ? Number(m[3]) : 1
    const startScrollLeft = host.scrollLeft
    const startScrollTop = host.scrollTop

    // 视口世界矩形（用来判定哪些已挂载节点在窗口外）
    const content = document.querySelector('[data-tm-canvas-ruler-content]')
    const viewWidth = content ? content.clientWidth : host.clientWidth
    const viewHeight = content ? content.clientHeight : host.clientHeight
    const worldLeft = -tx / zoom
    const worldTop = -ty / zoom
    const worldW = viewWidth / zoom
    const worldH = viewHeight / zoom
    const padX = worldW * poolRatio
    const padY = worldH * poolRatio
    const rect = {
      left: worldLeft - padX, top: worldTop - padY,
      right: worldLeft + worldW + padX, bottom: worldTop + worldH + padY,
    }
    const nodes = [...document.querySelectorAll('.react-flow__node')]
    let hidden = 0
    let kept = 0
    // nodes-only：只池化节点（窗口外 visibility:hidden），边层保持完整可见，
    // 用来把「隐藏边」与「隐藏窗口外节点」两个变量分开归因。
    const useVisibility = poolMode === 'hidden' || poolMode === 'nodes-only'
    for (const node of nodes) {
      const transform = node.style.transform || ''
      const tm = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(transform)
      if (!tm) { kept += 1; continue }
      const x = Number(tm[1])
      const y = Number(tm[2])
      const w = node.offsetWidth || Number.parseFloat(node.style.width || '0') || 0
      const h = node.offsetHeight || Number.parseFloat(node.style.height || '0') || 0
      const inside = x + w > rect.left && x < rect.right && y + h > rect.top && y < rect.bottom
      if (inside) {
        kept += 1
        if (useVisibility) node.style.visibility = 'visible'
        else node.style.display = ''
      } else {
        hidden += 1
        if (useVisibility) node.style.visibility = 'hidden'
        else node.style.display = 'none'
      }
    }
    const edgeSvg = document.querySelector('.tm-canvas-edges-svg')
    if (edgeSvg && poolMode !== 'nodes-only') {
      if (poolMode === 'hidden') edgeSvg.style.visibility = 'hidden'
      else edgeSvg.style.display = 'none'
    }

    let i = 0
    const intervals = []
    let last = performance.now()
    const tick = () => {
      const now = performance.now()
      intervals.push(now - last)
      last = now
      if (i >= frames) {
        resolve({ frames: i, intervals, mountedNodes: nodes.length, hiddenNodes: hidden, keptNodes: kept, poolRatio, poolMode })
        return
      }
      const ddx = i * dx
      const ddy = i * dy
      vp.style.transform = `translate(${tx - ddx}px, ${ty - ddy}px) scale(${zoom})`
      i += 1
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  }), { frames, dx, dy, poolRatio, poolMode })
}

async function actZoom(page, frames) {
  return page.evaluate((frames) => new Promise((resolve) => {
    const host = document.querySelector('.tm-canvas-scroll-host')
    const pane = document.querySelector('.react-flow__pane') || host
    if (!host || !pane) { resolve({ error: 'no pane' }); return }
    host.scrollLeft = 0
    host.scrollTop = 0
    let i = 0
    const intervals = []
    let last = performance.now()
    const tick = () => {
      const now = performance.now()
      intervals.push(now - last)
      last = now
      if (i >= frames) { resolve({ frames: i, intervals }); return }
      const rect = host.getBoundingClientRect()
      const x = rect.left + rect.width * 0.62
      const y = rect.top + rect.height * 0.72
      const target = document.elementFromPoint(x, y) || pane
      target.dispatchEvent(new WheelEvent('wheel', {
        bubbles: true, cancelable: true, clientX: x, clientY: y,
        deltaY: 24, deltaMode: 0, ctrlKey: true,
      }))
      i += 1
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  }), frames)
}

const TRACE_CATEGORIES = [
  '-*', 'devtools.timeline', 'v8.execute', 'disabled-by-default-devtools.timeline',
  'disabled-by-default-devtools.timeline.frame', 'toplevel', 'blink.user_timing',
  'cc', 'renderer.scheduler', 'v8',
]

function analyzeTrace(tracePath) {
  const trace = JSON.parse(fs.readFileSync(tracePath, 'utf8'))
  const events = trace.traceEvents || trace
  const threadNames = new Map()
  for (const ev of events) {
    if (ev.ph === 'M' && ev.name === 'thread_name' && ev.args?.name) threadNames.set(`${ev.pid}:${ev.tid}`, ev.args.name)
  }
  const score = (pid, tid) => {
    let s = 0
    for (const ev of events) {
      if (ev.pid !== pid || ev.tid !== tid || ev.ph !== 'X') continue
      if (['FunctionCall', 'EvaluateScript', 'UpdateLayoutTree', 'Layout', 'Paint', 'CompositeLayers'].includes(ev.name)) s += 1
    }
    return s
  }
  const candidateThreads = [...threadNames.entries()]
    .filter(([, name]) => /CrRendererMain|Renderer/.test(name))
    .map(([key, name]) => {
      const [pid, tid] = key.split(':').map(Number)
      return { pid, tid, name, score: score(pid, tid) }
    })
    .sort((a, b) => b.score - a.score)
  if (!candidateThreads.length) throw new Error('no renderer main thread in trace')
  const main = candidateThreads[0]
  const raw = events.filter((ev) => ev.pid === main.pid && ev.tid === main.tid && ev.ph === 'X' && (ev.dur || 0) > 0)
  const bucketOf = (ev) => {
    const n = ev.name || ''
    const cat = ev.cat || ''
    if (n === 'UpdateLayoutTree' || n === 'RecalculateStyles') return 'RecalcStyle'
    if (n === 'Layout') return 'Layout'
    if (n === 'Paint' || n === 'PaintImage' || n === 'PaintChunksToCanvasFrame') return 'Paint'
    if (['PrePaint', 'Layerize', 'UpdateLayerTree', 'CompositeLayers', 'Commit', 'DrawFrame', 'BeginMainFrame'].includes(n)) return 'Composite'
    if (cat.includes('v8') || /^(FunctionCall|EvaluateScript|CompileScript|RunMicrotasks|TimerFire|FireAnimationFrame|EventDispatch|GCEvent|MinorGC|MajorGC|V8\.|v8\.)/.test(n)) return 'JS'
    return 'Other'
  }
  const better = (a, b) => (a.ts !== b.ts ? a.ts > b.ts : a.dur < b.dur)
  const points = []
  let minTs = Infinity
  let maxTs = -Infinity
  for (const ev of raw) {
    ev.end = ev.ts + ev.dur
    if (ev.ts < minTs) minTs = ev.ts
    if (ev.end > maxTs) maxTs = ev.end
    points.push({ t: ev.ts, start: true, ev })
    points.push({ t: ev.end, start: false, ev })
  }
  points.sort((a, b) => a.t - b.t)
  const heap = []
  const heapPush = (ev) => {
    heap.push(ev)
    let i = heap.length - 1
    while (i > 0) {
      const parent = (i - 1) >> 1
      if (!better(heap[i], heap[parent])) break
      ;[heap[i], heap[parent]] = [heap[parent], heap[i]]
      i = parent
    }
  }
  const heapPop = () => {
    const top = heap[0]
    const last = heap.pop()
    if (heap.length > 0) {
      heap[0] = last
      let i = 0
      for (;;) {
        const left = i * 2 + 1
        const right = left + 1
        let best = i
        if (left < heap.length && better(heap[left], heap[best])) best = left
        if (right < heap.length && better(heap[right], heap[best])) best = right
        if (best === i) break
        ;[heap[i], heap[best]] = [heap[best], heap[i]]
        i = best
      }
    }
    return top
  }
  const heapPeek = (t) => {
    while (heap.length > 0 && heap[0].end <= t) heapPop()
    return heap.length > 0 ? heap[0] : null
  }
  const selfByBucket = { JS: 0, RecalcStyle: 0, Layout: 0, Paint: 0, Composite: 0, Other: 0 }
  const selfByName = new Map()
  let totalSelf = 0
  let pointIndex = 0
  let prev = points.length ? points[0].t : 0
  while (pointIndex < points.length) {
    const t = points[pointIndex].t
    if (t > prev) {
      const top = heapPeek(prev)
      if (top) {
        const dt = t - prev
        selfByBucket[bucketOf(top)] += dt
        totalSelf += dt
        const name = top.name || ''
        selfByName.set(name, (selfByName.get(name) || 0) + dt)
      }
    }
    while (pointIndex < points.length && points[pointIndex].t === t) {
      if (points[pointIndex].start) heapPush(points[pointIndex].ev)
      pointIndex += 1
    }
    prev = t
  }
  const durationUs = maxTs - minTs
  const pct = (v) => (totalSelf > 0 ? +((v / totalSelf) * 100).toFixed(1) : 0)
  const top = [...selfByName.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)
    .map(([name, us]) => ({ name, ms: +(us / 1000).toFixed(1), pct: pct(us) }))
  return {
    thread: main.name,
    durationMs: +(durationUs / 1000).toFixed(1),
    activeMs: +(totalSelf / 1000).toFixed(1),
    busyPct: +(totalSelf / durationUs * 100).toFixed(1),
    bucketsMs: Object.fromEntries(Object.entries(selfByBucket).map(([k, v]) => [k, +(v / 1000).toFixed(1)])),
    bucketsPct: Object.fromEntries(Object.entries(selfByBucket).map(([k, v]) => [k, pct(v)])),
    topEvents: top,
  }
}

async function capture(page, name, action) {
  const tracePath = path.join(TRACE_DIR, `${name}.json`)
  await page.tracing.start({ path: tracePath, categories: TRACE_CATEGORIES })
  const actionResult = await action()
  await sleep(120)
  await page.tracing.stop()
  const stats = await getCanvasStats(page)
  const analysis = analyzeTrace(tracePath)
  const intervals = actionResult.intervals || []
  const sorted = intervals.slice().sort((a, b) => a - b)
  const avg = intervals.length ? intervals.reduce((a, b) => a + b, 0) / intervals.length : 0
  const frameStats = {
    frames: actionResult.frames ?? intervals.length,
    avgFrameMs: +avg.toFixed(1),
    p95FrameMs: sorted.length ? +sorted[Math.floor(sorted.length * 0.95)].toFixed(1) : 0,
    maxFrameMs: sorted.length ? +sorted[sorted.length - 1].toFixed(1) : 0,
    estimatedFps: avg > 0 ? +(1000 / avg).toFixed(1) : 0,
    edgeMutations: actionResult.edgeMutations ?? 0,
    nodeMutations: actionResult.nodeMutations ?? 0,
    nodeBurstFrames: actionResult.nodeBurstFrames ?? 0,
    edgeBurstFrames: actionResult.edgeBurstFrames ?? 0,
    maxNodeBurst: actionResult.maxNodeBurst ?? 0,
    maxEdgeBurst: actionResult.maxEdgeBurst ?? 0,
    scrollEvents: actionResult.scrollEvents ?? 0,
    topMutations: actionResult.topMutations ?? [],
    pool: actionResult.poolRatio !== undefined
      ? { ratio: actionResult.poolRatio, mode: actionResult.poolMode, mountedNodes: actionResult.mountedNodes, hiddenNodes: actionResult.hiddenNodes, keptNodes: actionResult.keptNodes }
      : null,
  }
  if (!KEEP_TRACE) fs.rmSync(tracePath, { force: true })
  return { name, frameStats, stats, analysis }
}

async function resetTo100(page) {
  await page.evaluate(() => {
    const bridgeHost = document.querySelector('[data-shortcut-scope="canvas"]')
    if (bridgeHost && typeof bridgeHost.__tmResetViewport === 'function') bridgeHost.__tmResetViewport()
    const host = document.querySelector('.tm-canvas-scroll-host')
    if (host) { host.scrollLeft = 0; host.scrollTop = 0 }
  })
  await sleep(900)
}

async function zoomTo30(page) {
  await page.evaluate(() => {
    const bridgeHost = document.querySelector('[data-shortcut-scope="canvas"]') || document.querySelector('.tm-canvas-scroll-host')
    if (bridgeHost && typeof bridgeHost.__tmZoomTo === 'function') bridgeHost.__tmZoomTo(30)
  })
  await sleep(1000)

}

async function main() {
  setupWorkDir()
  const { spawned } = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 600000 })
  try {
    const page = await findRendererPage(browser)
    if (!(await enterWorkspace(page))) throw new Error('could not enter large room')
    await sleep(2500)
    await applyAblation(page)
    await resetTo100(page)
    const results = []
    const want = (name) => SCENARIOS === 'all' || SCENARIOS.split(',').includes(name)

    if (want('pan100')) {
      results.push(await capture(page, 'pan-100', () => actPan(page, 80, 10, 6)))
    }
    if (want('pan30') || want('zoom') || want('frozen') || want('frozen-overlays')
      || want('hybrid') || want('pooled') || want('pooled-display') || want('pooled-nodes')) {
      await zoomTo30(page)
    }
    if (want('pan30')) {
      results.push(await capture(page, 'pan-30', () => actPan(page, 80, 5, 4, PAN_INPUT)))
    }
    if (want('frozen')) {
      results.push(await capture(page, 'frozen-pan', () => actFrozen(page, 80, 5, 4, false)))
    }
    if (want('frozen-overlays')) {
      results.push(await capture(page, 'frozen-pan-overlays', () => actFrozen(page, 80, 5, 4, true)))
    }
    if (want('pooled') || want('pooled-display') || want('pooled-nodes')) {
      for (const ratio of POOL_RATIOS) {
        const mode = want('pooled-display')
          ? 'display'
          : want('pooled-nodes')
            ? 'nodes-only'
            : 'hidden'
        await page.evaluate(() => {
          const host = document.querySelector('.tm-canvas-scroll-host')
          if (host) { host.scrollLeft = 0; host.scrollTop = 0 }
          for (const node of document.querySelectorAll('.react-flow__node')) {
            node.style.visibility = ''
            node.style.display = ''
          }
          const svg = document.querySelector('.tm-canvas-edges-svg')
          if (svg) { svg.style.visibility = ''; svg.style.display = '' }
        })
        await sleep(300)
        const label = `pooled-${mode}-${String(ratio).replace('.', '')}`
        results.push(await capture(page, label, () => actPooled(page, 80, 5, 4, ratio, mode)))
      }
    }
    if (want('hybrid')) {
      await page.evaluate(() => {
        const host = document.querySelector('.tm-canvas-scroll-host')
        if (host) { host.scrollLeft = 0; host.scrollTop = 0 }
      })
      await sleep(400)
      results.push(await capture(page, 'hybrid-pan', () => actHybrid(page, 80, 5, 4, HYBRID_BATCH, true)))
    }
    if (want('zoom')) {
      await resetTo100(page)
      results.push(await capture(page, 'zoom-100-30', () => actZoom(page, 50)))
    }
    const summary = {
      ablation: [...ABLATE],
      scenarios: results.map((r) => ({
        name: r.name,
        frameStats: r.frameStats,
        visible: { nodes: r.stats.nodes, edges: r.stats.edges, zoom: r.stats.zoom },
        activeMs: r.analysis.activeMs,
        busyPct: r.analysis.busyPct,
        bucketsMs: r.analysis.bucketsMs,
        bucketsPct: r.analysis.bucketsPct,
        topEvents: r.analysis.topEvents.slice(0, 6),
        pool: r.frameStats.pool ?? null,
      })),
    }
    console.log(JSON.stringify(summary, null, 2))
  } finally {
    try { await browser.disconnect() } catch { /* ignore */ }
    if (spawned) spawned.kill()
  }
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
