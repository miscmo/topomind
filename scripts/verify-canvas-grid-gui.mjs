/**
 * 「画布格子定位」最小验证版真机冒烟。
 *
 * 用法（项目根目录执行）：node scripts/verify-canvas-grid-gui.mjs
 *
 * 独立 CDP 端口 9245 + 独立临时工作区 + 独立 Electron profile，绝不复用 9222。
 * 夹具刻意写一个非格点的存量节点 (13,17)：用来同时证明「旧数据不自动吸附」
 * 与「手动拖动后必须吸附到 30×24 格点」这两条相反方向的行为。
 */
import puppeteer from 'puppeteer'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.TOPOMIND_CDP_PORT || 9245)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-gui-canvas-grid')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = '格子测试库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const GRAPH_FILE = path.join(KB_DIR, '_graph.json')
const NODE_ID = 'grid-node'
const CELL_W = 30
const CELL_H = 24
const LEGACY_POS = { x: 13, y: 17 }

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readGraph = () => JSON.parse(fs.readFileSync(GRAPH_FILE, 'utf8'))
// _graph.json 的 children 是扁平结构：位置写的是 x / y，不是 position:{x,y}。
const readDiskPos = () => {
  const c = readGraph().children?.[NODE_ID]
  return c ? { x: Number(c.x ?? 0), y: Number(c.y ?? 0) } : null
}

function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}

function setupWorkDir() {
  if (!ROOT.includes('tm-gui-canvas-grid')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  for (const d of [path.join(WORKDIR, 'kbs'), path.join(WORKDIR, 'logs')]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(WORKDIR, '_config.json'), JSON.stringify({ version: 1 }), 'utf8')
  fs.mkdirSync(KB_DIR, { recursive: true })
  fs.writeFileSync(GRAPH_FILE, JSON.stringify({
    children: {
      [NODE_ID]: { name: '格子节点', kind: 'knowledge', x: LEGACY_POS.x, y: LEGACY_POS.y },
    },
    edges: [], zoom: 1, pan: { x: 0, y: 0 },
  }, null, 2), 'utf8')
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
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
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
  while (Date.now() < deadline) {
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
  while (Date.now() < end) {
    if (await page.evaluate(fn)) return true
    await sleep(250)
  }
  return false
}

async function waitForGraph(fn, timeout = 15000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    try { if (fn()) return true } catch { /* 写入中途的半截 JSON */ }
    await sleep(250)
  }
  return false
}

/** React Flow 节点的 transform 就是落盘 position 的 DOM 投影。 */
async function readNodePos(page, id) {
  return page.evaluate((nodeId) => {
    const n = document.querySelector(`.react-flow__node[data-id="${nodeId}"]`)
    if (!n) return null
    const m = (n.style.transform ?? '').match(/translate\(([-\d.]+)px,\s*([-\d.]+)px\)/)
    return m ? { x: Number(m[1]), y: Number(m[2]) } : null
  }, id)
}

/** 右下角 resize 手柄：选中节点后 NodeResizer 才可见。 */
async function resizeNodeBy(page, id, dx, dy) {
  const center = await page.evaluate((nodeId) => {
    const n = document.querySelector(`.react-flow__node[data-id="${nodeId}"]`)
    if (!n) return null
    const r = n.getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  }, id)
  if (!center) return null
  await page.mouse.click(center.x, center.y)
  await sleep(350)
  const handle = await page.evaluate((nodeId) => {
    const n = document.querySelector(`.react-flow__node[data-id="${nodeId}"]`)
    if (!n) return null
    const all = [...n.querySelectorAll('.react-flow__resize-control')]
    const h = all.find((e) => /bottom/.test(String(e.className)) && /right/.test(String(e.className)))
    if (!h) return { cls: all.map((e) => String(e.className)) }
    const r = h.getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, cls: String(h.className) }
  }, id)
  if (!handle || handle.x === undefined) return handle
  await page.mouse.move(handle.x, handle.y)
  await sleep(120)
  await page.mouse.down()
  await page.mouse.move(handle.x + dx, handle.y + dy, { steps: 14 })
  await sleep(120)
  await page.mouse.up()
  await sleep(900)
  return handle
}

async function readNodeSize(page, id) {
  return page.evaluate((nodeId) => {
    const n = document.querySelector(`.react-flow__node[data-id="${nodeId}"]`)
    if (!n) return null
    const r = n.getBoundingClientRect()
    return {
      w: Number.parseFloat(n.style.width) || r.width,
      h: Number.parseFloat(n.style.height) || r.height,
    }
  }, id)
}

/** 背景 pattern 的宽高会乘上 viewport zoom，所以按当前 scale 反推期望值。 */
async function readBackground(page) {
  return page.evaluate(() => {
    const svg = document.querySelector('.react-flow__background')
    if (!svg) return null
    const pattern = svg.querySelector('pattern')
    const line = svg.querySelector('.react-flow__background-pattern')
    const vp = document.querySelector('.react-flow__viewport')?.style.transform ?? ''
    const m = vp.match(/scale\(([-\d.]+)\)/)
    return {
      width: Number(pattern?.getAttribute('width') ?? Number.NaN),
      height: Number(pattern?.getAttribute('height') ?? Number.NaN),
      cls: String(line?.getAttribute('class') ?? ''),
      zoom: m ? Number(m[1]) : 1,
      rectCount: svg.querySelectorAll('rect').length,
    }
  })
}

