/**
 * 「节点正文文档」端到端 GUI 冒烟。
 *
 * 用法（项目根目录执行）：
 *   node scripts/verify-node-body-gui.mjs
 *
 * 行为：
 *   - 独立 CDP 端口 9243 + 独立临时工作区 + 独立 Electron profile，绝不复用 9222。
 *   - 每次运行重建最小知识库：一个没有任何文档的节点，用来验证「首次创建」这条
 *     最容易断掉的链路（懒创建的入口不能藏在只有创建后才出现的正文区里）。
 *
 * 覆盖：初始无正文区 → 右键常驻入口 → 懒创建并写回 _graph.json → 文档节点
 *       默认只展示只读正文（无标题栏 /「节点正文」文字 / 编辑按钮）→ 左栏画布设置
 *       「选中节点」分区切换标题显隐 / 标题栏横竖排布并落盘 → 右栏保存后镜像刷新 →
 *       reload 后恢复 →
 *       节点尺寸按格子整数倍落盘、重开知识库尺寸保持（auto 自适应已下线）→
 *       普通节点与文档节点正文区都能按住直接拖动、位置落盘且重开保持 →
 *       右键「移除节点正文」清指针但不删文档、卡片回退为只有 header 的普通节点，
 *       刷新不回弹，再次添加复用同一篇文档且原正文不丢。
 *       夹具会先收起左栏、必要时把节点拖出左栏覆盖宽度，避免把
 *       「鼠标落在左栏上」误判成「节点拖不动」。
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
const PORT = Number(process.env.TOPOMIND_CDP_PORT || 9243)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-gui-node-body')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = '正文测试库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const GRAPH_FILE = path.join(KB_DIR, '_graph.json')
const DOCS_DIR = path.join(KB_DIR, 'body-node', '_docs')
const TREE_FILE = path.join(DOCS_DIR, 'tree.json')
const NODE_ID = 'body-node'
const MARKER = 'NODE_BODY_SYNC_MARKER_8848'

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
  if (!ROOT.includes('tm-gui-node-body')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  for (const d of [path.join(WORKDIR, 'kbs'), path.join(WORKDIR, 'logs')]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(WORKDIR, '_config.json'), JSON.stringify({ version: 1 }), 'utf8')
  fs.mkdirSync(KB_DIR, { recursive: true })
  fs.writeFileSync(GRAPH_FILE, JSON.stringify({
    // 4 列 × 10 行 = 120 × 240（缺省格子 30 × 24），竖长节点，贴近真实使用场景。
    // 带多表情，用来断言竖版里「多个装饰沿主轴竖排」与宽松/紧张策略。
    children: { [NODE_ID]: {
      name: '正文节点', kind: 'knowledge', x: 0, y: 0, width: 120, height: 240,
      emojis: ['🧭', '⭐', '🚀'],
    } },
    edges: [], zoom: 1, pan: { x: 0, y: 0 },
  }, null, 2), 'utf8')
  // 空 manifest：节点没有任何文档，强制走「新建主文档」分支而非复用分支。
  fs.mkdirSync(DOCS_DIR, { recursive: true })
  fs.writeFileSync(TREE_FILE, JSON.stringify({ version: 2, documents: {} }, null, 2), 'utf8')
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

async function waitFor(page, fn, timeout = 10000, ...args) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await page.evaluate(fn, ...args)) return true
    await sleep(250)
  }
  return false
}

async function waitForGraph(fn, timeout = 12000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    try { if (fn()) return true } catch { /* 写入中途的半截 JSON */ }
    await sleep(250)
  }
  return false
}

/** React Flow 节点的 transform 就是落盘 position 的 DOM 投影，与 viewport pan/zoom 无关。 */
async function readNodeTransform(page, id) {
  return page.evaluate((nodeId) =>
    document.querySelector(`.react-flow__node[data-id="${nodeId}"]`)?.style.transform ?? null, id)
}

/** 节点中心按下并真实拖动手势：坐标一律实时读取，绝不硬编码。 */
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

/** 拖动失效时的现场：只读闸门、命中元素、nodrag 祖先链。 */
async function readDragProbe(page, id) {
  return page.evaluate((nodeId) => {
    const canvas = document.querySelector('[data-tm-canvas-readonly]')
    const n = document.querySelector(`.react-flow__node[data-id="${nodeId}"]`)
    if (!n) return null
    const r = n.getBoundingClientRect()
    const el = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
    return {
      readonly: canvas?.getAttribute('data-tm-canvas-readonly') ?? '',
      reason: canvas?.getAttribute('data-tm-canvas-readonly-reason') ?? '',
      zoom: canvas?.getAttribute('data-tm-canvas-zoom-percent') ?? '',
      hidden: canvas?.getAttribute('data-tm-canvas-readonly-hidden') ?? '',
      hit: el ? `${el.tagName.toLowerCase()}.${String(el.className || '').slice(0, 80)}` : '',
      nodrag: !!(el && el.closest('.nodrag')),
      insideNode: !!el && n.contains(el),
      transform: n.style.transform,
    }
  }, id)
}

/**
 * 夹具默认节点落在 (0,0)，会被左栏面板盖住；此时 page.mouse 的真实手势
 * 打在左栏上，测出来的「拖不动」是假象。
 * 【2026-12-13】自由画布下线后左键拖空白只写 scroll，且滚动 0 位已是世界原点，
 * 没法再靠平移镜头把节点挪出浮层（与 verify-canvas-grid-gui.mjs 同款修法）：
 * 改为收起左栏，再把节点拖出左栏覆盖宽度，否则后面重新打开画布设置页时
 * 又会盖住节点，选中 / 标题排版断言全部失效。
 */
async function ensureNodeVisible(page, id) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const probe = await readDragProbe(page, id)
    if (probe?.insideNode) return probe
    await page.evaluate(() => document.querySelector('[data-tm-left-dock-collapse]')?.click())
    await sleep(400)
  }
  const probe = await readDragProbe(page, id)
  if (probe?.insideNode) await dragNodeBy(page, id, 360, 80)
  return readDragProbe(page, id)
}

