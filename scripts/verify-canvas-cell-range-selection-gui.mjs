/**
 * 「表格式格区域多选 / 全模式统一」真机冒烟（GUI）。
 *
 * 跑法（源码改动后必须先 npm run build）：
 *   node scripts/verify-canvas-cell-range-selection-gui.mjs
 *
 * 独立 CDP 端口 9268 + 独立临时工作区 + 独立 Electron profile，绝不复用 9222。
 *
 * 覆盖：
 *  - Shift + **从节点上起手**拖拽：节点绝不移动（不写坐标、不落盘），只产生选区；
 *  - 拖拽中选区矩形边界贴格线、命中口径完全包含、Ctrl 追加独立 region；
 *  - 松手后矩形与标头高亮立即收起，但选中集合保留、移动节点期间不再有残留框；
 *  - Esc 收口、选区内右键出多选菜单（证明收起的只是视觉，状态仍在）；
 *  - 「手势层不读 panMode」由静态门禁锁住，free / fixed 共用同一条链。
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
const PORT = Number(process.env.TOPOMIND_RANGE_CDP_PORT || 9268)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-gui-cell-range-selection')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = '格区域多选测试库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const GRAPH_FILE = path.join(KB_DIR, '_graph.json')
const GRID = { width: 30, height: 24 }

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readGraph = () => JSON.parse(fs.readFileSync(GRAPH_FILE, 'utf8'))

function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}

function setupWorkDir() {
  if (!ROOT.includes('tm-gui-cell-range-selection')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  for (const d of [path.join(WORKDIR, 'kbs'), path.join(WORKDIR, 'logs')]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(WORKDIR, '_config.json'), JSON.stringify({ version: 1 }), 'utf8')
  fs.mkdirSync(KB_DIR, { recursive: true })
  // 全部对齐 30×24 格：a/b 占 col2..5 / col8..11、row2..5；c/d 在 row10..13。
  // e / f 是**视野外**节点（一个在很右、一个在很下）：专供「选区拖出画布时镜头跟随」用例，
  // 它们让内容尺寸超出视口，滚动宿主才有可滚距离。
  const node = (name, x, y) => ({ name, x, y, width: 120, height: 96 })
  fs.writeFileSync(GRAPH_FILE, JSON.stringify({
    children: {
      'node-a': node('节点 A', 60, 48),
      'node-b': node('节点 B', 240, 48),
      'node-c': node('节点 C', 60, 240),
      'node-d': node('节点 D', 240, 240),
      'node-e': node('节点 E（视野外·右）', 1620, 48),
      'node-f': node('节点 F（视野外·下）', 60, 1200),
    },
    edges: [], zoom: 1, pan: { x: 0, y: 0 },
  }, null, 2), 'utf8')
  for (const id of ['node-a', 'node-b', 'node-c', 'node-d', 'node-e', 'node-f']) {
    fs.mkdirSync(path.join(KB_DIR, id, '_docs'), { recursive: true })
    fs.writeFileSync(path.join(KB_DIR, id, '_docs', 'tree.json'), JSON.stringify({ version: 2, documents: {} }), 'utf8')
  }
  // 旧档自动迁移已从运行时下线：夹具必须显式调用归档的离线迁移器把造好的目录导入 SQLite，
  // 否则应用会停在「缺少 SQLite 知识库 topomind.db」（本门禁曾因此整体跑不起来）。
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

/** 落盘是 saveLater 异步写：轮询 _graph.json，避免把 debounce 当成立即生效。 */
async function waitForGraph(fn, timeout = 10000) {
  const end = Date.now() + timeout
  while (end > Date.now()) {
    if (fn()) return true
    await sleep(250)
  }
  return false
}

async function enterWorkspaceWithDock(page, dock) {
  await page.setViewport({ width: 1400, height: 900 })
  await page.evaluate(({ dir, dockState }) => {
    localStorage.setItem('topomind_last_workspace', dir)
    localStorage.setItem('topomind_recent_workspaces', JSON.stringify([{ path: dir, lastOpened: Date.now() }]))
    localStorage.setItem('topomind_node_tree_panel_v1', dockState)
  }, { dir: WORKDIR, dockState: dock })
  await page.reload({ waitUntil: 'networkidle2' })
  await sleep(2200)
  await page.evaluate((name) => {
    const els = [...document.querySelectorAll('*')].filter((e) =>
      e.children.length === 0 && (e.textContent || '').includes(name))
    if (els.length) els[0].parentElement?.click()
  }, KB_NAME)
  return waitFor(page, () => document.querySelectorAll('.react-flow__node').length >= 4, 15000)
}

