/**
 * 「多选节点菜单 → 删除选中 N 个节点 → 弹窗确认 → 整批删除」端到端 GUI 冒烟。
 *
 * 跑法（项目根目录，源码改动后必须先 npm run build）：
 *   node scripts/verify-batch-delete-gui.mjs
 *
 * 独立 CDP 端口 9247 + 独立临时工作区 + 独立 Electron profile，绝不复用 9222。
 * 覆盖：Shift 多选 → 选区包围盒右键出批量菜单 → 取消不删 → 确认后整批消失、
 * 未选中节点与无关连线保留、目录进回收站、后台落盘与 reload 后仍在。
 */
import puppeteer from 'puppeteer'
import fs from './lib/db-gui-fs.mjs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { importLegacyWorkspace } from './legacy/migrate-legacy.js'
import { closeAllDatabases } from '../electron/db/connection.js'
import { fileURLToPath } from 'node:url'

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.TOPOMIND_CDP_PORT || 9247)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-gui-batch-delete')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = '批量删除测试库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const GRAPH_FILE = path.join(KB_DIR, '_graph.json')
const TRASH_DIR = path.join(WORKDIR, '.trash', 'kbs')
const DELETE_LABEL = '删除选中 2 个节点'

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readGraph = () => JSON.parse(fs.readFileSync(GRAPH_FILE, 'utf8'))

function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}

