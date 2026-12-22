/**
 * 画布缩放比例按房间持久化「真机 GUI」验证（2026-12-09）。
 *
 * 运行（需先 npm run build）：node scripts/verify-canvas-zoom-persistence-gui.mjs
 * 独立 CDP 端口 9273 + 独立临时工作区 + 独立 Electron profile，绝不复用 9222。
 *
 * 复现用户路径：
 *  A 库设 140% → 切到 B 库 tab → 切回 A tab 仍是 140%；
 *  B 库设 70% → 两个 tab 来回切，各自比例不串味；
 *  正常退出软件再重启，A 库仍是 140%（_graph.json 每房间各存各的 zoom）。
 */
import puppeteer from 'puppeteer'
import fs from './lib/db-gui-fs.mjs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { importLegacyWorkspace } from './legacy/migrate-legacy.js'
import { closeAllDatabases } from '../electron/db/connection.js'

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.TOPOMIND_ZOOM_PERSIST_CDP_PORT || 9273)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-gui-canvas-zoom-persistence')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_A = '比例测试库A'
const KB_B = '比例测试库B'
const graphPath = (name) => path.join(WORKDIR, 'kbs', name, '_graph.json')
const readGraph = (name) => JSON.parse(fs.readFileSync(graphPath(name), 'utf8'))

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}

function setupWorkDir() {
  if (!ROOT.includes('tm-gui-canvas-zoom-persistence')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  for (const [kbIndex, name] of [KB_A, KB_B].entries()) {
    // SQLite v3 纯 ID 模型下节点 id 是全局主键：两个库必须用不同的节点 id，
    // 否则后导入的库会占用前一个库的节点，A 库房间变成空画布（openKb 等不到节点）。
    const prefix = kbIndex === 0 ? 'zoom-a' : 'zoom-b'
    fs.mkdirSync(path.join(WORKDIR, 'kbs', name), { recursive: true })
    fs.writeFileSync(graphPath(name), JSON.stringify({
      children: { [`${prefix}-node-a`]: { name: '原点节点', kind: 'knowledge', x: 0, y: 0 },
        [`${prefix}-node-b`]: { name: '远处节点', kind: 'knowledge', x: 1200, y: 800 } },
      edges: [], zoom: 1, pan: { x: 0, y: 0 },
    }, null, 2), 'utf8')
  }
  fs.mkdirSync(path.join(WORKDIR, 'logs'), { recursive: true })
  fs.writeFileSync(path.join(WORKDIR, '_config.json'), JSON.stringify({ version: 1 }, null, 2), 'utf8')
  // 旧档自动迁移已从运行时下线：夹具显式调用归档的离线迁移器把造好的目录导入 SQLite。
  importLegacyWorkspace(WORKDIR)
  closeAllDatabases()
}

async function reachable() {
  try {
    const r = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1200) })
    return r.ok
  } catch { return false }
}

async function launchApp() {
  if (await reachable()) throw new Error(`端口 ${PORT} 已被占用`)
  const exe = path.join(PROJECT, 'node_modules', 'electron', 'dist',
    process.platform === 'win32' ? 'electron.exe' : 'electron')
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const spawned = spawn(exe, ['.', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows'], {
    cwd: PROJECT, env, stdio: 'ignore', detached: false,
  })
  for (let i = 0; i < 60; i += 1) {
    if (await reachable()) return spawned
    await sleep(500)
  }
  spawned.kill()
  throw new Error('Electron 调试端口未就绪: ' + CDP_URL)
}

async function stopApp(spawned, page) {
  // 必须走应用自己的安全退出链路（close-guard 会 flush 所有待写盘）。
  if (page) {
    try {
      await page.evaluate(() => { void window.electronAPI.invoke('app:window:close').catch(() => {}) })
    } catch { /* 窗口关闭会让 evaluate 上下文销毁 */ }
  }
  for (let i = 0; i < 30; i += 1) {
    if (!await reachable()) return
    await sleep(300)
  }
  if (spawned) spawned.kill()
}

async function findRendererPage(browser, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let pages = []
    try { pages = await browser.pages() } catch { /* 启动中 */ }
    for (const candidate of pages) {
      try { if (candidate.url().includes('index.html')) return candidate } catch { /* 页面已关 */ }
    }
    await sleep(300)
  }
  throw new Error('找不到 renderer 页面')
}

