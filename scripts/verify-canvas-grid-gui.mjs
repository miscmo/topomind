/**
 * 「画布格子定位」最小验证版真机冒烟。
 *
 * 用法（项目根目录执行）：node scripts/verify-canvas-grid-gui.mjs
 *
 * 独立 CDP 端口 9245 + 独立临时工作区 + 独立 Electron profile，绝不复用 9222。
 * 夹具刻意写一个非格点的存量节点 (13,17)：用来证明「旧档打开时惰性对齐」、
 * 「手动拖动后吸附到 30×24 格点」，以及「改格子尺寸后全部节点按格数不变重新适配」。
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
const CONFIG_FILE = path.join(WORKDIR, '_config.json')
const NODE_ID = 'grid-node'
const CELL_W = 30
const CELL_H = 24
const LEGACY_POS = { x: 13, y: 17 }

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readGraph = () => JSON.parse(fs.readFileSync(GRAPH_FILE, 'utf8'))
const readConfig = () => JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
// _graph.json 的 children 是扁平结构：位置写的是 x / y，不是 position:{x,y}。
const readDiskPos = () => {
  const c = readGraph().children?.[NODE_ID]
  return c ? { x: Number(c.x ?? 0), y: Number(c.y ?? 0) } : null
}

function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}

/**
 * 居中描边契约（2026-12-07 起由 outline 改为 box-shadow 合成）：
 * 必须正好两层 —— 一层外扩、一层 inset，四元组全是 0 偏移 0 模糊，
 * 两层 spread 相等且 > 0（合起来就是以盒边界为对称中心的 W 宽描边）。
 * inset 关键字在 inline 序列化里排在四元组之前、在 computed 里排在之后，两边都要认；
 * 颜色在 computed 里会解析成 rgb()（含逗号），所以不能按逗号切层，只能扫四元组。
 */
function parseCenteredStroke(value) {
  const re = /(inset\s+)?(-?[\d.]+)(?:px)?\s+(-?[\d.]+)(?:px)?\s+(-?[\d.]+)(?:px)?\s+(-?[\d.]+)(?:px)?(\s+inset)?/g
  const layers = []
  for (const m of String(value ?? '').matchAll(re)) {
    layers.push({
      x: Number(m[2]), y: Number(m[3]), blur: Number(m[4]), spread: Number(m[5]), inset: !!(m[1] || m[6]),
    })
  }
  return layers
}

function isCenteredStroke(value, expectedSpread) {
  const layers = parseCenteredStroke(value)
  if (layers.length !== 2) return false
  const [outer, inner] = layers
  const flat = (l) => l.x === 0 && l.y === 0 && l.blur === 0
  if (!flat(outer) || !flat(inner)) return false
  if (outer.inset || !inner.inset) return false
  if (!(outer.spread > 0) || Math.abs(outer.spread - inner.spread) > 0.001) return false
  if (expectedSpread !== undefined && Math.abs(outer.spread - expectedSpread) > 0.001) return false
  return true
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
async function resizeNodeBy(page, id, dx, dy, onDragging) {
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
  // 仍按住鼠标：此刻尺寸 tooltip 必须显示格数；松手后由下面的断言验证它自动消失。
  const dragging = onDragging ? await onDragging() : null
  await page.mouse.up()
  await sleep(900)
  return { ...handle, dragging }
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
      strokeWidth: Number(line?.getAttribute('stroke-width') ?? Number.NaN),
      stroke: line ? getComputedStyle(line).stroke : '',
      zoom: m ? Number(m[1]) : 1,
      rectCount: svg.querySelectorAll('rect').length,
    }
  })
}

/** 左下角瞬时缩放比例：可见性走语义属性，opacity 用于确认真的淡出了。 */
async function readZoomIndicator(page) {
  return page.evaluate(() => {
    const el = document.querySelector('[data-tm-canvas-zoom-indicator]')
    if (!el) return null
    return {
      visible: el.getAttribute('data-tm-canvas-zoom-indicator-visible') === 'true',
      text: (el.textContent || '').trim(),
      opacity: Number(getComputedStyle(el).opacity),
    }
  })
}

