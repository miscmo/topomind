/**
 * 「固定左上角」单模式真机冒烟（GUI，2026-12-12 自由画布已下线）。
 *
 * 用法：node scripts/verify-canvas-pan-mode-gui.mjs
 * 独立 CDP 端口 9262 + 独立临时工作区 + 独立 Electron profile，绝不复用 9222。
 *
 * 夹具刻意放一个负坐标节点和一个远在右下的节点：既验证首载时「带文件级备份的
 * 一次性整体平移归位」，也保证 100% 下内容远大于视口、真原生滚动条一定可滚。
 * 归位后滚动 0 位恒等于世界原点 (0,0)，viewport.x/y 必须为 0。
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
const PORT = Number(process.env.TOPOMIND_PAN_CDP_PORT || 9262)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-gui-canvas-pan')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = '固定画布测试库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const GRAPH_FILE = path.join(KB_DIR, '_graph.json')
const CONFIG_FILE = path.join(WORKDIR, '_config.json')
const FIRST_NODE = 'pan-node-a'

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readConfig = () => JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
const readGraph = () => JSON.parse(fs.readFileSync(GRAPH_FILE, 'utf8'))
const findOriginBackups = () => {
  const base = path.join(WORKDIR, '.topomind', 'canvas-origin-backups')
  if (!fs.existsSync(base)) return []
  return fs.readdirSync(base, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(base, entry.name))
}

function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}

function setupWorkDir() {
  if (!ROOT.includes('tm-gui-canvas-pan')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  for (const d of [path.join(WORKDIR, 'kbs'), path.join(WORKDIR, 'logs')]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ version: 1 }), 'utf8')
  fs.mkdirSync(KB_DIR, { recursive: true })
  fs.writeFileSync(GRAPH_FILE, JSON.stringify({
    children: {
      [FIRST_NODE]: { name: '原点节点', kind: 'knowledge', x: 0, y: 0 },
      'pan-node-b': { name: '右下远节点', kind: 'knowledge', x: 2600, y: 1800 },
      'pan-node-c': { name: '负坐标节点', kind: 'knowledge', x: -400, y: -200 },
    },
    edges: [], zoom: 1, pan: { x: 0, y: 0 },
  }, null, 2), 'utf8')
  // 【2026-12-11】给原点节点挂一份子房间 _graph.json：末段要真机实测「固定模式进入
  // 子房间后面包屑贴列标条」。只加子房间文件，不动根房间节点数 / 坐标 / 备份断言。
  const childDir = path.join(KB_DIR, FIRST_NODE)
  fs.mkdirSync(childDir, { recursive: true })
  fs.writeFileSync(path.join(childDir, '_graph.json'), JSON.stringify({
    children: { 'pan-child-a': { name: '子房间节点', kind: 'knowledge', x: 0, y: 0 } },
    edges: [], zoom: 1, pan: { x: 0, y: 0 },
  }, null, 2), 'utf8')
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

async function waitFor(page, fn, timeout = 10000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await page.evaluate(fn)) return true
    await sleep(200)
  }
  return false
}

async function enterWorkspace(page) {
  await page.setViewport({ width: 1400, height: 900 })
  await page.evaluate((dir) => {
    localStorage.setItem('topomind_last_workspace', dir)
    localStorage.setItem('topomind_recent_workspaces', JSON.stringify([{ path: dir, lastOpened: Date.now() }]))
  }, WORKDIR)
  await page.reload({ waitUntil: 'networkidle2' })
  await sleep(2200)
  // reload 后有时还在知识库列表、有时节点测量尚未完成（onlyRenderVisibleElements
  // 恒开）：幂等地点一次库名 + 多轮等待，避免把「进工作区」这一步做成偶发误报。
  const clickKb = () => page.evaluate((name) => {
    const els = [...document.querySelectorAll('*')].filter((e) =>
      e.children.length === 0 && (e.textContent || '').includes(name))
    if (els.length) els[0].parentElement?.click()
  }, KB_NAME)
  await clickKb()
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (await waitFor(page, () => !!document.querySelector('.react-flow__pane')
      && document.querySelectorAll('.react-flow__node').length >= 1, 4000)) return true
    await clickKb()
    await sleep(1000)
  }
  return false
}

/** 左下角比例尺的读数 / − / + / 预设列表：语义属性 + 真实 computed style + 几何尺寸。 */
async function readZoomControlState(page) {
  return page.evaluate(() => {
    const control = document.querySelector('[data-tm-canvas-zoom-control]')
    const out = document.querySelector('[data-tm-canvas-zoom-out]')
    const inBtn = document.querySelector('[data-tm-canvas-zoom-in]')
    const value = document.querySelector('[data-tm-canvas-zoom-reset]')
    const presets = document.querySelector('[data-tm-canvas-zoom-presets]')
    const rect = (el) => {
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { left: Math.round(r.left), top: Math.round(r.top),
        right: Math.round(r.right), bottom: Math.round(r.bottom),
        width: Math.round(r.width), height: Math.round(r.height) }
    }
    return {
      expanded: control?.getAttribute('data-tm-canvas-zoom-control-expanded') ?? null,
      percent: control?.getAttribute('data-tm-canvas-zoom-control-percent') ?? null,
      presetsOpen: control?.getAttribute('data-tm-canvas-zoom-presets-open') ?? null,
      stepVisibility: out ? getComputedStyle(out).visibility : null,
      stepWidths: [out, inBtn].map((el) => el ? Math.round(el.getBoundingClientRect().width) : -1),
      controlRect: rect(control),
      valueRect: rect(value),
      outRect: rect(out),
      inRect: rect(inBtn),
      presetsRect: rect(presets),
      presetItems: presets
        ? [...presets.querySelectorAll('[data-tm-canvas-zoom-preset]')]
          .map((el) => Number(el.getAttribute('data-tm-canvas-zoom-preset')))
        : [],
    }
  })
}

/** 鼠标真实移到比例读数中心（触发 pointerenter，pointerType=mouse）。
 *  hover 后 − / + 左右长出会让读数右移，因此返回展开态的读数中心供后续真实点击。 */
async function hoverZoomValue(page) {
  const box = await page.evaluate(() => {
    const el = document.querySelector('[data-tm-canvas-zoom-reset]')
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  })
  if (!box) return null
  await page.mouse.move(box.x, box.y)
  await sleep(280)
  return page.evaluate(() => {
    const el = document.querySelector('[data-tm-canvas-zoom-reset]')
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  })
}

/** 新交互：点读数弹出预设列表，再选 100%（等价于旧「点读数回 100%」）。 */
const resetZoomTo100 = async (page) => {
  await page.evaluate(() => document.querySelector('[data-tm-canvas-zoom-reset]')?.click())
  await sleep(150)
  await page.evaluate(() => document.querySelector('[data-tm-canvas-zoom-preset="100"]')?.click())
}

/** 幂等打开左栏「画布设置」页：先判断目标页是否已展开再点击。 */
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

async function readCanvasState(page) {
  return page.evaluate(() => {
    const root = document.querySelector('[data-tm-canvas-zoom-percent]')
    const host = document.querySelector('[data-tm-canvas-scroll-host]')
    const sticky = host?.querySelector('.tm-canvas-scroll-sticky') ?? null
    const control = document.querySelector('[data-tm-canvas-zoom-control]')
    const vp = document.querySelector('.react-flow__viewport')
    const column = document.querySelector('[data-tm-canvas-ruler-column]')
    const row = document.querySelector('[data-tm-canvas-ruler-row]')
    const corner = document.querySelector('[data-tm-canvas-ruler-corner]')
    const content = document.querySelector('[data-tm-canvas-ruler-content]')
    const labels = (el) => el
      ? [...el.querySelectorAll('[data-tm-canvas-ruler-label]')].map((e) => e.getAttribute('data-tm-canvas-ruler-label'))
      : []
    const indexes = (el) => el
      ? [...el.querySelectorAll('[data-tm-canvas-ruler-label]')].map((e) => Number(e.getAttribute('data-tm-canvas-ruler-index')))
      : []
    const rect = (el) => {
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { left: Math.round(r.left), top: Math.round(r.top),
        width: Math.round(r.width), height: Math.round(r.height) }
    }
    const trackOffset = (el) => {
      const track = el?.querySelector('.tm-canvas-ruler-track')
      if (!track) return null
      const transform = getComputedStyle(track).transform
      if (!transform || transform === 'none') return { x: 0, y: 0 }
      const m = new DOMMatrixReadOnly(transform)
      return { x: Math.round(m.m41), y: Math.round(m.m42) }
    }
    const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)\s*scale\(([-\d.]+)\)/.exec(vp?.style.transform ?? '')
    const vTrack = document.querySelector('[data-tm-canvas-scrollbar="vertical"]')
    const hTrack = document.querySelector('[data-tm-canvas-scrollbar="horizontal"]')
    const vThumb = document.querySelector('[data-tm-canvas-scrollbar-thumb="vertical"]')
    const hThumb = document.querySelector('[data-tm-canvas-scrollbar-thumb="horizontal"]')
    const barState = (track, thumb) => (track && thumb ? {
      track: rect(track),
      thumb: rect(thumb),
      offset: Number(thumb.getAttribute('data-tm-canvas-scrollbar-offset')),
      length: Number(thumb.getAttribute('data-tm-canvas-scrollbar-length')),
      dragging: track.getAttribute('data-tm-canvas-scrollbar-dragging'),
    } : null)
    return {
      panMode: root?.getAttribute('data-tm-canvas-pan-mode') ?? null,
      zoomPercent: root?.getAttribute('data-tm-canvas-zoom-percent') ?? null,
      controlPercent: control?.getAttribute('data-tm-canvas-zoom-control-percent') ?? null,
      hasHost: !!host,
      hasZoomControl: !!control,
      hasZoomIndicator: !!document.querySelector('[data-tm-canvas-zoom-indicator]'),
      host: host ? {
        scrollLeft: Math.round(host.scrollLeft),
        scrollTop: Math.round(host.scrollTop),
        scrollWidth: host.scrollWidth,
        scrollHeight: host.scrollHeight,
        clientWidth: host.clientWidth,
        clientHeight: host.clientHeight,
        overflowX: getComputedStyle(host).overflowX,
        overflowY: getComputedStyle(host).overflowY,
        stickyW: sticky ? Number.parseFloat(sticky.style.width) : null,
        stickyH: sticky ? Number.parseFloat(sticky.style.height) : null,
        attrLeft: host.getAttribute('data-tm-canvas-scroll-left'),
        attrTop: host.getAttribute('data-tm-canvas-scroll-top'),
      } : null,
      viewport: m ? { x: Number(m[1]), y: Number(m[2]), zoom: Number(m[3]) } : null,
      rulerEnabled: document.querySelector('[data-tm-canvas-zoom-percent]')
        ?.getAttribute('data-tm-canvas-ruler-visible') ?? null,
      rulers: column ? {
        hostFlag: host?.getAttribute('data-tm-canvas-ruler-visible') ?? null,
        hasCorner: !!corner,
        hasContent: !!content,
        columnStep: Number(column.getAttribute('data-tm-canvas-ruler-step')),
        columnOffset: Number(column.getAttribute('data-tm-canvas-ruler-offset')),
        columnCell: Number(column.getAttribute('data-tm-canvas-ruler-cell')),
        columnLabels: labels(column),
        columnIndexes: indexes(column),
        rowStep: Number(row?.getAttribute('data-tm-canvas-ruler-step')),
        rowOffset: Number(row?.getAttribute('data-tm-canvas-ruler-offset')),
        rowCell: Number(row?.getAttribute('data-tm-canvas-ruler-cell')),
        rowLabels: labels(row),
        rowIndexes: indexes(row),
        columnRect: rect(column),
        rowRect: rect(row),
        columnTrack: trackOffset(column),
        rowTrack: trackOffset(row),
        columnTrackCount: column ? column.querySelectorAll(':scope > .tm-canvas-ruler-track').length : 0,
        rowTrackCount: row ? row.querySelectorAll(':scope > .tm-canvas-ruler-track').length : 0,
        cornerRect: rect(corner),
        contentRect: rect(content),
        hostRect: rect(host),
      } : null,
      contentRect: rect(content),
      hostRect: rect(host),
      scrollbars: {
        nativeScrollbarWidth: host ? getComputedStyle(host).scrollbarWidth : null,
        vertical: barState(vTrack, vThumb),
        horizontal: barState(hTrack, hThumb),
      },
    }
  })
}

