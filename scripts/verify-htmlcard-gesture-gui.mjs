/**
 * HTML 卡片「节点控制 / 内部交互分层」GUI 实测（本轮改造的运行时验证）。
 *
 * 用法（项目根目录执行）：
 *   node scripts/verify-htmlcard-gesture-gui.mjs
 *
 * 独立临时工作区 + 独立 Electron profile + 独立 CDP 端口（默认 9237，绝不用 9222）。
 *
 * 验证点（静态门禁 / build 都覆盖不到）：
 *   1. 卡片有内容时宿主渲染跨源 iframe，未选中也无蒙版，内容区命中归卡片。
 *   2. 在内容区按下并拖动 → 节点不动、不进入 dragging、松手后状态干净
 *      （原 bug：指针落进跨源 iframe，宿主收不到 pointerup → 永久卡 dragging）。
 *   3. 在外框控制层按下拖动，途中把指针停在 iframe 上再松手 → 宿主仍收到
 *      pointerup（手势护盾生效），节点位移落盘且不残留 dragging。
 *   4. hover 即出现外框控制层与四角手柄，不需要先选中；选中后常显。
 *   5. 选中可取消（点画布空白）。
 *   6. 点进卡片后焦点闸门打开（data-tm-htmlcard-interactive=true）。
 *   7. 拖四角 resize 落盘。
 */
import puppeteer from 'puppeteer'
import fs from './lib/db-gui-fs.mjs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { importLegacyWorkspace } from './legacy/migrate-legacy.js'
import { closeAllDatabases, openDatabase } from '../electron/db/connection.js'

const PORT = Number(process.env.TOPOMIND_HTMLCARD_CDP_PORT || 9237)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-htmlcard-gesture-gui-e2e')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = 'HTML卡片测试库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const GRAPH_FILE = path.join(KB_DIR, '_graph.json')

const CARD_NODE = '[data-tm-container-card]'
const FRAME = '[data-tm-htmlcard-frame]'
const MASK = '[data-tm-htmlcard-mask]'
const CONTROL_FRAME = '[data-tm-node-control-frame]'

