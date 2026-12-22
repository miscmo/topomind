/**
 * 组 header（统一两段式）端到端 GUI 冒烟。
 *
 * 跑法（项目根目录，源码改动后必须先 npm run build）：
 *   node scripts/verify-node-groups-header-gui.mjs
 *
 * 独立 CDP 端口 9261 + 独立临时工作区 + 独立 Electron profile，绝不复用 9222 / 9260。
 *
 * 夹具与 verify-node-groups-gui.mjs 同构（缺省格子 30×24）：
 *   grp-outer  顶层组；node-a / node-e 是它的成员
 *   grp-inner  嵌套子组（完全落在 outer 内）；node-b 是它的成员
 *   node-c / node-d 组外
 *
 * 覆盖：header 缺省常驻（不依赖 hover）/ 【方案 3】标题区画在显示框内顶部且宽 = 框宽、
 *       直角、无阴影、标题区高度 = 标题行数 × 格高 / 常驻时成员仍可点 /
 *       单击 header 选中组（幂等、不误选成员）/ 角手柄不被 header 盖住 /
 *       按住 header 拖动整组并落盘 / 拖动途中 Esc 回原位零落盘 /
 *       双击 header 标题改名并落盘 /
 *       右键「隐藏标题栏」→ 落盘 showHeader === false → 隐藏且不可命中 →
 *       指针进组浮出（最内层命中）/ 指针移到 header 上不闪没 / 按住 Space 不浮出（空格让给阅读模式）→
 *       右键「显示标题栏」→ 字段消失回到缺省常驻 / 右键 header 不改选中态。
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
const PORT = Number(process.env.TOPOMIND_CDP_PORT || 9261)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-gui-node-groups-header')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = '组头冒烟库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const GRAPH_FILE = path.join(KB_DIR, '_graph.json')
const NODE_IDS = ['node-a', 'node-b', 'node-c', 'node-d', 'node-e', 'node-f']
const HEADER_HEIGHT = 28
/**
 * 【方案 3】缺省格 30×24 ⇒ 标题区**恒占 1 行**（planGroupHeaderBandRows）= 24px；
 * 显示框 = 落盘 frame 向上扩 1 行，header 本体 clamp 到 24px（不再按 28px 算成 2 行）。
 */
const GRID_HEIGHT = 24
const HEADER_ROWS = 1
const BAND_HEIGHT = GRID_HEIGHT * HEADER_ROWS

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readGraph = () => JSON.parse(fs.readFileSync(GRAPH_FILE, 'utf8'))

function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}