async function main() {
  setupWorkDir()
  const { spawned } = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    const page = await findRendererPage(browser)
    // 夹具起不来时先拿到现场再断言：页面报错 / console.error / 可见文案三件套。
    const pageErrors = []
    page.on('pageerror', (e) => pageErrors.push(String(e?.message ?? e)))
    page.on('console', (m) => {
      if (m.type() === 'error') pageErrors.push(`console.error: ${m.text()}`)
    })
    const entered = await enterWorkspace(page)
    if (!entered) {
      const dump = await page.evaluate(() => ({
        url: location.href,
        text: (document.body?.innerText ?? '').slice(0, 600),
        nodes: document.querySelectorAll('.react-flow__node').length,
      })).catch(() => null)
      console.log('DIAG enterWorkspace failed', JSON.stringify({ dump, pageErrors: pageErrors.slice(0, 12) }, null, 2))
    }
    check('进入工作空间并渲染夹具节点', entered)
    check('打开左栏「画布设置」页', await openCanvasSettings(page))

    // ---- 首载：负坐标老房间带备份整体平移归位（debounced 写盘后校验磁盘）----
    await sleep(900)
    const backups = findOriginBackups()
    const backupBefore = backups.map((dir) => {
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(dir, '_backup.json'), 'utf8'))
        const graph = JSON.parse(fs.readFileSync(path.join(dir, '_graph.json'), 'utf8'))
        return { reason: meta.reason, roomPath: meta.roomPath, negX: graph.children?.['pan-node-c']?.x }
      } catch { return null }
    }).filter(Boolean)
    check('迁移前先做文件级备份（索引 + 清单，且备份里仍是原始负坐标）',
      backupBefore.some((b) => b.reason === 'canvas-origin-migration'
        && b.negX === -400 && typeof b.roomPath === 'string'),
      JSON.stringify({ backups: backups.length, backupBefore }))
    const migratedGraph = readGraph()
    const positions = Object.values(migratedGraph.children || {})
      .map((node) => ({ x: Number(node.x), y: Number(node.y) }))
    check('老房间负坐标整房间平移归位并落盘（全部 ≥ 0 且最小值贴 0）',
      positions.length === 3
      && positions.every((p) => p.x >= 0 && p.y >= 0)
      && Math.min(...positions.map((p) => p.x)) === 0
      && Math.min(...positions.map((p) => p.y)) === 0,
      JSON.stringify(positions))
    check('迁移同步补偿 _graph.json 的 viewport.pan（画面不跳）',
      Number(migratedGraph.pan?.x) < 0 && Number(migratedGraph.pan?.y) < 0,
      JSON.stringify(migratedGraph.pan))

    // ---- 【2026-12-12】自由画布下线：首载即为固定左上角，无模式开关可切 ----
    const fixed = await readCanvasState(page)
    check('缺省即固定左上角：语义属性 + 原生滚动外壳 + 常驻缩放控件 + 标头，无瞬时读数',
      fixed.panMode === 'fixed' && fixed.hasHost && fixed.hasZoomControl && !fixed.hasZoomIndicator
      && !!fixed.rulers && fixed.rulerEnabled === 'true',
      JSON.stringify({ panMode: fixed.panMode, hasHost: fixed.hasHost,
        hasZoomControl: fixed.hasZoomControl, rulers: !!fixed.rulers }))
    check('滚动宿主仍是原生滚动（overflow: scroll），内容远大于视口',
      !!fixed.host && fixed.host.overflowX === 'scroll' && fixed.host.overflowY === 'scroll'
      && fixed.host.scrollWidth > fixed.host.clientWidth + 500
      && fixed.host.scrollHeight > fixed.host.clientHeight + 500,
      JSON.stringify(fixed.host))
    check('原生滚动条已整体隐藏，改为覆盖式滚动条只画一个细滑块（无三角按钮 / 无轨道底色）',
      fixed.scrollbars.nativeScrollbarWidth === 'none'
      && !!fixed.scrollbars.vertical && !!fixed.scrollbars.horizontal
      && fixed.scrollbars.vertical.thumb.width <= 8
      && fixed.scrollbars.horizontal.thumb.height <= 8,
      JSON.stringify(fixed.scrollbars))
    check('ReactFlow 住在尺寸恒等于视口的 sticky 层里（不撑大 pane）',
      !!fixed.host && Math.abs(fixed.host.stickyW - fixed.host.clientWidth) < 2
      && Math.abs(fixed.host.stickyH - fixed.host.clientHeight) < 2,
      JSON.stringify({ stickyW: fixed.host?.stickyW, clientW: fixed.host?.clientWidth,
        stickyH: fixed.host?.stickyH, clientH: fixed.host?.clientHeight }))

    // ---- 【2026-12-10 浮层契约】左右栏只是盖在画布上方的浮窗：开合不得改变画布层几何 ----
    // 旧实现把滚动外壳写成 left = 左边界 B、right = 右栏宽度，面板一开合画布就被夹窄；
    // 面板开合都不允许画布层 UI 位移。这里逐像素比对画布层五个关键矩形。
    const readCanvasLayer = () => page.evaluate(() => {
      const rect = (el) => {
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { left: Math.round(r.left), top: Math.round(r.top),
          width: Math.round(r.width), height: Math.round(r.height) }
      }
      return {
        panel: rect(document.querySelector('#graph-panel')),
        host: rect(document.querySelector('[data-tm-canvas-scroll-host]')),
        flow: rect(document.querySelector('.react-flow')),
        topLeft: rect(document.querySelector('#app-layout .react-flow__panel.top.left')),
        rulerColumn: rect(document.querySelector('[data-tm-canvas-ruler-column]')),
        leftDock: rect(document.querySelector('[data-tm-node-tree-panel]')),
        rightPanel: rect(document.querySelector('[data-tm-right-panel-overlay]')),
      }
    })
    const canvasLayerOf = (layer) => JSON.stringify({
      panel: layer.panel, host: layer.host, flow: layer.flow,
      topLeft: layer.topLeft, rulerColumn: layer.rulerColumn,
    })
    const layerOpen = await readCanvasLayer()
    check('滚动外壳恒等于画布全幅（左栏展开时也不被夹在两块面板之间）',
      !!layerOpen.panel && !!layerOpen.host
      && layerOpen.host.left === layerOpen.panel.left
      && layerOpen.host.top === layerOpen.panel.top
      && layerOpen.host.width === layerOpen.panel.width
      && layerOpen.host.height === layerOpen.panel.height,
      JSON.stringify({ panel: layerOpen.panel, host: layerOpen.host, leftDock: layerOpen.leftDock }))

    await page.evaluate(() => document.querySelector('[data-tm-left-dock-tab="canvasSettings"]')?.click())
    await sleep(600)
    const layerLeftClosed = await readCanvasLayer()
    check('左栏收起：画布层几何（容器 / 滚动外壳 / ReactFlow / top-left Panel / 标头）逐像素不变',
      canvasLayerOf(layerLeftClosed) === canvasLayerOf(layerOpen) && layerLeftClosed.leftDock === null,
      JSON.stringify({ before: canvasLayerOf(layerOpen), after: canvasLayerOf(layerLeftClosed),
        leftDock: layerLeftClosed.leftDock }))

    await page.evaluate(() => document.querySelector('[data-tm-left-dock-tab="canvasSettings"]')?.click())
    await sleep(600)
    const layerLeftReopened = await readCanvasLayer()
    check('左栏重新展开：画布层几何仍然逐像素不变（面板只是盖在上面）',
      canvasLayerOf(layerLeftReopened) === canvasLayerOf(layerOpen) && !!layerLeftReopened.leftDock,
      JSON.stringify({ after: canvasLayerOf(layerLeftReopened), leftDock: layerLeftReopened.leftDock }))

    // 右栏开合走既有快捷键 Ctrl+Tab（GraphPage），切两次覆盖「展开 / 收起」两个方向并还原现场。
    for (const round of [1, 2]) {
      await page.keyboard.down('Control')
      await page.keyboard.press('Tab')
      await page.keyboard.up('Control')
      await sleep(600)
      const layerRight = await readCanvasLayer()
      check(`右栏开合第 ${round} 次：画布层几何逐像素不变（面板只是盖在画布上方）`,
        canvasLayerOf(layerRight) === canvasLayerOf(layerOpen),
        JSON.stringify({ rightPanel: layerRight.rightPanel, layer: canvasLayerOf(layerRight) }))
    }
    check('进入固定模式时滚动归零到世界原点 (0,0)，缩放比例保持 100%',
      !!fixed.host && fixed.host.scrollLeft === 0 && fixed.host.scrollTop === 0
      && fixed.host.attrLeft === '0' && fixed.host.attrTop === '0'
      && fixed.zoomPercent === '100%' && !!fixed.viewport
      && Math.abs(fixed.viewport.x) < 1 && Math.abs(fixed.viewport.y) < 1,
      JSON.stringify({ scroll: [fixed.host?.scrollLeft, fixed.host?.scrollTop],
        zoom: fixed.zoomPercent, viewport: fixed.viewport }))
    const cfgFixed = readConfig()
    check('_config.json 不再有按房间记忆的平移模式字段',
      !('roomCanvasPanModes' in cfgFixed), JSON.stringify(cfgFixed.roomCanvasPanModes))

    // ---- Excel 风格冻结行列标头（缺省开启）----
    check('固定模式出现冻结列标 / 行号 / 角块，第一格是 A 与 1',
      !!fixed.rulers && fixed.rulers.hasCorner && fixed.rulers.hasContent
      && fixed.rulerEnabled === 'true' && fixed.rulers.hostFlag === 'true'
      && fixed.rulers.columnLabels[0] === 'A' && fixed.rulers.rowLabels[0] === '1'
      && fixed.rulers.columnLabels.length > 5 && fixed.rulers.rowLabels.length > 5,
      JSON.stringify({ column: fixed.rulers?.columnLabels.slice(0, 5),
        row: fixed.rulers?.rowLabels.slice(0, 5), corner: fixed.rulers?.hasCorner }))
    check('标头是独立标尺：内容区右下让位 44×26，节点不被压住',
      !!fixed.rulers?.contentRect && !!fixed.rulers?.hostRect
      && Math.abs(fixed.rulers.contentRect.left - fixed.rulers.hostRect.left - 44) < 2
      && Math.abs(fixed.rulers.contentRect.top - fixed.rulers.hostRect.top - 26) < 2
      && fixed.rulers.cornerRect?.width === 44 && fixed.rulers.cornerRect?.height === 26,
      JSON.stringify({ content: fixed.rulers?.contentRect, host: fixed.rulers?.hostRect,
        corner: fixed.rulers?.cornerRect }))
    check('100% 下每格都标（步长 1），标头刻度从滚动 0 位起算',
      fixed.rulers?.columnStep === 1 && fixed.rulers?.rowStep === 1
      && fixed.rulers.columnOffset === 0 && fixed.rulers.rowOffset === 0
      && fixed.rulers.columnTrackCount === 1 && fixed.rulers.rowTrackCount === 1
      && fixed.rulers.columnLabels[1] === 'B' && fixed.rulers.rowLabels[1] === '2',
      JSON.stringify({ columnStep: fixed.rulers?.columnStep, rowStep: fixed.rulers?.rowStep,
        columnTracks: fixed.rulers?.columnTrackCount, rowTracks: fixed.rulers?.rowTrackCount,
        column: fixed.rulers?.columnLabels.slice(0, 3), row: fixed.rulers?.rowLabels.slice(0, 3) }))

    // ---- 滚动条不得越过行列标号（2026-12-10）----
    // 原生滚动条的轨道覆盖整块宿主（含标号条），行程与内容区错位一个标头厚度：
    // 滑块顶端对齐「内容区顶端」时 scrollTop 其实还 > 0。覆盖式滚动条把轨道起点
    // 钉在内容区起点上，scroll = 0 ⇔ 滑块贴轨道起点。
    check('滚动条不越过行列标号：纵向轨道从列标条下沿起、横向轨道从行号条右沿起',
      !!fixed.rulers?.contentRect && !!fixed.scrollbars.vertical && !!fixed.scrollbars.horizontal
      && fixed.scrollbars.vertical.track.top >= fixed.rulers.contentRect.top - 1
      && fixed.scrollbars.horizontal.track.left >= fixed.rulers.contentRect.left - 1
      && fixed.scrollbars.vertical.track.left >= fixed.rulers.contentRect.left
      && fixed.scrollbars.vertical.offset === 0
      && fixed.scrollbars.horizontal.offset === 0,
      JSON.stringify({ content: fixed.rulers?.contentRect,
        vertical: fixed.scrollbars.vertical, horizontal: fixed.scrollbars.horizontal }))

    // ---- 滚轮 = 上下滚动，且滚动条与 viewport 双向同步 ----
    const beforeWheel = await readCanvasState(page)
    await page.mouse.move(900, 500)
    await page.mouse.wheel({ deltaY: 400 })
    await sleep(600)
    const afterWheel = await readCanvasState(page)
    check('滚轮上下滚动（不是缩放）：scrollTop 增长、zoom 不变',
      afterWheel.host.scrollTop > beforeWheel.host.scrollTop + 50
      && afterWheel.zoomPercent === beforeWheel.zoomPercent,
      JSON.stringify({ before: beforeWheel.host?.scrollTop, after: afterWheel.host?.scrollTop,
        zoom: [beforeWheel.zoomPercent, afterWheel.zoomPercent] }))
    const dy = afterWheel.host.scrollTop - beforeWheel.host.scrollTop
    check('滚动条 → viewport 同步：内容按 scrollTop 等量上移',
      !!beforeWheel.viewport && !!afterWheel.viewport
      && Math.abs((beforeWheel.viewport.y - afterWheel.viewport.y) - dy) < 3,
      JSON.stringify({ dy, viewportY: [beforeWheel.viewport?.y, afterWheel.viewport?.y] }))
    check('滚动位置暴露成稳定语义属性（GUI 可直读）',
      Number(afterWheel.host.attrTop) === afterWheel.host.scrollTop,
      JSON.stringify({ attrTop: afterWheel.host?.attrTop, scrollTop: afterWheel.host?.scrollTop }))
    check('标头冻结但刻度随滚动平移：列标不动、行号换批',
      !!afterWheel.rulers && afterWheel.rulers.columnOffset === 0
      && afterWheel.rulers.rowOffset >= 100
      && afterWheel.rulers.rowLabels[0] !== '1'
      && afterWheel.rulers.columnLabels[0] === 'A'
      && !!afterWheel.rulers.rowTrack && !!afterWheel.rulers.columnTrack
      && Math.abs(afterWheel.rulers.rowTrack.x) < 1
      && Math.abs(afterWheel.rulers.rowTrack.y + afterWheel.rulers.rowOffset) < 2
      && Math.abs(afterWheel.rulers.columnTrack.x + afterWheel.rulers.columnOffset) < 2
      && Math.abs(afterWheel.rulers.columnTrack.y) < 1,
      JSON.stringify({ columnOffset: afterWheel.rulers?.columnOffset,
        rowOffset: afterWheel.rulers?.rowOffset,
        rowHead: afterWheel.rulers?.rowLabels.slice(0, 3),
        columnHead: afterWheel.rulers?.columnLabels.slice(0, 3),
        columnTrack: afterWheel.rulers?.columnTrack,
        rowTrack: afterWheel.rulers?.rowTrack }))

    // ---- 左键拖拽空白 = 平移画布；镜头仍只由 scroll 驱动、范围被合法域钳死 ----
    const blankHit = await page.evaluate(() => {
      const el = document.elementFromPoint(900, 620)
      return {
        cls: typeof el?.className === 'string' ? el.className : '',
        blank: !!el?.closest('.react-flow__pane')
          && !el?.closest('.react-flow__node, .react-flow__edge, .react-flow__panel, [data-tm-group-frames]'),
      }
    })
    check('拖拽起点是画布空白', blankHit.blank, JSON.stringify(blankHit))
    // 等滚轮的原生平滑滚动彻底收敛再起手：拖拽手势按下瞬间读的 scroll 必须与
    // 夹具的 beforeDrag 读数同源，否则「起点绝对位置重算」会把惯性位移一起算进去。
    await sleep(400)
    const beforeDrag = await readCanvasState(page)
    await page.mouse.move(900, 620)
    await page.mouse.down()
    await page.mouse.move(1180, 760, { steps: 12 })
    const draggingFlag = await page.evaluate(() => document.querySelector('[data-tm-canvas-scroll-host]')
      ?.getAttribute('data-tm-canvas-pan-dragging') ?? null)
    await page.mouse.up()
    await sleep(500)
    const afterDrag = await readCanvasState(page)
    const dyScroll = beforeDrag.host.scrollTop - afterDrag.host.scrollTop
    check('拖拽期间有 grabbing 光标语义标记', draggingFlag === 'true', String(draggingFlag))
    check('左键拖拽空白平移画布：scrollTop 变化且 viewport 严格同步',
      dyScroll > 50 && !!beforeDrag.viewport && !!afterDrag.viewport
      && Math.abs((afterDrag.viewport.y - beforeDrag.viewport.y) - dyScroll) < 3
      && Math.abs(afterDrag.viewport.zoom - beforeDrag.viewport.zoom) < 0.001
      && afterDrag.zoomPercent === beforeDrag.zoomPercent,
      JSON.stringify({ dyScroll, before: [beforeDrag.host?.scrollLeft, beforeDrag.host?.scrollTop, beforeDrag.viewport],
        after: [afterDrag.host?.scrollLeft, afterDrag.host?.scrollTop, afterDrag.viewport] }))
    check('左/上方向越界钳在滚动 0 位：scrollLeft 不为负、viewport.x 不为正',
      afterDrag.host.scrollLeft === 0 && !!afterDrag.viewport && afterDrag.viewport.x <= 1,
      JSON.stringify({ scrollLeft: afterDrag.host.scrollLeft, viewport: afterDrag.viewport }))

    // 反向大幅拖拽：不能越过右下滚动上界，也不能把越界量累积进下次手势。
    await page.mouse.move(900, 620)
    await page.mouse.down()
    await page.mouse.move(100, 100, { steps: 18 })
    await page.mouse.up()
    await sleep(500)
    const afterBigDrag = await readCanvasState(page)
    const bigMaxLeft = Math.max(0, afterBigDrag.host.scrollWidth - afterBigDrag.host.clientWidth)
    const bigMaxTop = Math.max(0, afterBigDrag.host.scrollHeight - afterBigDrag.host.clientHeight)
    check('大幅反向拖拽钳在滚动上界：scroll 与 viewport 仍严格互逆',
      afterBigDrag.host.scrollLeft >= 0 && afterBigDrag.host.scrollTop >= 0
      && afterBigDrag.host.scrollLeft <= bigMaxLeft + 1
      && afterBigDrag.host.scrollTop <= bigMaxTop + 1
      && !!afterBigDrag.viewport
      && Math.abs(afterBigDrag.host.scrollLeft + afterBigDrag.viewport.x) < 2
      && Math.abs(afterBigDrag.host.scrollTop + afterBigDrag.viewport.y) < 2,
      JSON.stringify({ scroll: [afterBigDrag.host.scrollLeft, afterBigDrag.host.scrollTop],
        max: [bigMaxLeft, bigMaxTop], viewport: afterBigDrag.viewport }))

    // 连续两次拖过右下上界：越界量既不写进 viewport，也不能累积进下一次手势。
    for (let i = 0; i < 2; i += 1) {
      await page.mouse.move(900, 620)
      await page.mouse.down()
      await page.mouse.move(0, 0, { steps: 16 })
      await page.mouse.up()
    }
    await sleep(500)
    const atMax = await readCanvasState(page)
    const atMaxLeft = Math.max(0, atMax.host.scrollWidth - atMax.host.clientWidth)
    const atMaxTop = Math.max(0, atMax.host.scrollHeight - atMax.host.clientHeight)
    check('连续拖过右下上界仍被钳住：viewport 不越界、scroll 与 viewport 互逆',
      Math.abs(atMax.host.scrollLeft - atMaxLeft) <= 1
      && Math.abs(atMax.host.scrollTop - atMaxTop) <= 1
      && !!atMax.viewport
      && Math.abs(atMax.host.scrollLeft + atMax.viewport.x) < 2
      && Math.abs(atMax.host.scrollTop + atMax.viewport.y) < 2,
      JSON.stringify({ scroll: [atMax.host.scrollLeft, atMax.host.scrollTop],
        max: [atMaxLeft, atMaxTop], viewport: atMax.viewport }))

    // 从上界反向拖 100/60px 必须立刻跟手：证明越界量没有在手势里累积。
    await page.mouse.move(900, 620)
    await page.mouse.down()
    await page.mouse.move(1000, 680, { steps: 6 })
    await page.mouse.up()
    await sleep(400)
    const backFromMax = await readCanvasState(page)
    const backLeft = atMax.host.scrollLeft - backFromMax.host.scrollLeft
    const backTop = atMax.host.scrollTop - backFromMax.host.scrollTop
    check('上界反向拖立刻跟手：位移不被此前的越界量吃掉',
      Math.abs(backLeft - 100) < 3 && Math.abs(backTop - 60) < 3
      && !!backFromMax.viewport
      && Math.abs((backFromMax.viewport.x - atMax.viewport.x) - backLeft) < 2,
      JSON.stringify({ delta: [backLeft, backTop],
        scroll: [backFromMax.host.scrollLeft, backFromMax.host.scrollTop],
        viewport: backFromMax.viewport }))

    // ---- 第四轮：拖节点到左上边缘不得产生「滚动条到不了的幽灵负区域」 ----
    // 旧实现里 autoPanOnNodeDrag 默认 true：鼠标进入容器边缘 40px 带后每帧 panBy
    // 把 transform.x/y 推正，而 scrollOffsetForViewport 的 max(0,…) 把它吞成 0，
    // 滚动位置本来就是 0 ⇒ 不写 DOM ⇒ 不触发 scroll 事件 ⇒ 永远没有反向纠正。
    await page.evaluate(() => {
      const host = document.querySelector('[data-tm-canvas-scroll-host]')
      if (host) { host.scrollLeft = 0; host.scrollTop = 0 }
    })
    await sleep(400)
    const beforeEdge = await readCanvasState(page)
    const nodeBox = await page.evaluate(() => {
      const node = document.querySelector('.react-flow__node')
      if (!node) return null
      const r = node.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })
    const edgeBox = beforeEdge.contentRect
    let atEdge = null
    if (nodeBox && edgeBox) {
      await page.mouse.move(nodeBox.x, nodeBox.y)
      await page.mouse.down()
      await page.mouse.move(edgeBox.left + 6, edgeBox.top + 6, { steps: 18 })
      // 停在边缘并持续微动 1s：autoPan 是 rAF 循环，鼠标不动也会一直平移
      for (let i = 0; i < 10; i += 1) {
        await page.mouse.move(edgeBox.left + 6 + (i % 2), edgeBox.top + 6 + (i % 2))
        await sleep(100)
      }
      // 拖拽仍在进行时取样：修复前此刻 transform 已经被 autoPan 推正
      atEdge = await readCanvasState(page)
      // 拖回原位置再松手，别污染夹具节点坐标（后面重载要按原坐标渲染可见节点）
      await page.mouse.move(nodeBox.x, nodeBox.y, { steps: 18 })
      await page.mouse.up()
    }
    await sleep(500)
    const afterEdge = atEdge ?? await readCanvasState(page)
    const edgeMaxLeft = Math.max(0, afterEdge.host.scrollWidth - afterEdge.host.clientWidth)
    const edgeMaxTop = Math.max(0, afterEdge.host.scrollHeight - afterEdge.host.clientHeight)
    check('拖节点到左上边缘：画布不再向负世界无限扩展（viewport 恒 ≤ 0 且不越过滚动上界）',
      !!beforeEdge.viewport && !!afterEdge.viewport && !!nodeBox && !!edgeBox
      && afterEdge.viewport.x <= 0.5 && afterEdge.viewport.y <= 0.5
      && afterEdge.viewport.x >= -edgeMaxLeft - 1 && afterEdge.viewport.y >= -edgeMaxTop - 1
      && Math.abs(afterEdge.viewport.x - beforeEdge.viewport.x) < 1
      && Math.abs(afterEdge.viewport.y - beforeEdge.viewport.y) < 1,
      JSON.stringify({ before: beforeEdge.viewport, after: afterEdge.viewport,
        max: [edgeMaxLeft, edgeMaxTop] }))
    check('拖到边缘后 scroll 与 viewport 仍严格互逆、标头刻度不错位',
      !!afterEdge.viewport && !!afterEdge.rulers
      && Math.abs(afterEdge.host.scrollLeft + afterEdge.viewport.x) < 2
      && Math.abs(afterEdge.host.scrollTop + afterEdge.viewport.y) < 2
      && Math.abs(afterEdge.rulers.columnOffset - afterEdge.host.scrollLeft) <= 1
      && Math.abs(afterEdge.rulers.rowOffset - afterEdge.host.scrollTop) <= 1,
      JSON.stringify({ scroll: [afterEdge.host?.scrollLeft, afterEdge.host?.scrollTop],
        viewport: afterEdge.viewport,
        ruler: [afterEdge.rulers?.columnOffset, afterEdge.rulers?.rowOffset] }))

    // ---- 右下越界：超大滚动位置被钳到上界，viewport 不能越过滚动条范围 ----
    await page.evaluate(() => {
      const host = document.querySelector('[data-tm-canvas-scroll-host]')
      if (host) { host.scrollLeft = 999999; host.scrollTop = 999999 }
    })
    await sleep(400)
    const clamped = await readCanvasState(page)
    const clampMaxLeft = Math.max(0, clamped.host.scrollWidth - clamped.host.clientWidth)
    const clampMaxTop = Math.max(0, clamped.host.scrollHeight - clamped.host.clientHeight)
    check('滚动位置越界被双向钳制：viewport 不越过滚动上界',
      !!clamped.viewport
      && clamped.host.scrollLeft <= clampMaxLeft + 1
      && clamped.host.scrollTop <= clampMaxTop + 1
      && Math.abs(clamped.host.scrollLeft + clamped.viewport.x) < 2
      && Math.abs(clamped.host.scrollTop + clamped.viewport.y) < 2,
      JSON.stringify({ scroll: [clamped.host?.scrollLeft, clamped.host?.scrollTop],
        max: [clampMaxLeft, clampMaxTop], viewport: clamped.viewport }))

    // ---- 复位桥走统一 applier：无动画直达世界原点，标头刻度同步归零 ----
    await page.evaluate(() => {
      document.querySelector('[data-tm-canvas-zoom-percent]')?.__tmResetViewport?.()
    })
    await sleep(400)
    const resetLegal = await readCanvasState(page)
    check('复位桥走统一 applier：scroll 与 viewport 同时回到 0，倍率 100%',
      !!resetLegal.viewport && resetLegal.host.scrollLeft === 0 && resetLegal.host.scrollTop === 0
      && Math.abs(resetLegal.viewport.x) < 1 && Math.abs(resetLegal.viewport.y) < 1
      && Math.abs(resetLegal.viewport.zoom - 1) < 0.01
      && resetLegal.rulers?.columnOffset === 0 && resetLegal.rulers?.rowOffset === 0,
      JSON.stringify({ scroll: [resetLegal.host?.scrollLeft, resetLegal.host?.scrollTop],
        viewport: resetLegal.viewport, zoom: resetLegal.zoomPercent }))

    // ---- 左下角比例尺：默认只显示比例，悬停才浮出拖动条（2026-12-09）----
    // 【2026-12-10 浮层契约】画布层不再给面板让位，控件就贴在画布最左侧，展开的左栏
    // 浮层会盖住它（这是「面板盖在画布上方」的既定语义）。真实指针交互（悬停 / 拖动）
    // 因此必须先收起左栏；程序化点击不受覆盖影响。
    await page.evaluate(() => document.querySelector('[data-tm-left-dock-tab="canvasSettings"]')?.click())
    await sleep(500)
    const controlHit = await waitFor(page, () => {
      const el = document.querySelector('[data-tm-canvas-zoom-reset]')
      if (!el) return false
      const r = el.getBoundingClientRect()
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return !!hit && (hit === el || el.contains(hit))
    }, 5000)
    check('左栏收起后画布层控件可被指针命中（面板不再夹窄画布，控件回到画布最左侧）',
      controlHit && !await page.evaluate(() => !!document.querySelector('[data-tm-node-tree-panel]')),
      JSON.stringify({ controlHit }))

    // ---- 真实指针拖动覆盖式滑块（2026-12-10）----
    // 右栏浮层会盖住画布右缘的滚动条，先幂等收起（与上面左栏同理）。
    // 注意：overlay 元素收起后仍在 DOM 里（零尺寸），必须按 :not(.hidden) 判断，
    // 否则会把「本来就收起」误判成「展开」而反向把它打开。
    for (let i = 0; i < 3; i += 1) {
      if (!(await page.evaluate(() =>
        !!document.querySelector('[data-tm-right-panel-overlay]:not(.hidden)')))) break
      await page.keyboard.down('Control')
      await page.keyboard.press('Tab')
      await page.keyboard.up('Control')
      await sleep(500)
    }
    await page.evaluate(() => {
      const host = document.querySelector('[data-tm-canvas-scroll-host]')
      if (host) host.scrollTop = 600
    })
    await sleep(500)
    const midBar = await readCanvasState(page)
    const midThumb = midBar.scrollbars.vertical?.thumb
    const midTrack = midBar.scrollbars.vertical?.track
    const thumbHit = await page.evaluate((box) => {
      if (!box) return null
      const el = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
      return el ? `${el.tagName.toLowerCase()}${el.className ? '.' + String(el.className).split(' ')[0] : ''}` : null
    }, midThumb ?? null)
    let topBar = null
    if (midThumb && midTrack) {
      await page.mouse.move(midThumb.left + midThumb.width / 2, midThumb.top + midThumb.height / 2)
      await page.mouse.down()
      // 往上拖出轨道顶端：必须一路钳到 0，而不是停在「滑块顶端对齐内容区顶端」的错位位置
      await page.mouse.move(midThumb.left + midThumb.width / 2, midTrack.top - 40, { steps: 14 })
      await page.mouse.up()
      await sleep(500)
      topBar = await readCanvasState(page)
    }
    check('拖动滑块滚到轨道顶端：scrollTop 归零、内容回到最顶部、滑块贴住内容区顶端',
      !!midThumb && !!midTrack && !!topBar
      && midBar.host.scrollTop >= 500
      && topBar.host.scrollTop === 0
      && !!topBar.viewport && Math.abs(topBar.viewport.y) < 1
      && topBar.scrollbars.vertical.offset === 0
      && Math.abs(topBar.scrollbars.vertical.thumb.top - topBar.rulers.contentRect.top) <= 6,
      JSON.stringify({ midScroll: midBar.host?.scrollTop, topScroll: topBar?.host?.scrollTop,
        thumbHit, viewport: topBar?.viewport, thumb: topBar?.scrollbars.vertical?.thumb,
        content: topBar?.rulers?.contentRect }))
    await page.mouse.move(800, 300)
    await sleep(260)
    const zoomIdle = await readZoomControlState(page)
    check('默认收回：只显示一行比例，− / + 不占位、不可见',
      zoomIdle.expanded === 'false' && zoomIdle.stepVisibility === 'hidden'
      && zoomIdle.stepWidths.every((w) => w === 0)
      && zoomIdle.controlRect?.width < 70,
      JSON.stringify(zoomIdle))

    const zoomValueBox = await hoverZoomValue(page)
    const zoomHover = await readZoomControlState(page)
    // 命中诊断：面板是否仍展开、指针下到底是什么元素（面板盖住控件时悬停必然无效）。
    const hoverHit = await page.evaluate((box) => {
      const el = box ? document.elementFromPoint(box.x, box.y) : null
      return {
        leftDockPresent: !!document.querySelector('[data-tm-node-tree-panel]'),
        rightPanelPresent: !!document.querySelector('[data-tm-right-panel-overlay]:not(.hidden)'),
        hit: el ? `${el.tagName.toLowerCase()}${el.className ? '.' + String(el.className).split(' ')[0] : ''}` : null,
      }
    }, zoomValueBox)
    const gapOut = (zoomHover.valueRect?.left ?? 0) - (zoomHover.outRect?.right ?? 0)
    const gapIn = (zoomHover.inRect?.left ?? 0) - (zoomHover.valueRect?.right ?? 0)
    check('鼠标移到比例上才左右长出 − / +，且两个按钮与读数等距',
      !!zoomValueBox && zoomHover.expanded === 'true'
      && zoomHover.stepVisibility === 'visible'
      && zoomHover.stepWidths.every((w) => w > 0)
      && zoomHover.outRect?.right <= zoomHover.valueRect?.left
      && zoomHover.inRect?.left >= zoomHover.valueRect?.right
      && gapOut >= 0 && gapIn >= 0 && Math.abs(gapOut - gapIn) <= 2 && gapOut <= 8,
      JSON.stringify({ idle: zoomIdle.controlRect, hover: zoomHover.controlRect,
        stepWidths: zoomHover.stepWidths, gapOut, gapIn, hit: hoverHit }))

    // 离散步进：一次点击只触发一次缩放，快速连点也不会像拖动条那样产生高频请求。
    await page.evaluate(() => document.querySelector('[data-tm-canvas-zoom-in]')?.click())
    await sleep(350)
    const zoomStepped = await readZoomControlState(page)
    check('点一次 + 精确步进 5%（无拖动条）',
      zoomStepped.percent === '105' && zoomStepped.stepVisibility === 'visible',
      JSON.stringify({ percent: zoomStepped.percent }))
    await page.evaluate(() => document.querySelector('[data-tm-canvas-zoom-out]')?.click())
    await sleep(350)
    const zoomSteppedBack = await readZoomControlState(page)
    check('点一次 − 精确回退 5%', zoomSteppedBack.percent === '100',
      JSON.stringify({ percent: zoomSteppedBack.percent }))

    await page.mouse.move(800, 300)
    await sleep(280)
    const zoomLeft = await readZoomControlState(page)
    check('鼠标移开自动收回（不留下常显控件）',
      zoomLeft.expanded === 'false' && zoomLeft.stepVisibility === 'hidden'
      && zoomLeft.stepWidths.every((w) => w === 0),
      JSON.stringify(zoomLeft))

    // 点击读数 → 上方浮出固定比例列表；选一项即精确落点。
    const valueBoxForMenu = await hoverZoomValue(page)
    if (valueBoxForMenu) await page.mouse.click(valueBoxForMenu.x, valueBoxForMenu.y)
    await sleep(250)
    const zoomMenu = await readZoomControlState(page)
    check('点击比例读数在上方弹出固定比例列表（25%..200%，步进 25%）',
      !!valueBoxForMenu && zoomMenu.presetsOpen === 'true'
      && zoomMenu.presetItems.length === 8
      && zoomMenu.presetItems.every((p, i) => p === 25 + i * 25)
      && zoomMenu.presetsRect?.bottom <= zoomMenu.controlRect?.top + 1,
      JSON.stringify({ items: zoomMenu.presetItems, presets: zoomMenu.presetsRect,
        control: zoomMenu.controlRect }))
    // 选 150% → 读数 / 画布倍率同步，列表关闭。
    await page.evaluate(() => document.querySelector('[data-tm-canvas-zoom-preset="150"]')?.click())
    await sleep(450)
    const afterPreset = await readZoomControlState(page)
    check('选固定比例后列表关闭且读数精确落点',
      afterPreset.presetsOpen === 'false' && afterPreset.percent === '150'
      && !afterPreset.presetsRect,
      JSON.stringify({ percent: afterPreset.percent, open: afterPreset.presetsOpen }))
    // Esc 只关栈顶浮层：再开列表按 Esc 应关掉而不改动比例。
    await hoverZoomValue(page)
    await page.evaluate(() => document.querySelector('[data-tm-canvas-zoom-reset]')?.click())
    await sleep(200)
    await page.keyboard.press('Escape')
    await sleep(250)
    const afterEsc = await readZoomControlState(page)
    check('Esc 关闭预设列表且比例不变',
      afterEsc.presetsOpen === 'false' && afterEsc.percent === '150',
      JSON.stringify({ percent: afterEsc.percent, open: afterEsc.presetsOpen }))
    await resetZoomTo100(page)
    await page.mouse.move(800, 300)
    await sleep(280)
    const zoomAfterClick = await readZoomControlState(page)
    check('选 100% 后移开即收回，工具条不被焦点钉住',
      zoomAfterClick.expanded === 'false' && zoomAfterClick.percent === '100',
      JSON.stringify({ expanded: zoomAfterClick.expanded, percent: zoomAfterClick.percent }))

    // 还原左栏：后续「行列标头」开关与模式切换都在「画布设置」页里点。
    await openCanvasSettings(page)

    // 折叠区 DOM 常驻：视觉隐藏不等于功能下线，GUI / 键盘仍可程序化驱动 +/−。
    await page.evaluate(() => document.querySelector('[data-tm-canvas-zoom-in]')?.click())
    await sleep(350)
    const zoomProgrammatic = await readCanvasState(page)
    check('折叠态下 +/− 仍可被程序化驱动（语义契约不回退）',
      zoomProgrammatic.zoomPercent === '105%' && zoomProgrammatic.controlPercent === '105',
      JSON.stringify({ percent: zoomProgrammatic.zoomPercent,
        control: zoomProgrammatic.controlPercent }))
    await resetZoomTo100(page)
    await sleep(350)

    // ---- 左下角控件缩放：左上角锚定 + 读数 + 回 100% ----
    const beforeZoom = await readCanvasState(page)
    await page.evaluate(() => document.querySelector('[data-tm-canvas-zoom-in]')?.click())
    await sleep(500)
    const afterZoom = await readCanvasState(page)
    check('左下角控件可调缩放（+5%），读数与常驻控件同步',
      afterZoom.zoomPercent === '105%' && afterZoom.controlPercent === '105'
      && !!afterZoom.viewport && Math.abs(afterZoom.viewport.zoom - 1.05) < 0.02,
      JSON.stringify({ percent: afterZoom.zoomPercent, control: afterZoom.controlPercent,
        viewport: afterZoom.viewport }))
    check('缩放锚定视口左上角：同一个世界点仍在屏幕 0 位',
      !!beforeZoom.viewport && !!afterZoom.viewport
      && Math.abs((-beforeZoom.viewport.x / beforeZoom.viewport.zoom)
        - (-afterZoom.viewport.x / afterZoom.viewport.zoom)) < 0.02,
      JSON.stringify({ worldLeft: [-beforeZoom.viewport?.x / beforeZoom.viewport?.zoom,
        -afterZoom.viewport?.x / afterZoom.viewport?.zoom] }))
    check('缩放会重算滚动范围（内容按新倍率投影）',
      afterZoom.host.scrollHeight > beforeZoom.host.scrollHeight,
      JSON.stringify({ before: beforeZoom.host?.scrollHeight, after: afterZoom.host?.scrollHeight }))
    // 【2026-12-10 回归】标尺刻度必须与画布格线同倍率。+5% 这种小步进以前会被
    // 高频通道统一的 0.25 阈值吞掉（对无量纲的 zoom 而言等于 25 个百分点），
    // 标尺于是停在旧倍率上：调整过程中与格线错位，调整完也不同步。
    check('缩放后标尺格距与画布格线同倍率（+5% 小步进也必须跟上）',
      !!beforeZoom.rulers && !!afterZoom.rulers && !!afterZoom.viewport
      && Math.abs(afterZoom.rulers.columnCell - beforeZoom.rulers.columnCell * afterZoom.viewport.zoom) < 0.01
      && Math.abs(afterZoom.rulers.rowCell - beforeZoom.rulers.rowCell * afterZoom.viewport.zoom) < 0.01,
      JSON.stringify({ zoom: afterZoom.viewport?.zoom,
        columnCell: [beforeZoom.rulers?.columnCell, afterZoom.rulers?.columnCell],
        rowCell: [beforeZoom.rulers?.rowCell, afterZoom.rulers?.rowCell] }))
    await resetZoomTo100(page)
    await sleep(500)
    const reset = await readCanvasState(page)
    check('选 100% 预设回到 100%', reset.zoomPercent === '100%', JSON.stringify(reset.zoomPercent))
    check('回到 100% 后标尺格距回到基准值（与格线重新对齐）',
      !!reset.rulers && !!beforeZoom.rulers
      && Math.abs(reset.rulers.columnCell - beforeZoom.rulers.columnCell) < 0.01
      && Math.abs(reset.rulers.rowCell - beforeZoom.rulers.rowCell) < 0.01,
      JSON.stringify({ columnCell: [beforeZoom.rulers?.columnCell, reset.rulers?.columnCell],
        rowCell: [beforeZoom.rulers?.rowCell, reset.rulers?.rowCell] }))

    // ---- 【2026-12-10 收紧】非零滚动位置下 100%→105%→100% 往返：左上角世界点零漂移 ----
    // 旧实现把 DOM 的 scrollLeft/Top 当缩放锚点，而浏览器会把它量化到设备像素
    // （dpr=1 时就是取整）：100% 滚到 137 → +5% 写出 150.7 → DOM 读回 151 →
    // 回 100% 时按 151 反解世界点 = 137.2727，漂 0.27px 且逐次累积。
    // 现在锚点取 transform（精确浮点），往返必须逐像素还原。
    await page.evaluate(() => {
      const host = document.querySelector('[data-tm-canvas-scroll-host]')
      if (host) { host.scrollLeft = 137; host.scrollTop = 93 }
    })
    await sleep(500)
    const roundStart = await readCanvasState(page)
    await page.evaluate(() => document.querySelector('[data-tm-canvas-zoom-in]')?.click())
    await sleep(500)
    const roundMid = await readCanvasState(page)
    await resetZoomTo100(page)
    await sleep(500)
    const roundEnd = await readCanvasState(page)
    check('非零滚动位置 100%→105%→100% 往返：左上角锚定的世界点零漂移（锚点取 transform 而非被量化的 DOM scroll）',
      !!roundStart.viewport && !!roundMid.viewport && !!roundEnd.viewport
      && roundStart.host.scrollLeft > 0 && roundStart.host.scrollTop > 0
      && roundStart.zoomPercent === '100%' && roundMid.zoomPercent === '105%' && roundEnd.zoomPercent === '100%'
      && Math.abs((-roundStart.viewport.x / roundStart.viewport.zoom)
        - (-roundEnd.viewport.x / roundEnd.viewport.zoom)) < 0.01
      && Math.abs((-roundStart.viewport.y / roundStart.viewport.zoom)
        - (-roundEnd.viewport.y / roundEnd.viewport.zoom)) < 0.01,
      JSON.stringify({
        start: { scroll: [roundStart.host?.scrollLeft, roundStart.host?.scrollTop], viewport: roundStart.viewport },
        mid: { scroll: [roundMid.host?.scrollLeft, roundMid.host?.scrollTop], viewport: roundMid.viewport },
        end: { scroll: [roundEnd.host?.scrollLeft, roundEnd.host?.scrollTop], viewport: roundEnd.viewport },
        worldLeft: [-roundStart.viewport?.x / roundStart.viewport?.zoom,
          -roundEnd.viewport?.x / roundEnd.viewport?.zoom],
        worldTop: [-roundStart.viewport?.y / roundStart.viewport?.zoom,
          -roundEnd.viewport?.y / roundEnd.viewport?.zoom],
      }))
    // 还原滚动位置，避免污染后面「缩到 50%」与标头开关的取样
    await page.evaluate(() => {
      const host = document.querySelector('[data-tm-canvas-scroll-host]')
      if (host) { host.scrollLeft = 0; host.scrollTop = 0 }
    })
    await sleep(400)

    // ---- 缩小时自动抽稀（格距 15×12px，步长自动升到 2）----
    await page.evaluate(() => {
      const host = document.querySelector('[data-tm-canvas-zoom-percent]')
      host?.__tmZoomTo?.(50)
    })
    await sleep(700)
    const sparse = await readCanvasState(page)
    check('缩到 50% 自动隔格标注：步长升到 2，标签仍落在整齐格号上',
      sparse.zoomPercent === '50%'
      && sparse.rulers?.columnStep === 2 && sparse.rulers?.rowStep === 2
      && sparse.rulers.columnIndexes.length >= 2
      && sparse.rulers.columnIndexes[1] - sparse.rulers.columnIndexes[0] === 2
      && sparse.rulers.rowIndexes[1] - sparse.rulers.rowIndexes[0] === 2,
      JSON.stringify({ percent: sparse.zoomPercent, columnStep: sparse.rulers?.columnStep,
        rowStep: sparse.rulers?.rowStep, columnLabels: sparse.rulers?.columnLabels.slice(0, 4),
        rowLabels: sparse.rulers?.rowLabels.slice(0, 4) }))
    check('缩到 50% 后标尺格距同样跟随画布倍率（不残留上一次提交的倍率）',
      !!sparse.rulers && !!sparse.viewport && !!beforeZoom.rulers
      && Math.abs(sparse.rulers.columnCell - beforeZoom.rulers.columnCell * sparse.viewport.zoom) < 0.01
      && Math.abs(sparse.rulers.rowCell - beforeZoom.rulers.rowCell * sparse.viewport.zoom) < 0.01,
      JSON.stringify({ zoom: sparse.viewport?.zoom,
        columnCell: [beforeZoom.rulers?.columnCell, sparse.rulers?.columnCell],
        rowCell: [beforeZoom.rulers?.rowCell, sparse.rulers?.rowCell] }))
    await resetZoomTo100(page)
    await sleep(500)

    // ---- 房间级「行列标头」开关：隐藏 → 内容区回位 → 恢复 ----
    await openCanvasSettings(page)
    await page.evaluate(() => document.querySelector('[data-tm-canvas-ruler-off]')?.click())
    await sleep(700)
    const hidden = await readCanvasState(page)
    const cfgHidden = readConfig()
    check('隐藏标头：DOM 消失、内容区回到整块视口、开关真写进 _config.json',
      !hidden.rulers && hidden.rulerEnabled === 'false'
      && !!hidden.contentRect && !!hidden.hostRect
      && Math.abs(hidden.contentRect.left - hidden.hostRect.left) < 2
      && Math.abs(hidden.contentRect.top - hidden.hostRect.top) < 2
      && !!cfgHidden.roomCanvasRulers
      && Object.values(cfgHidden.roomCanvasRulers).includes(false),
      JSON.stringify({ rulers: !!hidden.rulers, content: hidden.contentRect,
        host: hidden.hostRect, cfg: cfgHidden.roomCanvasRulers }))
    await page.evaluate(() => document.querySelector('[data-tm-canvas-ruler-on]')?.click())
    await sleep(700)
    const shown = await readCanvasState(page)
    check('重新显示标头：DOM 回来、内容区重新右下让位',
      !!shown.rulers && shown.rulerEnabled === 'true'
      && !!shown.contentRect && !!shown.hostRect
      && Math.abs(shown.contentRect.left - shown.hostRect.left - 44) < 2
      && Math.abs(shown.contentRect.top - shown.hostRect.top - 26) < 2,
      JSON.stringify({ rulers: !!shown.rulers, content: shown.contentRect, host: shown.hostRect }))

    // ---- Ctrl+滚轮缩放（普通滚轮已经让位给滚动）----
    await page.keyboard.down('Control')
    await page.mouse.move(900, 500)
    await page.mouse.wheel({ deltaY: -160 })
    await page.keyboard.up('Control')
    await sleep(500)
    const ctrlZoom = await readCanvasState(page)
    check('Ctrl+滚轮缩放（页面不缩放，读数随倍率变化）',
      ctrlZoom.zoomPercent !== '100%' && ctrlZoom.controlPercent !== '100',
      JSON.stringify({ percent: ctrlZoom.zoomPercent, control: ctrlZoom.controlPercent }))

    // ---- 重载后配置链路（normalizeConfig / writeConfig / hydrate）仍然成立 ----
    const reentered = await enterWorkspace(page)
    const reloadedFixed = await waitFor(page, () => document.querySelector('[data-tm-canvas-zoom-percent]')
      ?.getAttribute('data-tm-canvas-pan-mode') === 'fixed', 8000)
    const reloadedState = await readCanvasState(page)
    check('重载后仍是固定左上角（无模式开关、配置里也无模式字段）',
      reentered && reloadedFixed
      && !('roomCanvasPanModes' in readConfig()),
      JSON.stringify({ reentered, reloadedFixed, panMode: reloadedState.panMode }))
    check('重载后滚动外壳 / 常驻控件 / 标头都在，瞬时读数不再出现',
      reloadedState.hasHost && reloadedState.hasZoomControl
      && !!reloadedState.rulers && !reloadedState.hasZoomIndicator,
      JSON.stringify({ hasHost: reloadedState.hasHost, hasZoomControl: reloadedState.hasZoomControl,
        rulers: !!reloadedState.rulers, hasZoomIndicator: reloadedState.hasZoomIndicator }))
    check('迁移幂等：房间已归位后重载不再产生第二份备份',
      findOriginBackups().length === 1,
      JSON.stringify({ backups: findOriginBackups().length }))
    check('重载后行列标头开关仍在 _config.json 白名单里（没写完即丢）',
      !!readConfig().roomCanvasRulers
      && Object.values(readConfig().roomCanvasRulers).some((v) => v === true),
      JSON.stringify(readConfig().roomCanvasRulers))

    // ---- 固定模式进入子房间：面包屑贴在列标条上，半透明 + hover 往返（2026-12-11）----
    check('末段再次打开左栏「画布设置」页', await openCanvasSettings(page))
    const crumbFixed = await waitFor(page, () => document.querySelector('[data-tm-canvas-zoom-percent]')
      ?.getAttribute('data-tm-canvas-pan-mode') === 'fixed'
      && !!document.querySelector('[data-tm-canvas-ruler-column]'), 8000)
    check('末段根房间回到固定左上角且列标条在场', crumbFixed)

    const menuOpenedCrumb = await page.evaluate(() => {
      const n = document.querySelector('.react-flow__node[data-id="pan-node-a"]')
      if (!n) return false
      const r = n.getBoundingClientRect()
      n.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, button: 2, buttons: 2,
        clientX: Math.round(r.x + r.width / 2), clientY: Math.round(r.y + r.height / 2),
      }))
      return true
    })
    await sleep(500)
    const enteredFromMenu = await page.evaluate(() => {
      const item = [...document.querySelectorAll('[data-context-menu-item]')]
        .find((el) => (el.textContent || '').trim().startsWith('进入节点'))
      item?.click()
      return !!item
    })
    const childReady = await waitFor(page, () =>
      !!document.querySelector('.react-flow__node[data-id="pan-child-a"]')
      && !!document.querySelector('[data-tm-room-breadcrumb]'), 10000)
    check('右键进入子房间后出现房间面包屑',
      menuOpenedCrumb && enteredFromMenu && childReady,
      JSON.stringify({ menuOpenedCrumb, enteredFromMenu, childReady }))
    check('子房间内打开左栏「画布设置」页', await openCanvasSettings(page))
    const childFixed = await waitFor(page, () => document.querySelector('[data-tm-canvas-zoom-percent]')
      ?.getAttribute('data-tm-canvas-pan-mode') === 'fixed'
      && !!document.querySelector('[data-tm-canvas-ruler-column]')
      && !!document.querySelector('[data-tm-canvas-ruler-crumb-slot]'), 8000)
    check('子房间同样是固定左上角：列标条与面包屑槽位同时出现', childFixed)

    const readCrumb = () => page.evaluate(() => {
      const el = document.querySelector('[data-tm-room-breadcrumb]')
      if (!el) return null
      const slot = el.closest('[data-tm-canvas-ruler-crumb-slot]')
      const column = document.querySelector('[data-tm-canvas-ruler-column]')
      const content = document.querySelector('[data-tm-canvas-ruler-content]')
      const rect = (e) => {
        if (!e) return null
        const r = e.getBoundingClientRect()
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom,
          width: r.width, height: r.height }
      }
      return {
        depth: Number(el.getAttribute('data-tm-room-depth') ?? '0'),
        items: el.querySelectorAll('[data-tm-room-path-item]').length,
        inPanel: !!el.closest('.react-flow__panel.top.center'),
        inSlot: !!slot,
        slotPointerEvents: slot ? getComputedStyle(slot).pointerEvents : null,
        opacity: Number(getComputedStyle(el).opacity),
        crumbRect: rect(el),
        columnRect: rect(column),
        contentRect: rect(content),
      }
    })
    const crumb = await readCrumb()
    check('固定模式子房间面包屑贴在列标条上（不再压内容区顶部）',
      !!crumb && crumb.depth >= 2 && crumb.items === crumb.depth
      && crumb.inSlot && !crumb.inPanel && crumb.slotPointerEvents === 'none'
      && !!crumb.crumbRect && !!crumb.columnRect && !!crumb.contentRect
      && crumb.crumbRect.top >= crumb.columnRect.top - 2
      && crumb.crumbRect.bottom <= crumb.columnRect.bottom + 2
      && crumb.crumbRect.left >= crumb.columnRect.left - 2
      && crumb.crumbRect.right <= crumb.columnRect.right + 2
      && crumb.crumbRect.bottom <= crumb.contentRect.top + 2,
      JSON.stringify(crumb))
    check('面包屑默认半透明让标尺透出来',
      !!crumb && crumb.opacity > 0.3 && crumb.opacity < 0.9,
      JSON.stringify({ opacity: crumb?.opacity }))

    const hoverBox = crumb?.crumbRect
      ? { x: crumb.crumbRect.left + crumb.crumbRect.width / 2,
        y: crumb.crumbRect.top + crumb.crumbRect.height / 2 }
      : null
    if (hoverBox) {
      await page.mouse.move(hoverBox.x, hoverBox.y)
      await sleep(320)
    }
    const hoveredOpacity = await page.evaluate(() => {
      const el = document.querySelector('[data-tm-room-breadcrumb]')
      return el ? Number(getComputedStyle(el).opacity) : null
    })
    await page.mouse.move(900, 700)
    await sleep(320)
    const leftOpacity = await page.evaluate(() => {
      const el = document.querySelector('[data-tm-room-breadcrumb]')
      return el ? Number(getComputedStyle(el).opacity) : null
    })
    check('面包屑默认半透明，hover 取消透明、移开恢复',
      !!hoverBox && hoveredOpacity !== null && hoveredOpacity > 0.99
      && leftOpacity !== null && Math.abs(leftOpacity - (crumb?.opacity ?? 0)) < 0.02,
      JSON.stringify({ base: crumb?.opacity, hoveredOpacity, leftOpacity }))

    const rootClicked = await page.evaluate(() => {
      const item = document.querySelector('[data-tm-room-breadcrumb] [data-tm-room-path-item]')
      item?.click()
      return !!item
    })
    const backToRoot = await waitFor(page, () =>
      !document.querySelector('[data-tm-room-breadcrumb]')
      && !!document.querySelector('.react-flow__node[data-id="pan-node-a"]'), 10000)
    check('列标槽位里的面包屑仍可点：点根段回根房间且浮层消失',
      rootClicked && backToRoot, JSON.stringify({ rootClicked, backToRoot }))

    // ---- 拖节点贴边自动滚 + 拖拽期间画布不缩小（2026-12-16）----
    // 放在最末段：这一步会把夹具节点拖到很远的位置，不能污染前面任何几何断言。
    const nodeRectOf = () => page.evaluate(() => {
      const el = document.querySelector('.react-flow__node[data-id="pan-node-a"]')
      if (!el) return null
      const r = el.getBoundingClientRect()
      // 吸附后的节点可能部分探出画布右缘 / 左缘；抓取点取「节点与画布内容区
      // 交集」的中点，既避开覆盖式滚动条命中区，也避免抓在画布外丢事件。
      const host = document.querySelector('[data-tm-canvas-scroll-host]')?.getBoundingClientRect()
      const pad = 20
      const left = host ? Math.max(r.left, host.left + pad) : r.left
      const right = host ? Math.min(r.right, host.right - pad) : r.right
      const top = host ? Math.max(r.top, host.top + pad) : r.top
      const bottom = host ? Math.min(r.bottom, host.bottom - pad) : r.bottom
      const hasIntersection = right > left && bottom > top
      return { left: Math.round(r.left), top: Math.round(r.top),
        cx: hasIntersection ? (left + right) / 2 : r.left + r.width / 2,
        cy: hasIntersection ? (top + bottom) / 2 : r.top + r.height / 2 }
    })
    const hostRectOf = () => page.evaluate(() => {
      const host = document.querySelector('[data-tm-canvas-scroll-host]')
      if (!host) return null
      const r = host.getBoundingClientRect()
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
    })
    await page.evaluate(() => {
      const host = document.querySelector('[data-tm-canvas-scroll-host]')
      if (host) { host.scrollLeft = 0; host.scrollTop = 0 }
    })
    await sleep(500)
    const dragHostRect = await hostRectOf()
    const dragStartNode = await nodeRectOf()
    check('拖拽跟随夹具就绪：根房间节点可见且滚动归零',
      !!dragHostRect && !!dragStartNode, JSON.stringify({ dragHostRect, dragStartNode }))

    if (dragHostRect && dragStartNode) {
      // A) 贴右边缘：指针停住不动，画布也必须持续向右滚，且节点在屏幕上跟手
      await page.mouse.move(dragStartNode.cx, dragStartNode.cy)
      await page.mouse.down()
      await page.mouse.move(dragHostRect.right - 8, dragStartNode.cy, { steps: 14 })
      await sleep(700)
      const panMid1 = await readCanvasState(page)
      const panNode1 = await nodeRectOf()
      await sleep(900)
      const panMid2 = await readCanvasState(page)
      const panNode2 = await nodeRectOf()
      check('拖节点贴右边缘：指针不动画布也持续自动向右滚',
        panMid1.host.scrollLeft > 20 && panMid2.host.scrollLeft > panMid1.host.scrollLeft + 20,
        JSON.stringify({ first: panMid1.host.scrollLeft, second: panMid2.host.scrollLeft }))
      // 「跟手」的判据不是「屏幕坐标一字不差」：节点位置被 snapToGrid 量化到 30px 格，
      // 镜头滚动时它只能在「理想跟手位 ± 半格」内跳。真正要防的是「节点不跟镜头走、
      // 在屏幕上被镜头甩开」——那种情况下屏幕漂移会等于整段滚动距离。
      const scrollDelta = panMid2.host.scrollLeft - panMid1.host.scrollLeft
      const nodeDriftX = panNode1 && panNode2 ? Math.abs(panNode2.left - panNode1.left) : Infinity
      const nodeDriftY = panNode1 && panNode2 ? Math.abs(panNode2.top - panNode1.top) : Infinity
      check('自动滚期间节点在屏幕上跟手（漂移被格吸附限制，不随镜头滚走）',
        !!panNode1 && !!panNode2
        && nodeDriftX <= 40 && nodeDriftY <= 40
        && nodeDriftX < scrollDelta / 4,
        JSON.stringify({ node1: panNode1, node2: panNode2, nodeDriftX, nodeDriftY, scrollDelta }))
      await page.mouse.up()
      await sleep(600)
      const panRest1 = await readCanvasState(page)
      await sleep(600)
      const panRest2 = await readCanvasState(page)
      // 「只动镜头 / scroll 与 viewport 互逆」必须在**松手后**取样：自动滚期间每帧先写
      // scroll、下一帧才补发事件，transform 要等 scroll 事件走完 syncFromScroll 才跟上，
      // 拖拽途中取样会正好落在「已滚未同步」的那一帧上（实测差 ~10px，不是缺陷）。
      check('自动滚只动镜头：倍率不变、scroll 与 viewport 严格互逆',
        panRest1.zoomPercent === panMid1.zoomPercent
        && !!panRest1.viewport
        && Math.abs(panRest1.host.scrollLeft + panRest1.viewport.x) < 2
        && Math.abs(panRest1.host.scrollTop + panRest1.viewport.y) < 2,
        JSON.stringify({ zoom: [panMid1.zoomPercent, panRest1.zoomPercent],
          scroll: [panRest1.host.scrollLeft, panRest1.host.scrollTop], viewport: panRest1.viewport }))
      check('松手后跟随循环立刻停住（镜头不被带离松手位置）',
        panRest1.host.scrollLeft === panRest2.host.scrollLeft
        && panRest1.host.scrollTop === panRest2.host.scrollTop,
        JSON.stringify({ a: [panRest1.host.scrollLeft, panRest1.host.scrollTop],
          b: [panRest2.host.scrollLeft, panRest2.host.scrollTop] }))

      // B) 往回拖到左边缘：左上还有可滚距离时必须往回滚，且拖拽期间画布不得缩小
      const backGrab = await nodeRectOf()
      const beforeBack = await readCanvasState(page)
      if (backGrab) {
        await page.mouse.move(backGrab.cx, backGrab.cy)
        await page.mouse.down()
        await page.mouse.move(dragHostRect.left + 8, backGrab.cy, { steps: 14 })
        const widths = []
        const lefts = []
        for (let i = 0; i < 6; i += 1) {
          await sleep(300)
          const sample = await readCanvasState(page)
          widths.push(sample.host.scrollWidth)
          lefts.push(sample.host.scrollLeft)
        }
        check('往回拖到左边缘：左上还有可滚距离时自动往回滚',
          lefts[0] < beforeBack.host.scrollLeft - 20 && lefts[lefts.length - 1] <= lefts[0],
          JSON.stringify({ before: beforeBack.host.scrollLeft, samples: lefts }))
        check('拖拽期间内容包围盒只增不减（画布不缩小）',
          widths.every((w) => w >= widths[0]),
          JSON.stringify({ widths }))
        await page.mouse.up()
        await sleep(800)
        const afterBack = await readCanvasState(page)
        check('松手之后包围盒才允许收紧（右下没有节点时自动缩小）',
          afterBack.host.scrollWidth <= Math.max(...widths),
          JSON.stringify({ during: widths, after: afterBack.host.scrollWidth }))
      } else {
        check('往回拖到左边缘：左上还有可滚距离时自动往回滚', false, '拖拽后节点不可见')
        check('拖拽期间内容包围盒只增不减（画布不缩小）', false, '拖拽后节点不可见')
        check('松手之后包围盒才允许收紧（右下没有节点时自动缩小）', false, '拖拽后节点不可见')
      }

      // C) 【2026-12-16】节点 resize 也是「拖」：必须与节点拖拽 / 组拉框同一套会话。
      //    之前只有拖拽接了会话，于是「拉边框贴边不滚」「往回缩画布立刻缩小」在 resize 上原样存在。
      //
      //    先收起左栏：前面的段落把「画布设置」页展开了，面板是盖在画布之上的 absolute 层
      //    （z-30）。scroll 归零后节点回到画布最左侧，右下角手柄正好落在面板底下 ——
      //    2026-12-16 首跑就因此「resize 根本没启动」，不是会话没开。
      await page.evaluate(() => {
        if (document.querySelector('[data-tm-left-dock-panel="canvasSettings"]')) {
          document.querySelector('[data-tm-left-dock-tab="canvasSettings"]')?.click()
        }
      })
      await sleep(700)
      await page.evaluate(() => {
        const host = document.querySelector('[data-tm-canvas-scroll-host]')
        if (host) { host.scrollLeft = 0; host.scrollTop = 0 }
      })
      await sleep(500)
      const resizeTarget = await nodeRectOf()
      const resizeHandle = resizeTarget
        ? await (async () => {
          // KnowledgeCard 的 NodeResizer 只在选中态挂载：先选中再找右下角手柄。
          await page.mouse.click(resizeTarget.cx, resizeTarget.cy)
          await sleep(600)
          return page.evaluate(() => {
            const node = document.querySelector('.react-flow__node[data-id="pan-node-a"]')
            if (!node) return null
            const nodeRect = node.getBoundingClientRect()
            const controls = [...node.querySelectorAll('[class*="resize-control"]')]
              .filter((el) => el.getBoundingClientRect().width > 0)
            if (!controls.length) return null
            // 优先按 xyflow 的方位类名取右下角；类名不可用时退回「离节点右下角最近」。
            const byClass = controls.find((el) => {
              const cls = String(el.className || '')
              return /bottom/.test(cls) && /right/.test(cls)
            })
            const pick = byClass ?? controls.reduce((best, el) => {
              const r = el.getBoundingClientRect()
              const d = Math.hypot(r.left + r.width - (nodeRect.left + nodeRect.width),
                r.top + r.height - (nodeRect.top + nodeRect.height))
              return !best || d < best.d
                ? { d, el }
                : best
            }, null)?.el ?? null
            if (!pick) return null
            const r = pick.getBoundingClientRect()
            return {
              cls: String(pick.className || ''),
              cx: r.left + r.width / 2,
              cy: r.top + r.height / 2,
              nodeWidth: Math.round(nodeRect.width),
              nodeHeight: Math.round(nodeRect.height),
            }
          })
        })()
        : null
      check('节点 resize 手柄就绪（选中后挂载）', !!resizeHandle, JSON.stringify(resizeHandle))
      if (resizeHandle) {
        // 手柄必须**真的能点中**：任何盖在画布上的浮层（左栏面板 / 浮层控件 / 组框）
        // 压住手柄时，xyflow 的 d3-drag 收不到 mousedown，resize 会静默失效。
        const probe = { cx: resizeHandle.cx, cy: resizeHandle.cy }
        const hit = await page.evaluate((p) => {
          const el = document.elementFromPoint(p.cx, p.cy)
          return el ? { tag: el.tagName, cls: String(el.className || '').slice(0, 120) } : null
        }, probe)
        check('resize 手柄真实可命中（未被面板 / 覆盖层遮挡）',
          !!hit && /resize-control/.test(hit.cls), JSON.stringify(hit))
        await page.mouse.move(resizeHandle.cx, resizeHandle.cy)
        await sleep(250)
        await page.mouse.down()
        await sleep(120)
        await page.mouse.move(dragHostRect.right - 8, resizeHandle.cy, { steps: 14 })
        await sleep(800)
        const rz1 = await readCanvasState(page)
        const rzDiag = await page.evaluate(() => {
          const node = document.querySelector('.react-flow__node[data-id="pan-node-a"]')
          const r = node ? node.getBoundingClientRect() : null
          return {
            nodeWidth: r ? Math.round(r.width) : null,
            nodeHeight: r ? Math.round(r.height) : null,
            resizeLabel: !!document.querySelector('[data-tm-resize-label]'),
            handles: document.querySelectorAll('[class*="resize-control"]').length,
          }
        })
        await sleep(800)
        const rz2 = await readCanvasState(page)
        check('拉节点边框贴右边缘：指针不动画布也持续自动向右滚',
          rz1.host.scrollLeft > 20 && rz2.host.scrollLeft > rz1.host.scrollLeft + 20,
          JSON.stringify({ first: rz1.host.scrollLeft, second: rz2.host.scrollLeft,
            scrollWidth: [rz1.host.scrollWidth, rz2.host.scrollWidth], diag: rzDiag }))
        await page.mouse.up()
        await sleep(700)
        const rzRest1 = await readCanvasState(page)
        await sleep(600)
        const rzRest2 = await readCanvasState(page)
        check('松手后 resize 跟随循环立刻停住（镜头不被带离松手位置）',
          rzRest1.host.scrollLeft === rzRest2.host.scrollLeft
          && rzRest1.host.scrollTop === rzRest2.host.scrollTop,
          JSON.stringify({ a: [rzRest1.host.scrollLeft, rzRest1.host.scrollTop],
            b: [rzRest2.host.scrollLeft, rzRest2.host.scrollTop] }))
      } else {
        check('resize 手柄真实可命中（未被面板 / 覆盖层遮挡）', false, '未找到 resize 手柄')
        check('拉节点边框贴右边缘：指针不动画布也持续自动向右滚', false, '未找到 resize 手柄')
        check('松手后 resize 跟随循环立刻停住（镜头不被带离松手位置）', false, '未找到 resize 手柄')
      }
    }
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
    console.log('CANVAS_PAN_MODE_GUI_VERIFIED')
  }
}

main().catch((e) => {
  console.error('GUI_VERIFY_ERROR', e)
  process.exitCode = 1
})
