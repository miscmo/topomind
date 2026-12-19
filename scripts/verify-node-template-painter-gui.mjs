/**
 * 节点样式模板「格式刷」真机冒烟（GUI）。
 *
 * 用法：node scripts/verify-node-template-painter-gui.mjs
 * 独立 CDP 端口 9264 + 独立临时工作区 + 独立 Electron profile，绝不复用 9222 / 9263。
 *
 * 覆盖：
 *  - 进入：点左栏「格式刷」按钮 → 画布设置页自动折叠（左栏是盖在画布上的浮层，
 *    不收起就点不到被遮住的左侧节点），折叠后画布容器仍挂 format-painter-active 光标
 *  - 遮挡节点：折叠前命中左栏 DOM、折叠后能点中并写回 _graph.json 的 templateId
 *  - 连续应用：连点两个节点 → 两个节点都写回 _graph.json 的 templateId，且格式刷不退出
 *  - 点空白 pane 退出；点连线退出（不选中连线、不应用连线格式刷）
 *  - 焦点在左栏时按 Esc 退出（scope:'global' 条件化 handler）
 *  - 按钮 toggle 退出
 *  - resize 手柄守卫：既不套模板也不退出
 *  - 激活态不产生任何可见提示文字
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
const PORT = Number(process.env.TOPOMIND_PAINTER_CDP_PORT || 9264)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-gui-node-painter')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = '格式刷测试库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const GRAPH_FILE = path.join(KB_DIR, '_graph.json')
const CONFIG_FILE = path.join(WORKDIR, '_config.json')

const NODE_A = 'painter-node-a'
const NODE_B = 'painter-node-b'
const NODE_C = 'painter-node-c'
const EDGE_ID = 'painter-e1'

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readGraph = () => JSON.parse(fs.readFileSync(GRAPH_FILE, 'utf8'))
const templateIdOf = (nodeId) => readGraph().children?.[nodeId]?.templateId ?? null

function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}

function setupWorkDir() {
  if (!ROOT.includes('tm-gui-node-painter')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  for (const d of [path.join(WORKDIR, 'kbs'), path.join(WORKDIR, 'logs')]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ version: 1 }), 'utf8')
  fs.mkdirSync(KB_DIR, { recursive: true })
  // 画布是全宽的、左栏浮在它上面：A/B 放在 x≥400 保证始终不被左栏盖住；
  // C 故意放在 x=60（左栏覆盖区），用来验证「折叠后才能点中并套模板」。
  // A/B 上下拉开：连线中点落在两者之间的空白里，真机点击不会打到节点上。
  fs.writeFileSync(GRAPH_FILE, JSON.stringify({
    children: {
      [NODE_A]: { name: '甲节点', kind: 'knowledge', x: 420, y: 60 },
      [NODE_B]: { name: '乙节点', kind: 'knowledge', x: 420, y: 420 },
      [NODE_C]: { name: '被遮挡节点', kind: 'knowledge', x: 60, y: 180 },
    },
    edges: [{ id: EDGE_ID, source: NODE_A, target: NODE_B, relation: 'subordinate', weight: 'main' }],
    zoom: 1, pan: { x: 0, y: 0 },
  }, null, 2), 'utf8')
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
  const clickKb = () => page.evaluate((name) => {
    const els = [...document.querySelectorAll('*')].filter((e) =>
      e.children.length === 0 && (e.textContent || '').includes(name))
    if (els.length) els[0].parentElement?.click()
  }, KB_NAME)
  await clickKb()
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (await waitFor(page, () => !!document.querySelector('.react-flow__pane')
      && document.querySelectorAll('.react-flow__node').length >= 2, 4000)) return true
    await clickKb()
    await sleep(1000)
  }
  return false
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
  // 画布设置页已拆为 画布 / 节点 / 连线 三个常驻分组（非当前分组 display:none），
  // 格式刷按钮在「节点」分组里，先切过去再等它可点击。
  await waitFor(page, () => !!document.querySelector('[data-tm-canvas-settings-tab="nodes"]'), 8000)
  await page.evaluate(() => {
    document.querySelector('[data-tm-canvas-settings-tab="nodes"]')?.click()
  })
  return waitFor(page, () => !!document.querySelector('[data-tm-node-template-painter]'), 8000)
}

/** 格式刷状态：按钮 aria-pressed + 画布容器是否挂 format-painter-active。 */
const painterState = (page) => page.evaluate(() => {
  const btn = document.querySelector('[data-tm-node-template-painter]')
  const host = document.querySelector('[data-shortcut-scope="canvas"]')
  return {
    exists: !!btn,
    pressed: btn?.getAttribute('aria-pressed') ?? null,
    title: btn?.getAttribute('title') ?? null,
    disabled: btn?.hasAttribute('disabled') ?? null,
    canvasActive: !!host?.classList.contains('format-painter-active'),
    dockOpen: !!document.querySelector('[data-tm-left-dock-panel="canvasSettings"]'),
  }
})

