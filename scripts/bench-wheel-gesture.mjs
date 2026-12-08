/**
 * 滚轮手势性能基准（独立运行，不进 verify-all：需要启动 Electron 且耗时约 1 分钟）。
 *
 *   npm run bench:wheel
 *   TM_WHEEL_OVERVIEW=1 npm run bench:wheel       # 36% 全览口径（约 300 个可见节点）
 *   TM_WHEEL_SCALES=2000,4000 TM_WHEEL_GESTURES=8  # 默认两档规模、每档 8 次手势
 *   TM_WHEEL_OUT=perf-wheel-after.json            # 指定报告名，便于 A/B
 *
 * 与 `__tmZoomTo` 基准不同，这里派发真实 wheel 事件，完整经过
 * GraphCanvas.onWheelCapture -> rAF 缓动 -> 归一化 wheel -> d3-zoom，
 * 因此能测到「一次手势触发多少次 viewport 更新」这个 P0 优化的自变量。
 * 主指标 zoomUpdates / gestureMs；慢帧数只在低倍率全览等高负载场景才有区分度。
 * 独立 CDP 端口 9276，隔离工作区在 os.tmpdir()/tm-perf-wheel。
 */
import puppeteer from 'puppeteer'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.TOPOMIND_CDP_PORT || 9276)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-perf-wheel')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = '滚轮基准库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const GRAPH_FILE = path.join(KB_DIR, '_graph.json')
const SCALES = (process.env.TM_WHEEL_SCALES || '2000,4000').split(',').map(Number)
const EDGE_RATIO = Number(process.env.TM_WHEEL_EDGE_RATIO || 0.95)
const OUT_FILE = process.env.TM_WHEEL_OUT || 'perf-wheel-bench.json'
const GESTURES = Number(process.env.TM_WHEEL_GESTURES || 8)
const OVERVIEW = process.env.TM_WHEEL_OVERVIEW === '1'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function setupWorkDir(nodeCount, edgeCount) {
  if (!ROOT.includes('tm-perf-wheel')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(WORKDIR)) fs.rmSync(WORKDIR, { recursive: true, force: true })
  for (const d of [path.join(WORKDIR, 'kbs'), path.join(WORKDIR, 'logs')]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(WORKDIR, '_config.json'), JSON.stringify({ version: 1 }), 'utf8')
  fs.mkdirSync(KB_DIR, { recursive: true })
  const children = {}
  for (let i = 0; i < nodeCount; i += 1) {
    children[`n-${i}`] = {
      name: `节点 ${i}`, kind: 'knowledge',
      x: (i % 50) * 150, y: Math.floor(i / 50) * 120, width: 120, height: 96,
    }
  }
  const edges = []
  for (let i = 0; i < edgeCount; i += 1) {
    edges.push({
      id: `e-${i}`, source: `n-${i % nodeCount}`, target: `n-${(i + 1) % nodeCount}`,
      relation: 'related', weight: 'minor',
    })
  }
  fs.writeFileSync(GRAPH_FILE, JSON.stringify({ children, edges, zoom: 1, pan: { x: 0, y: 0 } }), 'utf8')
}

async function cdpReachable() {
  try {
    const r = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1200) })
    return r.ok
  } catch { return false }
}