function setupWorkDir() {
  if (!ROOT.includes('tm-gui-batch-delete')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  for (const d of [path.join(WORKDIR, 'kbs'), path.join(WORKDIR, 'logs')]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(WORKDIR, '_config.json'), JSON.stringify({ version: 1 }), 'utf8')
  fs.mkdirSync(KB_DIR, { recursive: true })
  const node = (name, x, y) => ({ name, x, y, width: 120, height: 96 })
  const edge = (id, source, target) => ({ id, source, target, relation: 'related', weight: 'minor' })
  fs.writeFileSync(GRAPH_FILE, JSON.stringify({
    children: {
      'node-a': node('节点 A', 120, 120),
      'node-b': node('节点 B', 420, 120),
      'node-c': node('节点 C', 120, 360),
      'node-d': node('节点 D', 420, 360),
    },
    // A→B 两端都在选中集合内；C→D 完全外部；A→C 跨界。
    edges: [edge('e-ab', 'node-a', 'node-b'), edge('e-cd', 'node-c', 'node-d'),
      edge('e-ac', 'node-a', 'node-c')],
    zoom: 1, pan: { x: 0, y: 0 },
  }, null, 2), 'utf8')
  for (const id of ['node-a', 'node-b', 'node-c', 'node-d']) {
    fs.mkdirSync(path.join(KB_DIR, id, '_docs'), { recursive: true })
    fs.writeFileSync(path.join(KB_DIR, id, '_docs', 'tree.json'), JSON.stringify({ version: 2, documents: {} }), 'utf8')
  }
  // 旧档自动迁移已从运行时下线：夹具显式调用归档的离线迁移器把造好的目录导入 SQLite。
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
  const exe = process.platform === 'darwin'
    ? (() => {
        const pathTxt = path.join(electronRoot, 'path.txt')
        const rel = fs.existsSync(pathTxt)
          ? fs.readFileSync(pathTxt, 'utf8').trim()
          : 'Electron.app/Contents/MacOS/Electron'
        return path.join(electronRoot, 'dist', rel)
      })()
    : path.join(electronRoot, 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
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
  let lastError = null
  while (deadline > Date.now()) {
    let pages = []
    try { pages = await browser.pages() } catch (e) { lastError = e }
    for (const candidate of pages) {
      try { if (candidate.url().includes('index.html')) return candidate } catch (e) { lastError = e }
    }
    await sleep(300)
  }
  throw new Error('找不到 renderer 页面' + (lastError ? ': ' + lastError.message : ''))
}

async function waitFor(page, fn, timeout = 10000) {
  const end = Date.now() + timeout
  while (end > Date.now()) {
    if (await page.evaluate(fn)) return true
    await sleep(250)
  }
  return false
}

async function waitForGraph(fn, timeout = 12000) {
  const end = Date.now() + timeout
  while (end > Date.now()) {
    try { if (fn()) return true } catch { /* 写入中途的半截 JSON */ }
    await sleep(250)
  }
  return false
}

async function enterWorkspace(page) {
  await page.setViewport({ width: 1400, height: 900 })
  await page.evaluate((dir) => {
    localStorage.setItem('topomind_last_workspace', dir)
    localStorage.setItem('topomind_recent_workspaces', JSON.stringify([{ path: dir, lastOpened: Date.now() }]))
    // 左侧节点树是 absolute 浮层，会盖住画布左侧节点；折叠后鼠标落点才在画布上。
    localStorage.setItem('topomind_node_tree_panel_v1', 'collapsed')
  }, WORKDIR)
  await page.reload({ waitUntil: 'networkidle2' })
  await sleep(2200)
  await page.evaluate((name) => {
    const els = [...document.querySelectorAll('*')].filter((e) =>
      e.children.length === 0 && (e.textContent || '').includes(name))
    if (els.length) els[0].parentElement?.click()
  }, KB_NAME)
  return waitFor(page, () => document.querySelectorAll('.react-flow__node').length >= 4, 15000)
}

const menuLabels = (page) => page.evaluate(() =>
  [...document.querySelectorAll('[data-tm-context-menu-label]')]
    .map((e) => e.getAttribute('data-tm-context-menu-label')))

async function main() {
  setupWorkDir()
  const { spawned } = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    const page = await findRendererPage(browser)
    check('隔离测试库构造完成', fs.existsSync(GRAPH_FILE))
    check('进入工作空间并渲染 4 个节点', await enterWorkspace(page))

    const readRects = () => page.evaluate(() => Object.fromEntries(['node-a', 'node-b', 'node-c', 'node-d'].map((id) => {
      const el = document.querySelector(`.react-flow__node[data-id="${id}"]`)
      if (!el) return [id, null]
      const r = el.getBoundingClientRect()
      return [id, { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 }]
    })))
    // 进房后 viewport 还会随布局稳定再平移一帧；坐标必须等静止后才量，
    // 否则 Shift 点击会落到别的节点上（初次失败的根因）。
    let rects = await readRects()
    for (let i = 0; i < 30; i += 1) {
      await sleep(200)
      const next = await readRects()
      const stable = Object.keys(next).every((id) => next[id] && rects[id]
        && Math.abs(next[id].x - rects[id].x) < 0.5 && Math.abs(next[id].y - rects[id].y) < 0.5)
      rects = next
      if (stable) break
    }
    check('四个节点都可定位', Object.values(rects).every(Boolean), JSON.stringify(rects))
    if (!Object.values(rects).every(Boolean)) return

    // 【2026-12-11 全模式统一】Shift + 拖拽走格区域选区（起手位置不限），
    // 选区矩形（data-tm-cell-range-rect）只在拖拽期间可见，松手即收；
    // regions 状态保留，所以右键落在选区内仍会走 onSelectionContextMenu。
    const box = {
      x1: Math.round(rects['node-a'].x - 20),
      y1: Math.round(rects['node-a'].y - 20),
      x2: Math.round(rects['node-b'].x + rects['node-b'].w + 20),
      y2: Math.round(rects['node-b'].y + rects['node-b'].h + 20),
    }
    await page.keyboard.down('Shift')
    await page.mouse.move(box.x1, box.y1)
    await page.mouse.down()
    await page.mouse.move(box.x2, box.y2, { steps: 14 })
    await sleep(120)
    const rangeRectDuringDrag = await page.evaluate(() =>
      !!document.querySelector('[data-tm-cell-range-rect]'))
    await page.mouse.up()
    await page.keyboard.up('Shift')
    await sleep(350)
    const selected = await page.evaluate(() =>
      [...document.querySelectorAll('.react-flow__node.selected')].map((n) => n.getAttribute('data-id')).sort())
    check('框选 A/B', JSON.stringify(selected) === '["node-a","node-b"]', JSON.stringify(selected))
    check('拖拽中格区域选区已挂载', rangeRectDuringDrag)
    check('松手后选区矩形已收起', await page.evaluate(() =>
      !document.querySelector('[data-tm-cell-range-rect]')))

    // 右键落在包围盒内、两节点之间的空隙：只有 onSelectionContextMenu 接得到事件。
    const between = {
      x: Math.round((rects['node-a'].x + rects['node-a'].w + rects['node-b'].x) / 2),
      // 避开 A→B 那条水平连线的命中区，同时仍在两节点组成的包围盒内。
      y: Math.round(rects['node-a'].y + 12),
    }
    const openSelectionMenu = async () => {
      await waitFor(page, () => document.querySelectorAll('[data-context-menu-item]').length === 0, 6000)
      await sleep(200)
      await page.mouse.click(between.x, between.y, { button: 'right' })
      return waitFor(page, () => !!document.querySelector('[data-tm-context-menu-label]'), 6000)
    }

    const opened = await openSelectionMenu()
    const labels = await menuLabels(page)
    check('选区包围盒右键出批量菜单', opened && labels.includes(DELETE_LABEL), JSON.stringify(labels))
    check('批量菜单不含单删项', !labels.includes('删除节点'), JSON.stringify(labels))
    if (!labels.includes(DELETE_LABEL)) return

    // 取消确认：菜单先关，弹窗出现，节点与磁盘保持原状。
    await page.evaluate((label) => {
      document.querySelector(`[data-tm-context-menu-label="${label}"]`)?.click()
    }, DELETE_LABEL)
    check('删除弹出确认框', await waitFor(page, () =>
      document.querySelector('[role="dialog"]')?.textContent?.includes('删除选中节点'), 6000))
    const dialogText = await page.evaluate(() => document.querySelector('[role="dialog"]')?.textContent ?? '')
    check('确认文案含数量与回收站提示', dialogText.includes('选中的 2 个节点') && dialogText.includes('回收站'),
      dialogText)
    await page.evaluate(() => {
      const dlg = document.querySelector('[role="dialog"]')
      ;[...(dlg?.querySelectorAll('button') ?? [])].find((b) => (b.textContent || '').trim() === '取消')?.click()
    })
    check('取消后弹窗关闭', await waitFor(page, () => !document.querySelector('[role="dialog"]'), 6000))
    const afterCancel = await page.evaluate(() =>
      [...document.querySelectorAll('.react-flow__node')].map((n) => n.getAttribute('data-id')).sort())
    check('取消后节点仍在', afterCancel.length === 4, JSON.stringify(afterCancel))
    check('取消后磁盘未变化', Object.keys(readGraph().children ?? {}).length === 4)

    // 再开菜单并确认：整批消失，未选中节点与无关连线保留，跨界连线被裁掉。
    check('可再次呼出批量菜单', await openSelectionMenu())
    await page.evaluate((label) => {
      document.querySelector(`[data-tm-context-menu-label="${label}"]`)?.click()
    }, DELETE_LABEL)
    check('再次弹出确认框', await waitFor(page, () =>
      document.querySelector('[role="dialog"]')?.textContent?.includes('删除选中节点'), 6000))
    await page.evaluate(() => {
      const dlg = document.querySelector('[role="dialog"]')
      ;[...(dlg?.querySelectorAll('button') ?? [])].find((b) => (b.textContent || '').trim() === '删除 2 个节点')?.click()
    })
    check('确认后弹窗关闭', await waitFor(page, () => !document.querySelector('[role="dialog"]'), 8000))
    const gone = await waitFor(page, () => document.querySelectorAll('.react-flow__node').length === 2, 12000)
    const remaining = await page.evaluate(() =>
      [...document.querySelectorAll('.react-flow__node')].map((n) => n.getAttribute('data-id')).sort())
    check('整批删除后只剩 C/D', gone && JSON.stringify(remaining) === '["node-c","node-d"]', JSON.stringify(remaining))
    const edgeIds = await page.evaluate(() =>
      [...document.querySelectorAll('.react-flow__edge')].map((e) => e.getAttribute('data-id')).sort())
    check('关联边被裁、外部边保留', JSON.stringify(edgeIds) === '["e-cd"]', JSON.stringify(edgeIds))

    const persisted = await waitForGraph(() => {
      const g = readGraph()
      return Object.keys(g.children ?? {}).length === 2 && (g.edges ?? []).length === 1
    }, 15000)
    const graph = readGraph()
    check('后台落盘：只剩 C/D 与 1 条外部边',
      persisted && !!graph.children['node-c'] && !!graph.children['node-d']
      && (graph.edges ?? []).length === 1, JSON.stringify({ keys: Object.keys(graph.children ?? {}), edges: graph.edges }))
    const trashItems = fs.existsSync(TRASH_DIR)
      ? fs.readdirSync(TRASH_DIR).filter((f) => f.endsWith('.trash.json'))
        .map((f) => JSON.parse(fs.readFileSync(path.join(TRASH_DIR, f), 'utf8')))
      : []
    check('两个节点目录进回收站且带原始位置',
      trashItems.length === 2
      && ['kbs/' + KB_NAME + '/node-a', 'kbs/' + KB_NAME + '/node-b']
        .every((p) => trashItems.some((t) => t.originalPath === p)),
      JSON.stringify(trashItems.map((t) => [t.originalPath, t.label])))

    // 【2026-12-11 全模式统一】Shift 点选不再是「一次加一个」，改用统一的格区域
    // 拖拽选 C/D；选区矩形是 pointer-events:none，右键落在选中节点上会走
    // onNodeContextMenu，节点菜单仍要同时给整批删除与单删。
    const rangeFrom = { x: Math.round(rects['node-c'].x + 10), y: Math.round(rects['node-c'].y + 10) }
    const rangeTo = {
      x: Math.round(rects['node-d'].x + rects['node-d'].w + 10),
      y: Math.round(rects['node-d'].y + rects['node-d'].h + 10),
    }
    await page.keyboard.down('Shift')
    await page.mouse.move(rangeFrom.x, rangeFrom.y)
    await page.mouse.down()
    await page.mouse.move(rangeTo.x, rangeTo.y, { steps: 14 })
    await sleep(120)
    await page.mouse.up()
    await page.keyboard.up('Shift')
    await sleep(350)
    const shiftSelected = await page.evaluate(() =>
      [...document.querySelectorAll('.react-flow__node.selected')].map((n) => n.getAttribute('data-id')).sort())
    await page.mouse.click(rects['node-c'].cx, rects['node-c'].cy, { button: 'right' })
    await waitFor(page, () => !!document.querySelector('[data-tm-context-menu-label]'), 6000)
    const nodeMenuLabels = await menuLabels(page)
    check('格区域多选后节点菜单同时给整批删除与单删',
      JSON.stringify(shiftSelected) === '["node-c","node-d"]'
      && nodeMenuLabels.includes(DELETE_LABEL) && nodeMenuLabels.includes('删除节点'),
      JSON.stringify({ shiftSelected, nodeMenuLabels }))
    await page.keyboard.press('Escape')

    // reload 后仍以磁盘为准（应用回到工作区列表，需要再点进 KB）。
    await page.reload({ waitUntil: 'networkidle2' })
    await sleep(2200)
    await page.evaluate((name) => {
      const els = [...document.querySelectorAll('*')].filter((e) =>
        e.children.length === 0 && (e.textContent || '').includes(name))
      if (els.length) els[0].parentElement?.click()
    }, KB_NAME)
    const afterReload = await waitFor(page, () => document.querySelectorAll('.react-flow__node').length === 2, 15000)
    check('reload 后不回灌已删节点', afterReload,
      await page.evaluate(() => JSON.stringify([...document.querySelectorAll('.react-flow__node')].map((n) => n.getAttribute('data-id')))))
  } finally {
    await browser.disconnect()
    if (spawned) spawned.kill()
  }

  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} 通过`)
  if (failed.length) process.exitCode = 1
}

main().catch((error) => {
  console.error('GUI 验证异常:', error)
  process.exitCode = 1
})