/** 元素中心点 + 该点真实命中的元素（用来确认没有被左栏 / 浮层盖住）。 */
const hitPointOf = (page, selector) => page.evaluate((sel) => {
  const el = document.querySelector(sel)
  if (!el) return null
  const r = el.getBoundingClientRect()
  if (r.width === 0 || r.height === 0) return null
  const x = r.x + r.width / 2
  const y = r.y + r.height / 2
  const hit = document.elementFromPoint(x, y)
  return {
    x, y,
    hitInside: !!hit && (hit === el || el.contains(hit)),
    hitDock: !!hit?.closest('[data-tm-node-tree-panel]'),
    hitTag: hit ? `${hit.tagName}.${String(hit.className).slice(0, 50)}` : null,
  }
}, selector)

async function clickNode(page, nodeId) {
  const pt = await hitPointOf(page, `.react-flow__node[data-id="${nodeId}"]`)
  if (!pt || !pt.hitInside) return false
  await page.mouse.click(pt.x, pt.y)
  return true
}

/** 连线中点（按最长 path 几何取，避开节点本体与 <defs> 里的箭头 marker）。 */
const edgeMidPoint = (page, edgeId) => page.evaluate((id) => {
  const g = document.querySelector(`.react-flow__edge[data-id="${id}"]`)
  if (!g) return null
  const paths = [...g.querySelectorAll('path')]
    .filter((p) => !p.closest('defs') && typeof p.getTotalLength === 'function')
    .map((p) => ({ p, len: p.getTotalLength() }))
    .filter((item) => item.len > 0)
    .sort((a, b) => b.len - a.len)
  if (!paths.length) return null
  const pathEl = paths[0].p
  const p = pathEl.getPointAtLength(paths[0].len / 2)
  const ctm = pathEl.getScreenCTM()
  if (!ctm) return null
  const x = p.x * ctm.a + p.y * ctm.c + ctm.e
  const y = p.x * ctm.b + p.y * ctm.d + ctm.f
  const hit = document.elementFromPoint(x, y)
  return {
    x, y,
    hitInside: !!hit && !!hit.closest('.react-flow__edge'),
    hitTag: hit ? `${hit.tagName}.${String(hit.className).slice(0, 50)}` : null,
  }
}, edgeId)

/** 找一个真实命中 .react-flow__pane 的空白点（避开节点 / 连线 / 左右栏）。 */
const emptyPanePoint = (page) => page.evaluate(() => {
  const pane = document.querySelector('.react-flow__pane')
  if (!pane) return null
  for (const [x, y] of [[760, 300], [700, 650], [900, 200], [1000, 400], [620, 760], [820, 560]]) {
    if (document.elementFromPoint(x, y) === pane) return { x, y }
  }
  return null
})