/** 左下角比例的几何：只应跟随导航栏宽度，不跟随左侧面板。 */
async function readZoomIndicatorGeometry(page) {
  return page.evaluate(() => {
    const el = document.querySelector('[data-tm-canvas-zoom-indicator]')
    const rail = document.querySelector('[data-tm-nav-rail-root]')
    const panel = document.querySelector('[data-tm-node-tree-panel]')
    const rect = el?.getBoundingClientRect()
    return {
      left: rect ? Math.round(rect.left) : null,
      railVisible: rail?.getAttribute('data-tm-nav-rail-visible') === 'true',
      railWidth: rail ? Math.round(rail.getBoundingClientRect().width) : 0,
      panelLeft: panel ? Math.round(panel.getBoundingClientRect().left) : null,
      panelWidth: panel ? Math.round(panel.getBoundingClientRect().width) : 0,
    }
  })
}

/** 打开左栏画布设置页，等「当前画布节点」分区真正挂载。 */
async function openCanvasNodeStyleSettings(page) {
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
  return waitFor(page, () => !!document.querySelector('[data-tm-canvas-node-style]'), 8000)
}

/** React 受控输入必须用原生 setter + input 事件，直接赋值不会触发 onChange。 */
async function setReactInput(page, selector, value) {
  await page.evaluate((sel, next) => {
    const el = document.querySelector(sel)
    if (!el) return
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
    setter?.call(el, next)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }, selector, value)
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
    check('格线更细更淡（描边 0.6px、颜色走淡化后的 token）',
      !!bg && bg.strokeWidth === 0.6 && bg.stroke !== '',
      JSON.stringify({ strokeWidth: bg?.strokeWidth, stroke: bg?.stroke }))

    // ---- 节点边框 × 格线：重合契约的真机证据（2026-12-06 立，2026-12-07 两次改实现）----
    // 契约：格线中心落在格点上；节点边框的描边中心线也落在同一条格线上。
    // 前者看 patternTransform 与 tile 中心偏移是否抵消为 0（xyflow 默认
    // offset=0 会留下 -1px 残留）；后者看描边层是不是「外扩 W/2 + inset W/2」两层
    // box-shadow 合成、且没有 outline、没有内侧 CSS border。
    // 【为什么不是 outline】1px outline + outlineOffset:-0.5px 在 CSS 几何上同样居中，
    // 但 Chromium 光栅化会对它做像素对齐：自由边整条向左取整、接缝边两条线反向
    // 取整后合并中心反而正确，于是同一格线上的竖边在「右边有邻居 / 没邻居」的
    // 节点之间跳变，整列看起来歪歪扭扭。
    // 【为什么描边不能挂在视觉壳上】box-shadow 的 inset 那一半画在「背景之上、内容
    // 之下」，标题栏（默认 #f8fafc 不透明、无正文时铺满整张卡）/ 正文预览会整块盖掉
    // 它，只剩外扩 0.5px；接缝处这半边又被邻居底色盖掉 —— 真机实测自由边落在边界
    // 右侧 1px、接缝边落在左侧 1px。所以描边必须是视觉壳的最后一个子节点。
    const seam = await page.evaluate(() => {
      const layer = document.querySelector('[data-tm-glyph-layer="true"]')
      const stroke = layer?.querySelector('[data-tm-node-stroke="true"]') ?? null
      const cs = stroke ? getComputedStyle(stroke) : null
      const layerCs = layer ? getComputedStyle(layer) : null
      const pattern = document.querySelector('.react-flow__background pattern')
      const line = pattern?.querySelector('path')
      const pt = pattern?.getAttribute('patternTransform') ?? ''
      const tr = /translate\(\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\)/.exec(pt)
      const d = String(line?.getAttribute('d') ?? '')
      const dm = /^M([\d.]+)\s+0\s+V[\d.]+\s+M0\s+([\d.]+)\s+H/.exec(d)
      return {
        tx: tr ? Number(tr[1]) : null,
        ty: tr ? Number(tr[2]) : null,
        localX: dm ? Number(dm[1]) : null,
        localY: dm ? Number(dm[2]) : null,
        // inline 是描边契约的真源；computed 只用来确认描边真的生效。
        inlineBoxShadow: stroke?.style.boxShadow ?? null,
        computedBoxShadow: cs?.boxShadow ?? null,
        strokeBorderRadius: cs?.borderRadius ?? null,
        strokeOutlineStyle: cs?.outlineStyle ?? null,
        strokeBorderTopWidth: cs?.borderTopWidth ?? null,
        strokePointerEvents: cs?.pointerEvents ?? null,
        isLastChild: !!layer && !!stroke && layer.lastElementChild === stroke,
        glyphBoxShadow: layerCs?.boxShadow ?? null,
        glyphBorderRadius: layerCs?.borderRadius ?? null,
        glyphOutlineStyle: layerCs?.outlineStyle ?? null,
        dpr: window.devicePixelRatio,
        rootZoom: getComputedStyle(document.documentElement).zoom,
      }
    })
    check('格线中心钉在格点上（patternTransform 与 tile 中心偏移完全抵消）',
      seam.tx !== null && seam.localX !== null && Math.abs(seam.tx + seam.localX) < 0.02
      && seam.ty !== null && seam.localY !== null && Math.abs(seam.ty + seam.localY) < 0.02,
      JSON.stringify({ tx: seam.tx, localX: seam.localX, ty: seam.ty, localY: seam.localY }))
    check('节点边框描边中心线落在盒边界（=格线）上：内外各 W/2 的 box-shadow 合成，无 outline / 无内侧 border',
      isCenteredStroke(seam.inlineBoxShadow)
      && String(seam.inlineBoxShadow).includes('var(--tm-card-border)')
      && parseCenteredStroke(seam.computedBoxShadow).length === 2
      && seam.strokeOutlineStyle === 'none' && seam.strokeBorderTopWidth === '0px'
      && seam.strokeBorderRadius === '0px',
      JSON.stringify({ inlineBoxShadow: seam.inlineBoxShadow, computedBoxShadow: seam.computedBoxShadow,
        strokeOutlineStyle: seam.strokeOutlineStyle, strokeBorderTopWidth: seam.strokeBorderTopWidth,
        strokeBorderRadius: seam.strokeBorderRadius, dpr: seam.dpr, rootZoom: seam.rootZoom }))
    check('描边层盖在内容之上（视觉壳最后一个子节点、不拦指针），视觉壳自身不带任何描边',
      seam.isLastChild && seam.strokePointerEvents === 'none'
      && seam.glyphBoxShadow === 'none' && seam.glyphOutlineStyle === 'none'
      && seam.glyphBorderRadius === '0px',
      JSON.stringify({ isLastChild: seam.isLastChild, strokePointerEvents: seam.strokePointerEvents,
        glyphBoxShadow: seam.glyphBoxShadow, glyphOutlineStyle: seam.glyphOutlineStyle,
        glyphBorderRadius: seam.glyphBorderRadius }))

    const loaded = await readNodePos(page, NODE_ID)
    // 旧档惰性对齐：格数 = round(像素 / 房间格子)，13,17 → 0,24，且要落盘一次。
    const legacyAligned = {
      x: Math.round(LEGACY_POS.x / CELL_W) * CELL_W,
      y: Math.round(LEGACY_POS.y / CELL_H) * CELL_H,
    }
    check('旧档打开时惰性对齐到最近格点（13,17 → 0,24），不再保持非格点',
      !!loaded && loaded.x === legacyAligned.x && loaded.y === legacyAligned.y,
      JSON.stringify({ loaded, expected: legacyAligned, disk: readDiskPos() }))
    const alignedOnDisk = await waitForGraph(() => {
      const p = readDiskPos()
      return !!p && p.x === legacyAligned.x && p.y === legacyAligned.y
    }, 15000)
    check('惰性对齐结果走正规保存链路落盘，下次打开不会重复错位',
      alignedOnDisk, JSON.stringify({ disk: readDiskPos(), expected: legacyAligned }))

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
      return !!p && !!after && Math.abs(p.x - after.x) < 0.5 && Math.abs(p.y - after.y) < 0.5
    }, 15000)
    const diskAfter = readDiskPos()
    check('松手后吸附坐标落盘，磁盘与画布位置一致且落在格点',
      saved && !!diskAfter
      && Number.isInteger(diskAfter.x / CELL_W) && Number.isInteger(diskAfter.y / CELL_H),
      JSON.stringify({ saved, after, diskAfter }))

    const handle = await resizeNodeBy(page, NODE_ID, 65, 53, () => page.evaluate(() => {
      const el = document.querySelector('[data-tm-resize-label]')
      return el ? {
        text: (el.textContent || '').trim(),
        columns: Number(el.getAttribute('data-tm-resize-columns')),
        rows: Number(el.getAttribute('data-tm-resize-rows')),
      } : null
    }))
    const sizeAfter = await readNodeSize(page, NODE_ID)
    check('手动 resize 后宽高是 30×24 的整数倍',
      !!handle?.x && !!sizeAfter
      && Number.isInteger(Math.round(sizeAfter.w) / CELL_W)
      && Number.isInteger(Math.round(sizeAfter.h) / CELL_H),
      JSON.stringify({ handle: { x: handle?.x, y: handle?.y }, sizeAfter }))
    check('调节过程中尺寸 tooltip 按格数显示（列 × 行，不出现 px）',
      !!handle?.dragging && handle.dragging.columns >= 1 && handle.dragging.rows >= 1
      && /^\d+ × \d+ 格$/.test(handle.dragging.text) && !/px/.test(handle.dragging.text),
      JSON.stringify(handle?.dragging ?? null))
    check('松手后尺寸 tooltip 自动消失，不会卡在画布上',
      await waitFor(page, () => !document.querySelector('[data-tm-resize-label]'), 4000),
      JSON.stringify({ dragging: handle?.dragging }))

    // ---- 画布设置：批量覆盖当前画布所有节点的外观 ----
    const settingsOpened = await openCanvasNodeStyleSettings(page)
    check('左栏画布设置能打开「当前画布节点」分区', settingsOpened)
    if (settingsOpened) {
      await setReactInput(page, '[data-tm-canvas-node-style-radius]', '16')
      await page.evaluate(() => document.querySelector('[data-tm-canvas-node-style-apply]')?.click())
      const styled = await waitForGraph(() => {
        const s = readGraph().children?.[NODE_ID]?.style
        return s?.borderRadius === 16 && Number.isFinite(s?.borderWidth) && typeof s?.borderColor === 'string'
      }, 15000)
      check('批量应用把圆角 / 边框 / 颜色写进当前画布节点并落盘',
        styled, JSON.stringify(readGraph().children?.[NODE_ID]?.style ?? null))
      const applied = await page.evaluate(() => Number(
        document.querySelector('[data-tm-canvas-node-style-status]')
          ?.getAttribute('data-tm-canvas-node-style-applied') ?? 0))
      check('批量应用状态反馈显示已处理 1 个节点', applied === 1, String(applied))
    }

    // ---- 连线手柄开关：默认开启，关闭后节点无「+」手柄且画布禁连 ----
    const connectPanelReady = await openCanvasNodeStyleSettings(page)
    const connectPanel = connectPanelReady && await waitFor(page, () =>
      !!document.querySelector('[data-tm-canvas-connect-handles]'), 8000)
    const nodeCenter = await page.evaluate(() => {
      const n = document.querySelector('.react-flow__node[data-id="grid-node"]')
      if (!n) return null
      const r = n.getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })
    const sourceHandleClass = () => page.evaluate(() =>
      String(document.querySelector('.react-flow__node[data-id="grid-node"] .react-flow__handle-right')?.className ?? ''))
    if (nodeCenter) {
      // 交互契约：连线手柄只随选中态出现（hover 零反馈），先单击选中再验证开关。
      await page.mouse.click(nodeCenter.x, nodeCenter.y)
      await sleep(250)
      await page.mouse.move(nodeCenter.x, nodeCenter.y)
    }
    await sleep(250)
    const handleClsOn = await sourceHandleClass()
    const switchOn = connectPanel && await page.evaluate(() =>
      document.querySelector('[data-tm-canvas-connect-handles]')?.getAttribute('data-tm-canvas-connect-handles-state') === 'on')
    check('画布设置提供连线手柄开关，默认开启且选中节点可见「+」手柄',
      !!switchOn && !!handleClsOn && !handleClsOn.includes('opacity-0'),
      JSON.stringify({ connectPanel, handleClsOn }))

    if (connectPanel) {
      await page.evaluate(() => document.querySelector('[data-tm-canvas-connect-handles-off]')?.click())
      const offState = await waitFor(page, () =>
        document.querySelector('[data-tm-canvas-connect-handles]')?.getAttribute('data-tm-canvas-connect-handles-state') === 'off', 8000)
      const offOnDisk = await waitForGraph(() => readConfig().nodeConnectHandlesEnabled === false, 15000)
      check('关闭后状态写入工作区 _config.json（缺省开启才不会回弹）',
        offState && offOnDisk, JSON.stringify({ offState, offOnDisk, config: readConfig().nodeConnectHandlesEnabled }))
      if (nodeCenter) await page.mouse.move(nodeCenter.x, nodeCenter.y)
      await sleep(250)
      const handleClsOff = await sourceHandleClass()
      check('关闭后选中节点也不再显示连线手柄',
        !!handleClsOff && handleClsOff.includes('opacity-0'), JSON.stringify({ handleClsOff }))
      // 反向契约：隐藏不等于关闭。xyflow 的 .connectionindicator 会把
      // pointer-events 覆盖回 all 并给 crosshair，必须确认隐形靶区真的没了。
      const offHandleHit = await page.evaluate(() => {
        const h = document.querySelector('.react-flow__node[data-id="grid-node"] .react-flow__handle-right')
        if (!h) return null
        const r = h.getBoundingClientRect()
        const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
        const cs = getComputedStyle(h)
        return {
          pointerEvents: cs.pointerEvents,
          cursor: cs.cursor,
          connectionindicator: h.classList.contains('connectionindicator'),
          hitIsHandle: !!(el && (h.contains(el) || el.closest('.react-flow__handle'))),
          hitCursor: el ? getComputedStyle(el).cursor : '',
        }
      })
      check('关闭后隐形手柄不命中鼠标、不残留十字光标',
        !!offHandleHit && !offHandleHit.connectionindicator
        && offHandleHit.pointerEvents === 'none' && offHandleHit.cursor !== 'crosshair'
        && !offHandleHit.hitIsHandle,
        JSON.stringify(offHandleHit))

      await page.evaluate(() => document.querySelector('[data-tm-canvas-connect-handles-on]')?.click())
      const onAgain = await waitForGraph(() => readConfig().nodeConnectHandlesEnabled === true, 15000)
      if (nodeCenter) await page.mouse.move(nodeCenter.x, nodeCenter.y)
      await sleep(250)
      const handleClsRestored = await sourceHandleClass()
      check('重新开启后连线手柄恢复可见',
        onAgain && !handleClsRestored.includes('opacity-0'), JSON.stringify({ onAgain, handleClsRestored }))
    }

    // ---- 房间级格子尺寸：改坐标尺后，全部节点按「占几格不变」重新适配 ----
    // 这是本次需求的主体验证：格子宽高 30×24 → 40×32，节点所在的列/行与
    // 占的列数/行数必须完全不变，只有像素坐标与尺寸按新格子换算并即时落盘。
    const gridBefore = {
      pos: await readNodePos(page, NODE_ID),
      size: await readNodeSize(page, NODE_ID),
    }
    const cellsBefore = gridBefore.pos && gridBefore.size ? {
      col: Math.round(gridBefore.pos.x / CELL_W),
      row: Math.round(gridBefore.pos.y / CELL_H),
      cols: Math.round(gridBefore.size.w / CELL_W),
      rows: Math.round(gridBefore.size.h / CELL_H),
    } : null
    check('改格子前节点确实占据整数格',
      !!cellsBefore && cellsBefore.cols >= 1 && cellsBefore.rows >= 1,
      JSON.stringify({ gridBefore, cellsBefore }))

    const gridPanelOpened = await openCanvasNodeStyleSettings(page)
    const gridPanelReady = gridPanelOpened && await waitFor(page,
      () => !!document.querySelector('[data-tm-canvas-grid-settings]'), 8000)
    check('左栏画布设置能打开「格子」分区', !!gridPanelReady)
    if (gridPanelReady) {
      const NEW_W = 40
      const NEW_H = 32
      await setReactInput(page, '[data-tm-canvas-grid-width]', String(NEW_W))
      await setReactInput(page, '[data-tm-canvas-grid-height]', String(NEW_H))
      await page.evaluate(() => document.querySelector('[data-tm-canvas-grid-apply]')?.click())

      const gridSaved = await waitForGraph(() => {
        const g = readGraph().grid
        return g?.width === NEW_W && g?.height === NEW_H
      }, 15000)
      check('格子尺寸写入当前房间 _graph.json 顶层 grid',
        gridSaved, JSON.stringify(readGraph().grid ?? null))

      const current = await page.evaluate(() =>
        document.querySelector('[data-tm-canvas-grid-settings]')
          ?.getAttribute('data-tm-canvas-grid-current') ?? '')
      check('设置面板显示新格子尺寸 40×32', current === '40x32', current)

      const bgAfter = await readBackground(page)
      check('画布格线间距跟着改成 40×32',
        !!bgAfter && Math.abs(bgAfter.width - NEW_W * bgAfter.zoom) < 0.6
        && Math.abs(bgAfter.height - NEW_H * bgAfter.zoom) < 0.6,
        JSON.stringify(bgAfter))

      const expected = cellsBefore ? {
        x: cellsBefore.col * NEW_W, y: cellsBefore.row * NEW_H,
        w: cellsBefore.cols * NEW_W, h: cellsBefore.rows * NEW_H,
      } : null
      const posAfterGrid = await readNodePos(page, NODE_ID)
      const sizeAfterGrid = await readNodeSize(page, NODE_ID)
      check('格数不变：节点位置与尺寸按新格子换算',
        !!expected && !!posAfterGrid && !!sizeAfterGrid
        && Math.abs(posAfterGrid.x - expected.x) < 0.6 && Math.abs(posAfterGrid.y - expected.y) < 0.6
        && Math.abs(sizeAfterGrid.w - expected.w) < 0.6 && Math.abs(sizeAfterGrid.h - expected.h) < 0.6,
        JSON.stringify({ expected, posAfterGrid, sizeAfterGrid }))

      // 节点只有一份尺寸：改格子后落盘的 width/height 必须就是按格数换算后的值。
      const diskNode = readGraph().children?.[NODE_ID]
      check('重算后的位置与唯一尺寸一起落盘',
        !!expected && !!diskNode
        && Number(diskNode.x) === expected.x && Number(diskNode.y) === expected.y
        && Number(diskNode.width) === expected.w
        && Number(diskNode.height) === expected.h,
        JSON.stringify({ diskNode, expected }))
      check('落盘不再带展开 / 折叠双尺寸字段',
        !!diskNode && !('expandedWidth' in diskNode) && !('expandedHeight' in diskNode)
        && !('collapsedWidth' in diskNode) && !('collapsedHeight' in diskNode)
        && !('expanded' in diskNode),
        JSON.stringify(diskNode))
    }

    // ---- 左下角瞬时缩放比例：静止隐藏 → 缩放显示 → 停止后自动隐藏 ----
    const idle = await readZoomIndicator(page)
    check('未缩放时左下角比例保持隐藏',
      !!idle && idle.visible === false && idle.opacity === 0, JSON.stringify(idle))
    await page.evaluate(() => {
      const host = document.querySelector('[data-tm-canvas-zoom-percent]')
      host?.__tmZoomTo?.(80)
    })
    await sleep(250)
    const during = await readZoomIndicator(page)
    check('缩放过程中左下角出现当前比例 80%',
      !!during && during.visible === true && during.text === '80%', JSON.stringify(during))
    await sleep(1300)
    const afterIdle = await readZoomIndicator(page)
    check('停止缩放后左下角比例自动隐藏',
      !!afterIdle && afterIdle.visible === false && afterIdle.opacity === 0, JSON.stringify(afterIdle))

    // ---- 2026-12-07：左下角比例贴导航栏开合，但不受左侧面板开合影响 ----
    const geomRailOn = await readZoomIndicatorGeometry(page)
    check('导航栏展开时左下角比例不被覆盖',
      !!geomRailOn && geomRailOn.railVisible && geomRailOn.left >= geomRailOn.railWidth,
      JSON.stringify(geomRailOn))
    await page.evaluate(() => document.querySelector('button[aria-label="收起全局导航栏"]')?.click())
    const railHidden = await waitFor(page, () =>
      document.querySelector('[data-tm-nav-rail-root]')?.getAttribute('data-tm-nav-rail-visible') === 'false', 4000)
    const geomRailOff = await readZoomIndicatorGeometry(page)
    check('收起导航栏时比例跟着左移一个导航栏宽度',
      railHidden && geomRailOn.left - geomRailOff.left === geomRailOn.railWidth,
      JSON.stringify({ geomRailOn, geomRailOff }))
    await page.evaluate(() => document.querySelector('button[aria-label="展开全局导航栏"]')?.click())
    const railBack = await waitFor(page, () =>
      document.querySelector('[data-tm-nav-rail-root]')?.getAttribute('data-tm-nav-rail-visible') === 'true', 4000)
    const geomRailBack = await readZoomIndicatorGeometry(page)
    check('重新展开导航栏时比例回到原位置',
      railBack && geomRailBack.left === geomRailOn.left, JSON.stringify(geomRailBack))

    // 前面的画布设置用例可能已把左栏打开，先确保从折叠态起测。
    if (await page.$('[data-tm-node-tree-panel]')) {
      await page.evaluate(() => document.querySelector('[data-tm-left-dock-collapse]')?.click())
      await waitFor(page, () => !document.querySelector('[data-tm-node-tree-panel]'), 4000)
    }
    const geomPanelOff = await readZoomIndicatorGeometry(page)
    await page.evaluate(() => document.querySelector('[data-tm-left-dock-tab="canvasSettings"]')?.click())
    const panelOpened = await waitFor(page, () => !!document.querySelector('[data-tm-node-tree-panel]'), 4000)
    const geomPanelOn = await readZoomIndicatorGeometry(page)
    check('展开左侧面板不改变比例位置',
      panelOpened && geomPanelOff.left === geomRailOn.left
      && geomPanelOn.left === geomRailOn.left && geomPanelOn.panelWidth > 0,
      JSON.stringify({ geomPanelOff, geomPanelOn }))
    await page.evaluate(() => document.querySelector('[data-tm-left-dock-collapse]')?.click())
    const panelClosed = await waitFor(page, () => !document.querySelector('[data-tm-node-tree-panel]'), 4000)
    const geomPanelBack = await readZoomIndicatorGeometry(page)
    check('收起左侧面板不改变比例位置',
      panelClosed && geomPanelBack.left === geomRailOn.left, JSON.stringify(geomPanelBack))

    // ---- 2026-12-06：相邻节点接缝（同列边界对齐 + hover 反馈不被遮挡） ----
    // 远景字形补偿已下线：视觉壳不再缩放，节点边框 1:1 落在格线上；
    // hover 的临时反馈抬出同层 DOM 顺序，四角控制点不再被右/下邻居吞掉。
    await page.reload({ waitUntil: 'networkidle2' })
    await sleep(1800) // 等自动保存落完，避免改盘被回写覆盖
    const seamNode = (name, x, y, width, height) => ({
      name, kind: 'knowledge', x, y, width, height,
    })
    fs.writeFileSync(GRAPH_FILE, JSON.stringify({
      children: {
        'seam-a': seamNode('A', 420, 120, 120, 72),
        'seam-b': seamNode('B', 540, 120, 90, 72),
        'seam-c': seamNode('C', 420, 192, 150, 48),
        'seam-d': seamNode('D', 540, 192, 90, 48),
      },
      edges: [], zoom: 1, pan: { x: 0, y: 0 }, grid: { width: 30, height: 24 },
    }, null, 2), 'utf8')
    // 复用进入工作空间的同一套夹具：reload 后 app 不会自动回到上次房间。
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
    check('接缝夹具：同列 / 相邻的 4 个整格节点已渲染', await waitFor(page,
      () => !!document.querySelector('.react-flow__node[data-id="seam-a"]'), 12000))

    const seamRead = () => page.evaluate(() => {
      const read = (id) => {
        const wrapper = document.querySelector(`.react-flow__node[data-id="${id}"]`)
        const layer = wrapper?.querySelector('[data-tm-glyph-layer]')
        const stroke = wrapper?.querySelector('[data-tm-node-stroke]')
        if (!wrapper || !layer || !stroke) return null
        const r = layer.getBoundingClientRect()
        const sr = stroke.getBoundingClientRect()
        return {
          left: +r.left.toFixed(2), width: +r.width.toFixed(2),
          transform: getComputedStyle(layer).transform,
          boxShadow: stroke.style.boxShadow,
          strokeRectMatchesLayer: Math.abs(sr.left - r.left) < 0.01 && Math.abs(sr.width - r.width) < 0.01,
          z: wrapper.style.zIndex || '',
        }
      }
      const scope = document.querySelector('[data-shortcut-scope="canvas"]')
      return {
        mode: document.querySelector('[data-tm-canvas-zoom-mode]')?.getAttribute('data-tm-canvas-zoom-mode') ?? '',
        glyphComp: scope ? Number(getComputedStyle(scope).getPropertyValue('--tm-glyph-comp') || '0') : 0,
        farButton: !!document.querySelector('[data-tm-zoom-mode="far"]'),
        a: read('seam-a'), b: read('seam-b'), c: read('seam-c'), d: read('seam-d'),
      }
    })

    const at100 = await seamRead()
    check('远景模式已移除：画布恒为普通缩放、两态开关不再暴露',
      at100.mode === 'normal' && !at100.farButton && at100.glyphComp === 1,
      JSON.stringify({ mode: at100.mode, farButton: at100.farButton, glyphComp: at100.glyphComp }))
    check('节点视觉壳无任何 transform（描边 1:1 落在格线上）',
      [at100.a, at100.b, at100.c, at100.d].every((n) => !!n && n.transform === 'none'
        && n.strokeRectMatchesLayer && isCenteredStroke(n.boxShadow, 0.5)),
      JSON.stringify({ a: at100.a, c: at100.c }))
    check('同一格列、宽度不同的两个节点左边界完全对齐',
      !!at100.a && !!at100.c && Math.abs(at100.a.left - at100.c.left) < 0.5
      && Math.abs(at100.a.width - 120) < 0.5 && Math.abs(at100.c.width - 150) < 0.5,
      JSON.stringify({ aLeft: at100.a?.left, cLeft: at100.c?.left, aW: at100.a?.width, cW: at100.c?.width }))
    check('左右相邻节点的接缝边界完全重合（不是并排 2px）',
      !!at100.a && !!at100.b && Math.abs(at100.a.left + at100.a.width - at100.b.left) < 0.5,
      JSON.stringify({ aRight: at100.a ? at100.a.left + at100.a.width : null, bLeft: at100.b?.left }))

    await page.evaluate(() => document.querySelector('[data-tm-canvas-zoom-percent]')?.__tmZoomTo?.(60))
    await sleep(600)
    const at60 = await seamRead()
    check('60% 镜头下同列左边界仍完全对齐、视觉壳仍不缩放',
      !!at60.a && !!at60.c && Math.abs(at60.a.left - at60.c.left) < 0.5
      && [at60.a, at60.b, at60.c, at60.d].every((n) => !!n && n.transform === 'none'),
      JSON.stringify({ aLeft: at60.a?.left, cLeft: at60.c?.left, transform: at60.a?.transform }))

    // 【交互契约】hover 零反馈：只有点击选中才出现高亮 / 四角控件 / 抬层。
    // 这段夹具刚 reload 过，节点都未选中，hover 前后应完全一致。
    await page.evaluate(() => document.querySelector('[data-tm-canvas-zoom-percent]')?.__tmZoomTo?.(100))
    await page.mouse.move(8, 8)
    await sleep(350)
    const center = await page.evaluate(() => {
      const el = document.querySelector('.react-flow__node[data-id="seam-a"] [data-tm-card-anchor]')
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })
    const readHoverState = () => page.evaluate(() => {
      const wrapper = document.querySelector('.react-flow__node[data-id="seam-a"]')
      const anchor = wrapper?.querySelector('[data-tm-card-anchor]')
      const sourceHandle = wrapper?.querySelector('.react-flow__handle-right')
      return {
        handles: wrapper?.querySelectorAll('.react-flow__resize-control.handle').length ?? 0,
        border: anchor?.style.getPropertyValue('--tm-card-border') ?? '',
        handleOpacity: sourceHandle ? getComputedStyle(sourceHandle).opacity : '',
        z: wrapper?.style.zIndex ?? '',
      }
    })
    const beforeHover = await readHoverState()
    if (center) await page.mouse.move(center.x, center.y)
    await sleep(450)
    const afterHover = await readHoverState()
    check('hover 时节点完全静止（控件 / 描边 / 手柄 / 层级全部不变）',
      JSON.stringify(beforeHover) === JSON.stringify(afterHover),
      JSON.stringify({ beforeHover, afterHover }))
    if (center) await page.mouse.click(center.x, center.y)
    await sleep(450)
    const selected = await page.evaluate(() => {
      const wrapper = document.querySelector('.react-flow__node[data-id="seam-a"]')
      const handles = [...(wrapper?.querySelectorAll('.react-flow__resize-control.handle') ?? [])]
      const owners = handles.map((h) => {
        const r = h.getBoundingClientRect()
        const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
        return el?.closest('.react-flow__node')?.getAttribute('data-id') ?? ''
      })
      const anchor = wrapper?.querySelector('[data-tm-card-anchor]')
      return {
        count: handles.length, owners,
        border: anchor?.style.getPropertyValue('--tm-card-border') ?? '',
        z: wrapper?.style.zIndex ?? '',
      }
    })
    check('点击选中后才出现高亮框与四角 resize 方块，且全部归自己（xyflow 抬层）',
      selected.count >= 4 && selected.owners.length >= 4 && selected.owners.every((o) => o === 'seam-a')
      && selected.border.includes('--color-accent') && Number(selected.z) >= 1000,
      JSON.stringify(selected))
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