async function enterWorkspace(page) {
  await page.setViewport({ width: 1400, height: 900 })
  await page.evaluate((dir) => {
    localStorage.setItem('topomind_last_workspace', dir)
    localStorage.setItem('topomind_recent_workspaces', JSON.stringify([{ path: dir, lastOpened: Date.now() }]))
    // 文档列表侧栏产品默认折叠；本用例要断言「节点正文」徽标，夹具里显式展开。
    localStorage.setItem('topomind_detail_sidebar_collapsed', 'false')
  }, WORKDIR)
  await page.reload({ waitUntil: 'networkidle2' })
  await sleep(2200)
  await page.evaluate((name) => {
    const els = [...document.querySelectorAll('*')].filter((e) =>
      e.children.length === 0 && (e.textContent || '').includes(name))
    if (els.length) els[0].parentElement?.click()
  }, KB_NAME)
  return waitFor(page, () => !!document.querySelector('.react-flow__node[data-id="body-node"]'), 12000)
}

/** 与 verify-linked-documents-gui.mjs 同款：合成 contextmenu 走 React Flow 的 onNodeContextMenu。 */
async function openNodeMenu(page) {
  await page.evaluate((id) => {
    const n = document.querySelector(`.react-flow__node[data-id="${id}"]`)
    if (!n) return
    const r = n.getBoundingClientRect()
    n.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, button: 2, buttons: 2,
      clientX: Math.round(r.x + r.width / 2), clientY: Math.round(r.y + r.height / 2),
    }))
  }, NODE_ID)
  await sleep(450)
}

/**
 * 幂等打开左栏「画布设置」。P4 后节点排版（标题显隐 / 横竖排布）的唯一入口是
 * 这里的「选中节点」分区，节点上方的浮动工具条已整体下线。打开前必须先判断
 * 目标页是否已展开，否则二次点击会把面板收起来。
 */
async function openCanvasSettings(page) {
  await page.evaluate(() => {
    const rail = document.querySelector('[data-tm-nav-rail-root]')
    if (rail?.getAttribute('data-tm-nav-rail-visible') === 'false') {
      document.querySelector('button[aria-label="展开全局导航栏"]')?.click()
    }
  })
  const tabReady = await waitFor(page,
    () => !!document.querySelector('[data-tm-left-dock-tab="canvasSettings"]'), 8000)
  if (!tabReady) return false
  await page.evaluate(() => {
    if (!document.querySelector('[data-tm-left-dock-panel="canvasSettings"]')) {
      document.querySelector('[data-tm-left-dock-tab="canvasSettings"]')?.click()
    }
  })
  return waitFor(page, () => !!document.querySelector('[data-tm-selected-node-settings]'), 8000)
}

/** 收起画布设置，避免浮层挡住后面用真实鼠标操作节点的断言。 */
async function closeCanvasSettings(page) {
  await page.evaluate(() => {
    if (document.querySelector('[data-tm-left-dock-panel="canvasSettings"]')) {
      document.querySelector('[data-tm-left-dock-tab="canvasSettings"]')?.click()
    }
  })
  return waitFor(page, () => !document.querySelector('[data-tm-left-dock-panel="canvasSettings"]'), 4000)
}

/** 让「选中节点」分区拿到选中集合：真实单击优先，被浮层挡住时用合成事件兜底。 */
async function selectNodeInSettings(page) {
  const center = await page.evaluate((id) => {
    const n = document.querySelector(`.react-flow__node[data-id="${id}"]`)
    if (!n) return null
    const r = n.getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  }, NODE_ID)
  if (center) {
    await page.mouse.click(center.x, center.y)
    await sleep(300)
  }
  if (await waitFor(page, () => document.querySelector('[data-tm-selected-node-settings]')
    ?.getAttribute('data-tm-selected-node-count') === '1', 4000)) return true
  await page.evaluate((id) => {
    const n = document.querySelector(`.react-flow__node[data-id="${id}"]`)
    n?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    n?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  }, NODE_ID)
  return waitFor(page, () => document.querySelector('[data-tm-selected-node-settings]')
    ?.getAttribute('data-tm-selected-node-count') === '1', 6000)
}

/** 只读模式 / 未选中时按钮会 disabled，点不动要让断言如实失败而不是静默跳过。 */
const clickSettingsButton = (page, sel) => page.evaluate((s) => {
  const btn = document.querySelector(s)
  if (!btn || btn.disabled) return false
  btn.click()
  return true
}, sel)

