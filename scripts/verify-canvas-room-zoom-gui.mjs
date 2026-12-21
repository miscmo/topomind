/**
 * 画布缩放「按房间 / 按画布独立」真机 GUI 验证（2026-12-21）。
 *
 * 运行（需先 npm run build）：node scripts/verify-canvas-room-zoom-gui.mjs
 * 独立 CDP 端口 9282 + 独立临时工作区 + 独立 Electron profile。
 *
 * 覆盖 verify-canvas-zoom-persistence-gui.mjs 没有的两条路径：
 *  1) 同一 tab 内进入子房间 → 子房间缩放 <100% → 返回父房间，父/子倍率互不串味；
 *  2) 多 tab 常驻挂载 + 房间导航混合：在 A tab 返回父房间后缩放，
 *     动作必须落在 A 自己的外壳上，绝不能串到 B（表格画布）的画布。
 *
 * 根因（2026-12-21）：canvasPanRuntime 的 applier 是模块级单例，画布常驻挂载后
 * 会被后挂载 / 后台重渲染的 CanvasScrollFrame 覆盖；而读数通道是全局单例并给所有
 * 宿主写同一个值，于是出现「读数变了、画布没缩放」。修复后三个入口按 tabId 归属表路由。
 * 因此这里**必须**同时断言读数与 `.react-flow__viewport` 的真实 transform。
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
const PORT = Number(process.env.TOPOMIND_ROOM_ZOOM_CDP_PORT || 9282)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-gui-canvas-room-zoom')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB = '房间比例库'
const KB2 = '表格画布库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB)
const KB2_DIR = path.join(WORKDIR, 'kbs', KB2)
const ROOT_GRAPH = path.join(KB_DIR, '_graph.json')
const CHILD_GRAPH = path.join(KB_DIR, 'root-a', '_graph.json')

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}

function setupWorkDir() {
  if (!ROOT.includes('tm-gui-canvas-room-zoom')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  fs.mkdirSync(path.join(KB_DIR, 'root-a'), { recursive: true })
  fs.mkdirSync(path.join(WORKDIR, 'logs'), { recursive: true })
  fs.writeFileSync(path.join(WORKDIR, '_config.json'), JSON.stringify({ version: 1 }, null, 2), 'utf8')
  // 父房间：带连线的老画布，节点分布较大，落盘 100%
  fs.writeFileSync(ROOT_GRAPH, JSON.stringify({
    children: {
      'root-a': { name: '子房间入口', kind: 'knowledge', x: 0, y: 0 },
      'root-b': { name: '远处节点', kind: 'knowledge', x: 1800, y: 1200 },
    },
    edges: [{ id: 'e-root', source: 'root-a', target: 'root-b', relation: '相关' }],
    zoom: 1, pan: { x: 0, y: 0 },
  }, null, 2), 'utf8')
  // 子房间：无连线的表格画布，落盘 100%
  fs.writeFileSync(CHILD_GRAPH, JSON.stringify({
    children: { 'child-a': { name: '子房间节点', kind: 'knowledge', x: 0, y: 0 } },
    edges: [], zoom: 1, pan: { x: 0, y: 0 },
  }, null, 2), 'utf8')
  // 第二个库：纯表格画布（无连线），用于多 tab 切换
  fs.mkdirSync(KB2_DIR, { recursive: true })
  fs.writeFileSync(path.join(KB2_DIR, '_graph.json'), JSON.stringify({
    children: {
      'table-a': { name: '表格节点A', kind: 'knowledge', x: 0, y: 0 },
      'table-b': { name: '表格节点B', kind: 'knowledge', x: 600, y: 400 },
    },
    edges: [], zoom: 1, pan: { x: 0, y: 0 },
  }, null, 2), 'utf8')
  importLegacyWorkspace(WORKDIR)
  closeAllDatabases()
}

async function reachable() {
  try { return (await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1200) })).ok }
  catch { return false }
}
async function launchApp() {
  if (await reachable()) throw new Error(`端口 ${PORT} 已被占用`)
  const exe = path.join(PROJECT, 'node_modules', 'electron', 'dist',
    process.platform === 'win32' ? 'electron.exe' : 'electron')
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const spawned = spawn(exe, ['.', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows'], { cwd: PROJECT, env, stdio: 'ignore', detached: false })
  for (let i = 0; i < 60; i += 1) { if (await reachable()) return spawned; await sleep(500) }
  spawned.kill(); throw new Error('Electron 调试端口未就绪')
}
async function stopApp(spawned, page) {
  if (page) { try { await page.evaluate(() => { void window.electronAPI.invoke('app:window:close').catch(() => {}) }) } catch {} }
  for (let i = 0; i < 30; i += 1) { if (!await reachable()) return; await sleep(300) }
  if (spawned) spawned.kill()
}
async function findRendererPage(browser, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let pages = []; try { pages = await browser.pages() } catch {}
    for (const c of pages) { try { if (c.url().includes('index.html')) return c } catch {} }
    await sleep(300)
  }
  throw new Error('找不到 renderer 页面')
}
async function waitFor(page, fn, timeout = 10000, ...args) {
  const end = Date.now() + timeout
  while (Date.now() < end) { if (await page.evaluate(fn, ...args)) return true; await sleep(150) }
  return false
}
async function openKb(page) {
  await page.setViewport({ width: 1400, height: 900 })
  await page.evaluate((dir) => {
    localStorage.setItem('topomind_last_workspace', dir)
    localStorage.setItem('topomind_recent_workspaces', JSON.stringify([{ path: dir, lastOpened: Date.now() }]))
  }, WORKDIR)
  await page.reload({ waitUntil: 'networkidle2' })
  await sleep(2000)
  const click = () => page.evaluate((label) => {
    const els = [...document.querySelectorAll('*')].filter((e) =>
      e.children.length === 0 && (e.textContent || '').includes(label))
    if (els.length) els[0].parentElement?.click()
  }, KB)
  await click()
  for (let i = 0; i < 4; i += 1) {
    if (await waitFor(page, () => !!document.querySelector('.react-flow__pane')
      && !!document.querySelector('[data-tm-canvas-zoom-percent]'), 5000)) return true
    await click(); await sleep(900)
  }
  return false
}
async function readState(page) {
  return page.evaluate(() => {
    const activeRoot = [...document.querySelectorAll('[data-tm-app-view="kb"]')].find((el) => !el.hasAttribute('inert'))
    const scope = activeRoot ?? document
    const vp = scope.querySelector('.react-flow__viewport')
    const m = (vp?.style.transform ?? '').match(/scale\(\s*([0-9.eE+-]+)\s*\)/)
    return {
      percent: document.querySelector('[data-tm-canvas-zoom-percent]')?.getAttribute('data-tm-canvas-zoom-percent') ?? null,
      control: document.querySelector('[data-tm-canvas-zoom-control-percent]')?.getAttribute('data-tm-canvas-zoom-control-percent') ?? null,
      transform: vp?.style.transform ?? '',
      real: m ? Math.round(Number(m[1]) * 100) : null,
      crumb: !!scope.querySelector('[data-tm-room-breadcrumb]'),
      nodeIds: [...scope.querySelectorAll('.react-flow__node')].map((n) => n.getAttribute('data-id')),
    }
  })
}
async function setZoom(page, percent) {
  await page.evaluate((value) => {
    document.querySelector('[data-tm-canvas-zoom-percent]')?.__tmZoomTo?.(value)
  }, percent)
  await sleep(700)
  return readState(page)
}
async function enterChild(page) {
  const ok = await page.evaluate(() => {
    const n = document.querySelector('.react-flow__node[data-id="root-a"]')
    if (!n) return false
    const r = n.getBoundingClientRect()
    n.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, button: 2, buttons: 2,
      clientX: Math.round(r.x + r.width / 2), clientY: Math.round(r.y + r.height / 2),
    }))
    return true
  })
  await sleep(450)
  const clicked = await page.evaluate(() => {
    const item = [...document.querySelectorAll('[data-context-menu-item]')]
      .find((el) => (el.textContent || '').trim().startsWith('进入节点'))
    item?.click(); return !!item
  })
  const ready = await waitFor(page, () => !!document.querySelector('.react-flow__node[data-id="child-a"]')
    && !!document.querySelector('[data-tm-room-breadcrumb]'), 10000)
  return ok && clicked && ready
}
async function backToRoot(page) {
  const clicked = await page.evaluate(() => {
    const item = document.querySelector('[data-tm-room-breadcrumb] [data-tm-room-path-item]')
    item?.click(); return !!item
  })
  const ready = await waitFor(page, () => !!document.querySelector('.react-flow__node[data-id="root-a"]')
    && !document.querySelector('[data-tm-room-breadcrumb]'), 10000)
  return clicked && ready
}
const diskZoom = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')).zoom } catch { return null } }

async function addKbTab(page, name) {
  await page.evaluate(() => document.querySelector('[data-tm-tab-bar] [data-tm-tab-add]')?.click())
  await sleep(500)
  const picked = await page.evaluate((label) => {
    const item = document.querySelector(`[data-tm-kb-picker-item="${label}"]`)
    if (!item) return false
    item.click(); return true
  }, name)
  await sleep(900)
  return picked && await waitFor(page, (label) =>
    document.querySelector('[data-tm-tab-bar] [role="tab"][aria-selected="true"]')
      ?.getAttribute('aria-label') === label, 8000, name)
}
async function switchTab(page, name) {
  await page.evaluate((label) => {
    const tabs = [...document.querySelectorAll('[data-tm-tab-bar] [role="tab"]')]
    tabs.find((t) => t.getAttribute('aria-label') === label)?.click()
  }, name)
  await sleep(700)
  return waitFor(page, (label) => document.querySelector('[data-tm-tab-bar] [role="tab"][aria-selected="true"]')
    ?.getAttribute('aria-label') === label, 8000, name)
}

async function main() {
  setupWorkDir()
  let spawned = await launchApp()
  let browser = null, page = null
  try {
    browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
    page = await findRendererPage(browser)
    check('打开工作区与根房间', await openKb(page))
    await sleep(900)
    // 父房间先调成 140% 并落盘，模拟「父房间自己也有非默认倍率」
    await setZoom(page, 140)
    await sleep(900)

    for (let round = 1; round <= 4; round += 1) {
      const fast = round >= 3
      check(`[${round}] 进入子房间`, await enterChild(page))
      await sleep(fast ? 250 : 700)
      const child = await setZoom(page, 80)
      check(`[${round}] 子房间设为 80%（读数 + 真实 transform）`,
        child.percent === '80%' && child.real === 80, JSON.stringify(child))
      if (!fast) await sleep(800)

      check(`[${round}] 返回父房间`, await backToRoot(page))
      await sleep(fast ? 400 : 900)
      const parent = await readState(page)
      check(`[${round}] 返回父房间后读数=140%`, parent.percent === '140%' && parent.control === '140', JSON.stringify(parent.percent))
      check(`[${round}] 返回父房间后【真实 transform】=140%`, parent.real === 140, JSON.stringify(parent.transform))
      check(`[${round}] 父房间磁盘仍是 140%`, Math.abs(Number(diskZoom(ROOT_GRAPH)) - 1.4) < 0.02,
        JSON.stringify(diskZoom(ROOT_GRAPH)))

      // 回到父房间后再缩放一次，验证缩放入口是否仍然生效
      const zoomed = await setZoom(page, 120)
      check(`[${round}] 父房间缩放 120% 生效（读数 + 真实 transform）`,
        zoomed.percent === '120%' && zoomed.real === 120, JSON.stringify(zoomed))
      await sleep(600)
      // 还原父房间 140% 以便下一轮
      await setZoom(page, 140)
      await sleep(600)
    }

    // ===== 多 tab 混合：表格画布 tab + 房间导航 =====
    check('打开第二个知识库 tab（表格画布）', await addKbTab(page, KB2))
    await sleep(900)
    check('切回房间比例库 tab', await switchTab(page, KB))
    await sleep(700)
    check('切回后进入子房间', await enterChild(page))
    await sleep(600)
    const mixedChild = await setZoom(page, 80)
    check('[多 tab] 子房间设 80% 生效', mixedChild.percent === '80%' && mixedChild.real === 80,
      JSON.stringify(mixedChild))
    check('[多 tab] 返回父房间', await backToRoot(page))
    await sleep(800)
    const mixedParent = await readState(page)
    check('[多 tab] 返回父房间后读数=140%', mixedParent.percent === '140%', JSON.stringify(mixedParent.percent))
    check('[多 tab] 返回父房间后【真实 transform】=140%', mixedParent.real === 140, JSON.stringify(mixedParent.transform))
    const mixedZoom = await setZoom(page, 120)
    check('[多 tab] 父房间缩放 120% 生效', mixedZoom.percent === '120%' && mixedZoom.real === 120,
      JSON.stringify(mixedZoom))
    // 取证：切到表格画布 tab，看缩放是否串到了别人的外壳
    check('切到表格画布 tab 取证', await switchTab(page, KB2))
    await sleep(600)
    const other = await readState(page)
    check('[多 tab] 缩放没有串到另一个 tab 的画布', other.real === 100,
      JSON.stringify({ real: other.real, transform: other.transform }))
  } finally {
    try { await browser?.disconnect() } catch {}
    if (spawned) await stopApp(spawned, page)
  }
  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
  if (failed.length) {
    console.log('FAILED: ' + failed.map((f) => f.name).join(' | '))
    process.exitCode = 1
  } else {
    console.log('CANVAS_ROOM_ZOOM_GUI_VERIFIED')
  }
}
main().catch((e) => { console.error('GUI_VERIFY_ERROR', e); process.exitCode = 1 })