async function dragNodeBy(page, id, dx, dy) {
  const center = await page.evaluate((nodeId) => {
    const n = document.querySelector(`.react-flow__node[data-id="${nodeId}"]`)
    if (!n) return null
    const r = n.getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  }, id)
  if (!center) return false
  await page.mouse.move(center.x, center.y)
  await sleep(120)
  await page.mouse.down()
  await page.mouse.move(center.x + dx, center.y + dy, { steps: 14 })
  await sleep(120)
  await page.mouse.up()
  await sleep(900)
  return true
}

async function readDragProbe(page, id) {
  return page.evaluate((nodeId) => {
    const n = document.querySelector(`.react-flow__node[data-id="${nodeId}"]`)
    if (!n) return null
    const r = n.getBoundingClientRect()
    const el = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
    return {
      insideNode: !!el && n.contains(el),
      nodrag: !!(el && el.closest('.nodrag')),
      hit: el ? `${el.tagName.toLowerCase()}.${String(el.className || '').slice(0, 60)}` : '',
    }
  }, id)
}

/** 节点默认落在 (13,17)，会被左栏盖住；先用画布空白处左键平移挪进可见区。 */
async function ensureNodeVisible(page, id) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const probe = await readDragProbe(page, id)
    if (probe?.insideNode) return probe
    await page.mouse.move(700, 620)
    await sleep(120)
    await page.mouse.down()
    await page.mouse.move(1060, 800, { steps: 12 })
    await sleep(120)
    await page.mouse.up()
    await sleep(500)
  }
  return readDragProbe(page, id)
}

async function enterWorkspace(page) {
  await page.setViewport({ width: 1400, height: 900 })
  await page.evaluate((dir) => {
    localStorage.setItem('topomind_last_workspace', dir)
    localStorage.setItem('topomind_recent_workspaces', JSON.stringify([{ path: dir, lastOpened: Date.now() }]))
    localStorage.removeItem('topomind_node_tree_expanded_v2')
  }, WORKDIR)
  await page.reload({ waitUntil: 'networkidle2' })
  await sleep(2200)
  await page.evaluate((name) => {
    const els = [...document.querySelectorAll('*')].filter((e) =>
      e.children.length === 0 && (e.textContent || '').includes(name))
    if (els.length) els[0].parentElement?.click()
  }, KB_NAME)
  return waitFor(page, () => !!document.querySelector('.react-flow__node[data-id="grid-node"]'), 12000)
}

async function main() {
  setupWorkDir()
  const { spawned } = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    const page = await findRendererPage(browser)

    check('隔离测试库构造完成（存量节点故意落在 13,17）',
      fs.existsSync(GRAPH_FILE) && readDiskPos()?.x === LEGACY_POS.x && readDiskPos()?.y === LEGACY_POS.y)
    check('进入工作空间并渲染测试节点', await enterWorkspace(page))

    const bg = await readBackground(page)
    check('画布背景是 30×24 格线（无点阵、无行列头）',
      !!bg && bg.cls.includes('lines') && bg.zoom > 0
      && Math.abs(bg.width - CELL_W * bg.zoom) < 0.6
      && Math.abs(bg.height - CELL_H * bg.zoom) < 0.6,
      JSON.stringify(bg))

    const loaded = await readNodePos(page, NODE_ID)
    check('存量非格点节点加载后保持原样，绝不自动吸附',
      !!loaded && loaded.x === LEGACY_POS.x && loaded.y === LEGACY_POS.y,
      JSON.stringify({ loaded, disk: readDiskPos() }))

    const probe = await ensureNodeVisible(page, NODE_ID)
    const before = await readNodePos(page, NODE_ID)
    const dragged = await dragNodeBy(page, NODE_ID, 110, 70)
    const after = await readNodePos(page, NODE_ID)
    check('节点仍可正常拖动', dragged && !!before && !!after
      && (before.x !== after.x || before.y !== after.y),
      JSON.stringify({ probe, before, after }))
    check('手动拖动后左上角落在 30×24 格点',
      !!after && Number.isInteger(after.x / CELL_W) && Number.isInteger(after.y / CELL_H),
      JSON.stringify(after))

    const saved = await waitForGraph(() => {
      const p = readDiskPos()
      return !!p && (p.x !== LEGACY_POS.x || p.y !== LEGACY_POS.y)
    }, 15000)
    const diskAfter = readDiskPos()
    check('松手后吸附坐标落盘，13,17 被格子坐标替换',
      saved && !!diskAfter
      && Number.isInteger(diskAfter.x / CELL_W) && Number.isInteger(diskAfter.y / CELL_H),
      JSON.stringify({ saved, diskAfter }))

    const handle = await resizeNodeBy(page, NODE_ID, 65, 53)
    const sizeAfter = await readNodeSize(page, NODE_ID)
    check('手动 resize 后宽高是 30×24 的整数倍',
      !!handle?.x && !!sizeAfter
      && Number.isInteger(Math.round(sizeAfter.w) / CELL_W)
      && Number.isInteger(Math.round(sizeAfter.h) / CELL_H),
      JSON.stringify({ handle, sizeAfter }))
  } finally {
    browser.disconnect()
    if (spawned) spawned.kill()
  }

  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
  if (failed.length) {
    console.log('FAILED: ' + failed.map((f) => f.name).join(' | '))
    process.exitCode = 1
  } else {
    console.log('CANVAS_GRID_GUI_VERIFIED')
  }
}

main().catch((e) => {
  console.error('GUI_VERIFY_ERROR', e)
  process.exitCode = 1
})