async function main() {
  setupWorkDir()
  const { spawned } = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    const page = await findRendererPage(browser)

    check('隔离测试库构造完成', fs.existsSync(GRAPH_FILE) && fs.existsSync(TREE_FILE))
    check('进入工作空间并渲染测试节点', await enterWorkspace(page))

    const initial = await page.evaluate(() => ({
      hasBody: !!document.querySelector('[data-tm-node-body]'),
      hasTitle: !!document.querySelector('[data-tm-node-title]'),
    }))
    const graphBefore = readGraph()
    check('初始节点没有正文区（懒创建，不给历史节点凭空造文档）',
      !initial.hasBody && !graphBefore.children[NODE_ID]?.primaryDocumentId,
      JSON.stringify({ initial, pointer: graphBefore.children[NODE_ID]?.primaryDocumentId ?? null }))
    check('普通节点标题仍常驻（隐藏标题只作用于带正文的文档节点）', initial.hasTitle,
      JSON.stringify(initial))

    // 基线：无正文的普通节点本来就能按住直接拖。后面文档节点的拖动断言必须
    // 与它对照，才能区分「画布级禁拖」和「正文预览层吞掉手势」两类问题。
    const plainProbe = await ensureNodeVisible(page, NODE_ID)
    const plainBefore = await readNodeTransform(page, NODE_ID)
    const plainDragged = await dragNodeBy(page, NODE_ID, 110, 70)
    const plainAfter = await readNodeTransform(page, NODE_ID)
    check('普通节点（无正文）可直接拖动', plainDragged && !!plainBefore && plainBefore !== plainAfter,
      JSON.stringify({ plainBefore, plainAfter, plainProbe }))
    await dragNodeBy(page, NODE_ID, -110, -70)

    // --- 标题栏横竖排布（titleLayout）：由左栏「画布设置 → 选中节点」手动指定，历史数据缺省横版 ---
    // 这一段放在「添加节点正文」之前，测的是只有 header 的普通节点：无高度钳制、h-full。
    const settingsReady = await openCanvasSettings(page)
    const nodeSelected = settingsReady && await selectNodeInSettings(page)
    const layoutControlsReady = nodeSelected && await waitFor(page, () =>
      !!document.querySelector('[data-tm-selected-node-layout-horizontal]')
      && !!document.querySelector('[data-tm-selected-node-layout-vertical]'), 8000)
    const readLayout = () => page.evaluate(() => {
      const root = document.querySelector('.react-flow__node[data-id="body-node"] [data-tm-card-anchor]')
      const title = document.querySelector('.react-flow__node[data-id="body-node"] [data-tm-node-title]')
      return {
        layout: root?.getAttribute('data-tm-node-layout') ?? '',
        direction: title ? getComputedStyle(title).flexDirection : '',
      }
    })
    // 三段布局的真实几何：用来断言文本居中、多表情/多徽章沿主轴排、装饰段可伸缩。
    const readTitleGeometry = () => page.evaluate(() => {
      const q = (sel) => document.querySelector(`.react-flow__node[data-id="body-node"] ${sel}`)
      const rect = (el) => {
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 }
      }
      const group = q('[data-tm-node-title-group]')
      const leading = q('[data-tm-node-title-leading]')
      const trailing = q('[data-tm-node-title-trailing]')
      const emojis = q('[data-tm-node-title-emojis]')
      return {
        group: rect(group), label: rect(q('[data-tm-node-title-label]')),
        emojiDirection: emojis ? getComputedStyle(emojis).flexDirection : '',
        emojiRects: emojis ? [...emojis.children].map(rect) : [],
        leadingDirection: leading ? getComputedStyle(leading).flexDirection : '',
        leadingFlex: leading ? { grow: getComputedStyle(leading).flexGrow, basis: getComputedStyle(leading).flexBasis } : null,
        trailingDirection: trailing ? getComputedStyle(trailing).flexDirection : '',
        trailingFlex: trailing ? { grow: getComputedStyle(trailing).flexGrow, basis: getComputedStyle(trailing).flexBasis } : null,
        trailingRects: trailing ? [...trailing.children].map(rect) : [],
      }
    })
    const horizontalBaseline = await readLayout()
    check('历史节点缺省横版，标题栏主轴为 row',
      layoutControlsReady && horizontalBaseline.layout === 'horizontal'
        && horizontalBaseline.direction === 'row',
      JSON.stringify({ layoutControlsReady, horizontalBaseline }))

    const hGeo = await readTitleGeometry()
    check('横版：多个表情横排、两侧装饰段可等分余量、标题水平居中',
      hGeo.emojiDirection === 'row' && hGeo.leadingDirection === 'row'
        && hGeo.trailingDirection === 'row' && hGeo.emojiRects.length === 3
        && hGeo.emojiRects.every(r => Math.abs(r.y - hGeo.emojiRects[0].y) < 2)
        && hGeo.leadingFlex?.grow === '1' && hGeo.trailingFlex?.grow === '1'
        && hGeo.group && hGeo.label
        && Math.abs(hGeo.label.cx - hGeo.group.cx) < hGeo.group.w * 0.3,
      JSON.stringify(hGeo))

    // 零多余留白：宽度的每一像素都必须交给文字或装饰，不能被 gap / 预留位偷走。
    // 用超长临时文本把标题段压到可用宽度上限，再核算宽度账（同步恢复原文）。
    const spaceProbe = await page.evaluate(() => {
      const q = (sel) => document.querySelector(`.react-flow__node[data-id="body-node"] ${sel}`)
      const group = q('[data-tm-node-title-group]')
      const label = q('[data-tm-node-title-label]')
      const leading = q('[data-tm-node-title-leading]')
      const trailing = q('[data-tm-node-title-trailing]')
      if (!group || !label || !leading || !trailing) return null
      const original = label.textContent
      label.textContent = '标题宽度压力测试'.repeat(16)
      const cs = getComputedStyle(group)
      const w = (el) => el.getBoundingClientRect().width
      const out = {
        padL: parseFloat(cs.paddingLeft), padR: parseFloat(cs.paddingRight),
        colGap: parseFloat(cs.columnGap), rowGap: parseFloat(cs.rowGap),
        groupW: w(group), labelW: w(label), leadingW: w(leading), trailingW: w(trailing),
      }
      label.textContent = original
      return out
    })
    const wasted = spaceProbe && spaceProbe.groupW - spaceProbe.padL - spaceProbe.padR
      - spaceProbe.labelW - spaceProbe.leadingW - spaceProbe.trailingW
    check('标题栏零多余留白：仅 2px 内边距、无段间 gap，宽度全给文字与装饰',
      !!spaceProbe && spaceProbe.padL <= 2 && spaceProbe.padR <= 2
        && spaceProbe.colGap === 0 && spaceProbe.rowGap === 0
        && Math.abs(wasted) < 2,
      JSON.stringify({ spaceProbe, wasted }))

    const verticalClicked = await clickSettingsButton(page, '[data-tm-selected-node-layout-vertical]')
    const verticalDom = await waitFor(page, () => {
      const root = document.querySelector('.react-flow__node[data-id="body-node"] [data-tm-card-anchor]')
      const title = document.querySelector('.react-flow__node[data-id="body-node"] [data-tm-node-title]')
      return root?.getAttribute('data-tm-node-layout') === 'vertical'
        && !!title && getComputedStyle(title).flexDirection === 'column'
    }, 8000)
    const verticalDisk = await waitForGraph(() =>
      readGraph().children[NODE_ID]?.style?.titleLayout === 'vertical')
    check('切换竖版后主轴为 column 且配置落盘', verticalClicked && verticalDom && verticalDisk,
      JSON.stringify({ verticalClicked, verticalDom, verticalDisk }))

    const vGeo = await readTitleGeometry()
    const emojiStacked = vGeo.emojiRects.length === 3
      && vGeo.emojiRects.every((r, i) => i === 0 || r.y > vGeo.emojiRects[i - 1].y + 1)
      && vGeo.emojiRects.every(r => Math.abs(r.x - vGeo.emojiRects[0].x) < 2)
    // 夹具此刻还没有任何文档，「徽章段」可能为空；此时只断言容器主轴与
    // 多个表情的真实堆叠，容器方向为 column 即可保证多个徽章同样竖排。
    check('竖版：多个表情竖直堆叠，两侧装饰段主轴同为 column（多徽章同规则）',
      vGeo.emojiDirection === 'column' && emojiStacked
        && vGeo.leadingDirection === 'column' && vGeo.trailingDirection === 'column',
      JSON.stringify({ emojiStacked, trailingCount: vGeo.trailingRects.length, vGeo }))
    check('竖版：文本上下居中（标题段中心贴合标题栏中心）',
      !!vGeo.group && !!vGeo.label
        && Math.abs(vGeo.label.cy - vGeo.group.cy) < vGeo.group.h * 0.25,
      JSON.stringify({ groupCy: vGeo.group?.cy, labelCy: vGeo.label?.cy, groupH: vGeo.group?.h }))
    const zeroBasis = (v) => v === '0px' || v === '0%' || v === '0'
    check('宽松/紧张策略由两侧等分弹性段承担（纯 flex，无 JS 测量）',
      vGeo.leadingFlex?.grow === '1' && vGeo.trailingFlex?.grow === '1'
        && zeroBasis(vGeo.leadingFlex?.basis) && zeroBasis(vGeo.trailingFlex?.basis),
      JSON.stringify({ leading: vGeo.leadingFlex, trailing: vGeo.trailingFlex }))
    // 夹具此刻徽章段为空，直接往真实容器塞两个探针元素，量它们的排布方向。
    // 下一次 enterWorkspace 会 reload，探针自然消失，不影响后续断言。
    const badgeProbe = await page.evaluate(() => {
      const trailing = document.querySelector('.react-flow__node[data-id="body-node"] [data-tm-node-title-trailing]')
      if (!trailing) return null
      const make = (text) => {
        const d = document.createElement('div')
        d.textContent = text
        d.style.cssText = 'width:14px;height:14px;font-size:9px;display:flex;align-items:center;justify-content:center;'
        trailing.appendChild(d)
        return d.getBoundingClientRect()
      }
      const a = make('1')
      const b = make('2')
      return { dy: b.y - a.y, dx: Math.abs(b.x - a.x) }
    })
    check('竖版：多个徽章在真实徽章段里竖直堆叠（不再并列横排）',
      !!badgeProbe && badgeProbe.dy > 5 && badgeProbe.dx < 2, JSON.stringify(badgeProbe))

    check('reload 后重新进入工作空间', await enterWorkspace(page))
    const layoutAfterReload = await readLayout()
    check('reload 后竖版不丢（读盘白名单放行 titleLayout）',
      layoutAfterReload.layout === 'vertical' && layoutAfterReload.direction === 'column',
      JSON.stringify(layoutAfterReload))

    // 还原横版，避免污染后续「文档节点默认只显示正文」等断言。
    // reload 后左栏回到默认页，必须重新打开画布设置并重新选中节点。
    const restoreReady = await openCanvasSettings(page)
    const restoreSelected = restoreReady && await selectNodeInSettings(page)
    const restoredClicked = restoreSelected
      && await clickSettingsButton(page, '[data-tm-selected-node-layout-horizontal]')
    const restored = await waitForGraph(() =>
      readGraph().children[NODE_ID]?.style?.titleLayout === 'horizontal')
    check('可切回横版并落盘', restoredClicked && restored,
      JSON.stringify({ restoreReady, restoreSelected, restoredClicked, restored }))
    // 后面「添加节点正文」到拖动都用真实鼠标，先把设置浮层收起来。
    await closeCanvasSettings(page)

    await openNodeMenu(page)
    const labels = await page.evaluate(() =>
      [...document.querySelectorAll('[data-tm-context-menu-label]')]
        .map((e) => e.getAttribute('data-tm-context-menu-label')))
    check('节点右键菜单含常驻的「添加节点正文并编辑」',
      labels.includes('添加节点正文并编辑'), JSON.stringify(labels))

    const clicked = await page.evaluate(() => {
      const btn = document.querySelector('[data-tm-context-menu-label="添加节点正文并编辑"]')
      if (!btn) return false
      btn.click()
      return true
    })
    check('右键入口可点击', clicked)

    const bodyReady = await waitFor(page, () =>
      !!document.querySelector('[data-tm-node-body]'), 12000)
    // 右栏编辑器是异步挂载的：正文区出现时 .bn-editor 可能还没进 DOM。
    const editorReady = await waitFor(page, () => !!document.querySelector('.bn-editor'), 10000)
    const domAfter = await page.evaluate(() => ({
      docId: document.querySelector('[data-tm-node-body-document-id]')?.getAttribute('data-tm-node-body-document-id') || '',
      bodyCount: document.querySelectorAll('[data-tm-node-body]').length,
      hasEditor: !!document.querySelector('.bn-editor'),
    }))
    check('点击后出现节点正文区，右栏打开同一篇文档',
      bodyReady && editorReady && domAfter.docId.startsWith('doc_') && domAfter.bodyCount === 1,
      JSON.stringify({ ...domAfter, bodyReady, editorReady }))
    const docId = domAfter.docId

    // 文档节点默认「只有文档内容」：标题栏、「节点正文」标签、编辑按钮都不渲染。
    const defaultChrome = await page.evaluate(() => ({
      hasTitle: !!document.querySelector('.react-flow__node[data-id="body-node"] [data-tm-node-title]'),
      hasEdit: !!document.querySelector('[data-tm-node-body-edit]'),
      titleVisible: document.querySelector('[data-tm-card-anchor]')?.getAttribute('data-tm-node-title-visible'),
      bodyText: (document.querySelector('[data-tm-node-body]')?.textContent || '').slice(0, 120),
    }))
    check('文档节点默认只显示正文：无标题栏 /「节点正文」文字 / 编辑按钮',
      !defaultChrome.hasTitle && !defaultChrome.hasEdit
        && !defaultChrome.bodyText.includes('节点正文')
        && defaultChrome.titleVisible === 'false',
      JSON.stringify(defaultChrome))

    // 标题显隐同样由左栏「画布设置 → 选中节点」承接：只对该文档节点生效并写回
    // _graph.json；P4 后节点上方不再有浮动工具条。
    const titleSettingsReady = await openCanvasSettings(page)
    const titleNodeSelected = titleSettingsReady && await selectNodeInSettings(page)
    const titleControlsReady = titleNodeSelected && await waitFor(page, () =>
      !!document.querySelector('[data-tm-selected-node-show-title-on]')
      && !!document.querySelector('[data-tm-selected-node-show-title-off]'), 8000)
    check('选中文档节点后「选中节点」分区提供「显示标题」开关', titleControlsReady,
      JSON.stringify({ titleSettingsReady, titleNodeSelected, titleControlsReady }))
    const toggledOn = await clickSettingsButton(page, '[data-tm-selected-node-show-title-on]')
    const titleShown = await waitFor(page, () =>
      !!document.querySelector('.react-flow__node[data-id="body-node"] [data-tm-node-title]'), 8000)
    const styleShown = await waitForGraph(() =>
      readGraph().children[NODE_ID]?.style?.showNodeTitle === true)
    check('开关打开后标题出现且配置落盘（nodeStyle.showNodeTitle）',
      toggledOn && titleShown && styleShown,
      JSON.stringify({ toggledOn, titleShown, styleShown }))
    const toggledOff = await clickSettingsButton(page, '[data-tm-selected-node-show-title-off]')
    const titleHidden = await waitFor(page, () =>
      !document.querySelector('.react-flow__node[data-id="body-node"] [data-tm-node-title]'), 8000)
    const styleHidden = await waitForGraph(() =>
      readGraph().children[NODE_ID]?.style?.showNodeTitle === false)
    check('开关可再次关闭，恢复只显示正文', toggledOff && titleHidden && styleHidden,
      JSON.stringify({ toggledOff, titleHidden, styleHidden }))
    await closeCanvasSettings(page)

    // 首次创建后、尚未在右栏输入任何内容时，只读预览也必须结束加载态。
    // 只读内容靠 storage.readTopoDocument 主动拉取，不能只等右栏 autosave 救场。
    await sleep(1200)
    const firstPreviewText = await page.evaluate(() =>
      document.querySelector('[data-tm-node-body]')?.textContent || '')
    check('首次创建后正文预览不卡在「正在加载」',
      !!firstPreviewText && !firstPreviewText.includes('正在加载节点正文'),
      JSON.stringify(firstPreviewText.slice(0, 140)))

    // far 模式移除后不再有 --tm-screen-comp 反向补偿：100% 基准下正文 1:1，
    // 缩放时随 viewport 等比变化，描边中心线始终留在格线上。
    const screenMetrics = await page.evaluate(() => {
      const layer = document.querySelector('[data-tm-node-body-screen]')
      const body = document.querySelector('[data-tm-node-body]')
      if (!layer || !body) return null
      const r = layer.getBoundingClientRect()
      const b = body.getBoundingClientRect()
      return {
        ratio: Number((r.width / Math.max(1, layer.offsetWidth)).toFixed(4)),
        layerW: Number(r.width.toFixed(1)), bodyW: Number(b.width.toFixed(1)),
        layerH: Number(r.height.toFixed(1)), bodyH: Number(b.height.toFixed(1)),
      }
    })
    check('节点正文按屏幕像素 1:1 渲染（100% 基准）',
      !!screenMetrics && Math.abs(screenMetrics.ratio - 1) < 0.06,
      JSON.stringify(screenMetrics))
    check('屏幕补偿层不溢出正文区（锚点壳与 fitView 不受影响）',
      !!screenMetrics
        && Math.abs(screenMetrics.layerW - screenMetrics.bodyW) < 2
        && Math.abs(screenMetrics.layerH - screenMetrics.bodyH) < 2,
      JSON.stringify(screenMetrics))

    const persisted = await waitForGraph(() =>
      readGraph().children[NODE_ID]?.primaryDocumentId === docId)
    const graphAfter = readGraph().children[NODE_ID]
    check('primaryDocumentId 落盘到 _graph.json 且与 DOM 指针一致',
      persisted && docId.startsWith('doc_'), JSON.stringify(graphAfter))

    const tree = JSON.parse(fs.readFileSync(TREE_FILE, 'utf8'))
    const docMeta = tree.documents?.[docId]
    check('主文档是 _docs 里一篇普通 smart 文档',
      !!docMeta && docMeta.type === 'smart', JSON.stringify(docMeta ?? null))

    await waitFor(page, () =>
      [...document.querySelectorAll('[data-tm-document-node-body-badge]')]
        .some((e) => (e.textContent || '').trim() === '节点正文'), 8000)
    const badge = await page.evaluate(() =>
      [...document.querySelectorAll('[data-tm-document-node-body-badge]')]
        .some((e) => (e.textContent || '').trim() === '节点正文'))
    const badgeDebug = await page.evaluate(() => ({
      badgeCount: document.querySelectorAll('[data-tm-document-node-body-badge]').length,
      rightPanel: !!document.querySelector('.right-panel-container'),
      rows: [...document.querySelectorAll('[role="treeitem"]')]
        .map((e) => (e.textContent || '').trim()).slice(0, 8),
    }))
    check('右栏文档列表出现「节点正文」标记', badge, JSON.stringify(badgeDebug))

    const editor = await page.$('.bn-editor[contenteditable="true"]')
    check('右栏主编辑器可输入', !!editor)
    if (editor) {
      await editor.click()
      await page.keyboard.type(MARKER)
      await sleep(900)
      await page.evaluate(() => document.querySelector('.bn-editor')?.blur?.())
      await sleep(4500)
      const docFile = path.join(DOCS_DIR, `${docId}.tdoc.json`)
      const saved = fs.existsSync(docFile) && fs.readFileSync(docFile, 'utf8').includes(MARKER)
      const preview = await page.evaluate(() =>
        document.querySelector('[data-tm-node-body-preview]')?.textContent || '')
      check('右栏保存后节点只读预览单向刷新',
        saved && preview.includes(MARKER),
        JSON.stringify({ saved, preview: preview.slice(0, 120) }))

      // 标题层级回归：右栏用 markdown 快捷键插入 H1。节点只读镜像现在与编辑器
      // 共用同一个 BlockNote DOM + 同一份 SmartDocumentEditor.css，所以不仅
      // 「标题/正文」比值要一致，绝对字号也必须逐像素相同（16px -> 28px）。
      // 用 Selection API 把光标钉在编辑器末尾再另起一块：直接 editor.click()
      // 会落在 MARKER 中间，后续 Enter 会把标记文本劈成两半，干扰刷新断言。
      await page.evaluate(() => {
        const editable = document.querySelector('.bn-editor[contenteditable="true"]')
        if (!editable) return
        editable.focus()
        const range = document.createRange()
        range.selectNodeContents(editable)
        range.collapse(false)
        const sel = window.getSelection()
        sel?.removeAllRanges()
        sel?.addRange(range)
      })
      await page.keyboard.press('Enter')
      await page.keyboard.type('# 标题层级校验')
      await sleep(900)
      await page.evaluate(() => document.querySelector('.bn-editor')?.blur?.())
      await sleep(4500)
      const headingRatio = await page.evaluate(() => {
        const px = (el) => (el ? parseFloat(getComputedStyle(el).fontSize) : NaN)
        // 两边现在都带 .smart-document-content，必须用「可写 / 只读」区分实例。
        const editorBody = document.querySelector('.bn-editor[contenteditable="true"].bn-default-styles')
        const editorHeading = editorBody?.querySelector('.bn-block-content[data-content-type="heading"]')
        const previewBody = document.querySelector('[data-tm-node-body-preview] .bn-editor.bn-default-styles')
        const previewHeading = document.querySelector('[data-tm-node-body-preview] .bn-block-content[data-content-type="heading"]')
        return {
          editorBodyPx: px(editorBody),
          editorHeadingPx: px(editorHeading),
          editorRatio: Number((px(editorHeading) / px(editorBody)).toFixed(3)),
          previewBodyPx: px(previewBody),
          previewHeadingPx: px(previewHeading),
          previewRatio: Number((px(previewHeading) / px(previewBody)).toFixed(3)),
          hasEditorH1: !!editorHeading?.querySelector('h1'),
          hasPreviewH1: !!previewHeading?.querySelector('h1'),
          hasLegacyProjection: !!document.querySelector('[data-tm-node-body-heading]'),
        }
      })
      check('节点预览 H1 字号与右栏编辑器逐像素一致（同一 DOM + 同一 CSS）',
        headingRatio.hasEditorH1 && headingRatio.hasPreviewH1
          && !headingRatio.hasLegacyProjection
          && headingRatio.previewHeadingPx > headingRatio.previewBodyPx * 1.2
          && Math.abs(headingRatio.editorRatio - headingRatio.previewRatio) < 0.08
          && Math.abs(headingRatio.editorBodyPx - headingRatio.previewBodyPx) < 0.5
          && Math.abs(headingRatio.editorHeadingPx - headingRatio.previewHeadingPx) < 0.5,
        JSON.stringify(headingRatio))
    }

    // 对齐回归：把已落盘 H1 的 textAlignment 改成 center 后重载。手写 DOM 投影
    // 时代这里根本没有对齐分支，居中永远不会生效；官方序列化器会原样输出
    // data-text-alignment，编辑器的 [data-text-alignment="center"] CSS 随即生效。
    const docFileForAlign = path.join(DOCS_DIR, `${docId}.tdoc.json`)
    if (fs.existsSync(docFileForAlign)) {
      const persistedContent = JSON.parse(fs.readFileSync(docFileForAlign, 'utf8'))
      const headingBlock = (persistedContent.blocks || []).find((b) => b && b.type === 'heading')
      if (headingBlock) {
        headingBlock.props = { ...(headingBlock.props || {}), textAlignment: 'center' }
        fs.writeFileSync(docFileForAlign, JSON.stringify(persistedContent))
      }
    }

    await enterWorkspace(page)
    await waitFor(page, () => !!document.querySelector('[data-tm-node-body]'), 8000)
    const afterReload = await page.evaluate(() => ({
      hasBody: !!document.querySelector('[data-tm-node-body]'),
      hasTitle: !!document.querySelector('.react-flow__node[data-id="body-node"] [data-tm-node-title]'),
      docId: document.querySelector('[data-tm-node-body-document-id]')?.getAttribute('data-tm-node-body-document-id') || '',
    }))
    check('刷新后按落盘指针恢复正文区',
      afterReload.hasBody && afterReload.docId === docId, JSON.stringify(afterReload))
    check('刷新后标题显隐配置保持（默认只显示正文）',
      !afterReload.hasTitle && readGraph().children[NODE_ID]?.style?.showNodeTitle === false,
      JSON.stringify({ hasTitle: afterReload.hasTitle, style: readGraph().children[NODE_ID]?.style }))
    await sleep(1200)
    const reloadPreviewText = await page.evaluate(() =>
      document.querySelector('[data-tm-node-body]')?.textContent || '')
    check('刷新后正文预览能独立读到已落盘正文',
      reloadPreviewText.includes(MARKER) && !reloadPreviewText.includes('正在加载节点正文'),
      JSON.stringify(reloadPreviewText.slice(0, 140)))

    const alignment = await page.evaluate(() => {
      const root = document.querySelector('[data-tm-node-body-preview]')
      const marked = root?.querySelector('[data-text-alignment="center"]')
      const heading = root?.querySelector('.bn-block-content[data-content-type="heading"]')
      const h1 = heading?.querySelector('h1')
      return {
        hasBnEditor: !!root?.querySelector('.bn-editor.bn-default-styles'),
        hasHeadingBlock: !!heading,
        hasLegacyProjection: !!root?.querySelector('[data-tm-node-body-heading]'),
        attr: marked?.getAttribute('data-text-alignment') || '',
        markedAlign: marked ? getComputedStyle(marked).textAlign : '',
        headingAlign: heading ? getComputedStyle(heading).textAlign : '',
        h1Align: h1 ? getComputedStyle(h1).textAlign : '',
        previewText: (root?.textContent || '').slice(0, 80),
      }
    })
    check('节点预览复用编辑器 DOM 结构（bn-editor / bn-block-content，无手写投影残留）',
      alignment.hasBnEditor && alignment.hasHeadingBlock && !alignment.hasLegacyProjection,
      JSON.stringify(alignment))
    check('标题居中在节点预览生效（官方序列化器透传 data-text-alignment）',
      alignment.attr === 'center'
        && [alignment.markedAlign, alignment.headingAlign, alignment.h1Align].includes('center'),
      JSON.stringify(alignment))

    // ---- 节点尺寸：一律按格子整数倍落盘，刷新后保持（auto 自适应已下线）----
    // 历史实现按标题文字自算尺寸，还有「取消自适应宽高」开关写 widthMode/heightMode。
    // 现在尺寸只由「占几格 × 房间格子尺寸」决定；P4 后节点上方浮动工具条整体
    // 下线，外观由模板管理，排版入口改在左栏「画布设置 → 选中节点」。
    const GRID_W = 30
    const GRID_H = 24
    const isWholeCells = (w, h) => Number.isFinite(w) && Number.isFinite(h)
      && w >= GRID_W && h >= GRID_H
      && Math.abs(w / GRID_W - Math.round(w / GRID_W)) < 0.01
      && Math.abs(h / GRID_H - Math.round(h / GRID_H)) < 0.01
    const diskSizeBefore = readGraph().children?.[NODE_ID]
    check('节点尺寸是格子的整数倍，且不小于 1 格',
      isWholeCells(diskSizeBefore?.width, diskSizeBefore?.height),
      JSON.stringify(diskSizeBefore))
    const legacyChrome = await page.evaluate(() => ({
      autoToggle: [...document.querySelectorAll('button')]
        .some((b) => /自适应宽高/.test(b.getAttribute('title') || '')),
      layoutToggle: !!document.querySelector('[data-tm-node-layout-toggle]'),
      titleToggle: !!document.querySelector('[data-tm-node-title-toggle]'),
      nodeStyleApply: !!document.querySelector('[data-tm-canvas-node-style-apply]'),
    }))
    check('P4 旧入口已下线：浮动工具条 / 按节点批量外观不再渲染',
      !legacyChrome.autoToggle && !legacyChrome.layoutToggle
      && !legacyChrome.titleToggle && !legacyChrome.nodeStyleApply,
      JSON.stringify(legacyChrome))

    await enterWorkspace(page)
    await waitFor(page, () => !!document.querySelector('[data-tm-node-body]'), 10000)
    await sleep(900)
    const diskSizeAfter = readGraph().children?.[NODE_ID]
    check('关闭后重新打开知识库，节点尺寸仍是格子整数倍且不回落 auto 文本测量',
      isWholeCells(diskSizeAfter?.width, diskSizeAfter?.height)
        && diskSizeAfter?.width === diskSizeBefore?.width
        && diskSizeAfter?.height === diskSizeBefore?.height,
      JSON.stringify({ before: diskSizeBefore, after: diskSizeAfter }))

    // ---- 文档节点直接拖动：正文铺满整张卡片时按住正文也要能移动节点 ----
    // 历史缺陷：NodeDocumentPreview 滚动层带 nodrag + pointer-events-auto，xyflow 的
    // drag filter 用 hasSelector(target, '.nodrag') 一路查到 node 根，文档节点整张
    // 卡片都命中 nodrag，pointerdown 被判为不可拖，表现为「节点没法移动」。
    const previewContract = await page.evaluate(() => {
      const el = document.querySelector('[data-tm-node-body-preview]')
      return el ? { nodrag: el.classList.contains('nodrag'), nowheel: el.classList.contains('nowheel') } : null
    })
    const docProbe = await ensureNodeVisible(page, NODE_ID)
    const docTransformBefore = await readNodeTransform(page, NODE_ID)
    const diskPosBefore = readDiskPos() ?? { x: 0, y: 0 }
    const docDragged = await dragNodeBy(page, NODE_ID, 130, 80)
    const docTransformAfter = await readNodeTransform(page, NODE_ID)
    const posPersisted = await waitForGraph(() => {
      const p = readDiskPos()
      return !!p && Math.abs(p.x - diskPosBefore.x) > 80 && Math.abs(p.y - diskPosBefore.y) > 40
    }, 10000)
    const diskPosAfter = readDiskPos()
    check('文档节点正文区可直接按住拖动（预览层不再吞掉 pointerdown）',
      docDragged && !!docTransformBefore && docTransformBefore !== docTransformAfter && posPersisted,
      JSON.stringify({ previewContract, docProbe, docTransformBefore, docTransformAfter,
        diskPosBefore, diskPosAfter }))
    check('正文预览层保留 nowheel（滚轮内部滚动）且不带 nodrag',
      !!previewContract && previewContract.nowheel && !previewContract.nodrag,
      JSON.stringify(previewContract))

    await enterWorkspace(page)
    await waitFor(page, () => !!document.querySelector('[data-tm-node-body]'), 10000)
    await sleep(800)
    const reopenTransform = await readNodeTransform(page, NODE_ID)
    const reopenPos = readDiskPos()
    check('拖动后的位置落盘且重开知识库保持',
      !!reopenTransform && reopenTransform === docTransformAfter
        && !!reopenPos && !!diskPosAfter
        && Math.abs(reopenPos.x - diskPosAfter.x) < 1
        && Math.abs(reopenPos.y - diskPosAfter.y) < 1,
      JSON.stringify({ docTransformAfter, reopenTransform, diskPosAfter, reopenPos }))

    // 补偿量由 GraphCanvas 按连续 zoomLevel 写入，档位变化后必须跟着更新。
    // 新契约：恒定语义变量下不再反向撑大，缩到 80% 正文就等比缩到 0.8。
    // 拖动夹具平移过画布，先复位 pan 再跳档，避免节点被 onlyRenderVisibleElements 卸载。
    await page.evaluate(() =>
      document.querySelector('[data-tm-canvas-zoom-percent]')?.__tmResetViewport?.())
    await sleep(300)
    await page.evaluate(() => {
      document.querySelector('[data-tm-canvas-zoom-percent]')?.__tmZoomTo?.(80)
    })
    await sleep(900)
    const zoomedRatio = await page.evaluate(() => {
      const layer = document.querySelector('[data-tm-node-body-screen]')
      if (!layer) return null
      const r = layer.getBoundingClientRect()
      return Number((r.width / Math.max(1, layer.offsetWidth)).toFixed(4))
    })
    check('缩到 80% 后正文随镜头等比缩小（不再做屏幕像素反向补偿）',
      zoomedRatio !== null && Math.abs(zoomedRatio - 0.8) < 0.06,
      JSON.stringify({ zoomedRatio }))

    // ---- 移除节点正文：清指针、留文档，卡片回退为只显示标题的普通节点 ----
    await page.evaluate(() =>
      document.querySelector('[data-tm-canvas-zoom-percent]')?.__tmResetViewport?.())
    await sleep(400)
    await openNodeMenu(page)
    const bodyMenuLabels = await page.evaluate(() =>
      [...document.querySelectorAll('[data-tm-context-menu-label]')]
        .map((e) => e.getAttribute('data-tm-context-menu-label')))
    check('带正文的节点菜单给出「移除节点正文」且入口变成「编辑节点正文」',
      bodyMenuLabels.includes('移除节点正文')
        && bodyMenuLabels.includes('编辑节点正文')
        && !bodyMenuLabels.includes('添加节点正文并编辑'),
      JSON.stringify(bodyMenuLabels))
    const removed = await page.evaluate(() => {
      const btn = document.querySelector('[data-tm-context-menu-label="移除节点正文"]')
      if (!btn) return false
      btn.click()
      return true
    })
    const bodyGone = await waitFor(page, () => !document.querySelector('[data-tm-node-body]'), 8000)
    const titleBack = await waitFor(page, () =>
      !!document.querySelector('.react-flow__node[data-id="body-node"] [data-tm-node-title]'), 8000)
    const pointerCleared = await waitForGraph(() =>
      !readGraph().children[NODE_ID]?.primaryDocumentId)
    const docKept = fs.existsSync(path.join(DOCS_DIR, `${docId}.tdoc.json`))
      && !!JSON.parse(fs.readFileSync(TREE_FILE, 'utf8')).documents?.[docId]
    const plainCard = await page.evaluate(() => ({
      titleVisible: document.querySelector('[data-tm-card-anchor]')?.getAttribute('data-tm-node-title-visible'),
      docIcon: !!document.querySelector('[data-tm-doc-icon="body-node"]'),
      badge: document.querySelectorAll('[data-tm-document-node-body-badge]').length,
    }))
    check('移除后卡片回退为只有 header 的普通节点，指针落盘清除',
      removed && bodyGone && titleBack && pointerCleared
        && plainCard.titleVisible === 'true',
      JSON.stringify({ removed, bodyGone, titleBack, pointerCleared, plainCard }))
    check('移除不删文档：_docs 与树节点都在，右栏去掉「节点正文」标记',
      docKept && plainCard.docIcon && plainCard.badge === 0,
      JSON.stringify({ docKept, plainCard }))

    await enterWorkspace(page)
    await waitFor(page, () => !!document.querySelector('.react-flow__node[data-id="body-node"]'), 10000)
    const afterRemoveReload = await page.evaluate(() => ({
      hasBody: !!document.querySelector('[data-tm-node-body]'),
      hasTitle: !!document.querySelector('.react-flow__node[data-id="body-node"] [data-tm-node-title]'),
    }))
    check('刷新后仍是只显示 header 的普通节点（不回弹正文）',
      !afterRemoveReload.hasBody && afterRemoveReload.hasTitle
        && !readGraph().children[NODE_ID]?.primaryDocumentId,
      JSON.stringify(afterRemoveReload))

    // 再次添加必须复用同一篇文档：内容不丢，是最容易在「移除」实现里踩坏的往返。
    await waitFor(page, () => document.querySelectorAll('[data-context-menu-item]').length === 0, 6000)
    await openNodeMenu(page)
    const plainMenuLabels = await page.evaluate(() =>
      [...document.querySelectorAll('[data-tm-context-menu-label]')]
        .map((e) => e.getAttribute('data-tm-context-menu-label')))
    check('普通节点菜单不显示「移除节点正文」，仍可重新添加',
      plainMenuLabels.includes('添加节点正文并编辑') && !plainMenuLabels.includes('移除节点正文'),
      JSON.stringify(plainMenuLabels))
    await page.evaluate(() =>
      document.querySelector('[data-tm-context-menu-label="添加节点正文并编辑"]')?.click())
    const reAdded = await waitFor(page, (expectedId) => {
      const el = document.querySelector('[data-tm-node-body-document-id]')
      return el?.getAttribute('data-tm-node-body-document-id') === expectedId
    }, 12000, docId)
    const rePointer = await waitForGraph(() =>
      readGraph().children[NODE_ID]?.primaryDocumentId === docId)
    await sleep(1200)
    const rePreview = await page.evaluate(() =>
      document.querySelector('[data-tm-node-body]')?.textContent || '')
    check('再次添加复用同一篇文档且原正文不丢',
      reAdded && rePointer && rePreview.includes(MARKER)
        && !rePreview.includes('正在加载节点正文'),
      JSON.stringify({ reAdded, rePointer, rePreview: rePreview.slice(0, 140) }))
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
    console.log('NODE_BODY_GUI_VERIFIED')
  }
}

main().catch((e) => {
  console.error('GUI_VERIFY_ERROR', e)
  process.exitCode = 1
})