const CARD_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;font-family:system-ui,sans-serif;background:#ffffff;color:#111}
.wrap{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px}
button{pointer-events:auto;padding:8px 16px;border-radius:8px;border:1px solid #888;background:#eef;cursor:pointer}
</style></head><body><div class="wrap">
<strong id="t">HTML_CARD_MARKER_9527</strong>
<button id="b" type="button">卡片内按钮</button>
</div></body></html>`

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readGraph = () => (fs.existsSync(GRAPH_FILE) ? JSON.parse(fs.readFileSync(GRAPH_FILE, 'utf8')) : null)

function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}

function setupWorkDir() {
  if (!ROOT.includes('tm-htmlcard-gesture-gui-e2e')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(WORKDIR)) fs.rmSync(WORKDIR, { recursive: true, force: true })
  for (const d of ['kbs', 'logs']) fs.mkdirSync(path.join(WORKDIR, d), { recursive: true })
  fs.writeFileSync(path.join(WORKDIR, '_config.json'), JSON.stringify({ version: 1 }), 'utf8')
  fs.mkdirSync(KB_DIR, { recursive: true })
  fs.writeFileSync(GRAPH_FILE, JSON.stringify({
    children: {
      'plain-a': { name: '普通节点 A', kind: 'knowledge', x: 80, y: 80 },
      'plain-b': { name: '普通节点 B', kind: 'knowledge', x: 80, y: 320 },
    },
    edges: [], zoom: 1, pan: { x: 0, y: 0 },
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
  if (await cdpReachable()) return null
  const electronRoot = path.join(process.cwd(), 'node_modules', 'electron')
  const exe = path.join(electronRoot, 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
  if (!fs.existsSync(exe)) throw new Error('找不到 electron 可执行文件: ' + exe)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const spawned = spawn(exe, ['.', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows'], {
    cwd: process.cwd(), env, stdio: 'ignore', detached: false,
  })
  for (let i = 0; i < 60; i += 1) {
    if (await cdpReachable()) return spawned
    await sleep(500)
  }
  spawned.kill()
  throw new Error('Electron 调试端口未就绪: ' + CDP_URL)
}

async function waitFor(page, fn, timeout = 10000, ...args) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await page.evaluate(fn, ...args)) return true
    await sleep(200)
  }
  return false
}

async function findRendererPage(browser, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let pages = []
    try { pages = await browser.pages() } catch { /* 启动期偶发 */ }
    for (const candidate of pages) {
      try { if (candidate.url().includes('index.html')) return candidate } catch { /* 忽略 */ }
    }
    await sleep(300)
  }
  throw new Error('找不到 renderer 页面')
}

async function openKnowledgeBase(page) {
  return page.evaluate((name) => {
    const els = [...document.querySelectorAll('*')].filter((e) =>
      e.children.length === 0 && (e.textContent || '').includes(name))
    if (!els.length) return false
    els[0].parentElement?.click()
    return true
  }, KB_NAME)
}

async function enterWorkspace(page) {
  await page.setViewport({ width: 1400, height: 900 })
  await page.evaluate((dir) => {
    localStorage.setItem('topomind_last_workspace', dir)
    localStorage.setItem('topomind_recent_workspaces', JSON.stringify([{ path: dir, lastOpened: Date.now() }]))
  }, WORKDIR)
  await page.reload({ waitUntil: 'networkidle2' })
  await sleep(2200)
  for (let i = 0; i < 3; i += 1) {
    if (await waitFor(page, () => !!document.querySelector('.react-flow__node'), 4000)) break
    await openKnowledgeBase(page)
    await sleep(1000)
  }
  return waitFor(page, () => !!document.querySelector('.react-flow__node[data-id="plain-a"]'), 12000)
}

async function setRightPanelCollapsed(page) {
  const alreadyHidden = await page.evaluate(() => {
    const right = document.querySelector('.right-panel-container')
    return !right || getComputedStyle(right).display === 'none'
  })
  if (!alreadyHidden) {
    await page.keyboard.down('Control')
    await page.keyboard.press('Tab')
    await page.keyboard.up('Control')
  }
  return waitFor(page, () => {
    const right = document.querySelector('.right-panel-container')
    return !!right && getComputedStyle(right).display === 'none'
  }, 6000)
}

/** 自由画布下线后左键拖空白只写 scroll：节点只能靠收起左栏挪出浮层。 */
async function collapseLeftDock(page) {
  const clicked = await page.evaluate(() => {
    const btn = document.querySelector('[data-tm-left-dock-collapse]')
    if (!btn) return false
    btn.click()
    return true
  })
  await sleep(400)
  return clicked
}

async function clickCanvasMenuItem(page, text, x = 760, y = 520) {
  await page.evaluate(({ x, y }) => {
    document.querySelector('.react-flow__pane')?.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, button: 2, buttons: 2, clientX: x, clientY: y,
    }))
  }, { x, y })
  await sleep(400)
  return page.evaluate((label) => {
    const leaf = [...document.querySelectorAll('*')].find((e) =>
      e.children.length === 0 && (e.textContent || '').trim() === label)
    const target = leaf?.closest('button,[role="menuitem"]') || leaf?.parentElement || leaf
    if (!target) return false
    target.click()
    return true
  }, text)
}

function readContainerMeta() {
  const graph = readGraph()
  const entry = Object.entries(graph?.children || {}).find(([, v]) => v?.container?.type === 'htmlcard')
  return entry ? { cardId: entry[0], child: entry[1] } : null
}

/** 直接往 SQLite 文档真源写一份带 html 的载荷（卡片源码没有人工编辑入口）。 */
function writeHtmlCardContent(docId) {
  const handle = openDatabase(WORKDIR)
  try {
    const content = {
      schema: 'topomind.htmlcard-document',
      version: 1,
      title: 'HTML 卡片',
      html: CARD_HTML,
      summary: 'HTML_CARD_MARKER_9527 摘要',
      metadata: { generatedBy: 'ai' },
    }
    const info = handle.db.prepare(
      'UPDATE documents SET content_json = ?, version = version + 1, updated_at = ? WHERE id = ?',
    ).run(JSON.stringify(content), Date.now(), docId)
    return Number(info.changes ?? 0)
  } finally {
    handle.close()
  }
}

const nodeBox = (page) => page.evaluate((sel) => {
  const el = document.querySelector(sel)
  if (!el) return null
  const r = el.getBoundingClientRect()
  return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 }
}, CARD_NODE)

/**
 * 卡片**内容级**存活探针：宿主发一条契约 `ping`，卡片 runtime 必须回 `pong`。
 *
 * 【为什么必须有】只断言 `[data-tm-htmlcard-frame]` 存在 / `elementFromPoint` 命中是不够的：
 * 文档被宿主 CSP 拦掉（例如 `frame-src` 少了 `blob:`）时，iframe 元素照样挂载、照样能点、
 * 照样能拿焦点，但里面是白屏。CSP 违规只进 console、不进 `pageerror`，所以「零未捕获异常」
 * 也照样通过 —— 这个盲区曾经让「卡片不展示内容」在 22/22 全绿的情况下溜过去。
 */
const pingCard = (page, timeoutMs = 8000) => page.evaluate((timeout) => new Promise((resolve) => {
  const frame = document.querySelector('[data-tm-htmlcard-frame]')
  const win = frame?.contentWindow
  if (!win) { resolve({ ok: false, reason: 'no-frame' }); return }
  let retry = 0
  const onMessage = (event) => {
    if (event.source !== win) return
    const data = event.data
    if (!data || data.__tm !== 1) return
    if (data.payload?.type !== 'pong') return
    window.clearTimeout(timer)
    window.clearInterval(ticker)
    window.removeEventListener('message', onMessage)
    resolve({ ok: true, at: data.payload.at, tries: retry })
  }
  // 必须**重试**：iframe 元素挂上不等于文档已加载完，第一条 ping 很可能在 runtime
  // 注册 message 监听之前就发出去了（丢了就永远等不到 pong，会误报成「内容没加载」）。
  const send = () => {
    retry += 1
    // 标记与 runtime 的 HOST_MARK / CARD_MARK 保持一致（htmlCardContract.ts）。
    win.postMessage({ __tmHost: 1, type: 'ping', at: Date.now() }, '*')
  }
  const ticker = window.setInterval(send, 250)
  const timer = window.setTimeout(() => {
    window.clearInterval(ticker)
    window.removeEventListener('message', onMessage)
    resolve({ ok: false, reason: 'timeout', tries: retry })
  }, timeout)
  window.addEventListener('message', onMessage)
  send()
}), timeoutMs)

const probe = (page, x, y) => page.evaluate(({ x, y }) => {
  const el = document.elementFromPoint(x, y)
  return {
    tag: el?.tagName ?? null,
    cls: String(el?.className?.baseVal ?? el?.className ?? '').slice(0, 80),
    inFrame: !!el?.closest?.('[data-tm-htmlcard-frame]'),
    inNode: !!el?.closest?.('.react-flow__node'),
    inControlFrame: !!el?.closest?.('[data-tm-node-control-frame]'),
  }
}, { x, y })

const snapshot = (page) => page.evaluate((sel) => {
  const node = document.querySelector(sel)?.closest('.react-flow__node')
  const frame = document.querySelector('[data-tm-node-control-frame]')
  const preview = document.querySelector('[data-tm-htmlcard-preview]')
  return {
    nodeClass: node?.className?.baseVal ?? node?.className ?? null,
    dragging: !!document.querySelector('.react-flow__node.dragging'),
    selected: !!document.querySelector('.react-flow__node.selected'),
    mask: !!document.querySelector('[data-tm-htmlcard-mask]'),
    interactive: preview?.getAttribute('data-tm-htmlcard-interactive') ?? null,
    frameOpacity: frame ? getComputedStyle(frame).opacity : null,
    transform: node?.style?.transform ?? null,
  }
}, CARD_NODE)

const graphNode = () => {
  const meta = readContainerMeta()
  return meta ? { id: meta.cardId, x: meta.child.x, y: meta.child.y, width: meta.child.width, height: meta.child.height } : null
}

async function main() {
  setupWorkDir()
  check('隔离测试库构造完成', fs.existsSync(GRAPH_FILE) && Object.keys(readGraph().children).length === 2)

  const spawned = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  const pageErrors = []
  try {
    const page = await findRendererPage(browser)
    page.on('pageerror', (error) => pageErrors.push(String(error.message).slice(0, 200)))
    // CSP 违规不是异常：Chromium 只在 console 里报一条 "Refused to frame / violates …"，
    // 不监听就永远看不见（这正是「卡片白屏但门禁全绿」的成因）。
    const cspViolations = []
    page.on('console', (msg) => {
      const text = msg.text()
      if (/Content Security Policy/i.test(text)) cspViolations.push(text.slice(0, 200))
    })

    check('进入工作空间并渲染普通节点', await enterWorkspace(page))
    check('折叠右栏浮层，保证画布节点可被真实鼠标命中', await setRightPanelCollapsed(page))
    await collapseLeftDock(page)

    // ---- 1. 创建 HTML 卡片容器 ----
    const clicked = await clickCanvasMenuItem(page, '新建 HTML 卡片容器')
    const created = await waitFor(page, (sel) => !!document.querySelector(sel), 15000, CARD_NODE)
    check('右键「新建 HTML 卡片容器」创建出 containerCard 节点', clicked && created,
      JSON.stringify({ clicked, created }))
    if (!created) throw new Error('容器创建未成功，后续检查无法进行')

    const meta = readContainerMeta()
    check('_graph.json 写入 kind=container 与 type=htmlcard 指针',
      !!meta && meta.child.kind === 'container' && meta.child.container?.type === 'htmlcard'
      && typeof meta.child.container?.documentId === 'string',
      JSON.stringify(meta?.child ?? null))
    if (!meta?.child?.container?.documentId) throw new Error('缺少 documentId')

    // ---- 2. 写入带 html 的载荷并重载 ----
    const changes = writeHtmlCardContent(meta.child.container.documentId)
    check('向 SQLite 文档真源写入 html 载荷', changes === 1, JSON.stringify({ changes }))
    await enterWorkspace(page)
    await setRightPanelCollapsed(page)
    await collapseLeftDock(page)
    const hasFrame = await waitFor(page, (sel) => !!document.querySelector(sel), 15000, FRAME)
    check('重载后卡片渲染跨源 iframe', hasFrame)

    // 内容级断言：iframe 元素存在 ≠ 文档真的加载了。宿主 CSP 拦掉 blob: 时是白屏，
    // 而 CSP 违规只进 console、不进 pageerror（见 pingCard 上方注释）。
    const alive = hasFrame ? await pingCard(page) : { ok: false, reason: 'no-frame' }
    check('卡片文档真的加载并跑起 runtime（契约 ping → pong）', alive.ok === true, JSON.stringify(alive))

    const box = await nodeBox(page)
    if (!box) throw new Error('找不到容器节点')

    // ---- 3. 未选中：内容区命中归卡片 ----
    await page.mouse.move(box.cx, box.cy)
    await sleep(300)
    const before = await snapshot(page)
    const hit = await probe(page, box.cx, box.cy)
    check('未选中时内容区无蒙版、命中落在卡片 iframe 上',
      before.mask === false && hit.inFrame === true && before.selected === false,
      JSON.stringify({ before, hit }))

    // ---- 4. 内容区按下拖动：节点不动、不卡 dragging ----
    const g0 = graphNode()
    await page.mouse.move(box.cx, box.cy)
    await page.mouse.down()
    await page.mouse.move(box.cx + 140, box.cy + 90, { steps: 12 })
    await sleep(150)
    const during = await snapshot(page)
    await page.mouse.up()
    await sleep(400)
    const afterContent = await snapshot(page)
    const g1 = graphNode()
    check('在内容区按下拖动：宿主不启动节点拖拽（iframe 吞掉 pointerdown）',
      during.dragging === false && during.mask === false,
      JSON.stringify({ during }))
    check('内容区拖动后节点位置不变且不残留 dragging',
      afterContent.dragging === false && g1.x === g0.x && g1.y === g0.y,
      JSON.stringify({ before: g0, after: g1, dragging: afterContent.dragging }))

    // ---- 5. hover 即出现控制层（无需选中） ----
    // 真实鼠标进入节点必然先经过外框环带；puppeteer 直接跳到中心会跳过这一步，
    // 而指针一旦落在跨源 iframe 上，宿主就不再收到 pointermove。
    await page.mouse.move(box.x - 3, box.cy)
    await sleep(350)
    const hovered = await snapshot(page)
    check('指针进入外框环带即出现控制层（未选中）',
      hovered.frameOpacity === '1' && hovered.selected === false,
      JSON.stringify({ frameOpacity: hovered.frameOpacity, selected: hovered.selected }))
    await page.mouse.move(box.cx, box.cy)
    await sleep(300)
    const hoveredInside = await snapshot(page)
    check('指针进入卡片内容区后控制层保持可见（宿主几何 hover 不被 iframe 吞掉）',
      hoveredInside.frameOpacity === '1' && hoveredInside.mask === false,
      JSON.stringify({ frameOpacity: hoveredInside.frameOpacity, mask: hoveredInside.mask }))

    // ---- 6. 外框按下拖动，途中停在 iframe 上再松手（护盾关键路径） ----
    const topBar = await page.evaluate(() => {
      const el = document.querySelector('[data-tm-node-frame="top"]')
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, h: r.height }
    })
    check('外框控制层四边条带已挂载', !!topBar, JSON.stringify(topBar))
    if (!topBar) throw new Error('缺少外框条带')

    const g2 = graphNode()
    await page.mouse.move(topBar.x, topBar.y)
    await sleep(200)
    const barHit = await probe(page, topBar.x, topBar.y)
    await page.mouse.down()
    await sleep(120)
    const shield = await snapshot(page)
    await page.mouse.move(topBar.x + 60, topBar.y + 40, { steps: 6 })
    await sleep(120)
    const draggingNow = await snapshot(page)
    // 把指针停在卡片内容区（iframe 正上方）再松手：无护盾时宿主会丢 pointerup。
    await page.mouse.move(box.cx + 40, box.cy + 30, { steps: 6 })
    await sleep(150)
    const overFrame = await probe(page, box.cx + 40, box.cy + 30)
    await page.mouse.up()
    await sleep(500)
    const afterDrag = await snapshot(page)
    const g3 = graphNode()
    check('外框按下后手势护盾盖上蒙版（内容区让出命中）',
      shield.mask === true && draggingNow.dragging === true,
      JSON.stringify({ shield, draggingNow, barHit }))
    check('拖动途中指针在 iframe 上方时命中已被护盾接管',
      overFrame.inFrame === false, JSON.stringify({ overFrame }))
    check('外框拖动位移落盘且不残留 dragging（宿主收到 pointerup）',
      afterDrag.dragging === false && (g3.x !== g2.x || g3.y !== g2.y),
      JSON.stringify({ before: g2, after: g3, dragging: afterDrag.dragging }))

    // ---- 7. 选中 / 取消选中 ----
    const box2 = await nodeBox(page)
    await page.mouse.click(box2.x - 3, box2.y + box2.h / 2)
    await sleep(300)
    const selected = await snapshot(page)
    check('点外框可选中节点', selected.selected === true, JSON.stringify({ selected }))
    await page.mouse.click(1200, 820)
    await sleep(400)
    const deselected = await snapshot(page)
    check('点画布空白可取消选中（不再卡在选中/拖动态）',
      deselected.selected === false && deselected.dragging === false,
      JSON.stringify({ deselected }))

    // ---- 8. 点进卡片 → 焦点闸门打开 ----
    const box3 = await nodeBox(page)
    await page.mouse.move(box3.x - 3, box3.cy)
    await sleep(200)
    await page.mouse.move(box3.cx, box3.cy)
    await sleep(200)
    await page.mouse.click(box3.cx, box3.cy)
    await sleep(600)
    const focusDiag = await page.evaluate(() => {
      const active = document.activeElement
      return {
        activeTag: active?.tagName ?? null,
        activeIsFrame: active?.matches?.('[data-tm-htmlcard-frame]') ?? false,
        hasFocusWithin: document.hasFocus(),
      }
    })
    const focused = await snapshot(page)
    check('点进卡片内容区后焦点闸门打开（interactive=true）',
      focused.interactive === 'true' && focused.mask === false,
      JSON.stringify({ interactive: focused.interactive, mask: focused.mask, focusDiag }))

    // ---- 9. 四角 resize 落盘 ----
    // 先用外框把节点拖回视口中部：否则右下角手柄贴着视口底边，拖拽会落到视口外。
    const topBar2 = await page.evaluate(() => {
      const el = document.querySelector('[data-tm-node-frame="top"]')
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })
    if (topBar2) {
      await page.mouse.move(topBar2.x, topBar2.y)
      await sleep(200)
      await page.mouse.down()
      await page.mouse.move(topBar2.x - 120, topBar2.y - 330, { steps: 10 })
      await page.mouse.up()
      await sleep(500)
    }
    const box4 = await nodeBox(page)
    await page.mouse.move(box4.cx, box4.cy)
    await sleep(250)
    const handle = await page.evaluate(() => {
      const list = [...document.querySelectorAll('.react-flow__resize-control')]
        .map((el) => {
          const r = el.getBoundingClientRect()
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, right: r.right, bottom: r.bottom }
        })
        .filter((item) => item.w > 0 && item.h > 0 && item.w <= 24 && item.h <= 24)
        .sort((a, b) => (b.right + b.bottom) - (a.right + a.bottom))
      return list[0] ?? null
    })
    check('hover 态四角 resize 手柄可命中', !!handle, JSON.stringify(handle))
    if (handle) {
      const g4 = graphNode()
      const handleHit = await probe(page, handle.x, handle.y)
      await page.mouse.move(handle.x, handle.y)
      await sleep(150)
      await page.mouse.down()
      await page.mouse.move(handle.x + 80, handle.y + 60, { steps: 10 })
      await page.mouse.up()
      await sleep(600)
      const g5 = graphNode()
      check('拖四角手柄可调整尺寸并落盘（未选中即可用）',
        g5.width > g4.width + 40 && g5.height > g4.height + 20,
        JSON.stringify({ before: g4, after: g5, handleHit }))
    }

    check('全流程零未捕获渲染异常', pageErrors.length === 0, JSON.stringify({ pageErrors }))
    check('全流程零 CSP 违规', cspViolations.length === 0, JSON.stringify({ cspViolations }))
  } finally {
    await browser.disconnect().catch(() => {})
    if (spawned) spawned.kill()
  }

  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
  if (failed.length) {
    console.log('HTMLCARD_GESTURE_GUI_FAILED')
    process.exitCode = 1
    return
  }
  console.log('HTMLCARD_GESTURE_GUI_VERIFIED')
}

main().catch((error) => {
  console.error('HTMLCARD_GESTURE_GUI_ERROR', error)
  process.exitCode = 1
})