async function clickEmptyPane(page) {
  const pt = await emptyPanePoint(page)
  if (pt) { await page.mouse.click(pt.x, pt.y); return 'mouse' }
  // 兜底：直接派发到 pane 元素本身（xyflow 的 wrapHandler 要求 target === pane）。
  const ok = await page.evaluate(() => {
    const pane = document.querySelector('.react-flow__pane')
    if (!pane) return false
    pane.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    pane.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    return true
  })
  return ok ? 'dispatch' : null
}

async function waitTemplateId(nodeId, expected, timeout = 9000) {
  const end = Date.now() + timeout
  let last = null
  while (Date.now() < end) {
    try { last = templateIdOf(nodeId) } catch { last = null }
    if (last === expected) return true
    await sleep(250)
  }
  return false
}

async function main() {
  setupWorkDir()
  const { spawned } = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    const page = await findRendererPage(browser)
    check('进入工作空间并渲染三个节点 + 一条连线', await enterWorkspace(page)
      && await page.evaluate(() => document.querySelectorAll('.react-flow__edge').length >= 1))
    check('打开左栏画布设置并渲染格式刷按钮', await openCanvasSettings(page))

    const initial = await painterState(page)
    check('初始态：画布设置页展开、按钮未激活、未禁用、画布无格式刷光标',
      initial.dockOpen && initial.exists && initial.pressed === 'false' && initial.title === '格式刷'
      && initial.disabled === false && initial.canvasActive === false,
      JSON.stringify(initial))

    // 当前编辑区选中的模板 = 格式刷将要套用的模板
    const activeTemplateId = await page.evaluate(
      () => document.querySelector('[data-tm-node-template-editor]')?.getAttribute('data-tm-node-template-editing') ?? null)
    check('模板编辑区给出当前模板 id', !!activeTemplateId, String(activeTemplateId))

    // 折叠前基线：C 节点的中心点确实被左栏 DOM 接住（说明它真的被遮挡）。
    const coveredBefore = await hitPointOf(page, `.react-flow__node[data-id="${NODE_C}"]`)
    check('（前置）左侧节点在展开态确实被画布设置页遮挡',
      !!coveredBefore && coveredBefore.hitInside === false && coveredBefore.hitDock === true,
      JSON.stringify(coveredBefore))

    // ── 进入：自动折叠 + 格式刷继续生效 ─────────────────────
    await page.click('[data-tm-node-template-painter]')
    await sleep(400)
    const entered = await painterState(page)
    check('点格式刷按钮 → 画布设置页自动折叠（面板 DOM 全消失）',
      entered.dockOpen === false && entered.exists === false, JSON.stringify(entered))
    check('折叠后格式刷仍激活（画布光标类保持）', entered.canvasActive === true,
      JSON.stringify(entered))

    const visibleHint = await page.evaluate(() => {
      const host = document.querySelector('[data-shortcut-scope="canvas"]')
      return {
        capsule: document.body.innerText.includes('格式刷已激活'),
        canvasText: (host?.textContent ?? '').includes('格式刷'),
      }
    })
    check('激活态不产生任何可见提示文字（无胶囊 / 画布内无「格式刷」文案）',
      visibleHint.capsule === false && visibleHint.canvasText === false, JSON.stringify(visibleHint))

    // ── 被遮挡节点：折叠后能点中并套模板 ─────────────────────
    const uncovered = await hitPointOf(page, `.react-flow__node[data-id="${NODE_C}"]`)
    const clickedC = uncovered?.hitInside ? await clickNode(page, NODE_C) : false
    await sleep(600)
    const cOk = await waitTemplateId(NODE_C, activeTemplateId)
    check('折叠后原本被左栏遮挡的节点可点中并套上当前模板',
      clickedC && cOk && (await painterState(page)).canvasActive === true,
      `pt=${JSON.stringify(uncovered)} C=${templateIdOf(NODE_C)} 期望 ${activeTemplateId}`)

    // ── 连续应用多节点 ──────────────────────────────────────
    const clickedA = await clickNode(page, NODE_A)
    await sleep(600)
    const stillActiveAfterA = (await painterState(page)).canvasActive === true
    const clickedB = await clickNode(page, NODE_B)
    await sleep(600)
    const stillActiveAfterB = (await painterState(page)).canvasActive === true
    const aOk = await waitTemplateId(NODE_A, activeTemplateId)
    const bOk = await waitTemplateId(NODE_B, activeTemplateId)
    check('连续点两个节点 → 两个节点都套上当前模板并落盘',
      clickedA && clickedB && aOk && bOk,
      `clickedA=${clickedA} clickedB=${clickedB} A=${templateIdOf(NODE_A)} B=${templateIdOf(NODE_B)} 期望 ${activeTemplateId}`)
    check('连点节点期间格式刷不退出', stillActiveAfterA && stillActiveAfterB,
      `afterA=${stillActiveAfterA} afterB=${stillActiveAfterB}`)

    // ── 点空白 pane 退出 ────────────────────────────────────
    const paneMode = await clickEmptyPane(page)
    await sleep(500)
    const afterPane = await painterState(page)
    check('点空白 pane → 退出格式刷',
      paneMode !== null && afterPane.canvasActive === false,
      `mode=${paneMode} ${JSON.stringify(afterPane)}`)

    // ── 点连线退出 ──────────────────────────────────────────
    // 格式刷入口在左栏：折叠态先重新展开，再激活（又会折叠）。
    await openCanvasSettings(page)
    await page.click('[data-tm-node-template-painter]')
    await sleep(400)
    const reactivatedForEdge = (await painterState(page)).canvasActive === true
    const edgeBefore = JSON.stringify(readGraph().edges?.find((e) => e.id === EDGE_ID) ?? {})
    const edgePt = await edgeMidPoint(page, EDGE_ID)
    let edgeClicked = false
    if (edgePt?.hitInside) { await page.mouse.click(edgePt.x, edgePt.y); edgeClicked = true }
    await sleep(800)
    const afterEdge = await painterState(page)
    const edgeAfter = JSON.stringify(readGraph().edges?.find((e) => e.id === EDGE_ID) ?? {})
    check('点连线 → 退出格式刷（不选中连线、不应用连线格式刷）',
      reactivatedForEdge && edgeClicked && afterEdge.canvasActive === false
      && edgeBefore === edgeAfter,
      `reactivated=${reactivatedForEdge} clicked=${edgeClicked} edge=${JSON.stringify(edgePt)} ${JSON.stringify(afterEdge)}`)

    // ── 折叠态重新展开后，焦点在左栏时按 Esc 退出 ───────────
    await openCanvasSettings(page)
    await page.click('[data-tm-node-template-painter]')
    await sleep(400)
    // 再展开一次（不点按钮）：格式刷必须跨「折叠 → 展开」存活，按钮回到激活态。
    await openCanvasSettings(page)
    const restored = await painterState(page)
    check('折叠后重新展开 → 格式刷状态与按钮激活态都还在',
      restored.dockOpen === true && restored.pressed === 'true' && restored.canvasActive === true,
      JSON.stringify(restored))
    // 焦点必须落在左栏的非输入控件上：useShortcut 默认对 input / textarea / select
    // 直接 return（enableInInput=false），focus 到输入框会让 Esc 永远收不到。
    const focusInLeftDock = await page.evaluate(() => {
      document.querySelector('[data-tm-node-template-item]')?.focus()
      const active = document.activeElement
      return !!active && !!active.closest('[data-tm-left-dock-panel="canvasSettings"]')
    })
    const beforeEsc = (await painterState(page)).pressed === 'true'
    await page.keyboard.press('Escape')
    await sleep(500)
    const afterEsc = await painterState(page)
    check('焦点在左栏时按 Esc → 退出格式刷',
      focusInLeftDock && beforeEsc && afterEsc.pressed === 'false' && afterEsc.canvasActive === false,
      `focusInLeftDock=${focusInLeftDock} before=${beforeEsc} ${JSON.stringify(afterEsc)}`)

    // 折叠态（左栏 DOM 全无、焦点落在画布）按 Esc 也要能退出：这是用户取消格式刷的主路径。
    await page.click('[data-tm-node-template-painter]')
    await sleep(350)
    const foldedBeforeEsc = await painterState(page)
    await page.keyboard.press('Escape')
    await sleep(400)
    const foldedAfterEsc = await painterState(page)
    check('折叠态按 Esc 也能退出格式刷（焦点不在左栏）',
      foldedBeforeEsc.dockOpen === false && foldedBeforeEsc.canvasActive === true
      && foldedAfterEsc.canvasActive === false,
      `${JSON.stringify(foldedBeforeEsc)} → ${JSON.stringify(foldedAfterEsc)}`)

    // ── 按钮 toggle 退出（退出动作本身不折叠左栏） ──────────
    await openCanvasSettings(page)
    await page.click('[data-tm-node-template-painter]')
    await sleep(350)
    const reEntered = (await painterState(page)).canvasActive === true
    await openCanvasSettings(page)
    await page.click('[data-tm-node-template-painter]')
    await sleep(350)
    const afterToggle = await painterState(page)
    check('再点一次按钮 → toggle 退出（左栏保持展开）',
      reEntered && afterToggle.pressed === 'false' && afterToggle.canvasActive === false
      && afterToggle.dockOpen === true,
      `reEntered=${reEntered} ${JSON.stringify(afterToggle)}`)

    // ── resize 手柄守卫：既不套模板也不退出 ─────────────────
    // 先把乙节点切到另一个模板，再激活格式刷（当前模板与它不同），点 resize 手柄必须无变化。
    const selectedB = await clickNode(page, NODE_B)
    await sleep(700)
    const otherTemplateId = await page.evaluate((current) => {
      const select = document.querySelector('[data-tm-selected-node-template]')
      if (!select) return null
      const option = [...select.options].find((o) => o.value && o.value !== current)
      if (!option) return null
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
      setter?.call(select, option.value)
      select.dispatchEvent(new Event('change', { bubbles: true }))
      return option.value
    }, activeTemplateId)
    const bSwitched = otherTemplateId ? await waitTemplateId(NODE_B, otherTemplateId, 9000) : false
    check('（前置）选中乙节点并切到另一个模板已落盘', selectedB && bSwitched,
      `selectedB=${selectedB} B=${templateIdOf(NODE_B)} 期望 ${otherTemplateId}`)

    await openCanvasSettings(page)
    await page.click('[data-tm-node-template-painter]')
    await sleep(400)
    const resizePt = await hitPointOf(page, '.react-flow__resize-control')
    let resizeClicked = false
    if (resizePt?.hitInside) { await page.mouse.click(resizePt.x, resizePt.y); resizeClicked = true }
    await sleep(800)
    const afterResize = await painterState(page)
    check('点 resize 手柄 → 既不套模板也不退出',
      resizeClicked && afterResize.canvasActive === true && templateIdOf(NODE_B) === otherTemplateId,
      `resizeClicked=${resizeClicked} pt=${JSON.stringify(resizePt)} B=${templateIdOf(NODE_B)} 期望保持 ${otherTemplateId} ${JSON.stringify(afterResize)}`)

    // 收尾：退出格式刷，再展开左栏读按钮状态
    await page.keyboard.press('Escape')
    await sleep(300)
    await openCanvasSettings(page)

    // ── 只读禁用 ────────────────────────────────────────────
    // 画布当前恒可编辑（CANVAS_EDITABLE_STATE），只读态不可达：这里只断言按钮未被禁用。
    const readonly = await painterState(page)
    check('画布可编辑时格式刷按钮可用（只读禁用分支当前不可达）', readonly.disabled === false,
      JSON.stringify(readonly))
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
    console.log('NODE_TEMPLATE_PAINTER_GUI_VERIFIED')
  }
}

main().catch((e) => {
  console.error('GUI_VERIFY_ERROR', e)
  process.exitCode = 1
})
