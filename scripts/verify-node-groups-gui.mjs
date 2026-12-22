/**
 * 编组端到端 GUI 冒烟。
 *
 * 跑法（项目根目录，源码改动后必须先 npm run build）：
 *   node scripts/verify-node-groups-gui.mjs
 *
 * 独立 CDP 端口 9260 + 独立临时工作区 + 独立 Electron profile，绝不复用 9222。
 *
 * 夹具（缺省格子 30×24）：
 *   grp-outer  col 3..18  / row 4..9    —— 顶层组
 *   grp-inner  col 13..18 / row 4..9    —— 嵌套子组，完全落在 outer 内
 *   node-a     col 4..7   / row 5..8    —— outer 成员
 *   node-b     col 14..17 / row 5..8    —— inner 成员（同时也是 outer 成员）
 *   node-e     col 3..6   / row 4..7    —— 贴着 outer 左上角：它的连线手柄落在边框带里
 *   node-c/d   row 15..18               —— 组外
 *
 * 【选择层级契约 2026-12-21】scoped（按住 Space 的组感知态）已整体下线，空格让给阅读模式：
 * normal 下组完全退场；组选中只剩 header 显式入口（点 header = 选中组）+ selected 模态，
 * 模态内单击退出。夹具统一用 selectGroup（点 header）表达选组。
 *
 * 覆盖：边框渲染 / 双线向内 / 成员归属 / Handle 优先 / 常态零视觉占用 /
 *       浅主题色选中蒙版 / 蒙版下节点无 hover / header 显式选组 / 组内单击退出模态 /
 *       组内拖动整组 / 空格让给阅读模式（不再选组 / 移动节点）/ 组内空白右键新建节点不受影响 /
 *       拖角手柄 / 层级导航 / 解散。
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
const PORT = Number(process.env.TOPOMIND_CDP_PORT || 9260)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-gui-node-groups')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = '编组冒烟库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const GRAPH_FILE = path.join(KB_DIR, '_graph.json')
const NODE_IDS = ['node-a', 'node-b', 'node-c', 'node-d', 'node-e']
/**
 * 【方案 3】缺省格 30×24 ⇒ 标题区**恒占 1 行**（planGroupHeaderBandRows）= 24px；
 * `[data-tm-group-frame]` 画的是**显示框**（落盘 frame 向上扩 1 行），
 * 因此框顶比最外成员高 24px，左右 / 底边仍紧贴成员格线。
 */
const BAND_HEIGHT = 24

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readGraph = () => JSON.parse(fs.readFileSync(GRAPH_FILE, 'utf8'))
/** 读某个节点房间（= 下钻后的子房间）的落盘图；读层把旧路径翻译成 SQL 派生视图。 */
const readRoom = (nodeId) => {
  try { return JSON.parse(fs.readFileSync(path.join(KB_DIR, nodeId, '_graph.json'), 'utf8')) }
  catch { return {} }
}
const nodeOwner = (id) => readGraph().children?.[id]?.groupId ?? null
const groupParent = (id) => readGraph().groups?.[id]?.parentGroupId ?? null

function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}