async function waitFor(page, fn, timeout = 12000, ...args) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await page.evaluate(fn, ...args)) return true
    await sleep(200)
  }
  return false
}

async function waitForGraph(name, predicate, timeout = 8000) {
  const end = Date.now() + timeout
  let last = null
  while (Date.now() < end) {
    try { last = readGraph(name); if (predicate(last)) return last } catch { /* 尚未写盘 */ }
    await sleep(200)
  }
  return last
}

async function openKb(page, name, reload) {
  await page.setViewport({ width: 1400, height: 900 })
  if (reload) {
    await page.evaluate((dir) => {
      localStorage.setItem('topomind_last_workspace', dir)
      localStorage.setItem('topomind_recent_workspaces', JSON.stringify([{ path: dir, lastOpened: Date.now() }]))
    }, WORKDIR)
    await page.reload({ waitUntil: 'networkidle2' })
    await sleep(1800)
  }
  const clickKb = () => page.evaluate((label) => {
    const els = [...document.querySelectorAll('*')].filter((e) =>
      e.children.length === 0 && (e.textContent || '').includes(label))
    if (els.length) els[0].parentElement?.click()
  }, name)
  await clickKb()
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (await waitFor(page, () => !!document.querySelector('.react-flow__pane')
      && document.querySelectorAll('.react-flow__node').length >= 1, 4000)) return true
    await clickKb()
    await sleep(900)
  }
  return false
}

/** 打开左栏「画布设置」，断言单模式语义属性与「无模式开关」。 */
async function assertFixedPan(page) {
  await page.evaluate(() => {
    const rail = document.querySelector('[data-tm-nav-rail-root]')
    if (rail?.getAttribute('data-tm-nav-rail-visible') === 'false') {
      document.querySelector('button[aria-label="展开全局导航栏"]')?.click()
    }
  })
  const ready = await waitFor(page,
    () => !!document.querySelector('[data-tm-left-dock-tab="canvasSettings"]'), 8000)
  if (!ready) return false
  await page.evaluate(() => {
    if (!document.querySelector('[data-tm-left-dock-panel="canvasSettings"]')) {
      document.querySelector('[data-tm-left-dock-tab="canvasSettings"]')?.click()
    }
  })
  return waitFor(page, () =>
    document.querySelector('[data-tm-canvas-zoom-percent]')?.getAttribute('data-tm-canvas-pan-mode') === 'fixed'
    && !document.querySelector('[data-tm-canvas-pan-mode-setting]'), 10000)
}

async function readZoom(page) {
  return page.evaluate(() => ({
    percent: document.querySelector('[data-tm-canvas-zoom-percent]')
      ?.getAttribute('data-tm-canvas-zoom-percent') ?? null,
    panMode: document.querySelector('[data-tm-canvas-zoom-percent]')
      ?.getAttribute('data-tm-canvas-pan-mode') ?? null,
    control: document.querySelector('[data-tm-canvas-zoom-control-percent]')
      ?.getAttribute('data-tm-canvas-zoom-control-percent') ?? null,
  }))
}

/**
 * 【第二轮根因的取证口径】真实画布倍率：直接读 `.react-flow__viewport` 的 CSS transform。
 *
 * 第一轮夹具只读 `data-tm-canvas-zoom-percent`（读数通道）与磁盘 _graph.json，
 * 两者在 bug 存在时**都是对的**（读数走 renderViewport、磁盘已落盘），于是假通过；
 * 用户看到的却是「比例尺显示保存值、画布仍是 100%」。真实 transform 是唯一
 * 能区分「读数对」和「画布也对」的量，必须单独断言。
 */
async function readRealZoom(page) {
  return page.evaluate(() => {
    // 【2026-12-18】画布常驻挂载后 DOM 里同时存在多个 .react-flow__viewport，
    // 取第一个会读到非活跃 tab（B 库）的 transform；App 用 inert 标出非活跃页。
    const activeRoot = [...document.querySelectorAll('[data-tm-app-view="kb"]')]
      .find((el) => !el.hasAttribute('inert'))
    const vp = (activeRoot ?? document).querySelector('.react-flow__viewport')
    const transform = vp?.style.transform ?? ''
    const m = transform.match(/scale\(\s*([0-9.eE+-]+)\s*\)/)
    const scale = m ? Number(m[1]) : null
    return { transform, scale, percent: scale === null ? null : Math.round(scale * 100) }
  })
}

