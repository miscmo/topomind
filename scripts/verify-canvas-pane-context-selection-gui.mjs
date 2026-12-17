/**
 * 「右键空白 → 选中态必须归零 → 菜单新建节点只能是唯一选中」真机冒烟（GUI）。
 *
 * 跑法（源码改动后必须先 npm run build）：
 *   node scripts/verify-canvas-pane-context-selection-gui.mjs
 *
 * 独立 CDP 端口 9272 + 独立临时工作区 + 独立 Electron profile，绝不复用 9222。
 *
 * 覆盖（对应 2026-12-17 根治的两个根因）：
 *  1) 右键空白必须与左键空白同义 —— 放弃一切选中（节点 / 连线 / 格选区）；
 *  2) 新建节点必须是**替换式**选中 —— 只有新节点 selected，旧选中不得残留；
 *  3) 反向护栏（防止把仲裁改过头）：
 *     - 右键**节点**仍保留该节点选中；
 *     - 右键落在**框选矩形内**仍是多选菜单、整批选中原样保留。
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
const PORT = Number(process.env.TOPOMIND_PANE_CONTEXT_CDP_PORT || 9272)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-gui-pane-context-selection')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = '右键空白选中态测试库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const GRAPH_FILE = path.join(KB_DIR, '_graph.json')

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readGraph = () => JSON.parse(fs.readFileSync(GRAPH_FILE, 'utf8'))

function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}

function setupWorkDir() {
  if (!ROOT.includes('tm-gui-pane-context-selection')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  for (const d of [path.join(WORKDIR, 'kbs'), path.join(WORKDIR, 'logs')]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(WORKDIR, '_config.json'), JSON.stringify({ version: 1 }), 'utf8')
  fs.mkdirSync(KB_DIR, { recursive: true })
  // 全部对齐 30×24 格：a 在 col2,row2；b 在 col8,row2；c 在 col2,row10。
  // 世界 (420, 320) 附近是一大片空白，专供「右键空白」用例。
  const node = (name, x, y) => ({ name, x, y, width: 120, height: 96 })
  fs.writeFileSync(GRAPH_FILE, JSON.stringify({
    children: {
      'node-a': node('节点 A', 60, 48),
      'node-b': node('节点 B', 240, 48),
      'node-c': node('节点 C', 60, 240),
    },
    edges: [], zoom: 1, pan: { x: 0, y: 0 },
  }, null, 2), 'utf8')
  for (const id of ['node-a', 'node-b', 'node-c']) {
    fs.mkdirSync(path.join(KB_DIR, id, '_docs'), { recursive: true })
    fs.writeFileSync(path.join(KB_DIR, id, '_docs', 'tree.json'), JSON.stringify({ version: 2, documents: {} }), 'utf8')
  }
  // 旧档自动迁移已从运行时下线：夹具必须显式导入 SQLite，否则应用停在「缺少 topomind.db」。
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
  if (await cdpReachable()) return { spawned: null }
  const electronRoot = path.join(PROJECT, 'node_modules', 'electron')
  const exe = process.platform === 'win32'
    ? path.join(electronRoot, 'dist', 'electron.exe')
    : path.join(electronRoot, 'dist', 'electron')
  if (!fs.existsSync(exe)) throw new Error('找不到 electron 可执行文件: ' + exe)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const spawned = spawn(exe, ['.', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows'], {
    cwd: PROJECT, env, stdio: 'ignore', detached: false,
  })
  for (let i = 0; i < 60; i += 1) {
    if (await cdpReachable()) return { spawned }
    await sleep(500)
  }
  spawned.kill()
  throw new Error('Electron 调试端口未就绪: ' + CDP_URL)
}

async function findRendererPage(browser, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (deadline > Date.now()) {
    let pages = []
    try { pages = await browser.pages() } catch { /* 启动中 */ }
    for (const candidate of pages) {
      try { if (candidate.url().includes('index.html')) return candidate } catch { /* 页面已关 */ }
    }
    await sleep(300)
  }
  throw new Error('找不到 renderer 页面')
}

async function waitFor(page, fn, timeout = 10000) {
  const end = Date.now() + timeout
  while (end > Date.now()) {
    if (await page.evaluate(fn)) return true
    await sleep(250)
  }
  return false
}

async function enterWorkspace(page) {
  await page.setViewport({ width: 1400, height: 900 })
  await page.evaluate(({ dir }) => {
    localStorage.setItem('topomind_last_workspace', dir)
    localStorage.setItem('topomind_recent_workspaces', JSON.stringify([{ path: dir, lastOpened: Date.now() }]))
    // 左侧节点树是 absolute 浮层，会盖住画布左侧节点：折叠后右键落点才真的在 pane 上。
    localStorage.setItem('topomind_node_tree_panel_v1', 'collapsed')
  }, { dir: WORKDIR })
  await page.reload({ waitUntil: 'networkidle2' })
  await sleep(2200)
  await page.evaluate((name) => {
    const els = [...document.querySelectorAll('*')].filter((e) =>
      e.children.length === 0 && (e.textContent || '').includes(name))
    if (els.length) els[0].parentElement?.click()
  }, KB_NAME)
  return waitFor(page, () => document.querySelectorAll('.react-flow__node').length >= 3, 15000)
}