function setupWorkDir() {
  if (!ROOT.includes('tm-gui-node-groups')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  for (const d of [path.join(WORKDIR, 'kbs'), path.join(WORKDIR, 'logs')]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(WORKDIR, '_config.json'), JSON.stringify({ version: 1 }), 'utf8')
  fs.mkdirSync(KB_DIR, { recursive: true })
  // 归属是显式落盘真源：a / e 属于 outer，b 属于 inner，c / d 组外且无归属。
  // inner 组的 parentGroupId 落盘（组在归属语义上就是一个节点）。
  const node = (name, x, y, groupId) => ({
    name, x, y, width: 120, height: 96, ...(groupId ? { groupId } : {}),
  })
  fs.writeFileSync(GRAPH_FILE, JSON.stringify({
    children: {
      'node-a': node('节点 A', 120, 120, 'grp-outer'),
      'node-b': node('节点 B', 420, 120, 'grp-inner'),
      'node-c': node('节点 C', 120, 360),
      'node-d': node('节点 D', 420, 360),
      // 贴着 outer 左上角：左侧连线手柄正好落在边框带里，用来验 Handle 优先。
      'node-e': node('节点 E', 90, 96, 'grp-outer'),
    },
    edges: [],
    groups: {
      'grp-outer': { name: '第一章', frame: { col: 3, row: 4, columns: 16, rows: 6 }, frameStyle: 'double' },
      'grp-inner': { name: '1.1 基础', frame: { col: 13, row: 4, columns: 6, rows: 6 }, frameStyle: 'double', parentGroupId: 'grp-outer' },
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

const handleCount = (page) => page.evaluate(() => document.querySelectorAll('[data-tm-group-resize-handle]').length)
const selectedGroupId = (page) => page.evaluate(() =>
  document.querySelector('[data-tm-group-resize-handle]')?.getAttribute('data-tm-group-id') ?? null)
const groupOverlayCursor = (page) => page.evaluate(() =>
  document.querySelector('[data-tm-group-selection-overlay]')?.getAttribute('data-tm-group-overlay-cursor') ?? null)
const selectedNodeIds = (page) => page.evaluate(() =>
  [...document.querySelectorAll('.react-flow__node.selected')].map((el) => el.getAttribute('data-id')))
const hoveredNodeCount = (page) => page.evaluate(() => document.querySelectorAll('.react-flow__node:hover').length)
const scopeTintCount = (page) => page.evaluate(() => document.querySelectorAll('[data-tm-group-tint]').length)
const readingModeActive = (page) => page.evaluate(() =>
  !!document.querySelector('.tm-canvas-scroll-host[data-tm-canvas-reading="true"]'))
const paneCursor = (page) => page.evaluate(() =>
  getComputedStyle(document.querySelector('.react-flow__pane')).cursor)

/** 按住 Space（阅读模式）执行动作，结束后必定松开（finally 保证不污染后续用例）。 */
async function withSpace(page, action) {
  await page.keyboard.down(' ')
  await sleep(150)
  try {
    return await action()
  } finally {
    await page.keyboard.up(' ')
    await sleep(150)
  }
}

/**
 * 选中组 = 点击该组 header（显式入口，normal 态直接生效；拖动 header 才是移动整组）。
 * 点 header 左侧 40px，避开右侧嵌套子组 header 的覆盖区域。
 */
async function selectGroup(page, id) {
  if ((await selectedGroupId(page)) === id) return true
  const headerPoint = await page.evaluate((gid) => {
    const el = document.querySelector(`[data-tm-group-header="${gid}"]`)
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: r.x + Math.min(40, r.width / 2), y: r.y + r.height / 2 }
  }, id)
  if (!headerPoint) return false
  await page.mouse.click(Math.round(headerPoint.x), Math.round(headerPoint.y))
  await sleep(250)
  /**
   * 选中蒙版 = 「拖整组」的唯一命中面：必须等它真正挂上（cursor=grab）再返回。
   * 否则紧接着的 mouse.down 可能落在成员节点上，表现为「组完全没被拖动」的偶发失败
   * （2026-12-17 实测：不加这一步时 3 次里有 1 次复现）。
   */
  await page.waitForFunction((gid) => {
    const ov = document.querySelector(`[data-tm-group-selection-overlay][data-tm-group-id="${gid}"]`)
    return !!ov && ov.getAttribute('data-tm-group-overlay-cursor') === 'grab'
  }, { timeout: 5000 }, id).catch(() => {})
  return (await selectedGroupId(page)) === id
}

async function main() {
  setupWorkDir()
  const { spawned } = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    const page = await findRendererPage(browser)
    check('隔离测试库构造完成', fs.existsSync(GRAPH_FILE))
    check('进入工作空间并渲染 5 个节点', await enterWorkspace(page))

    // 夹具故意写的是老口径「包围盒 + 外扩一格」的留白框：outer 16×6 / inner 6×6。
    // 加载时必须按显式成员收紧成 outer 15×5（col3,row4）/ inner 4×4（col14,row5），
    // 且经 saveLater 落盘，否则刷新后又变回多占一圈、把邻居圈进来的框。
    const tightenedOnLoad = await waitForGraph(() => {
      const g = readGraph().groups || {}
      const o = g['grp-outer']?.frame
      const i = g['grp-inner']?.frame
      return JSON.stringify(o) === JSON.stringify({ col: 3, row: 4, columns: 15, rows: 5 })
        && JSON.stringify(i) === JSON.stringify({ col: 14, row: 5, columns: 4, rows: 4 })
    }, 12000)
    check('加载时老档留白框收紧到成员包围盒并落盘', tightenedOnLoad,
      JSON.stringify(readGraph().groups))

    const rects = await waitStable(page)
    check('五个节点都可定位', Object.values(rects).every(Boolean), JSON.stringify(rects))
    if (!Object.values(rects).every(Boolean)) return

    // ── 1. 组边框渲染（外层 + 嵌套子组）──
    check('两个组边框都已渲染',
      await waitFor(page, () => document.querySelectorAll('[data-tm-group-frame]').length === 2, 8000))
    const outer = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-outer"]')
    const outerInner = await readRect(page, '[data-tm-group-frame-inner][data-tm-group-id="grp-outer"]')
    const nested = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-inner"]')
    check('外层组：外线与内线都存在', !!outer && !!outerInner)
    if (!outer || !outerInner || !nested) return
    check('组外线与内线都是直角（四角贴格线不缩回）', await page.evaluate(() =>
      [...document.querySelectorAll('[data-tm-group-frame], [data-tm-group-frame-inner]')]
        .every((el) => getComputedStyle(el).borderRadius === '0px')))
    check('【方案 3】组边框 = 成员包围盒向上扩标题区（左右 / 底边仍紧贴成员格线）',
      Math.abs(outer.x - rects['node-e'].x) < 1
      && Math.abs(outer.y + BAND_HEIGHT - rects['node-e'].y) < 1
      && Math.abs(nested.x - rects['node-b'].x) < 1
      && Math.abs(nested.y + BAND_HEIGHT - rects['node-b'].y) < 1,
      JSON.stringify({ outer, nested, e: rects['node-e'], b: rects['node-b'] }))

    // ── 2. 双线必须整体向内 ──
    const inset = {
      left: outerInner.x - outer.x,
      top: outerInner.y - outer.y,
      right: (outer.x + outer.w) - (outerInner.x + outerInner.w),
      bottom: (outer.y + outer.h) - (outerInner.y + outerInner.h),
    }
    check('内线完全在外线内侧（不外扩）',
      inset.left > 0 && inset.top > 0 && inset.right > 0 && inset.bottom > 0, JSON.stringify(inset))

    // ── 3. 成员归属 ──
    const inRect = (r, box) => r.x >= box.x - 0.5 && r.y >= box.y - 0.5
      && r.x + r.w <= box.x + box.w + 0.5 && r.y + r.h <= box.y + box.h + 0.5
    check('a / b / e 完整落在外层边框内',
      inRect(rects['node-a'], outer) && inRect(rects['node-b'], outer) && inRect(rects['node-e'], outer))
    check('b 完整落在嵌套子组边框内', inRect(rects['node-b'], nested))
    check('c / d 不落在任何边框内',
      !inRect(rects['node-c'], outer) && !inRect(rects['node-d'], outer))

    // ── 4. Handle 在任何状态下都优先放行 ──
    // node-e 的左侧手柄贴近 outer 边框：normal 下点它不能选中组。
    const handlePoint = await page.evaluate(() => {
      const el = document.querySelector('.react-flow__node[data-id="node-e"] .react-flow__handle')
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })
    if (handlePoint) {
      const distToEdge = Math.min(handlePoint.x - outer.x, handlePoint.y - outer.y)
      check('夹具：node-e 手柄确实贴近组边框', distToEdge <= 8, `距边框 ${distToEdge.toFixed(1)}px`)
      await page.mouse.click(Math.round(handlePoint.x), Math.round(handlePoint.y))
      await sleep(400)
      check('normal 下点连线手柄不会选中组（Handle 优先于组）', (await handleCount(page)) === 0)
    } else {
      check('夹具：node-e 手柄可定位', false, '未找到 .react-flow__handle')
    }

    // ── 4b. 常态零视觉占用 + 组覆盖层语义标记已清除 ──
    // 上边框中点不压任何节点 / 手柄，后续用它作为「组内干净落点」。
    check('normal：无淡色面（组不占空间、不影响内容展示）', (await scopeTintCount(page)) === 0)
    check('normal：无 scoped 旧标记（空格已让给阅读模式）', await page.evaluate(() =>
      !document.querySelector('[data-tm-group-scope]') && !document.querySelector('.react-flow[data-tm-group-scope="true"]')))
    check('normal：pane 光标保持 default', (await paneCursor(page)) === 'default',
      String(await paneCursor(page)))

    // 成员 node-e 内部靠左上角的一点（方案 3 后框顶上方 BAND_HEIGHT 是标题区，不能再当"成员贴边点"）。
    const nodeInsideBand = { x: Math.round(rects['node-e'].x + 2), y: Math.round(rects['node-e'].y + 2) }
    await page.mouse.click(nodeInsideBand.x, nodeInsideBand.y)
    await sleep(350)
    check('normal 下贴边节点内部点击不会误选中组', (await handleCount(page)) === 0,
      String(await selectedGroupId(page)))
    check('该点击正常选中了节点 E', (await selectedNodeIds(page)).includes('node-e'),
      JSON.stringify(await selectedNodeIds(page)))
    const blankPoint = { x: Math.round(outer.x + outer.w / 2), y: Math.round(outer.y + outer.h * 2) }
    await page.mouse.click(blankPoint.x, blankPoint.y)
    await sleep(300)
    check('夹具：点组外空白已清空节点选中', (await selectedNodeIds(page)).length === 0)

    // ── 5. header 显式入口选组 = 进入组选中模态，且不误选组内节点 ──
    check('点组 header → 选中外层', await selectGroup(page, 'grp-outer'),
      String(await selectedGroupId(page)))
    check('选中组不会顺带选中组内节点（click 穿透已根治）',
      (await selectedNodeIds(page)).length === 0, JSON.stringify(await selectedNodeIds(page)))
    check('选中后出现浅色逻辑蒙版', await page.evaluate(() =>
      !!document.querySelector('[data-tm-group-selection-overlay][data-tm-group-id="grp-outer"]')))
    check('选中蒙版与角手柄都是直角（四角不露方角底色）', await page.evaluate(() =>
      [...document.querySelectorAll('[data-tm-group-selection-overlay], [data-tm-group-resize-handle]')]
        .every((el) => getComputedStyle(el).borderRadius === '0px')))
    const overlayBg = await page.evaluate(() => {
      const el = document.querySelector('[data-tm-group-selection-overlay]')
      return el ? getComputedStyle(el).backgroundColor : null
    })
    check('蒙版铺了一层可见的浅色底色', !!overlayBg
      && overlayBg !== 'transparent' && overlayBg !== 'rgba(0, 0, 0, 0)', String(overlayBg))
    const themeFollow = await page.evaluate(() => {
      const el = document.querySelector('[data-tm-group-selection-overlay]')
      if (!el) return null
      const root = document.documentElement
      const original = root.style.getPropertyValue('--tm-brand-soft')
      const before = getComputedStyle(el).backgroundColor
      root.style.setProperty('--tm-brand-soft', 'rgba(255, 0, 128, 0.12)')
      const after = getComputedStyle(el).backgroundColor
      if (original) root.style.setProperty('--tm-brand-soft', original)
      else root.style.removeProperty('--tm-brand-soft')
      return { before, after, restored: getComputedStyle(el).backgroundColor }
    })
    check('蒙版底色跟随主题基色（--tm-brand-soft 改动即生效且可恢复）',
      !!themeFollow && themeFollow.after.includes('255, 0, 128')
        && themeFollow.before !== themeFollow.after
        && themeFollow.before === themeFollow.restored,
      JSON.stringify(themeFollow))
    check('蒙版光标为 grab', (await groupOverlayCursor(page)) === 'grab', String(await groupOverlayCursor(page)))
    await page.mouse.move(Math.round(rects['node-a'].cx), Math.round(rects['node-a'].cy))
    await sleep(250)
    check('蒙版下鼠标移到节点中心不触发任何节点 hover', (await hoveredNodeCount(page)) === 0)

    // 落在 node-b 表面：既是「组内任意位置」，也是内容密集时最容易命中的点。
    const nestedPoint = { x: Math.round(rects['node-b'].cx), y: Math.round(rects['node-b'].cy) }
    await page.mouse.click(nestedPoint.x, nestedPoint.y)
    await sleep(350)
    check('组选中时组内任意位置单击 = 退出模态', (await selectedGroupId(page)) === null,
      String(await selectedGroupId(page)))
    check('点子组 header → 选中内层（嵌套组各走各的 header 入口）',
      await selectGroup(page, 'grp-inner'), String(await selectedGroupId(page)))
    check('选组不会顺带选中该节点（click 穿透已根治）',
      !(await selectedNodeIds(page)).includes('node-b'), JSON.stringify(await selectedNodeIds(page)))

    // ── 6. 组内拖动 = 移动整组 ──
    await selectGroup(page, 'grp-outer')
    const dragFrom = { x: Math.round(rects['node-a'].cx), y: Math.round(rects['node-a'].cy) }
    await page.mouse.move(dragFrom.x, dragFrom.y)
    await page.mouse.down()
    await page.mouse.move(dragFrom.x + 90, dragFrom.y + 72, { steps: 12 })
    await sleep(150)
    check('拖动中蒙版光标为 grabbing', (await groupOverlayCursor(page)) === 'grabbing',
      String(await groupOverlayCursor(page)))
    await page.mouse.up()
    await sleep(700)
    const afterDrag = await waitStable(page)
    check('组内拖动后成员 a / b / e 一起移动',
      ['node-a', 'node-b', 'node-e'].every((id) => Math.abs(afterDrag[id].x - rects[id].x) > 30),
      `a:${rects['node-a'].x.toFixed(0)}→${afterDrag['node-a'].x.toFixed(0)}`)
    check('组外节点 c / d 不受影响',
      ['node-c', 'node-d'].every((id) => Math.abs(afterDrag[id].x - rects[id].x) < 2
        && Math.abs(afterDrag[id].y - rects[id].y) < 2))
    const outerAfter = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-outer"]')
    const nestedAfter = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-inner"]')
    check('外层边框跟着移动', !!outerAfter && Math.abs(outerAfter.x - outer.x) > 30)
    check('子组边框跟着一起移动', !!nestedAfter && Math.abs(nestedAfter.x - nested.x) > 30)
    check('落盘：组矩形与成员坐标都已写盘',
      await waitForGraph(() => {
        const g = readGraph()
        return g.groups?.['grp-outer']?.frame?.col !== 3 && Math.round(g.children['node-a'].x) !== 120
      }, 10000),
      JSON.stringify(readGraph().groups?.['grp-outer']?.frame))

    // ── 6b. 回归：组内「只点击不拖动」不得挂死撤销历史 / 卡死拖组事务 ──
    const outerAfterFirstDrag = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-outer"]')
    const clickNode = await readRect(page, '.react-flow__node[data-id="node-a"]')
    if (outerAfterFirstDrag && clickNode) {
      await selectGroup(page, 'grp-outer')
      await page.mouse.click(Math.round(clickNode.cx), Math.round(clickNode.cy))
      await sleep(350)
      check('组内只点击 → 取消组选中（不产生拖动事务）', (await handleCount(page)) === 0)
      check('退出模态不会顺带选中该节点',
        !(await selectedNodeIds(page)).includes('node-a'), JSON.stringify(await selectedNodeIds(page)))
      const outerForRetry = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-outer"]')
      const beforeRetry = await readRect(page, '.react-flow__node[data-id="node-a"]')
      if (outerForRetry && beforeRetry) {
        await selectGroup(page, 'grp-outer')
        await page.mouse.move(Math.round(beforeRetry.cx), Math.round(beforeRetry.cy))
        await page.mouse.down()
        await page.mouse.move(Math.round(beforeRetry.cx) + 60, Math.round(beforeRetry.cy) + 48, { steps: 10 })
        await sleep(150)
        await page.mouse.up()
        await sleep(700)
        const afterRetry = await readRect(page, '.react-flow__node[data-id="node-a"]')
        check('组内单击之后仍能再次拖动整组（事务未被卡死）',
          !!afterRetry && Math.abs(afterRetry.x - beforeRetry.x) > 20,
          `${beforeRetry.x.toFixed(0)}→${afterRetry ? afterRetry.x.toFixed(0) : 'n/a'}`)
      }
    }

    // ── 6c. 回归：组已选中时按在边框带上也能拖动整组 ──
    const outerForBorderDrag = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-outer"]')
    if (outerForBorderDrag) {
      await selectGroup(page, 'grp-outer')
      // 取左边框靠下位置：避开贴着左上角的 node-e 连线手柄与四个角手柄。
      const borderStart = {
        x: Math.round(outerForBorderDrag.x + 3),
        y: Math.round(outerForBorderDrag.y + outerForBorderDrag.h * 0.85),
      }
      const beforeBorderDrag = await readRect(page, '.react-flow__node[data-id="node-a"]')
      if (beforeBorderDrag) {
        await page.mouse.move(borderStart.x, borderStart.y)
        await page.mouse.down()
        await page.mouse.move(borderStart.x + 60, borderStart.y + 48, { steps: 10 })
        await sleep(150)
        await page.mouse.up()
        await sleep(700)
        const afterBorderDrag = await readRect(page, '.react-flow__node[data-id="node-a"]')
        check('按在组边框上也能拖动整组',
          !!afterBorderDrag && Math.abs(afterBorderDrag.x - beforeBorderDrag.x) > 20,
          `${beforeBorderDrag.x.toFixed(0)}→${afterBorderDrag ? afterBorderDrag.x.toFixed(0) : 'n/a'}`)
      }
    }

    // ── 6d. 阅读模式（按住 Space）：任意落点都是可拖表面，节点 / 组覆盖层整层不接指针 ──
    // 空格已从 xyflow 的 panActivationKeyCode 与组层级键让出，只服务阅读模式。
    const readHostScroll = () => page.evaluate(() => {
      const host = document.querySelector('.tm-canvas-scroll-host')
      if (!host) return null
      return {
        left: host.scrollLeft,
        top: host.scrollTop,
        maxLeft: Math.max(0, host.scrollWidth - host.clientWidth),
        maxTop: Math.max(0, host.scrollHeight - host.clientHeight),
      }
    })
    const nodeForReadingDrag = await readRect(page, '.react-flow__node[data-id="node-a"]')
    if (nodeForReadingDrag) {
      const nodeGraphBefore = readGraph().children?.['node-a']
      let readingDuringSpace = false
      let paneCursorDuringSpace = null
      let panDraggingDuringSpace = null
      let grabbingCursorDuringSpace = null
      let selectionDuringSpace = null
      await withSpace(page, async () => {
        readingDuringSpace = await readingModeActive(page)
        paneCursorDuringSpace = await paneCursor(page)
        await page.mouse.move(Math.round(nodeForReadingDrag.cx), Math.round(nodeForReadingDrag.cy))
        await page.mouse.down()
        await page.mouse.move(
          Math.round(nodeForReadingDrag.cx) - 70,
          Math.round(nodeForReadingDrag.cy) - 56,
          { steps: 10 },
        )
        await sleep(120)
        panDraggingDuringSpace = await page.evaluate(() =>
          document.querySelector('.tm-canvas-scroll-host')?.getAttribute('data-tm-canvas-pan-dragging'))
        grabbingCursorDuringSpace = await paneCursor(page)
        selectionDuringSpace = {
          group: await selectedGroupId(page),
          nodes: await selectedNodeIds(page),
        }
        await page.mouse.up()
      })
      await sleep(500)
      const dragScrollAfter = await readHostScroll()
      check('按住 Space → 滚动宿主挂上阅读模式标记', readingDuringSpace)
      check('阅读模式：pane 光标为 grab', paneCursorDuringSpace === 'grab', String(paneCursorDuringSpace))
      check('松开 Space → 退出阅读模式', !(await readingModeActive(page)))
      check('阅读模式在节点表面左键按下拖动 → 接管平移手势（拖拽标记 + grabbing 光标）',
        panDraggingDuringSpace === 'true' && grabbingCursorDuringSpace === 'grabbing',
        JSON.stringify({ panDraggingDuringSpace, grabbingCursorDuringSpace, dragScrollAfter }))
      check('阅读模式拖拽不改动节点坐标（拖节点不再移动节点 / 整组，只动镜头）',
        !!nodeGraphBefore && Math.abs(readGraph().children?.['node-a'].x - nodeGraphBefore.x) < 1
          && Math.abs(readGraph().children?.['node-a'].y - nodeGraphBefore.y) < 1)
      check('阅读模式拖拽保持原有组选中态 / 不误选节点',
        !!selectionDuringSpace && selectionDuringSpace.group === 'grp-outer'
          && selectionDuringSpace.nodes.length === 0,
        JSON.stringify(selectionDuringSpace))
      // 单击节点表面（不拖动）也必须完全惰性：不选节点、不触发组模态变化。
      const nodeForInertClick = await readRect(page, '.react-flow__node[data-id="node-c"]')
      if (nodeForInertClick) {
        await withSpace(page, async () => {
          await page.mouse.click(Math.round(nodeForInertClick.cx), Math.round(nodeForInertClick.cy))
        })
        await sleep(300)
        check('阅读模式单击节点不选中节点',
          (await selectedNodeIds(page)).length === 0, JSON.stringify(await selectedNodeIds(page)))
        check('阅读模式单击节点不改变组选中态', (await selectedGroupId(page)) === 'grp-outer',
          String(await selectedGroupId(page)))
      }
    }

    // ── 7. 新建节点落在框内 → 自动算成员（拖整组时它跟着走）──
    const outerNow = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-outer"]')
    if (!outerNow) return
    const blankX = Math.round(outerNow.x + outerNow.w * 0.45)
    // 零留白后框恰好贴住成员，不再有一圈缓冲：右键点必须靠上一点，
    // 让默认 4×3 格的新节点完整落进框内（点正中会让新节点下沿出框）。
    // 【方案 3】框顶那 BAND_HEIGHT(24px) 是标题区（右键会开组菜单），落点必须落在标题区之下的成员区。
    const blankY = Math.round(outerNow.y + BAND_HEIGHT + (outerNow.h - BAND_HEIGHT) * 0.2)
    // 组选中时组内任意位置按下 = 拖整组；先点组外取消选中，再走右键菜单新建。
    const cNowForBlank = await readRect(page, '.react-flow__node[data-id="node-c"]')
    if (cNowForBlank) {
      await page.mouse.click(Math.round(cNowForBlank.cx), Math.round(cNowForBlank.cy + 160))
    } else {
      await page.mouse.click(Math.round(outerNow.x - 40), Math.round(outerNow.y + outerNow.h + 40))
    }
    await sleep(400)
    check('点组外取消组选中', (await handleCount(page)) === 0)
    await page.mouse.click(blankX, blankY, { button: 'right' })
    await sleep(500)
    await page.evaluate(() => {
      const item = [...document.querySelectorAll('[data-tm-context-menu-label]')]
        .find((e) => e.getAttribute('data-tm-context-menu-label') === '新建节点')
      item?.click()
    })
    await sleep(900)
    await page.keyboard.press('Escape')
    await sleep(500)
    const countAfterCreate = await page.evaluate(() => document.querySelectorAll('.react-flow__node').length)
    check('右键菜单在框内空白新建了 1 个节点', countAfterCreate === 6, `count=${countAfterCreate}`)
    const newId = await page.evaluate(() => {
      const known = ['node-a', 'node-b', 'node-c', 'node-d', 'node-e']
      for (const el of document.querySelectorAll('.react-flow__node')) {
        const id = el.getAttribute('data-id')
        if (id && !known.includes(id)) return id
      }
      return null
    })
    check('新节点 id 可识别', !!newId, String(newId))
    if (!newId) return

    const outerNow2 = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-outer"]')
    const newRect = await readRect(page, `.react-flow__node[data-id="${newId}"]`)
    check('新节点落在外层边框内',
      !!outerNow2 && !!newRect && inRect(newRect, outerNow2),
      newRect && outerNow2 ? JSON.stringify({ n: newRect, o: outerNow2 }) : 'n/a')
    check('在组内新建 → 节点显式归属该组（落盘）',
      await waitForGraph(() => nodeOwner(newId) === 'grp-outer', 10000), String(nodeOwner(newId)))

    // 重新选中外层并拖动：新节点必须跟着走（= 它是成员）。
    await selectGroup(page, 'grp-outer')
    const before2 = await waitStable(page, [...NODE_IDS, newId])
    await page.mouse.move(Math.round(before2['node-a'].cx), Math.round(before2['node-a'].cy))
    await page.mouse.down()
    await page.mouse.move(Math.round(before2['node-a'].cx) + 60, Math.round(before2['node-a'].cy) + 48, { steps: 12 })
    await sleep(150)
    await page.mouse.up()
    await sleep(700)
    const after2 = await waitStable(page, [...NODE_IDS, newId])
    check('新建在框内的节点随整组一起移动（自动算成员）',
      !!before2[newId] && !!after2[newId] && Math.abs(after2[newId].x - before2[newId].x) > 20,
      before2[newId] && after2[newId] ? `${before2[newId].x.toFixed(0)}→${after2[newId].x.toFixed(0)}` : 'n/a')
    check('组外节点 c 仍不跟随',
      Math.abs(after2['node-c'].x - before2['node-c'].x) < 2)

    // ── 8. 拖角手柄改边框大小 ──
    const outerBeforeResize = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-outer"]')
    await selectGroup(page, 'grp-outer')
    const nwHandle = await page.evaluate(() => {
      const el = document.querySelector('[data-tm-group-resize-handle][data-tm-group-id="grp-outer"]')
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })
    check('选中后出现 nw 角手柄', !!nwHandle)
    if (nwHandle) {
      await page.mouse.move(Math.round(nwHandle.x), Math.round(nwHandle.y))
      await page.mouse.down()
      await page.mouse.move(Math.round(nwHandle.x) - 60, Math.round(nwHandle.y) - 48, { steps: 10 })
      await sleep(150)
      await page.mouse.up()
      await sleep(700)
      const outerResized = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-outer"]')
      check('拉 nw 角后边框向左上变大',
        !!outerResized && outerResized.w > outerBeforeResize.w + 20 && outerResized.h > outerBeforeResize.h + 20,
        outerResized ? `${outerBeforeResize.w.toFixed(0)}×${outerBeforeResize.h.toFixed(0)} → ${outerResized.w.toFixed(0)}×${outerResized.h.toFixed(0)}` : 'n/a')
      check('落盘：组矩形尺寸已写盘',
        await waitForGraph(() => readGraph().groups?.['grp-outer']?.frame?.columns > 16, 10000),
        JSON.stringify(readGraph().groups?.['grp-outer']?.frame))
    }

    // ── 8b. 层级导航：选中子组 → 菜单「选择上级组」→ 切到父组 ──
    const innerFrame = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-inner"]')
    if (innerFrame) {
      const innerPoint = {
        x: Math.round(innerFrame.x + innerFrame.w / 2),
        y: Math.round(innerFrame.y + innerFrame.h / 2),
      }
      check('点子组 header → 选中内层', await selectGroup(page, 'grp-inner'),
        String(await selectedGroupId(page)))
      await page.mouse.click(innerPoint.x, innerPoint.y, { button: 'right' })
      await sleep(450)
      check('子组菜单提供「选择上级组」',
        await page.evaluate(() => !!document.querySelector('[data-tm-group-menu-parent]')))
      await page.evaluate(() => document.querySelector('[data-tm-group-menu-parent]')?.click())
      await sleep(400)
      check('选择上级组 → 切到外层选中模态', (await selectedGroupId(page)) === 'grp-outer',
        String(await selectedGroupId(page)))
    }

    // ── 9. 组选中后右键 → 组管理菜单 ──
    const outerMenu = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-outer"]')
    if (!outerMenu) return
    await selectGroup(page, 'grp-outer')
    await page.mouse.click(Math.round(outerMenu.x + outerMenu.w / 2), Math.round(outerMenu.y + outerMenu.h / 2), { button: 'right' })
    await sleep(450)
    check('右键弹出组管理菜单', await waitFor(page, () => !!document.querySelector('[data-tm-group-menu]'), 5000))
    check('弹菜单不会改变组选中状态', (await selectedGroupId(page)) === 'grp-outer',
      String(await selectedGroupId(page)))
    check('菜单含「解散组」', await page.evaluate(() => !!document.querySelector('[data-tm-group-menu-dissolve]')))
    check('菜单含「边框样式」', await page.evaluate(() => !!document.querySelector('[data-tm-group-menu-style]')))

    // ── 9b. 改名 / 成员信息 / 切换样式（同时验证捕获分发放行菜单内点击）──
    check('菜单含「重命名」', await page.evaluate(() => !!document.querySelector('[data-tm-group-menu-rename]')))
    check('菜单显示派生成员信息', await page.evaluate(() => {
      const el = document.querySelector('[data-tm-group-menu-info]')
      return !!el && /\d+\s*个成员/.test(el.textContent || '')
    }))
    await page.evaluate(() => document.querySelector('[data-tm-group-menu-rename]')?.click())
    await sleep(250)
    const renameReady = await page.evaluate(() => !!document.querySelector('[data-tm-group-rename-input]'))
    check('重命名展开内联输入框', renameReady)
    if (renameReady) {
      await page.click('[data-tm-group-rename-input]')
      await page.keyboard.down('Control')
      await page.keyboard.press('A')
      await page.keyboard.up('Control')
      await page.keyboard.type('Renamed-Outer')
      await page.keyboard.press('Enter')
      await sleep(700)
      check('改名已落盘',
        await waitForGraph(() => readGraph().groups?.['grp-outer']?.name === 'Renamed-Outer', 10000),
        String(readGraph().groups?.['grp-outer']?.name))
    }

    const outerForStyle = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-outer"]')
    if (outerForStyle) {
      const menuPoint = {
        x: Math.round(outerForStyle.x + outerForStyle.w / 2),
        y: Math.round(outerForStyle.y + outerForStyle.h / 2),
      }
      await page.mouse.click(menuPoint.x, menuPoint.y, { button: 'right' })
      await sleep(400)
      const styleReady = await page.evaluate(() => !!document.querySelector('[data-tm-group-menu-style="solid"]'))
      check('菜单提供第二种边框样式', styleReady)
      if (styleReady) {
        await page.evaluate(() => document.querySelector('[data-tm-group-menu-style="solid"]')?.click())
        await sleep(700)
        check('切到单线后外组内线消失',
          await waitFor(page, () => !document.querySelector('[data-tm-group-frame-inner][data-tm-group-id="grp-outer"]'), 5000))
        check('边框样式已落盘',
          await waitForGraph(() => readGraph().groups?.['grp-outer']?.frameStyle === 'solid', 10000),
          String(readGraph().groups?.['grp-outer']?.frameStyle))
      }
      // 第 10 步要直接点解散按钮，这里重新打开组菜单（组仍处于选中态）。
      await page.mouse.click(menuPoint.x, menuPoint.y, { button: 'right' })
      await sleep(400)
    }

    // ── 9c. 嵌套父组整组移动（子组必须跟着走，层级指针必须保留）──
    // 此刻 grp-outer 仍是 grp-inner 的父组，菜单已由上面重新右键打开。
    // 搬运对象由显式归属递归展开：父组 + 后代子组 + 它们的全部成员。
    const nestedMoveEntry = await waitFor(page, () => !!document.querySelector('[data-tm-group-menu-move-room]'), 5000)
    check('父组菜单同样提供「移动到房间…」', nestedMoveEntry)
    if (nestedMoveEntry) {
      await page.evaluate(() => document.querySelector('[data-tm-group-menu-move-room]')?.click())
      await sleep(500)
      const nestedDialog = await waitFor(page, () => {
        const title = document.querySelector('#node-move-to-room-title')
        return !!title && (title.textContent || '').includes('移动组到房间')
      }, 8000)
      check('父组移动对话框按「组」措辞打开', nestedDialog)
      if (nestedDialog) {
        const pickedNested = await page.evaluate(() => {
          const nameBtn = [...document.querySelectorAll('[role="dialog"] button')]
            .find((b) => (b.textContent || '').trim().startsWith('节点 D'))
          const row = nameBtn?.parentElement
          const btn = row
            ? [...row.querySelectorAll('button')].find((b) => (b.textContent || '').includes('移动到此'))
            : null
          if (!btn) return false
          btn.click()
          return true
        })
        check('父组移动可选中目标房间', pickedNested)
        await sleep(1500)
        check('父组与子组定义都离开源房间',
          await waitForGraph(() => !readGraph().groups?.['grp-outer'] && !readGraph().groups?.['grp-inner'], 12000),
          JSON.stringify(Object.keys(readGraph().groups ?? {})))
        check('目标房间拿到父组定义（改名 / 样式原样迁移）',
          await waitForGraph(() => readRoom('node-d').groups?.['grp-outer']?.name === 'Renamed-Outer', 12000),
          JSON.stringify(readRoom('node-d').groups?.['grp-outer'] ?? null))
        check('目标房间拿到子组定义且层级指针保留',
          await waitForGraph(() => readRoom('node-d').groups?.['grp-inner']?.parentGroupId === 'grp-outer', 12000),
          JSON.stringify(readRoom('node-d').groups?.['grp-inner'] ?? null))
        check('嵌套成员全部迁到目标房间且归属保留',
          await waitForGraph(() => {
            const children = readRoom('node-d').children ?? {}
            return children['node-a']?.groupId === 'grp-outer' && children['node-b']?.groupId === 'grp-inner'
          }, 12000),
          JSON.stringify(Object.keys(readRoom('node-d').children ?? {})))
        check('画布上父组与子组边框都消失',
          await waitFor(page, () => !document.querySelector('[data-tm-group-frame][data-tm-group-id="grp-outer"]')
            && !document.querySelector('[data-tm-group-frame][data-tm-group-id="grp-inner"]'), 8000))

        const undoNested = await waitFor(page, () => {
          const btn = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '撤销')
          if (!btn) return false
          btn.click()
          return true
        }, 4000)
        check('toast 提供「撤销」入口（父组移动）', undoNested)
        if (undoNested) {
          check('撤销后父组与子组定义回到源房间',
            await waitForGraph(() => !!readGraph().groups?.['grp-outer'] && !!readGraph().groups?.['grp-inner'], 12000))
          check('撤销后子组父指针恢复',
            await waitForGraph(() => readGraph().groups?.['grp-inner']?.parentGroupId === 'grp-outer', 12000),
            JSON.stringify(readGraph().groups?.['grp-inner'] ?? null))
          check('撤销后成员回到源房间且归属恢复',
            await waitForGraph(() => readGraph().children?.['node-a']?.groupId === 'grp-outer'
              && readGraph().children?.['node-b']?.groupId === 'grp-inner', 12000))
          check('撤销后目标房间不留任何组定义',
            await waitForGraph(() => Object.keys(readRoom('node-d').groups ?? {}).length === 0, 12000),
            JSON.stringify(readRoom('node-d').groups ?? null))
        }
      }
    }

    // 第 10 步要直接点解散按钮：撤销后重新选中外层组并打开菜单。
    const outerForDissolve = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-outer"]')
    if (outerForDissolve) {
      await selectGroup(page, 'grp-outer')
      await page.mouse.click(Math.round(outerForDissolve.x + outerForDissolve.w / 2),
        Math.round(outerForDissolve.y + outerForDissolve.h / 2), { button: 'right' })
      await sleep(450)
      await waitFor(page, () => !!document.querySelector('[data-tm-group-menu-dissolve]'), 5000)
    }

    // ── 10. 解散组 ──
    await page.evaluate(() => document.querySelector('[data-tm-group-menu-dissolve]')?.click())
    await sleep(700)
    check('解散外层后外层边框消失',
      await waitFor(page, () => !document.querySelector('[data-tm-group-frame][data-tm-group-id="grp-outer"]'), 5000))
    check('成员节点仍在', await waitFor(page, () => document.querySelectorAll('.react-flow__node').length >= 6, 5000))
    check('落盘：外层组已从组表移除',
      await waitForGraph(() => !readGraph().groups?.['grp-outer'], 10000))

    // ── 11. 显式归属：拖入编入 / 拖出解除 / 几何变化不吸入 / 最小框 ──
    // 坐标全部动态读：前面的用例已多次移动组与节点。
    //
    // 零留白口径下「组框 = 成员包围盒」，单成员子组框内没有任何空白格，
    // 一个 4×4 格的节点想被拖入必须逐格精确重合（且必然压住已有成员）。
    // 所以先用 nw 角手柄把 inner 框合法扩出一条空白通道（扩框只读不改归属），
    // 再验「明确拖入」——这才是零留白下真实可用的操作路径。
    const innerBeforeExpand = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-inner"]')
    if (innerBeforeExpand) {
      await selectGroup(page, 'grp-inner')
      const innerNw = await page.evaluate(() => {
        const el = document.querySelector('[data-tm-group-resize-handle][data-tm-group-id="grp-inner"]')
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
      })
      if (innerNw) {
        await page.mouse.move(Math.round(innerNw.x), Math.round(innerNw.y))
        await page.mouse.down()
        await page.mouse.move(Math.round(innerNw.x) - 60, Math.round(innerNw.y) - 48, { steps: 10 })
        await sleep(150)
        await page.mouse.up()
        await sleep(700)
      }
    }
    const innerNow = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-inner"]')
    check('夹具：扩框后子组内有可用空白且不改成员归属',
      !!innerNow && innerNow.w > (innerBeforeExpand?.w ?? 0) + 20 && nodeOwner('node-b') === 'grp-inner',
      JSON.stringify({ before: innerBeforeExpand, after: innerNow, ownerB: nodeOwner('node-b') }))
    const cBefore = await readRect(page, '.react-flow__node[data-id="node-c"]')
    if (innerNow && cBefore) {
      const drop = { x: Math.round(innerNow.x + innerNow.w / 2), y: Math.round(innerNow.y + innerNow.h / 2) }
      await page.mouse.move(Math.round(cBefore.cx), Math.round(cBefore.cy))
      await page.mouse.down()
      await page.mouse.move(drop.x, drop.y, { steps: 14 })
      await sleep(250)
      const dragProbe = await page.evaluate(() => ({
        c: document.querySelector('.react-flow__node[data-id="node-c"]')?.getBoundingClientRect().toJSON(),
        inner: document.querySelector('[data-tm-group-frame][data-tm-group-id="grp-inner"]')?.getBoundingClientRect().toJSON(),
        targets: [...document.querySelectorAll('[data-tm-group-drop-target]')].map((e) => e.getAttribute('data-tm-group-drop-target')),
        dropRadius: (() => {
          const el = document.querySelector('[data-tm-group-drop-target="grp-inner"]')
          return el ? getComputedStyle(el).borderRadius : null
        })(),
      }))
      check('拖入组内时目标组边框与蒙版高亮', await page.evaluate(() =>
        !!document.querySelector('[data-tm-group-drop-target="grp-inner"]')),
        JSON.stringify({ drop, innerNow, cBefore, dragProbe }))
      check('拖入高亮也是直角（与组框轮廓完全重合）', dragProbe.dropRadius === '0px',
        String(dragProbe.dropRadius))
      await page.mouse.up()
      await sleep(900)
      check('明确拖入 → 节点显式编入最内层组',
        await waitForGraph(() => nodeOwner('node-c') === 'grp-inner', 10000), String(nodeOwner('node-c')))
      check('高亮在松手后收起', await page.evaluate(() => !document.querySelector('[data-tm-group-drop-target]')))

      const cInside = await readRect(page, '.react-flow__node[data-id="node-c"]')
      if (cInside) {
        await page.mouse.move(Math.round(cInside.cx), Math.round(cInside.cy))
        await page.mouse.down()
        await page.mouse.move(Math.round(cBefore.cx), Math.round(cBefore.cy), { steps: 14 })
        await sleep(150)
        await page.mouse.up()
        await sleep(900)
        check('拖出组 → 归属自动解除',
          await waitForGraph(() => nodeOwner('node-c') === null, 10000), String(nodeOwner('node-c')))
      }
    }

    // 移动组覆盖到组外节点：既不能吸入，也不能把它带走。
    const innerForMove = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-inner"]')
    const dBefore = await readRect(page, '.react-flow__node[data-id="node-d"]')
    if (innerForMove && dBefore) {
      const from = { x: Math.round(innerForMove.x + innerForMove.w / 2), y: Math.round(innerForMove.y + innerForMove.h / 2) }
      await selectGroup(page, 'grp-inner')
      await page.mouse.move(from.x, from.y)
      await page.mouse.down()
      await page.mouse.move(Math.round(dBefore.cx), Math.round(dBefore.cy), { steps: 12 })
      await sleep(150)
      await page.mouse.up()
      await sleep(900)
      const innerMoved = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-inner"]')
      const dAfter = await readRect(page, '.react-flow__node[data-id="node-d"]')
      check('夹具：移动组后框确实覆盖了组外节点',
        !!innerMoved && !!dAfter && inRect(dAfter, innerMoved),
        innerMoved && dAfter ? JSON.stringify({ d: dAfter, g: innerMoved }) : 'n/a')
      check('移动组不得吸入框内其它节点', nodeOwner('node-d') === null, String(nodeOwner('node-d')))
      check('组外节点没有被组一起带走',
        !!dAfter && Math.abs(dAfter.x - dBefore.x) < 2 && Math.abs(dAfter.y - dBefore.y) < 2)
    }

    // 拉框：扩大不吸入，继续缩小被「包含所有直接成员」的最小框钳住。
    const innerHandle = await page.evaluate(() => {
      const el = document.querySelector('[data-tm-group-resize-handle][data-tm-group-id="grp-inner"]')
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })
    if (innerHandle) {
      await page.mouse.move(Math.round(innerHandle.x), Math.round(innerHandle.y))
      await page.mouse.down()
      await page.mouse.move(Math.round(innerHandle.x) - 120, Math.round(innerHandle.y) - 96, { steps: 10 })
      await sleep(150)
      await page.mouse.up()
      await sleep(800)
      check('扩框不得吸入范围内其它节点',
        nodeOwner('node-c') === null && nodeOwner('node-d') === null)

      const grownHandle = await page.evaluate(() => {
        const el = document.querySelector('[data-tm-group-resize-handle][data-tm-group-id="grp-inner"]')
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
      })
      if (grownHandle) {
        await page.mouse.move(Math.round(grownHandle.x), Math.round(grownHandle.y))
        await page.mouse.down()
        await page.mouse.move(Math.round(grownHandle.x) + 400, Math.round(grownHandle.y) + 300, { steps: 12 })
        await sleep(150)
        await page.mouse.up()
        await sleep(800)
        const innerShrunk = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-inner"]')
        const bRect = await readRect(page, '.react-flow__node[data-id="node-b"]')
        check('继续缩小被最小框钳住：成员仍在框内',
          !!innerShrunk && !!bRect && inRect(bRect, innerShrunk),
          innerShrunk && bRect ? JSON.stringify({ b: bRect, g: innerShrunk }) : 'n/a')
        check('拉框不得改变任何节点归属',
          nodeOwner('node-b') === 'grp-inner' && nodeOwner('node-d') === null)
      }
    }

    // ── 12. 整组移动到房间（组定义随成员同事务迁移）──
    // 目标房间 = 组外节点 node-d（下钻即房间）。搬 grp-inner（成员 node-b）；
    // 外层组已在第 10 步解散，grp-inner 此时是顶层组。
    // 组定义（rooms.groups_json）与节点归属（nodes.group_id）是两份真源：
    // 只搬节点不搬组定义，目标房间会出现「节点归属指向不存在的组」。
    const innerMoveFrame = await readRect(page, '[data-tm-group-frame][data-tm-group-id="grp-inner"]')
    if (innerMoveFrame) {
      const movePoint = {
        x: Math.round(innerMoveFrame.x + innerMoveFrame.w / 2),
        y: Math.round(innerMoveFrame.y + innerMoveFrame.h / 2),
      }
      await selectGroup(page, 'grp-inner')
      await page.mouse.click(movePoint.x, movePoint.y, { button: 'right' })
      await sleep(450)
      const moveEntryReady = await waitFor(page, () => !!document.querySelector('[data-tm-group-menu-move-room]'), 5000)
      check('组菜单含「移动到房间…」', moveEntryReady)
      if (moveEntryReady) {
        await page.evaluate(() => document.querySelector('[data-tm-group-menu-move-room]')?.click())
        await sleep(500)
        check('点菜单项后组菜单收起',
          await waitFor(page, () => !document.querySelector('[data-tm-group-menu]'), 5000))
        const dialogReady = await waitFor(page, () => {
          const title = document.querySelector('#node-move-to-room-title')
          return !!title && (title.textContent || '').includes('移动组到房间')
        }, 8000)
        check('打开移动对话框并按「组」措辞', dialogReady)
        if (dialogReady) {
          // 目标房间 = 源房间下的子节点 node-d：列表里点它那一行的「移动到此」。
          // 精确匹配「房间名按钮」再取它那一行的「移动到此」：
          // 用容器文本 includes 会命中整张列表的祖先 div，点到的就是别人的按钮。
          const picked = await page.evaluate(() => {
            const nameBtn = [...document.querySelectorAll('[role="dialog"] button')]
              .find((b) => (b.textContent || '').trim().startsWith('节点 D'))
            const row = nameBtn?.parentElement
            const btn = row
              ? [...row.querySelectorAll('button')].find((b) => (b.textContent || '').includes('移动到此'))
              : null
            if (!btn) return false
            btn.click()
            return true
          })
          check('对话框可选中目标房间', picked)
          await sleep(1200)
          check('成员节点已离开源房间',
            await waitForGraph(() => !readGraph().children?.['node-b'], 10000),
            JSON.stringify(Object.keys(readGraph().children ?? {})))
          check('源房间不再有该组定义',
            await waitForGraph(() => !readGraph().groups?.['grp-inner'], 10000))
          check('目标房间拿到成员节点且归属保留',
            await waitForGraph(() => readRoom('node-d').children?.['node-b']?.groupId === 'grp-inner', 10000),
            JSON.stringify(readRoom('node-d').children?.['node-b'] ?? null))
          check('目标房间拿到组定义（边框样式 / 名称原样迁移）',
            await waitForGraph(() => readRoom('node-d').groups?.['grp-inner']?.name === '1.1 基础', 10000),
            JSON.stringify(readRoom('node-d').groups ?? null))
          check('画布上该组边框与成员节点都消失',
            await waitFor(page, () => !document.querySelector('[data-tm-group-frame][data-tm-group-id="grp-inner"]')
              && !document.querySelector('.react-flow__node[data-id="node-b"]'), 8000))

          // 撤销：toast 的「撤销」按钮（与画布状态面板常驻按钮共用同一历史栈）。
          const undoClicked = await waitFor(page, () => {
            const btn = [...document.querySelectorAll('button')]
              .find((b) => (b.textContent || '').trim() === '撤销')
            if (!btn) return false
            btn.click()
            return true
          }, 4000)
          check('toast 提供「撤销」入口', undoClicked)
          if (undoClicked) {
            check('撤销后组定义回到源房间',
              await waitForGraph(() => !!readGraph().groups?.['grp-inner'], 10000))
            check('撤销后成员节点回到源房间且归属恢复',
              await waitForGraph(() => readGraph().children?.['node-b']?.groupId === 'grp-inner', 10000))
            check('撤销后目标房间不再有该组',
              await waitForGraph(() => !readRoom('node-d').groups?.['grp-inner'], 10000))
          }
        }
      }
    }

    // ── 13. 阅读模式滚轮缩放 + 中键平移（只改镜头不改图；松开 Space 镜头保持）──
    const readViewportView = () => page.evaluate(() => {
      const el = document.querySelector('.tm-canvas-scroll-host .react-flow__viewport')
      if (!el) return null
      const computed = getComputedStyle(el).transform
      const matrix = computed && computed !== 'none' ? new DOMMatrixReadOnly(computed) : null
      return { scale: matrix ? matrix.a : 1, transform: computed }
    })
    const nodeForWheel = await readRect(page, '.react-flow__node[data-id="node-a"]')
    if (nodeForWheel) {
      const viewBefore = await readViewportView()
      let zoomedScaleDuringSpace = viewBefore ? viewBefore.scale : null
      await withSpace(page, async () => {
        await page.mouse.move(Math.round(nodeForWheel.cx), Math.round(nodeForWheel.cy))
        // 连滚放大到接近 200% 上限：内容尺寸 × 缩放后超过视口，才有可滚余量验证拖拽平移。
        for (let i = 0; i < 14; i += 1) {
          await page.mouse.wheel({ deltaY: -240 })
          await sleep(180)
          const current = await readViewportView()
          if (current) zoomedScaleDuringSpace = current.scale
          if (current && current.scale >= 1.98) break
        }
      })
      await sleep(350)
      const viewAfterRelease = await readViewportView()
      check('阅读模式滚轮向上 → 放大视口（可连续放大到上限）',
        !!viewBefore && zoomedScaleDuringSpace > viewBefore.scale + 0.5,
        JSON.stringify({ before: viewBefore, during: zoomedScaleDuringSpace }))
      check('松开 Space 后缩放保持（退出模式不复位镜头）',
        !!viewAfterRelease && Math.abs(viewAfterRelease.scale - (zoomedScaleDuringSpace ?? 0)) < 0.001,
        JSON.stringify({ during: zoomedScaleDuringSpace, after: viewAfterRelease }))
    }
    // 放大后可滚余量 > 0：在画布中央（任意落点）按住 Space 左键拖拽 = 视口真实平移。
    const canvasCenter = await page.evaluate(() => {
      const host = document.querySelector('.tm-canvas-scroll-host')
      if (!host) return null
      const r = host.getBoundingClientRect()
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
    })
    if (canvasCenter) {
      const scrollBeforeDrag = await readHostScroll()
      const dragDx = scrollBeforeDrag && scrollBeforeDrag.left + 72 <= scrollBeforeDrag.maxLeft ? -70 : 70
      const dragDy = scrollBeforeDrag && scrollBeforeDrag.top + 58 <= scrollBeforeDrag.maxTop ? -56 : 56
      await withSpace(page, async () => {
        await page.mouse.move(canvasCenter.x, canvasCenter.y)
        await page.mouse.down()
        await page.mouse.move(canvasCenter.x + dragDx, canvasCenter.y + dragDy, { steps: 10 })
        await sleep(150)
        await page.mouse.up()
      })
      await sleep(500)
      const scrollAfterDrag = await readHostScroll()
      check('阅读模式在画布任意落点左键拖拽 → 视口随拖拽平移',
        !!scrollBeforeDrag && !!scrollAfterDrag
          && Math.abs((scrollAfterDrag.left - scrollBeforeDrag.left) + dragDx) <= 2
          && Math.abs((scrollAfterDrag.top - scrollBeforeDrag.top) + dragDy) <= 2,
        JSON.stringify({ before: scrollBeforeDrag, after: scrollAfterDrag, dragDx, dragDy }))
      await sleep(300)
      const scrollSettled = await readHostScroll()
      check('松开 Space 后视口位置保持（退出模式不复位镜头）',
        !!scrollAfterDrag && !!scrollSettled
          && scrollSettled.left === scrollAfterDrag.left && scrollSettled.top === scrollAfterDrag.top,
        JSON.stringify({ afterDrag: scrollAfterDrag, settled: scrollSettled }))
    }
    // 中键拖拽平移（用户确认项）：任意落点（含节点表面）可拖镜头，浏览器自动滚动被拦下。
    const nodeForMiddlePan = await readRect(page, '.react-flow__node[data-id="node-a"]')
      ?? await readRect(page, '.react-flow__node')
    if (nodeForMiddlePan) {
      const panBefore = await readHostScroll()
      const graphBeforeMiddle = JSON.stringify(readGraph().children ?? {})
      const panDx = panBefore && panBefore.left + 60 <= panBefore.maxLeft ? -60
        : (panBefore && panBefore.left >= 60 ? 60 : 0)
      const panDy = panBefore && panBefore.top + 48 <= panBefore.maxTop ? -48
        : (panBefore && panBefore.top >= 48 ? 48 : 0)
      await page.mouse.move(Math.round(nodeForMiddlePan.cx), Math.round(nodeForMiddlePan.cy))
      await page.mouse.down({ button: 'middle' })
      await page.mouse.move(Math.round(nodeForMiddlePan.cx) + panDx,
        Math.round(nodeForMiddlePan.cy) + panDy, { steps: 8 })
      await sleep(120)
      await page.mouse.up({ button: 'middle' })
      await sleep(400)
      const panAfter = await readHostScroll()
      check('中键在节点表面拖拽 → 平移视口', !!panBefore && !!panAfter
        && (panDx !== 0 || panDy !== 0)
        && Math.abs((panAfter.left - panBefore.left) + panDx) <= 2
        && Math.abs((panAfter.top - panBefore.top) + panDy) <= 2,
      JSON.stringify({ before: panBefore, after: panAfter, panDx, panDy }))
      check('中键拖拽只动镜头不改图', JSON.stringify(readGraph().children ?? {}) === graphBeforeMiddle)
    }
  } finally {
    try { await browser.disconnect() } catch { /* 已断开 */ }
    if (spawned) { try { spawned.kill() } catch { /* 已退出 */ } }
  }

  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} 通过`)
  if (failed.length > 0) {
    console.error('NODE_GROUPS_GUI_FAILED')
    process.exit(1)
  }
  console.log('NODE_GROUPS_GUI_VERIFIED')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