async function enterWorkspace(page) {
  // 左侧节点树是 absolute 浮层，会盖住画布左侧节点；折叠后鼠标落点才在画布上。
  return enterWorkspaceWithDock(page, 'collapsed')
}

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
  return waitFor(page, () => !!document.querySelector('[data-tm-canvas-ruler-on]'), 8000)
}

const selectedIds = (page) => page.evaluate(() =>
  [...document.querySelectorAll('.react-flow__node.selected')]
    .map((n) => n.getAttribute('data-id')).sort())

const rangeRects = (page) => page.evaluate(() =>
  [...document.querySelectorAll('[data-tm-cell-range-rect]')].map((el) => ({
    x: Number(el.getAttribute('data-tm-cell-range-x')),
    y: Number(el.getAttribute('data-tm-cell-range-y')),
    width: Number(el.getAttribute('data-tm-cell-range-width')),
    height: Number(el.getAttribute('data-tm-cell-range-height')),
  })))

const rulerHighlighted = (page) => page.evaluate(() =>
  document.querySelectorAll('[data-tm-canvas-ruler-selected="true"]').length)

/**
 * 拖拽中（pointerup 之前）与松手后各取一次快照：矩形 / 标头高亮只在
 * dragging 期间可见，选中集合则必须保留。drag() 用于不需要视觉快照的场景。
 */
async function dragWithProbe(page, from, to, modifier) {
  await page.keyboard.down(modifier)
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(to.x, to.y, { steps: 16 })
  await sleep(160)
  const during = { rects: await rangeRects(page), highlighted: await rulerHighlighted(page) }
  await page.mouse.up()
  await page.keyboard.up(modifier)
  await sleep(300)
  const after = { rects: await rangeRects(page), highlighted: await rulerHighlighted(page) }
  return { during, after }
}