async function connectOrLaunch() {
  if (await cdpReachable()) return null
  const electronRoot = path.join(PROJECT, 'node_modules', 'electron')
  const exe = path.join(electronRoot, 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
  if (!fs.existsSync(exe)) throw new Error('找不到 electron 可执行文件: ' + exe)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const spawned = spawn(exe, ['.', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows'], { cwd: PROJECT, env, stdio: 'ignore', detached: false })
  for (let i = 0; i < 80; i += 1) {
    if (await cdpReachable()) return spawned
    await sleep(500)
  }
  spawned.kill()
  throw new Error('Electron 调试端口未就绪: ' + CDP_URL)
}

async function findRendererPage(browser, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let pages = []
    try { pages = await browser.pages() } catch { /* 启动中 */ }
    for (const candidate of pages) {
      try { if (candidate.url().includes('index.html')) return candidate } catch { /* 忽略 */ }
    }
    await sleep(300)
  }
  throw new Error('找不到 renderer 页面')
}

async function enterWorkspace(page) {
  await page.setViewport({ width: 1400, height: 900 })
  await page.evaluate((dir) => {
    localStorage.setItem('topomind_last_workspace', dir)
    localStorage.setItem('topomind_recent_workspaces', JSON.stringify([{ path: dir, lastOpened: Date.now() }]))
  }, WORKDIR)
  await page.reload({ waitUntil: 'networkidle2', timeout: 90000 })
  await sleep(1800)
  await page.evaluate((name) => {
    const els = [...document.querySelectorAll('*')].filter((e) =>
      e.children.length === 0 && (e.textContent || '').includes(name))
    if (els.length) els[0].parentElement?.click()
  }, KB_NAME)
  const deadline = Date.now() + 90000
  while (Date.now() < deadline) {
    const count = await page.evaluate(() => document.querySelectorAll('.react-flow__node').length)
    if (count > 10) return count
    await sleep(300)
  }
  throw new Error('画布节点未挂载')
}

function pct(a, q) {
  if (!a.length) return 0
  const s = a.slice().sort((x, y) => x - y)
  return Number(s[Math.floor((s.length - 1) * q)].toFixed(1))
}

async function runGesture(page, deltaY, idx) {
  await page.evaluate((overview) => {
    const host = document.querySelector('[data-tm-canvas-zoom-percent]')
    host?.__tmResetViewport?.()
    // 全览口径：把镜头固定到 36%（留出向下的缩放空间，30% 是 minZoom 会被钳住），
    // 让可见节点维持约 280~320 个（而非 100% 的 80 个）。
    if (overview) host?.__tmZoomTo?.(36)
  }, OVERVIEW)
  await sleep(450)
  await page.evaluate(() => {
    const vp = document.querySelector('.react-flow__viewport')
    window.__zoomChanges = []
    window.__frames = []
    window.__probeOn = true
    if (window.__wheelObs) window.__wheelObs.disconnect()
    const obs = new MutationObserver(() => window.__zoomChanges.push(performance.now()))
    if (vp) obs.observe(vp, { attributes: true, attributeFilter: ['style', 'transform'] })
    window.__wheelObs = obs
    let last = performance.now()
    const tick = (t) => {
      if (!window.__probeOn) return
      window.__frames.push(t - last)
      last = t
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  await page.evaluate((d) => {
    const pane = document.querySelector('.react-flow__pane')
    pane?.dispatchEvent(new WheelEvent('wheel', {
      deltaY: d, deltaMode: 0, clientX: 700, clientY: 450, bubbles: true, cancelable: true,
    }))
  }, deltaY)
  await sleep(850)
  const raw = await page.evaluate(() => {
    window.__probeOn = false
    if (window.__wheelObs) window.__wheelObs.disconnect()
    const vpEl = document.querySelector('.react-flow__viewport')
    const scaleMatch = /scale\(([^)]+)\)/.exec(vpEl?.style.transform || '')
    return {
      frames: window.__frames,
      zoomChanges: window.__zoomChanges,
      zoom: document.querySelector('[data-tm-canvas-zoom-percent]')?.getAttribute('data-tm-canvas-zoom-percent'),
      vpScale: scaleMatch ? Number(scaleMatch[1]) : null,
      dom: document.querySelectorAll('*').length,
      nodes: document.querySelectorAll('.react-flow__node').length,
    }
  })
  const frames = raw.frames.filter((x) => x > 0 && x < 500)
  const changes = raw.zoomChanges
  const gestureMs = changes.length >= 2 ? Number((changes[changes.length - 1] - changes[0]).toFixed(1)) : 0
  const r = {
    deltaY,
    zoom: raw.zoom,
    vpScale: raw.vpScale,
    zoomUpdates: changes.length,
    gestureMs,
    p50: pct(frames, 0.5),
    p95: pct(frames, 0.95),
    over33: frames.filter((x) => x > 33).length,
    over50: frames.filter((x) => x > 50).length,
    frames: frames.length,
    dom: raw.dom,
    nodes: raw.nodes,
  }
  console.log(`  g${idx} delta=${deltaY} zoomUpdates=${r.zoomUpdates} gesture=${r.gestureMs}ms p50=${r.p50} p95=${r.p95} over33=${r.over33} zoom=${r.zoom}`)
  return r
}

async function main() {
  const first = SCALES[0]
  setupWorkDir(first, Math.round(first * EDGE_RATIO))
  const spawned = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    const page = await findRendererPage(browser)
    const scales = {}
    for (const nodeCount of SCALES) {
      const edgeCount = Math.round(nodeCount * EDGE_RATIO)
      if (nodeCount !== first) setupWorkDir(nodeCount, edgeCount)
      const mounted = await enterWorkspace(page)
      console.log(`workspace ready: nodes=${nodeCount}, edges=${edgeCount}, mounted=${mounted}`)
      await sleep(1500)
      const runs = []
      for (let i = 0; i < GESTURES; i += 1) {
        runs.push(await runGesture(page, i % 2 === 0 ? 220 : -220, i + 1))
      }
      const med = (key) => pct(runs.map((r) => r[key]), 0.5)
      scales[String(nodeCount)] = {
        nodeCount, edgeCount, mounted,
        summary: {
          zoomUpdates: med('zoomUpdates'), gestureMs: med('gestureMs'),
          p50: med('p50'), p95: med('p95'),
          over33: med('over33'), over50: med('over50'),
          runs,
        },
      }
      const s = scales[String(nodeCount)].summary
      console.log(`--- ${nodeCount}: zoomUpdates=${s.zoomUpdates} gesture=${s.gestureMs}ms p50=${s.p50} p95=${s.p95} over33=${s.over33}`)
    }
    console.log('\n===== WHEEL SUMMARY =====')
    console.log(JSON.stringify(scales, null, 2))
    fs.writeFileSync(path.join(PROJECT, 'outputs', OUT_FILE),
      JSON.stringify({ at: new Date().toISOString(), note: '真实 wheel 手势；zoomUpdates 为 viewport transform 变更次数；gestureMs 为首末次变更间隔', scales }, null, 2), 'utf8')
  } finally {
    await browser.disconnect()
    if (spawned) { try { spawned.kill() } catch { /* 忽略 */ } }
  }
}

main().catch((e) => { console.error('WHEEL BENCH FAILED:', e); process.exit(1) })