const selectedIds = (page) => page.evaluate(() =>
  [...document.querySelectorAll('.react-flow__node.selected')]
    .map((n) => n.getAttribute('data-id')).sort())

const nodeIds = (page) => page.evaluate(() =>
  [...document.querySelectorAll('.react-flow__node')].map((n) => n.getAttribute('data-id')))

const menuLabels = (page) => page.evaluate(() =>
  [...document.querySelectorAll('[data-tm-context-menu-label]')]
    .map((e) => e.getAttribute('data-tm-context-menu-label')))

const readRects = (page) => page.evaluate(() => Object.fromEntries(
  [...document.querySelectorAll('.react-flow__node')].map((el) => {
    const r = el.getBoundingClientRect()
    return [el.getAttribute('data-id'), { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 }]
  })))

async function clickMenuItem(page, label) {
  return page.evaluate((target) => {
    const el = document.querySelector(`[data-tm-context-menu-label="${target}"]`)
    if (!el) return false
    el.click()
    return true
  }, label)
}

async function main() {
  setupWorkDir()
  const { spawned } = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    const page = await findRendererPage(browser)
    page.on('pageerror', (error) => console.error('[pageerror]', error.message))
    page.on('console', (message) => {
      if (message.type() === 'error') console.error('[console.error]', message.text())
    })

    check('隔离测试库构造完成', fs.existsSync(GRAPH_FILE))
    const entered = await enterWorkspace(page)
    check('进入工作空间并渲染 3 个节点', entered)
    if (!entered) {
      console.error('[debug]', await page.evaluate(() => ({
        url: location.href,
        nodes: document.querySelectorAll('.react-flow__node').length,
        text: (document.body.innerText || '').slice(0, 400),
      })))
      return
    }

    // 等布局归位（启动归位 / 镜头结算可能让节点矩形漂几帧）。
    let rects = await readRects(page)
    for (let i = 0; i < 30; i += 1) {
      await sleep(200)
      const next = await readRects(page)
      const stable = ['node-a', 'node-b', 'node-c'].every((id) => next[id] && rects[id]
        && Math.abs(next[id].x - rects[id].x) < 0.5 && Math.abs(next[id].y - rects[id].y) < 0.5)
      rects = next
      if (stable) break
    }
    if (!['node-a', 'node-b', 'node-c'].every((id) => rects[id])) {
      check('三个节点都可定位', false, JSON.stringify(rects))
      return
    }

    // 世界 → 屏幕：用 a/b 的 180 世界像素间距反推 zoom，不依赖 transform 读数。
    const zoom = (rects['node-b'].x - rects['node-a'].x) / 180
    const screen = (wx, wy) => ({
      x: rects['node-a'].x + (wx - 60) * zoom,
      y: rects['node-a'].y + (wy - 48) * zoom,
    })
    const blank = screen(420, 320)   // 夹具里没有任何节点覆盖这里

    // ---- 1) 左键点 A：单选 ----
    await page.mouse.click(rects['node-a'].cx, rects['node-a'].cy)
    await sleep(300)
    check('单击节点 A = 单选 A', JSON.stringify(await selectedIds(page)) === '["node-a"]',
      JSON.stringify(await selectedIds(page)))

    // ---- 2) 核心：右键空白 → 选中态必须归零 ----
    await page.mouse.move(blank.x, blank.y, { steps: 8 })
    await page.mouse.click(blank.x, blank.y, { button: 'right' })
    const menuOpened = await waitFor(page, () => !!document.querySelector('[data-tm-context-menu-label]'), 6000)
    check('右键空白呼出画布菜单', menuOpened, JSON.stringify(await menuLabels(page)))
    check('右键空白后选中态归零（原 bug：A 仍选中）',
      (await selectedIds(page)).length === 0, JSON.stringify(await selectedIds(page)))
    const labels = await menuLabels(page)
    check('右键空白菜单不再出现「移动选中 N 个节点…」',
      !labels.some((l) => (l || '').includes('移动选中')), JSON.stringify(labels))
    check('右键空白菜单仍提供「新建节点」', labels.includes('新建节点'), JSON.stringify(labels))

    // ---- 3) 核心：菜单新建节点 → 只有新节点被选中 ----
    const idsBefore = await nodeIds(page)
    const clicked = await clickMenuItem(page, '新建节点')
    check('点击菜单项「新建节点」', clicked)
    const created = await waitFor(page, () => document.querySelectorAll('.react-flow__node').length > 3, 8000)
    check('新建节点已出现在画布', created, JSON.stringify({ before: idsBefore, after: await nodeIds(page) }))
    await sleep(500)
    const idsAfter = await nodeIds(page)
    const newId = idsAfter.find((id) => !idsBefore.includes(id))
    const selectedAfterCreate = await selectedIds(page)
    check('新建后只有新节点被选中（原 bug：A 与新节点同时选中）',
      selectedAfterCreate.length === 1 && selectedAfterCreate[0] === newId,
      JSON.stringify({ newId, selected: selectedAfterCreate }))
    check('旧选中 A 已彻底退出选中态',
      !selectedAfterCreate.includes('node-a'), JSON.stringify(selectedAfterCreate))
    // 落盘校验：新节点真的写进了 _graph.json。
    let saved = false
    for (let i = 0; i < 40 && !saved; i += 1) {
      saved = !!newId && !!readGraph().children?.[newId]
      if (!saved) await sleep(250)
    }
    check('新节点已落盘', saved, JSON.stringify(Object.keys(readGraph().children || {})))

    // 新建会进入标题编辑态：收口，避免影响后面的右键用例。
    await page.keyboard.press('Escape')
    await sleep(250)

    // ---- 4) 反向护栏：右键**节点**仍保留选中（仲裁不能改过头）----
    const rectsAfter = await readRects(page)
    await page.mouse.click(rectsAfter['node-b'].cx, rectsAfter['node-b'].cy)
    await sleep(250)
    await page.mouse.click(rectsAfter['node-b'].cx, rectsAfter['node-b'].cy, { button: 'right' })
    const nodeMenu = await waitFor(page, () =>
      [...document.querySelectorAll('[data-tm-context-menu-label]')]
        .some((e) => e.getAttribute('data-tm-context-menu-label') === '进入节点'), 6000)
    check('右键节点呼出节点菜单', nodeMenu, JSON.stringify(await menuLabels(page)))
    check('右键节点后该节点仍选中',
      JSON.stringify(await selectedIds(page)) === '["node-b"]', JSON.stringify(await selectedIds(page)))
    await page.keyboard.press('Escape')
    await sleep(250)

    // ---- 5) 反向护栏：框选矩形内右键 → 多选菜单 + 整批选中保留 ----
    const from = screen(70, 58)    // col2,row2，落在 node-a 内部
    const to = screen(370, 170)    // col12,row7
    await page.keyboard.down('Shift')
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(to.x, to.y, { steps: 16 })
    await sleep(160)
    await page.mouse.up()
    await page.keyboard.up('Shift')
    await sleep(300)
    const rangeSelected = await selectedIds(page)
    check('Shift 框选命中 A/B', JSON.stringify(rangeSelected) === '["node-a","node-b"]',
      JSON.stringify(rangeSelected))
    const gap = screen(200, 100)   // 选区矩形内的空白格
    await page.mouse.click(gap.x, gap.y, { button: 'right' })
    const selectionMenu = await waitFor(page, () =>
      [...document.querySelectorAll('[data-tm-context-menu-label]')]
        .some((e) => (e.getAttribute('data-tm-context-menu-label') || '').includes('选中')), 6000)
    check('框选矩形内右键呼出多选菜单', selectionMenu, JSON.stringify(await menuLabels(page)))
    check('框选矩形内右键不清选中（整批保留）',
      JSON.stringify(await selectedIds(page)) === '["node-a","node-b"]',
      JSON.stringify(await selectedIds(page)))
    await page.keyboard.press('Escape')
    await sleep(250)

    // ---- 6) 二次回归：多选后再右键空白 → 仍必须归零 ----
    // 换一个仍然空白的落点：前面「新建节点」恰好建在 blank 上，再右键那里就是右键节点了。
    const blank2 = screen(240, 330)
    await page.mouse.click(blank2.x, blank2.y, { button: 'right' })
    const paneMenu2 = await waitFor(page, () =>
      [...document.querySelectorAll('[data-tm-context-menu-label]')]
        .some((e) => e.getAttribute('data-tm-context-menu-label') === '新建节点'), 6000)
    check('二次右键落点确实是空白（出的是画布菜单而非节点菜单）', paneMenu2,
      JSON.stringify(await menuLabels(page)))
    check('多选后右键空白同样清空选中',
      (await selectedIds(page)).length === 0, JSON.stringify(await selectedIds(page)))
    await page.keyboard.press('Escape')
    await sleep(250)

    const failed = results.filter((r) => !r.ok)
    console.log(`\n${failed.length ? 'PANE_CONTEXT_SELECTION_GUI_FAILED' : 'PANE_CONTEXT_SELECTION_GUI_PASSED'} (${results.length - failed.length}/${results.length})`)
    if (failed.length) process.exitCode = 1
  } finally {
    await browser.disconnect()
    if (spawned) spawned.kill()
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