function setupWorkDir() {
  if (!ROOT.includes('tm-gui-node-groups-header')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  for (const d of [path.join(WORKDIR, 'kbs'), path.join(WORKDIR, 'logs')]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(WORKDIR, '_config.json'), JSON.stringify({ version: 1 }), 'utf8')
  fs.mkdirSync(KB_DIR, { recursive: true })
  const node = (name, x, y, groupId) => ({
    name, x, y, width: 120, height: 96, ...(groupId ? { groupId } : {}),
  })
  fs.writeFileSync(GRAPH_FILE, JSON.stringify({
    children: {
      'node-a': node('节点 A', 120, 120, 'grp-outer'),
      'node-b': node('节点 B', 420, 120, 'grp-inner'),
      'node-c': node('节点 C', 120, 360),
      'node-d': node('节点 D', 420, 360),
      'node-e': node('节点 E', 90, 96, 'grp-outer'),
      // 【2026-12-16 P4】历史组：成员贴世界原点 ⇒ 组框 row 0 ⇒ header 只能画在框外下方。
      // 放在最右侧（col 40），不与既有断言的几何 / hover 命中面重叠。
      'node-f': node('节点 F', 1200, 0, 'grp-top'),
    },
    edges: [],
    groups: {
      'grp-outer': { name: '第一章', frame: { col: 3, row: 4, columns: 16, rows: 6 }, frameStyle: 'double' },
      'grp-inner': { name: '1.1 基础', frame: { col: 13, row: 4, columns: 6, rows: 6 }, frameStyle: 'double', parentGroupId: 'grp-outer' },
      'grp-top': { name: '贴顶历史组', frame: { col: 40, row: 0, columns: 4, rows: 4 }, frameStyle: 'double' },
    },
    zoom: 1, pan: { x: 0, y: 0 },
  }, null, 2), 'utf8')
  for (const id of NODE_IDS) {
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
  const exe = path.join(electronRoot, 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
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
    try { pages = await browser.pages() } catch { /* 页面切换中 */ }
    for (const candidate of pages) {
      try { if (candidate.url().includes('index.html')) return candidate } catch { /* 同上 */ }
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
    localStorage.setItem('topomind_node_tree_panel_v1', 'collapsed')
  }, WORKDIR)
  await page.reload({ waitUntil: 'networkidle2' })
  await sleep(2200)
  await page.evaluate((name) => {
    const els = [...document.querySelectorAll('*')].filter((e) =>
      e.children.length === 0 && (e.textContent || '').includes(name))
    if (els.length) els[0].parentElement?.click()
  }, KB_NAME)
  return waitFor(page, () => document.querySelectorAll('.react-flow__node').length >= 5, 15000)
}

const readRect = (page, selector) => page.evaluate((sel) => {
  const el = document.querySelector(sel)
  if (!el) return null
  const r = el.getBoundingClientRect()
  return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 }
}, selector)

async function waitStable(page, ids = NODE_IDS) {
  const read = () => page.evaluate((list) => Object.fromEntries(list.map((id) => {
    const el = document.querySelector(`.react-flow__node[data-id="${id}"]`)
    if (!el) return [id, null]
    const r = el.getBoundingClientRect()
    return [id, { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 }]
  })), ids)
  let rects = await read()
  for (let i = 0; i < 30; i += 1) {
    await sleep(200)
    const next = await read()
    const stable = Object.keys(next).every((id) => next[id] && rects[id]
      && Math.abs(next[id].x - rects[id].x) < 0.5 && Math.abs(next[id].y - rects[id].y) < 0.5)
    rects = next
    if (stable) break
  }
  return rects
}

const selectedGroupId = (page) => page.evaluate(() =>
  document.querySelector('[data-tm-group-resize-handle]')?.getAttribute('data-tm-group-id') ?? null)
const selectedNodeIds = (page) => page.evaluate(() =>
  [...document.querySelectorAll('.react-flow__node.selected')].map((el) => el.getAttribute('data-id')))

/** header 的几何 + 显隐 + 样式快照。 */
const headerInfo = (page, id) => page.evaluate((gid) => {
  const el = document.querySelector(`[data-tm-group-header="${gid}"]`)
  if (!el) return null
  const r = el.getBoundingClientRect()
  const cs = getComputedStyle(el)
  return {
    x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2,
    visible: el.getAttribute('data-tm-group-header-visible') === 'true',
    editing: el.getAttribute('data-tm-group-header-editing') === 'true',
    visibility: cs.visibility,
    pointerEvents: cs.pointerEvents,
    borderRadius: cs.borderRadius,
    boxShadow: cs.boxShadow,
    members: el.querySelector('[data-tm-group-header-members]')?.textContent ?? null,
    children: el.querySelector('[data-tm-group-header-children]')?.textContent ?? null,
    label: el.querySelector('[data-tm-node-title-label]')?.textContent ?? null,
  }
}, id)

/** 标题文字矩形的垂直中心（断言 NodeHeader 本体在标题区内垂直居中）。 */
const titleLabelRect = (page, id) => page.evaluate((gid) => {
  const label = document.querySelector(`[data-tm-group-header="${gid}"] [data-tm-node-title-label]`)
  if (!label) return null
  const r = label.getBoundingClientRect()
  return { x: r.x, y: r.y, w: r.width, h: r.height, cy: r.y + r.height / 2 }
}, id)

/** 标题文字的落点（标题右侧已无徽章，落点取标题文字左侧一小段）。 */const titlePointOf = (page, id) => page.evaluate((gid) => {
  const root = document.querySelector(`[data-tm-group-header="${gid}"]`)
  const label = root?.querySelector('[data-tm-node-title-label]')
    ?? root?.querySelector('[data-tm-node-title-group]')
  if (!label) return null
  const r = label.getBoundingClientRect()
  return { x: r.x + Math.min(12, r.width / 2), y: r.y + r.height / 2 }
}, id)

const hitTagAt = (page, x, y) => page.evaluate((px, py) => {
  const el = document.elementFromPoint(px, py)
  if (!el) return null
  return {
    header: !!el.closest('[data-tm-group-header]'),
    resizeHandle: !!el.closest('[data-tm-group-resize-handle]'),
    control: !!el.closest('[data-tm-group-header-control]'),
    node: !!el.closest('.react-flow__node'),
  }
}, x, y)

/** header 描边层 vs 组框描边层的几何 / 线宽 / 颜色快照（门禁用）。 */
const headerLines = (page, id) => page.evaluate((gid) => {
  const root = document.querySelector(`[data-tm-group-header="${gid}"]`)
  const outer = root?.querySelector('[data-tm-group-header-frame]')
  const inner = root?.querySelector('[data-tm-group-header-frame-inner]')
  const frame = document.querySelector(`[data-tm-group-frame][data-tm-group-id="${gid}"]`)
  const frameInner = document.querySelector(`[data-tm-group-frame-inner][data-tm-group-id="${gid}"]`)
  const edge = (el) => {
    if (!el) return null
    const cs = getComputedStyle(el)
    return {
      top: cs.borderTopWidth, left: cs.borderLeftWidth, right: cs.borderRightWidth,
      bottom: cs.borderBottomWidth,
      // 【方案 3】above 只画底边分界线：颜色必须读 borderBottomColor（top / left / right 是 none）
      color: cs.borderBottomColor,
      topColor: cs.borderTopColor,
    }
  }
  const box = (el) => (el ? el.getBoundingClientRect().toJSON() : null)
  return {
    headerOuter: edge(outer),
    headerInner: edge(inner),
    frameOuter: edge(frame),
    frameInner: edge(frameInner),
    headerRect: box(root),
    headerInnerRect: box(inner),
    frameRect: box(frame),
    frameInnerRect: box(frameInner),
  }
}, id)

/** 组外空白落点：紧贴外层框下沿之外（不在任何组框 / header 带 / 节点上）。 */
const blankPoint = async (page) => {
  const outer = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-outer"]')
  if (!outer) return { x: 30, y: 30 }
  return { x: Math.round(outer.x + outer.w / 2), y: Math.round(outer.y + outer.h + 20) }
}

async function main() {
  setupWorkDir()
  const { spawned } = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    const page = await findRendererPage(browser)
    check('隔离测试库构造完成', fs.existsSync(GRAPH_FILE))
    check('进入工作空间并渲染 5 个节点', await enterWorkspace(page))

    const rects = await waitStable(page)
    check('五个节点都可定位', Object.values(rects).every(Boolean), JSON.stringify(rects))
    if (!Object.values(rects).every(Boolean)) return
    check('三个组边框都已渲染（outer / inner / 贴顶历史组）',
      await waitFor(page, () => document.querySelectorAll('[data-tm-group-frame]').length === 3, 8000))
    const outerFrame = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-outer"]')
    const innerFrame = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-inner"]')
    if (!outerFrame || !innerFrame) return

    // ── 1. 缺省常驻：header 恒在 DOM 里且可见，不依赖 hover ──
    const blank0 = await blankPoint(page)
    await page.mouse.move(blank0.x, blank0.y)
    await sleep(500)
    const h0 = await headerInfo(page, 'grp-outer')
    const h1 = await headerInfo(page, 'grp-inner')
    check('两个组 header 都已渲染且默认常驻（指针在组外也可见）',
      !!h0 && !!h1 && h0.visible && h1.visible
      && h0.visibility === 'visible' && h1.visibility === 'visible',
      JSON.stringify({ outer: h0 && { visible: h0.visible, visibility: h0.visibility }, inner: h1 && { visible: h1.visible, visibility: h1.visibility } }))
    if (!h0 || !h1) return
    check('【方案 3】标题区画在显示框内顶部：顶边 = 框顶、宽 = 框宽、左对齐',
      Math.abs(h0.y - outerFrame.y) < 1
      && Math.abs(h0.x - outerFrame.x) < 1
      && Math.abs(h0.w - outerFrame.w) < 1,
      JSON.stringify({ header: { x: h0.x, y: h0.y, w: h0.w }, frame: outerFrame }))
    check('标题区高度 = 1 行格高（24px，恒 1 行，不出现半行也不白占两行）',
      Math.abs(h0.h - BAND_HEIGHT) < 1, String(h0.h))
    const label0 = await titleLabelRect(page, 'grp-outer')
    check('header 本体已 clamp 进 1 行标题区并垂直居中（不再溢出到成员区）',
      !!label0 && label0.h <= HEADER_HEIGHT + 1
      && Math.abs(label0.cy - (h0.y + h0.h / 2)) < 8,
      JSON.stringify({ label: label0, bandCenter: h0.y + h0.h / 2 }))
    check('header 是直角且无阴影', h0.borderRadius === '0px' && h0.boxShadow === 'none',
      `${h0.borderRadius} / ${h0.boxShadow}`)
    check('常驻 header 可命中（elementFromPoint 落在 header 上）',
      (await hitTagAt(page, h0.cx, h0.cy)).header,
      JSON.stringify(await hitTagAt(page, h0.cx, h0.cy)))
    const lines0 = await headerLines(page, 'grp-outer')
    check('标题区分界线与组框外线同色同宽',
      !!lines0.headerOuter && !!lines0.frameOuter
      && lines0.headerOuter.color === lines0.frameOuter.color
      && lines0.headerOuter.bottom === lines0.frameOuter.top,
      JSON.stringify({ header: lines0.headerOuter, frame: lines0.frameOuter }))
    check('标题区上 / 左 / 右不自己画线（那三边就是显示框外线本身）',
      lines0.headerOuter.top === '0px' && lines0.headerOuter.left === '0px'
      && lines0.headerOuter.right === '0px',
      JSON.stringify(lines0.headerOuter))
    check('分界线落在显示框内部（= 框顶 + 标题区高度），不再占组外空间',
      !!lines0.headerRect && !!lines0.frameRect
      && Math.abs(lines0.headerRect.bottom - (lines0.frameRect.top + BAND_HEIGHT)) < 1,
      JSON.stringify({ headerBottom: lines0.headerRect?.bottom, frameTop: lines0.frameRect?.top }))
    check('标题区左右与显示框左右完全对齐（一整圈轮廓）',
      !!lines0.headerRect && !!lines0.frameRect
      && Math.abs(lines0.headerRect.left - lines0.frameRect.left) < 1
      && Math.abs(lines0.headerRect.right - lines0.frameRect.right) < 1,
      JSON.stringify({ header: [lines0.headerRect?.left, lines0.headerRect?.right], frame: [lines0.frameRect?.left, lines0.frameRect?.right] }))
    check('双线样式：标题区内线与组框内线同色同宽',
      !!lines0.headerInner && !!lines0.frameInner
      && lines0.headerInner.color === lines0.frameInner.color
      && lines0.headerInner.bottom === lines0.frameInner.top,
      JSON.stringify({ header: lines0.headerInner, frame: lines0.frameInner }))
    check('标题区内线紧贴分界线下方（留一个 gap，与显示框内线同偏移）',
      !!lines0.headerInnerRect && !!lines0.headerRect
      && Math.abs(lines0.headerInnerRect.top - lines0.headerRect.bottom) < 1
      && Math.abs(lines0.headerInnerRect.left - (lines0.frameRect.left + 3)) < 1,
      JSON.stringify({ headerInner: [lines0.headerInnerRect?.left, lines0.headerInnerRect?.top], headerBottom: lines0.headerRect?.bottom }))

    check('【2026-12-17】组标题不渲染任何数字徽标（成员数 / 子组数徽章已移除，header 只渲染组名）',
      h0.members === null && h0.children === null && h1.members === null && h1.children === null,
      JSON.stringify({ outer: { members: h0.members, children: h0.children }, inner: { members: h1.members, children: h1.children } }))

    // ── 2. header 常驻时成员仍可点 ──
    // node-e 与 node-a 在夹具里重叠：落点取 node-a 右侧不被 node-e 盖住的一段。
    const memberPoint = {
      x: Math.round(rects['node-a'].x + rects['node-a'].w - 14),
      y: Math.round(rects['node-a'].cy),
    }
    await page.mouse.move(memberPoint.x, memberPoint.y)
    await sleep(300)
    check('指针在成员上时 header 仍常驻', (await headerInfo(page, 'grp-outer')).visible)
    await page.mouse.click(memberPoint.x, memberPoint.y)
    await sleep(350)
    check('header 常驻时点成员仍选中成员（组不抢点击）',
      (await selectedNodeIds(page)).includes('node-a') && (await selectedGroupId(page)) === null,
      JSON.stringify({ nodes: await selectedNodeIds(page), group: await selectedGroupId(page) }))
    const blank1 = await blankPoint(page)
    await page.mouse.click(blank1.x, blank1.y)
    await sleep(350)
    check('点组外空白清空节点选中', (await selectedNodeIds(page)).length === 0,
      JSON.stringify(await selectedNodeIds(page)))

    // ── 3. 单击 header → 选中组（幂等、不误选成员）──
    await page.mouse.move(Math.round(rects['node-a'].cx), Math.round(rects['node-a'].cy))
    await sleep(350)
    const tp2 = await titlePointOf(page, 'grp-outer')
    await page.mouse.move(Math.round(tp2.x), Math.round(tp2.y))
    await sleep(250)
    await page.mouse.click(Math.round(tp2.x), Math.round(tp2.y))
    await sleep(450)
    check('单击 header → 进入组选中模态', (await selectedGroupId(page)) === 'grp-outer',
      String(await selectedGroupId(page)))
    check('选中组不会误选组内成员', (await selectedNodeIds(page)).length === 0,
      JSON.stringify(await selectedNodeIds(page)))
    check('选中后 header 仍可见', (await headerInfo(page, 'grp-outer')).visible)
    const linesSel = await headerLines(page, 'grp-outer')
    check('选中态 header 描边跟随组框（同一份 accent 色）',
      !!linesSel.headerOuter && !!linesSel.frameOuter
      && linesSel.headerOuter.color === linesSel.frameOuter.color
      && linesSel.headerInner?.color === linesSel.frameInner?.color,
      JSON.stringify({ header: linesSel.headerOuter?.color, frame: linesSel.frameOuter?.color }))
    await page.mouse.click(Math.round(tp2.x), Math.round(tp2.y))
    await sleep(400)
    check('已选中时再点 header 仍保持选中（幂等，不退出模态）',
      (await selectedGroupId(page)) === 'grp-outer', String(await selectedGroupId(page)))

    // ── 4. 角手柄不被 header 盖住（拉框不能被 header 变成拖组）──
    const nw = await page.evaluate(() => {
      const el = document.querySelector('[data-tm-group-resize-handle][data-tm-group-id="grp-outer"]')
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })
    check('选中后出现 nw 角手柄', !!nw)
    if (nw) {
      const hit = await hitTagAt(page, nw.x, nw.y)
      check('nw 角手柄不被 header 盖住（elementFromPoint 命中手柄）', hit.resizeHandle && !hit.header,
        JSON.stringify(hit))
    }

    // ── 5. 按住 header 拖动整组 + 落盘 ──
    const before = await waitStable(page)
    const graphBefore = readGraph().groups
    const tp3 = await titlePointOf(page, 'grp-outer')
    await page.mouse.move(Math.round(tp3.x), Math.round(tp3.y))
    await sleep(200)
    await page.mouse.down()
    await page.mouse.move(Math.round(tp3.x) + 90, Math.round(tp3.y) + 48, { steps: 12 })
    await sleep(200)
    await page.mouse.up()
    await sleep(900)
    const after = await waitStable(page)
    const moved = (id) => !!before[id] && !!after[id]
      && Math.abs(after[id].x - before[id].x) > 60 && Math.abs(after[id].y - before[id].y) > 40
    check('按住 header 拖动 → 成员 a / b / e 一起移动',
      moved('node-a') && moved('node-b') && moved('node-e'),
      JSON.stringify({ a: [before['node-a'].x, after['node-a'].x], b: [before['node-b'].x, after['node-b'].x] }))
    check('组外节点 c / d 不受影响',
      Math.abs(after['node-c'].x - before['node-c'].x) < 2
      && Math.abs(after['node-d'].y - before['node-d'].y) < 2)
    const outerAfter = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-outer"]')
    const innerAfter = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-inner"]')
    check('外层与子组边框都跟着移动',
      !!outerAfter && !!innerAfter
      && Math.abs(outerAfter.x - outerFrame.x) > 60 && Math.abs(innerAfter.x - innerFrame.x) > 60,
      JSON.stringify({ outer: [outerFrame.x, outerAfter?.x], inner: [innerFrame.x, innerAfter?.x] }))
    const graphAfter = readGraph().groups
    check('落盘：组矩形已写盘',
      graphAfter['grp-outer'].frame.col !== graphBefore['grp-outer'].frame.col
      && graphAfter['grp-inner'].frame.col !== graphBefore['grp-inner'].frame.col,
      JSON.stringify({ before: graphBefore['grp-outer'].frame, after: graphAfter['grp-outer'].frame }))

    // ── 6. 拖动途中 Esc → 回原位、不落盘 ──
    const beforeEsc = await waitStable(page)
    const graphBeforeEsc = readGraph().groups
    const tp4 = await titlePointOf(page, 'grp-outer')
    await page.mouse.move(Math.round(tp4.x), Math.round(tp4.y))
    await sleep(200)
    await page.mouse.down()
    await page.mouse.move(Math.round(tp4.x) + 120, Math.round(tp4.y) + 72, { steps: 12 })
    await sleep(250)
    await page.keyboard.press('Escape')
    await sleep(350)
    await page.mouse.up()
    await sleep(700)
    const afterEsc = await waitStable(page)
    check('拖动途中 Esc → 成员回原位',
      Object.keys(beforeEsc).every((id) => beforeEsc[id] && afterEsc[id]
        && Math.abs(afterEsc[id].x - beforeEsc[id].x) < 2
        && Math.abs(afterEsc[id].y - beforeEsc[id].y) < 2),
      JSON.stringify({ a: [beforeEsc['node-a'].x, afterEsc['node-a'].x] }))
    check('Esc 取消后不落盘（组矩形未被改写）',
      JSON.stringify(readGraph().groups['grp-outer'].frame) === JSON.stringify(graphBeforeEsc['grp-outer'].frame),
      JSON.stringify(readGraph().groups['grp-outer'].frame))
    check('Esc 同时退出组选中模态', (await selectedGroupId(page)) === null,
      String(await selectedGroupId(page)))

    // ── 7. 双击 header 标题 → 改名并落盘 ──
    const blank2 = await blankPoint(page)
    await page.mouse.move(blank2.x, blank2.y)
    await sleep(400)
    await page.mouse.move(Math.round(afterEsc['node-a'].cx), Math.round(afterEsc['node-a'].cy))
    await sleep(400)
    const tp5 = await titlePointOf(page, 'grp-outer')
    await page.mouse.move(Math.round(tp5.x), Math.round(tp5.y))
    await sleep(250)
    await page.mouse.click(Math.round(tp5.x), Math.round(tp5.y), { clickCount: 2, delay: 80 })
    await sleep(600)
    const editing = await page.evaluate(() =>
      !!document.querySelector('[data-tm-group-header="grp-outer"] input'))
    check('双击 header 标题 → 出现改名输入框', editing)
    if (editing) {
      await page.keyboard.down('Control')
      await page.keyboard.press('a')
      await page.keyboard.up('Control')
      await page.keyboard.type('Header-Renamed')
      await page.keyboard.press('Enter')
      await sleep(900)
      check('header 改名已落盘',
        await waitForGraph(() => readGraph().groups['grp-outer'].name === 'Header-Renamed', 10000),
        String(readGraph().groups['grp-outer'].name))
      check('header 标题已刷新为新名字',
        (await headerInfo(page, 'grp-outer')).label === 'Header-Renamed',
        String((await headerInfo(page, 'grp-outer')).label))
    }

    // ── 8. 右键「隐藏标题栏」→ 落盘 showHeader === false → 浮出态 ──
    const blank3 = await blankPoint(page)
    await page.mouse.move(blank3.x, blank3.y)
    await sleep(450)
    await page.mouse.click(blank3.x, blank3.y)
    await sleep(300)
    const stable2 = await waitStable(page)
    const groupBeforeMenu = await selectedGroupId(page)
    const tp6 = await titlePointOf(page, 'grp-outer')
    await page.mouse.move(Math.round(tp6.x), Math.round(tp6.y))
    await sleep(250)
    await page.mouse.click(Math.round(tp6.x), Math.round(tp6.y), { button: 'right' })
    await sleep(550)
    const menu = await page.evaluate(() => {
      const el = document.querySelector('[data-tm-group-menu]')
      if (!el) return null
      const headerItem = el.querySelector('[data-tm-group-menu-header]')
      return {
        groupId: el.getAttribute('data-tm-group-id'),
        rename: !!el.querySelector('[data-tm-group-menu-rename]'),
        dissolve: !!el.querySelector('[data-tm-group-menu-dissolve]'),
        headerPinned: headerItem?.getAttribute('data-tm-group-header-pinned') ?? null,
        headerLabel: headerItem?.textContent ?? null,
      }
    })
    check('右键 header → 组管理菜单出现（含标题栏开关）',
      !!menu && menu.groupId === 'grp-outer' && menu.rename && menu.dissolve
      && menu.headerPinned === 'true' && menu.headerLabel === '隐藏标题栏',
      JSON.stringify(menu))
    check('右键 header 不改变组选中态', (await selectedGroupId(page)) === groupBeforeMenu,
      `${groupBeforeMenu} → ${await selectedGroupId(page)}`)

    // 回归：菜单开着时左键点画布空白必须收起菜单；不能依赖组选中态或画布命中了哪个分支。
    await page.mouse.click(blank3.x, blank3.y)
    await sleep(300)
    check('菜单打开时左键点空白画布 → 组菜单收起',
      await page.evaluate(() => !document.querySelector('[data-tm-group-menu]')))

    // 重新打开，继续验证菜单项本身（点击菜单内仍必须正常工作）。
    const tp6Reopen = await titlePointOf(page, 'grp-outer')
    await page.mouse.move(Math.round(tp6Reopen.x), Math.round(tp6Reopen.y))
    await sleep(250)
    await page.mouse.click(Math.round(tp6Reopen.x), Math.round(tp6Reopen.y), { button: 'right' })
    await sleep(550)
    check('重新右键 header → 组菜单再次出现',
      await waitFor(page, () => !!document.querySelector('[data-tm-group-menu]'), 3000))

    await page.evaluate(() => document.querySelector('[data-tm-group-menu-header]')?.click())
    await sleep(900)
    check('点「隐藏标题栏」→ 落盘 showHeader === false',
      await waitForGraph(() => readGraph().groups['grp-outer'].showHeader === false, 10000),
      JSON.stringify(readGraph().groups['grp-outer'].showHeader))
    check('菜单已收起', await page.evaluate(() => !document.querySelector('[data-tm-group-menu]')))

    // 隐藏态：不可见、不可命中、且与 hover 无关
    await page.mouse.move(blank3.x, blank3.y)
    await sleep(500)
    const hiddenInfo = await headerInfo(page, 'grp-outer')
    check('隐藏后 header 不可见（指针在组外）',
      !hiddenInfo.visible && hiddenInfo.visibility === 'hidden',
      JSON.stringify({ visible: hiddenInfo.visible, visibility: hiddenInfo.visibility }))
    check('隐藏态 header 不可命中（指针不落在 header 上）',
      !(await hitTagAt(page, hiddenInfo.cx, hiddenInfo.cy)).header,
      JSON.stringify(await hitTagAt(page, hiddenInfo.cx, hiddenInfo.cy)))
    check('隐藏不影响内层 header（仍常驻）', (await headerInfo(page, 'grp-inner')).visible)

    // 指针进外层组（不在内层）→ 外层浮出
    const memberPoint2 = {
      x: Math.round(stable2['node-a'].x + stable2['node-a'].w - 14),
      y: Math.round(stable2['node-a'].cy),
    }
    await page.mouse.move(memberPoint2.x, memberPoint2.y)
    await sleep(500)
    check('隐藏后指针进外层组 → 外层 header 浮出', (await headerInfo(page, 'grp-outer')).visible)
    // 指针移到 header 上仍保持浮出（几何 hover 不死锁）
    const tp7 = await titlePointOf(page, 'grp-outer')
    await page.mouse.move(Math.round(tp7.x), Math.round(tp7.y))
    await sleep(450)
    check('隐藏态指针移到 header 上仍保持浮出（不闪没）', (await headerInfo(page, 'grp-outer')).visible)
    // 指针进内层组 → 外层不浮出（最内层命中）
    await page.mouse.move(Math.round(stable2['node-b'].cx), Math.round(stable2['node-b'].cy))
    await sleep(500)
    check('隐藏态指针在内层组 → 外层 header 不浮出（最内层命中）',
      !(await headerInfo(page, 'grp-outer')).visible && (await headerInfo(page, 'grp-inner')).visible,
      JSON.stringify({ outer: (await headerInfo(page, 'grp-outer')).visible, inner: (await headerInfo(page, 'grp-inner')).visible }))

    // 【2026-12-21】Space 已让给画布阅读模式：不再是组层级键，隐藏态 header 不因 Space 浮出。
    await page.mouse.move(blank3.x, blank3.y)
    await sleep(450)
    await page.keyboard.down(' ')
    await sleep(400)
    check('按住 Space 不浮出隐藏的 header（空格已让给阅读模式）',
      !(await headerInfo(page, 'grp-outer')).visible && (await headerInfo(page, 'grp-inner')).visible,
      JSON.stringify({ outer: (await headerInfo(page, 'grp-outer')).visible, inner: (await headerInfo(page, 'grp-inner')).visible }))
    await page.keyboard.up(' ')
    await sleep(450)
    check('松开 Space 后隐藏的 header 仍收起（指针不在组内）',
      !(await headerInfo(page, 'grp-outer')).visible)

    // ── 9. 右键「显示标题栏」→ 字段消失回到缺省常驻 ──
    await page.mouse.move(memberPoint2.x, memberPoint2.y)
    await sleep(450)
    const tp8 = await titlePointOf(page, 'grp-outer')
    await page.mouse.move(Math.round(tp8.x), Math.round(tp8.y))
    await sleep(250)
    await page.mouse.click(Math.round(tp8.x), Math.round(tp8.y), { button: 'right' })
    await sleep(550)
    const menu2 = await page.evaluate(() => {
      const el = document.querySelector('[data-tm-group-menu-header]')
      return el ? { pinned: el.getAttribute('data-tm-group-header-pinned'), label: el.textContent } : null
    })
    check('隐藏态右键菜单项变为「显示标题栏」',
      !!menu2 && menu2.pinned === 'false' && menu2.label === '显示标题栏', JSON.stringify(menu2))
    await page.evaluate(() => document.querySelector('[data-tm-group-menu-header]')?.click())
    await sleep(900)
    check('点「显示标题栏」→ 落盘字段消失（回到缺省，不是写 showHeader: true）',
      await waitForGraph(() => !('showHeader' in readGraph().groups['grp-outer']), 10000),
      JSON.stringify(readGraph().groups['grp-outer'].showHeader ?? null))
    await page.mouse.move(blank3.x, blank3.y)
    await sleep(500)
    check('恢复后 header 重新常驻（指针在组外也可见）', (await headerInfo(page, 'grp-outer')).visible)

    // ── 10. 边框样式联动：切 solid → header 一起变单线，切回 double → 内线恢复 ──
    const tp9 = await titlePointOf(page, 'grp-outer')
    await page.mouse.move(Math.round(tp9.x), Math.round(tp9.y))
    await sleep(250)
    await page.mouse.click(Math.round(tp9.x), Math.round(tp9.y), { button: 'right' })
    await sleep(550)
    await page.evaluate(() => document.querySelector('[data-tm-group-menu-style="solid"]')?.click())
    await sleep(900)
    check('切单线已落盘',
      await waitForGraph(() => readGraph().groups['grp-outer'].frameStyle === 'solid', 10000),
      String(readGraph().groups['grp-outer'].frameStyle))
    const linesSolid = await headerLines(page, 'grp-outer')
    check('单线样式：header 内线消失（与组框同步）',
      linesSolid.headerInner === null && linesSolid.frameInner === null,
      JSON.stringify({ headerInner: linesSolid.headerInner, frameInner: linesSolid.frameInner }))
    check('单线样式：header 外线与组框外线仍同色同宽',
      !!linesSolid.headerOuter && !!linesSolid.frameOuter
      && linesSolid.headerOuter.color === linesSolid.frameOuter.color
      && linesSolid.headerOuter.bottom === linesSolid.frameOuter.top,
      JSON.stringify({ header: linesSolid.headerOuter, frame: linesSolid.frameOuter }))

    const tp10 = await titlePointOf(page, 'grp-outer')
    await page.mouse.move(Math.round(tp10.x), Math.round(tp10.y))
    await sleep(250)
    await page.mouse.click(Math.round(tp10.x), Math.round(tp10.y), { button: 'right' })
    await sleep(550)
    await page.evaluate(() => document.querySelector('[data-tm-group-menu-style="double"]')?.click())
    await sleep(900)
    const linesDouble = await headerLines(page, 'grp-outer')
    check('切回双线：header 内线恢复',
      !!linesDouble.headerInner && !!linesDouble.frameInner
      && linesDouble.headerInner.color === linesDouble.frameInner.color,
      JSON.stringify({ header: linesDouble.headerInner, frame: linesDouble.frameInner }))

    // ── 11. 【2026-12-16】header 永不覆盖本组内容 + 顶到头仍可左右拖 ──
    // 用户报的缺陷：把 header 拖到第 2 行再往上拖 → header 跳进框内盖住内容第一行，
    // 且越界后整条手势被拒绝（连左右都拖不动）。
    const frameOf = (gid) => page.evaluate((id) => {
      const el = document.querySelector(`[data-tm-group-frame][data-tm-group-id="${id}"]`)
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: r.x, y: r.y, w: r.width, h: r.height, top: r.y, bottom: r.y + r.height }
    }, gid)
    const placementOf = (gid) => page.evaluate((id) =>
      document.querySelector(`[data-tm-group-header="${id}"]`)
        ?.getAttribute('data-tm-group-header-placement') ?? null, gid)
    const memberTopOf = (id) => page.evaluate((nid) => {
      const el = document.querySelector(`.react-flow__node[data-id="${nid}"]`)
      return el ? el.getBoundingClientRect().y : null
    }, id)

    const tp11 = await titlePointOf(page, 'grp-outer')
    await page.mouse.move(Math.round(tp11.x), Math.round(tp11.y))
    await sleep(300)
    await page.mouse.down()
    for (let i = 1; i <= 16; i += 1) {
      await page.mouse.move(Math.round(tp11.x), Math.max(3, Math.round(tp11.y - i * 30)))
      await sleep(70)
    }
    await sleep(350)
    const topFrame = await frameOf('grp-outer')
    const topHeader = await headerInfo(page, 'grp-outer')
    const topPlacement = await placementOf('grp-outer')
    check('往上顶到头：标题区仍在显示框内顶部（placement = above）',
      topPlacement === 'above', String(topPlacement))
    check('往上顶到头：标题区底边 = 显示框顶 + 标题区高度（不占组外一像素）',
      !!topFrame && !!topHeader
      && Math.abs(topHeader.y - topFrame.top) < 1
      && Math.abs(topHeader.y + topHeader.h - (topFrame.top + BAND_HEIGHT)) < 1,
      JSON.stringify({ headerTop: topHeader?.y, headerBottom: topHeader ? topHeader.y + topHeader.h : null, frameTop: topFrame?.top }))
    check('往上顶到头：标题区仍完整可见（没有被画布顶部裁掉）',
      !!topHeader && topHeader.y >= 0 && topHeader.h >= BAND_HEIGHT - 1,
      JSON.stringify({ y: topHeader?.y, h: topHeader?.h }))

    // 顶到头之后横向再拖：旧口径整条拒绝，组会彻底卡死。
    const sideY = Math.max(3, Math.round(tp11.y - 16 * 30))
    for (let i = 1; i <= 6; i += 1) {
      await page.mouse.move(Math.round(tp11.x + i * 20), sideY)
      await sleep(70)
    }
    await sleep(350)
    const sideFrame = await frameOf('grp-outer')
    check('顶到头之后左右仍可拖（逐轴钳制，不再整条拒绝）',
      !!sideFrame && !!topFrame && sideFrame.x > topFrame.x + 10
      && Math.abs(sideFrame.y - topFrame.y) < 1,
      JSON.stringify({ before: topFrame && { x: topFrame.x, y: topFrame.y }, after: sideFrame && { x: sideFrame.x, y: sideFrame.y } }))

    await page.mouse.up()
    await sleep(1000)
    check('落盘 row 不低于标题区下限（标题区恒 1 行 ⇒ row ≥ 1，显示框顶到 row 0）',
      await waitForGraph(() => readGraph().groups['grp-outer'].frame.row >= 1, 10000),
      JSON.stringify(readGraph().groups['grp-outer'].frame))
    const restFrame = await frameOf('grp-outer')
    const restHeader = await headerInfo(page, 'grp-outer')
    check('松手后标题区仍在显示框内顶部、未压住本组内容',
      !!restFrame && !!restHeader
      && Math.abs(restHeader.y - restFrame.top) < 1
      && (await placementOf('grp-outer')) === 'above',
      JSON.stringify({ headerTop: restHeader?.y, frameTop: restFrame?.top }))
    const memberTop = await memberTopOf('node-e')
    check('成员第一行仍在标题区下方（没有被标题区遮住）',
      memberTop !== null && !!restFrame && memberTop >= restFrame.top + BAND_HEIGHT - 0.5,
      JSON.stringify({ memberTop, bandBottom: restFrame ? restFrame.top + BAND_HEIGHT : null }))

    // ── 12. 【2026-12-16 P4】header 放置在拖拽会话期间必须冻结 ──
    // 历史组（组框贴世界原点 ⇒ header 画在框外下方）被往下拖到上方有空间的位置时，
    // 旧实现会在**拖拽途中**把 header 从框外下方瞬移到框外上方（跳变 = 框高 + header 高），
    // 用户看到的是「拖着拖着内容第一行突然消失」。现在会话期间冻结，松手落盘后才归位。
    await page.evaluate(() => {
      const host = document.querySelector('[data-tm-canvas-scroll-host]')
      const frame = document.querySelector('[data-tm-group-frame][data-tm-group-id="grp-top"]')
      if (!host || !frame) return
      const hr = host.getBoundingClientRect()
      const fr = frame.getBoundingClientRect()
      host.scrollLeft += fr.left - hr.left - 200
      host.scrollTop += fr.top - hr.top - 200
    })
    await sleep(800)
    const placement0 = await placementOf('grp-top')
    check('历史组（组框贴世界原点）header 画在框外下方（placement = below）',
      placement0 === 'below', String(placement0))

    const tp12 = await titlePointOf(page, 'grp-top')
    if (!tp12) {
      check('拖拽途中 header 放置不翻转（below → below）', false, '找不到历史组 header 标题落点')
      check('松手后 header 归位到显示框内顶部（placement = above）', false, '找不到历史组 header 标题落点')
    } else {
      await page.mouse.move(Math.round(tp12.x), Math.round(tp12.y))
      await sleep(300)
      await page.mouse.down()
      const during = []
      for (let i = 1; i <= 8; i += 1) {
        await page.mouse.move(Math.round(tp12.x), Math.round(tp12.y + i * 30))
        await sleep(90)
        const placement = await placementOf('grp-top')
        const frame = await frameOf('grp-top')
        const header = await headerInfo(page, 'grp-top')
        during.push({
          step: i,
          placement,
          frameTop: frame ? Math.round(frame.top) : null,
          frameBottom: frame ? Math.round(frame.bottom) : null,
          headerTop: header ? Math.round(header.y) : null,
        })
      }
      await sleep(300)
      check('拖拽途中 header 放置不翻转（始终 below）',
        during.length > 0 && during.every((s) => s.placement === 'below'),
        JSON.stringify(during.map((s) => ({ step: s.step, placement: s.placement }))))
      check('拖拽途中 header 始终在框外下方、未压住本组内容',
        during.every((s) => s.headerTop !== null && s.frameBottom !== null && s.headerTop >= s.frameBottom - 1),
        JSON.stringify(during.map((s) => ({ step: s.step, headerTop: s.headerTop, frameBottom: s.frameBottom }))))
      check('拖拽途中组确实在往下走（不是卡住不动）',
        during.length > 1 && during[during.length - 1].frameTop > during[0].frameTop + 20,
        JSON.stringify(during.map((s) => s.frameTop)))

      await page.mouse.up()
      await sleep(1100)
      const placementAfter = await placementOf('grp-top')
      const frameAfter = await frameOf('grp-top')
      const headerAfter = await headerInfo(page, 'grp-top')
      check('松手后 header 归位到显示框内顶部（placement = above）',
        placementAfter === 'above', String(placementAfter))
      check('松手后标题区在显示框内顶部、未压住本组内容',
        !!frameAfter && !!headerAfter
        && Math.abs(headerAfter.y - frameAfter.top) < 1
        && Math.abs(headerAfter.h - BAND_HEIGHT) < 1,
        JSON.stringify({ headerTop: headerAfter?.y, headerH: headerAfter?.h, frameTop: frameAfter?.top }))
      check('历史组落盘 row 已离开顶部（≥ 标题区下限 1）',
        await waitForGraph(() => readGraph().groups['grp-top'].frame.row >= 1, 10000),
        JSON.stringify(readGraph().groups['grp-top'].frame))
    }
  } finally {
    const failed = results.filter((r) => !r.ok)
    console.log(`\n${results.length - failed.length}/${results.length} 通过`)
    console.log(failed.length ? 'NODE_GROUPS_HEADER_GUI_FAILED' : 'NODE_GROUPS_HEADER_GUI_VERIFIED')
    try { await browser.disconnect() } catch { /* 浏览器已退出 */ }
    if (spawned) { try { spawned.kill() } catch { /* 已退出 */ } }
    if (failed.length) process.exitCode = 1
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