async function setZoom(page, percent) {
  await page.evaluate((value) => {
    const host = document.querySelector('[data-tm-canvas-zoom-percent]')
    host?.__tmZoomTo?.(value)
  }, percent)
  await sleep(700)
  return readZoom(page)
}

async function switchTab(page, name) {
  await page.evaluate((label) => {
    const tabs = [...document.querySelectorAll('[data-tm-tab-bar] [role="tab"]')]
    const target = tabs.find((t) => t.getAttribute('aria-label') === label)
    target?.click()
  }, name)
  await sleep(900)
  return waitFor(page, (label) => document.querySelector('[data-tm-tab-bar] [role="tab"][aria-selected="true"]')
    ?.getAttribute('aria-label') === label, 8000, name)
}

/** 关闭指定 tab（走标题栏的关闭按钮，和用户操作同一条链路）。 */
async function closeTab(page, name) {
  await page.evaluate((label) => {
    document.querySelector(`[data-tm-tab-bar] button[aria-label="关闭 ${label}"]`)?.click()
  }, name)
  await sleep(900)
  return waitFor(page, (label) => !document.querySelector(
    `[data-tm-tab-bar] [role="tab"][aria-label="${label}"]`), 8000, name)
}

async function addKbTab(page, name) {
  await page.evaluate(() => document.querySelector('[data-tm-tab-bar] [data-tm-tab-add]')?.click())
  await sleep(450)
  const picked = await page.evaluate((label) => {
    const item = document.querySelector(`[data-tm-kb-picker-item="${label}"]`)
    if (!item) return false
    item.click()
    return true
  }, name)
  await sleep(900)
  return picked && await waitFor(page, (label) => document.querySelector('[data-tm-tab-bar] [role="tab"][aria-selected="true"]')
    ?.getAttribute('aria-label') === label, 8000, name)
}