async function drag(page, from, to, modifier) {
  await dragWithProbe(page, from, to, modifier)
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
    check('进入工作空间并渲染 4 个节点', entered)
    if (!entered) {
      console.error('[debug]', await page.evaluate(() => ({
        url: location.href,
        nodes: document.querySelectorAll('.react-flow__node').length,
        text: (document.body.innerText || '').slice(0, 400),
      })))
    }

    const readRects = () => page.evaluate(() => Object.fromEntries(['node-a', 'node-b', 'node-c', 'node-d'].map((id) => {
      const el = document.querySelector(`.react-flow__node[data-id="${id}"]`)
      if (!el) return [id, null]
      const r = el.getBoundingClientRect()
      return [id, { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 }]
    })))
    let rects = await readRects()
    for (let i = 0; i < 30; i += 1) {
      await sleep(200)
      const next = await readRects()
      const stable = Object.keys(next).every((id) => next[id] && rects[id]
        && Math.abs(next[id].x - rects[id].x) < 0.5 && Math.abs(next[id].y - rects[id].y) < 0.5)
      rects = next
      if (stable) break
    }
    if (!Object.values(rects).every(Boolean)) { check('四个节点都可定位', false, JSON.stringify(rects)); return }

    // 世界 → 屏幕：用 a/b 的 180 世界像素间距反推 zoom，避免依赖 transform 读数。
    const zoom = (rects['node-b'].x - rects['node-a'].x) / 180
    const screen = (wx, wy) => ({
      x: rects['node-a'].x + (wx - 60) * zoom,
      y: rects['node-a'].y + (wy - 48) * zoom,
    })
    const graphBefore = JSON.stringify(readGraph().children['node-a'])

    // 1) 普通点击：单选，且不产生范围选区。
    await page.mouse.click(rects['node-a'].cx, rects['node-a'].cy)
    await sleep(250)
    check('普通单击 = 单选', JSON.stringify(await selectedIds(page)) === '["node-a"]', JSON.stringify(await selectedIds(page)))
    check('普通单击不产生范围选区', (await rangeRects(page)).length === 0)
    await page.keyboard.down('Shift')
    await sleep(200)
    const shiftHintVisible = await page.evaluate(() =>
      [...document.querySelectorAll('div')].some((el) =>
        (el.textContent || '').includes('按住 Shift 拖拽选一片格')))
    await page.keyboard.up('Shift')
    check('按住 Shift 不再出现画布提示框', !shiftHintVisible)

    // 半格错位回归：格 col3/row3 = 世界 [90,120)×[72,96)，中心 (105,84)。
    // 曾经因为 screenToFlowPosition 默认吃 snapToGrid 的就近吸附，中心右/下半边
    // 会被判到 col4/row4（相邻右/下格），这里三个落点必须全部得到同一个单格矩形。
    for (const [label, point] of [
      ['格中心', screen(105, 84)],
      ['中心偏右 0.3 格', screen(114, 84)],
      ['中心偏下 0.3 格', screen(105, 91.2)],
    ]) {
      await page.keyboard.down('Shift')
      await page.mouse.move(point.x, point.y)
      await page.mouse.down()
      await sleep(160)
      const cellRect = (await rangeRects(page))[0]
      await page.mouse.up()
      await page.keyboard.up('Shift')
      await sleep(220)
      check(`半格错位回归：${label}仍落在 col3/row3`,
        !!cellRect && cellRect.x === 90 && cellRect.y === 72
        && cellRect.width === 30 && cellRect.height === 24,
        JSON.stringify(cellRect))
      check(`半格错位回归：${label}松手后矩形收起`, (await rangeRects(page)).length === 0)
    }

    // 2) Shift + 从**节点 A 内部**起手拖到右下：核心回归「不再移动节点」。
    const from = screen(70, 58)   // col2,row2，落在 node-a 内部
    const to = screen(370, 170)   // col12,row7
    const shiftDrag = await dragWithProbe(page, from, to, 'Shift')
    const afterRects = await readRects()
    check('Shift 从节点上起手：节点位置没变', Math.abs(afterRects['node-a'].x - rects['node-a'].x) < 0.5
      && Math.abs(afterRects['node-a'].y - rects['node-a'].y) < 0.5,
      JSON.stringify({ before: rects['node-a'], after: afterRects['node-a'] }))
    check('Shift 从节点上起手：没有写盘（坐标未落盘）',
      JSON.stringify(readGraph().children['node-a']) === graphBefore,
      JSON.stringify(readGraph().children['node-a']))
    const selectedAfterShift = await selectedIds(page)
    check('格区域命中 A/B（完全包含，C/D 不在范围内）',
      JSON.stringify(selectedAfterShift) === '["node-a","node-b"]', JSON.stringify(selectedAfterShift))
    const rect1 = shiftDrag.during.rects
    check('拖拽中选区矩形已挂载且唯一', rect1.length === 1, JSON.stringify(rect1))
    if (rect1.length === 1) {
      const r = rect1[0]
      check('拖拽中选区边界吸附格线', r.x % GRID.width === 0 && r.y % GRID.height === 0
        && r.width % GRID.width === 0 && r.height % GRID.height === 0, JSON.stringify(r))
    }
    check('松手后选区矩形立即收起', shiftDrag.after.rects.length === 0,
      JSON.stringify(shiftDrag.after.rects))
    check('收起视觉不回滚选中集合',
      JSON.stringify(await selectedIds(page)) === '["node-a","node-b"]',
      JSON.stringify(await selectedIds(page)))

    // 3) Ctrl 追加另一片：两个独立 region，选中取并集（矩形只在拖拽期间可见）。
    const ctrlDrag = await dragWithProbe(page, screen(70, 250), screen(190, 340), 'Control')
    const selectedAfterCtrl = await selectedIds(page)
    check('Ctrl 追加独立范围（A/B/C）',
      JSON.stringify(selectedAfterCtrl) === '["node-a","node-b","node-c"]', JSON.stringify(selectedAfterCtrl))
    check('拖拽中多 region 各画一个矩形', ctrlDrag.during.rects.length === 2,
      JSON.stringify(ctrlDrag.during.rects))
    check('Ctrl 追加松手后矩形收起', ctrlDrag.after.rects.length === 0,
      JSON.stringify(ctrlDrag.after.rects))

    // 4) Esc 一次性收口：此时矩形早已收起，真正要锁的是状态与选中集合被清干净。
    await page.keyboard.press('Escape')
    await sleep(60)
    const escEarly = await selectedIds(page)
    await sleep(300)
    const escLate = await selectedIds(page)
    check('Esc 后画布无残留范围矩形', (await rangeRects(page)).length === 0)
    check('Esc 清空选中集合', escLate.length === 0,
      `early=${JSON.stringify(escEarly)} late=${JSON.stringify(escLate)}`)

    // 5) 选区内空白右键：走多选菜单（取代下线的 nodesselection-rect）。
    //    松手只收起视觉，regions 状态仍在，所以这条必须继续成立。
    await drag(page, from, to, 'Shift')
    const gap = screen(200, 100)
    await page.mouse.click(gap.x, gap.y, { button: 'right' })
    const menuOpened = await waitFor(page, () => !!document.querySelector('[data-tm-context-menu-label]'), 6000)
    const labels = await page.evaluate(() =>
      [...document.querySelectorAll('[data-tm-context-menu-label]')].map((e) => e.getAttribute('data-tm-context-menu-label')))
    check('选区内右键呼出多选菜单', menuOpened && labels.some((l) => (l || '').includes('选中')), JSON.stringify(labels))

    // 6) 【2026-12-12】自由画布下线：默认即固定左上角，重启后同一条手势链路原样生效。
    await page.keyboard.press('Escape')
    await sleep(250)
    const cfg = JSON.parse(fs.readFileSync(path.join(WORKDIR, '_config.json'), 'utf8'))
    check('工作区配置不再有按房间记忆的平移模式字段',
      !('roomCanvasPanModes' in cfg), JSON.stringify(cfg.roomCanvasPanModes))
    await enterWorkspace(page)
    await sleep(600)
    const panMode = await page.evaluate(() =>
      document.querySelector('[data-tm-canvas-pan-mode]')?.getAttribute('data-tm-canvas-pan-mode'))
    const noModeSwitch = await page.evaluate(() =>
      !document.querySelector('[data-tm-canvas-pan-mode-setting]'))
    check('重启后仍是固定左上角且无模式开关', panMode === 'fixed' && noModeSwitch,
      JSON.stringify({ panMode, noModeSwitch }))
    let fixedRects = await readRects()
    for (let i = 0; i < 20; i += 1) {
      await sleep(200)
      fixedRects = await readRects()
      if (Object.values(fixedRects).every(Boolean)) break
    }
    if (Object.values(fixedRects).every(Boolean)) {
      const fixedZoom = (fixedRects['node-b'].x - fixedRects['node-a'].x) / 180
      const fixedScreen = (wx, wy) => ({
        x: fixedRects['node-a'].x + (wx - 60) * fixedZoom,
        y: fixedRects['node-a'].y + (wy - 48) * fixedZoom,
      })
      const before = fixedRects['node-a']
      const fixedDrag = await dragWithProbe(page, fixedScreen(70, 58), fixedScreen(370, 170), 'Shift')
      const after = (await readRects())['node-a']
      check('固定模式：Shift 从节点起手仍不移动节点',
        Math.abs(after.x - before.x) < 0.5 && Math.abs(after.y - before.y) < 0.5,
        JSON.stringify({ before, after }))
      const fixedSelected = await selectedIds(page)
      check('固定模式：拖拽中同一套格区域选区生效',
        fixedDrag.during.rects.length === 1 && JSON.stringify(fixedSelected) === '["node-a","node-b"]',
        JSON.stringify({ rects: fixedDrag.during.rects, selected: fixedSelected }))
      check('固定模式：拖拽中行列标头同步高亮', fixedDrag.during.highlighted > 0,
        String(fixedDrag.during.highlighted))
      check('固定模式：松手后矩形与标头高亮一起收起',
        fixedDrag.after.rects.length === 0 && fixedDrag.after.highlighted === 0,
        JSON.stringify(fixedDrag.after))

      // 7) 多选后右键「选中集合内的某个节点」→ 编组必须覆盖整批。
      //    用户痛点：文案显示「编组选中 2 个节点」，落盘却只编了右键那一个节点。
      const groupLabel = '编组选中 2 个节点'
      const rightClickTarget = (await readRects())['node-a']
      await page.mouse.click(rightClickTarget.cx, rightClickTarget.cy, { button: 'right' })
      const groupMenuReady = await waitFor(page, () =>
        [...document.querySelectorAll('[data-tm-context-menu-label]')]
          .some((e) => e.getAttribute('data-tm-context-menu-label') === '编组选中 2 个节点'), 6000)
      check('固定模式：多选右键节点仍给出「编组选中 2 个节点」', groupMenuReady,
        JSON.stringify(await page.evaluate(() =>
          [...document.querySelectorAll('[data-tm-context-menu-label]')]
            .map((e) => e.getAttribute('data-tm-context-menu-label')))))
      await page.evaluate((label) => {
        document.querySelector(`[data-tm-context-menu-label="${label}"]`)?.click()
      }, groupLabel)
      const groupSaved = await waitForGraph(() => Object.keys(readGraph().groups || {}).length > 0, 10000)
      const graphAfterGroup = readGraph()
      const ownerA = graphAfterGroup.children['node-a'].groupId ?? null
      const ownerB = graphAfterGroup.children['node-b'].groupId ?? null
      check('固定模式：编组结果覆盖整批（A/B 同属新组，而非只编右键节点）',
        !!groupSaved && !!ownerA && ownerA === ownerB && !!graphAfterGroup.groups?.[ownerA],
        JSON.stringify({ groups: graphAfterGroup.groups, ownerA, ownerB }))
      const frame = ownerA ? graphAfterGroup.groups?.[ownerA]?.frame : null
      // A 在 col2..5、B 在 col8..11，同处 row2..5：零留白组框恰好是 col2,row2,10×4 格，
      // 不得再向四周各多占一格把邻近节点 / 空格圈进来。
      check('固定模式：编组框恰好等于成员包围盒（零留白）',
        !!frame && frame.col === 2 && frame.row === 2 && frame.columns === 10 && frame.rows === 4,
        JSON.stringify(frame))

      // 8) 原始痛点回归：框选松手后移动选中节点，画布上不得再残留那层「停在原地」的框。
      const dragFrom = { x: fixedRects['node-a'].cx, y: fixedRects['node-a'].cy }
      await page.mouse.move(dragFrom.x, dragFrom.y)
      await page.mouse.down()
      await page.mouse.move(dragFrom.x + 60, dragFrom.y + 40, { steps: 10 })
      await sleep(160)
      const rectsWhileMovingNodes = await rangeRects(page)
      const highlightWhileMovingNodes = await rulerHighlighted(page)
      await page.mouse.up()
      await sleep(300)
      check('移动选中节点期间无残留选区矩形',
        rectsWhileMovingNodes.length === 0, JSON.stringify(rectsWhileMovingNodes))
      check('移动选中节点期间标头不再高亮', highlightWhileMovingNodes === 0,
        String(highlightWhileMovingNodes))
    } else {
      check('固定模式节点可定位', false, JSON.stringify(fixedRects))
    }

    // 9) 【2026-12-16】选区拖出画布：镜头必须跟随，视野外的节点要能一次选进来。
    //    需求：Shift 拖拽多选时鼠标一旦离开画布，画布要跟着滚，否则选区永远停在边缘。
    //    两个方向各跑一遍（右 → node-e，下 → node-f），每遍跑完把镜头复位。
    const hostInfo = await page.evaluate(() => {
      const host = document.querySelector('[data-tm-canvas-scroll-host]')
      if (!host) return null
      const r = host.getBoundingClientRect()
      return {
        left: r.left, top: r.top, right: r.right, bottom: r.bottom,
        maxLeft: host.scrollWidth - host.clientWidth,
        maxTop: host.scrollHeight - host.clientHeight,
        winW: window.innerWidth, winH: window.innerHeight,
      }
    })
    check('滚动宿主可定位且两个方向都有可滚距离',
      !!hostInfo && hostInfo.maxLeft > 0 && hostInfo.maxTop > 0, JSON.stringify(hostInfo))
    if (hostInfo && hostInfo.maxLeft > 0 && hostInfo.maxTop > 0) {
      const readScroll = () => page.evaluate(() => {
        const host = document.querySelector('[data-tm-canvas-scroll-host]')
        return { left: host.scrollLeft, top: host.scrollTop }
      })
      // 锚点用**世界坐标**反推屏幕：node-c / node-d 都没被前面的用例移动过，
      // 用它们的 180 世界像素间距反推 zoom，anchor 落在空白格（世界 30,30 = col1/row1）。
      const stable = await readRects()
      const autoZoom = (stable['node-d'].x - stable['node-c'].x) / 180
      const autoScreen = (wx, wy) => ({
        x: stable['node-c'].x + (wx - 60) * autoZoom,
        y: stable['node-c'].y + (wy - 240) * autoZoom,
      })
      const anchor = autoScreen(30, 30)

      const cases = [
        {
          label: '往右越界',
          axis: 'left',
          targetId: 'node-e',
          // 指针必须真的落在画布外、但仍在窗口内（窗口边缘留 2px）。
          exit: { x: Math.round(Math.min(hostInfo.right + 24, hostInfo.winW - 2)), y: Math.round(autoScreen(400, 200).y) },
        },
        {
          label: '往下越界',
          axis: 'top',
          targetId: 'node-f',
          exit: { x: Math.round(autoScreen(400, 200).x), y: Math.round(Math.min(hostInfo.bottom + 24, hostInfo.winH - 2)) },
        },
      ]

      for (const item of cases) {
        await page.keyboard.press('Escape')
        await page.evaluate(() => {
          const host = document.querySelector('[data-tm-canvas-scroll-host]')
          host.scrollLeft = 0
          host.scrollTop = 0
        })
        await sleep(500)

        await page.keyboard.down('Shift')
        await page.mouse.move(anchor.x, anchor.y)
        await page.mouse.down()
        await page.mouse.move(item.exit.x, item.exit.y, { steps: 12 })
        const scrollAtExit = await readScroll()
        // 指针停在画布外**不动**：镜头仍要持续跟随，选区持续向外扩。
        let followed = false
        for (let i = 0; i < 40 && !followed; i += 1) {
          await sleep(300)
          const now = await readScroll()
          followed = now[item.axis] > scrollAtExit[item.axis] + 120
        }
        check(`${item.label}：指针停在画布外时镜头持续跟随`, followed,
          JSON.stringify({ exit: item.exit, scrollAtExit, now: await readScroll() }))

        let selectedFar = []
        for (let i = 0; i < 40; i += 1) {
          selectedFar = await selectedIds(page)
          if (selectedFar.includes(item.targetId)) break
          await sleep(300)
        }
        check(`${item.label}：视野外节点被一次选进来（${item.targetId}）`,
          selectedFar.includes(item.targetId), JSON.stringify(selectedFar))
        const dragRects = await rangeRects(page)
        check(`${item.label}：跟随期间选区仍贴格线`,
          dragRects.length > 0 && dragRects.every((r) => r.x % GRID.width === 0 && r.y % GRID.height === 0
            && r.width % GRID.width === 0 && r.height % GRID.height === 0), JSON.stringify(dragRects))

        await page.mouse.up()
        await page.keyboard.up('Shift')
        const atRelease = await readScroll()
        await sleep(700)
        const afterRelease = await readScroll()
        check(`${item.label}：松手后镜头立刻停住（不得继续滚）`,
          Math.abs(afterRelease.left - atRelease.left) < 1 && Math.abs(afterRelease.top - atRelease.top) < 1,
          JSON.stringify({ atRelease, afterRelease }))
        check(`${item.label}：松手后选中集合保留`, (await selectedIds(page)).includes(item.targetId),
          JSON.stringify(await selectedIds(page)))
      }

      // 复位镜头与选中，避免影响人工复查。
      await page.keyboard.press('Escape')
      await page.evaluate(() => {
        const host = document.querySelector('[data-tm-canvas-scroll-host]')
        host.scrollLeft = 0
        host.scrollTop = 0
      })
      await sleep(400)
    }

    const failed = results.filter((r) => !r.ok)
    console.log(`\n${failed.length ? 'RANGE_SELECTION_GUI_FAILED' : 'RANGE_SELECTION_GUI_PASSED'} (${results.length - failed.length}/${results.length})`)
    if (failed.length) process.exitCode = 1
  } finally {
    await browser.disconnect()
    if (spawned) spawned.kill()
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