async function main() {
  setupWorkDir()
  let spawned = await launchApp()
  let browser = null
  let page = null
  try {
    browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
    page = await findRendererPage(browser)
    check('进入工作区并打开 A 库', await openKb(page, KB_A, true))

    // ---- A：默认固定左上角，设 140% ----
    check('A 库默认即固定左上角且无模式开关', await assertFixedPan(page))
    const aSet = await setZoom(page, 140)
    check('A 库比例设为 140%（左下控件与画布读数一致）',
      aSet.percent === '140%' && aSet.control === '140', JSON.stringify(aSet))
    const aGraph = await waitForGraph(KB_A, (g) => Math.abs(Number(g.zoom) - 1.4) < 0.02)
    check('A 库比例真落盘到自己的 _graph.json',
      Math.abs(Number(aGraph?.zoom) - 1.4) < 0.02, JSON.stringify(aGraph?.zoom))
    check('只写 zoom，不写滚动派生的 x/y',
      Math.abs(Number(aGraph?.pan?.x)) < 0.01 && Math.abs(Number(aGraph?.pan?.y)) < 0.01,
      JSON.stringify(aGraph?.pan))

    // ---- B tab：同样是固定左上角，设 70% ----
    check('标题栏 + 打开 B 库 tab', await addKbTab(page, KB_B))
    const bInitial = await readZoom(page)
    check('B tab 初始同为固定左上角、比例未被 A 串味',
      bInitial.panMode === 'fixed' && bInitial.percent === '100%', JSON.stringify(bInitial))
    const bSet = await setZoom(page, 70)
    check('B 库比例设为 70%', bSet.percent === '70%', JSON.stringify(bSet))
    const bGraph = await waitForGraph(KB_B, (g) => Math.abs(Number(g.zoom) - 0.7) < 0.02)
    check('B 库比例真落盘到自己的 _graph.json',
      Math.abs(Number(bGraph?.zoom) - 0.7) < 0.02, JSON.stringify(bGraph?.zoom))
    check('A 库磁盘比例未被 B 覆盖',
      Math.abs(Number(readGraph(KB_A).zoom) - 1.4) < 0.02, JSON.stringify(readGraph(KB_A).zoom))

    // ---- 来回切 tab：各房间比例独立 ----
    check('切回 A tab', await switchTab(page, KB_A))
    const aBack = await readZoom(page)
    check('切回 A tab 仍是 140%（旧链路会复位到 100%）',
      aBack.percent === '140%' && aBack.control === '140', JSON.stringify(aBack))
    check('切到 B tab', await switchTab(page, KB_B))
    const bBack = await readZoom(page)
    check('B tab 仍是 70%，两个房间互不串味',
      bBack.percent === '70%', JSON.stringify(bBack))

    // ---- 【第二轮根因】关闭 tab 再打开：读数对 ≠ 画布对 ----
    // 用户现象：比例尺显示保存值，画布却还是 100%；滚轮一滚读数也掉回 100%。
    // 旧夹具只断言读数与磁盘（当时都对）⇒ 假通过。这里必须断言真实 transform。
    check('切回 A tab 准备关 tab', await switchTab(page, KB_A))
    check('关闭 A tab', await closeTab(page, KB_A))
    check('重新打开 A tab', await addKbTab(page, KB_A))
    const aReopen = await readZoom(page)
    const aReopenReal = await readRealZoom(page)
    check('关 tab 重开后读数仍是 140%',
      aReopen.percent === '140%' && aReopen.control === '140', JSON.stringify(aReopen))
    check('关 tab 重开后【真实画布 transform】也是 140%（旧链路这里恒为 100%）',
      aReopenReal.percent === 140, JSON.stringify(aReopenReal))
    check('关 tab 重开后模式仍是固定左上角',
      aReopen.panMode === 'fixed', JSON.stringify(aReopen.panMode))
    check('关 tab 重开后磁盘仍是 140%',
      Math.abs(Number(readGraph(KB_A).zoom) - 1.4) < 0.02, JSON.stringify(readGraph(KB_A).zoom))

    // 滚轮一下：固定模式的普通滚轮是原生滚动，不该把倍率改掉。
    // 旧链路因为真实 transform 停在 100%，滚动触发 onMoveEnd 会把读数拉回 100%。
    await page.mouse.move(700, 450)
    await page.mouse.wheel({ deltaY: 240 })
    await sleep(900)
    const aAfterWheel = await readZoom(page)
    const aAfterWheelReal = await readRealZoom(page)
    check('滚轮滚动后读数仍是 140%（旧链路会掉回 100%）',
      aAfterWheel.percent === '140%' && aAfterWheel.control === '140', JSON.stringify(aAfterWheel))
    check('滚轮滚动后【真实画布 transform】仍是 140%',
      aAfterWheelReal.percent === 140, JSON.stringify(aAfterWheelReal))

    // ---- 正常退出重启：磁盘持久化 ----
    await stopApp(spawned, page)
    try { await browser.disconnect() } catch { /* 已断开 */ }
    spawned = null
    page = null
    spawned = await launchApp()
    browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
    page = await findRendererPage(browser)
    check('重启后重新打开 A 库', await openKb(page, KB_A, false))
    const aRestart = await readZoom(page)
    const aRestartReal = await readRealZoom(page)
    check('关闭重开后 A 库仍是 140%',
      aRestart.percent === '140%' && aRestart.control === '140', JSON.stringify(aRestart))
    check('关闭重开后 A 库【真实画布 transform】也是 140%',
      aRestartReal.percent === 140, JSON.stringify(aRestartReal))
    check('重启后 A 库模式仍是固定左上角',
      aRestart.panMode === 'fixed', JSON.stringify(aRestart.panMode))
    check('重启后文件里 A/B 比例各自独立',
      Math.abs(Number(readGraph(KB_A).zoom) - 1.4) < 0.02
      && Math.abs(Number(readGraph(KB_B).zoom) - 0.7) < 0.02,
      JSON.stringify({ a: readGraph(KB_A).zoom, b: readGraph(KB_B).zoom }))
  } finally {
    try { await browser?.disconnect() } catch { /* 已断开 */ }
    if (spawned) await stopApp(spawned, page)
  }

  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
  if (failed.length) {
    console.log('FAILED: ' + failed.map((f) => f.name).join(' | '))
    process.exitCode = 1
  } else {
    console.log('CANVAS_ZOOM_PERSISTENCE_GUI_VERIFIED')
  }
}

main().catch((e) => {
  console.error('GUI_VERIFY_ERROR', e)
  process.exitCode = 1
})
