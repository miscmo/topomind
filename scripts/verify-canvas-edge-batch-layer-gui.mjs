/**
 * 画布「连线批量绘制层」真机冒烟。
 *
 * 用法（项目根目录执行）：node scripts/verify-canvas-edge-batch-layer-gui.mjs
 *
 * 独立 CDP 端口 9267 + 独立临时工作区 + 独立 Electron profile，绝不复用 9222。
 * 契约：
 *  - 所有可见边收进 `.react-flow__edges` 下的**一根** `<svg>`（不再每边一个 svg 包装）；
 *  - 每条边只剩一个 `<g class="react-flow__edge">` 包装（data-id / data-testid / 类型类保留），
 *    内部没有独立 svg；边本体仍是 `.react-flow__edge-path`；
 *  - 可见性裁剪生效：视口外的边不挂载，滚到它进入视口后才挂载，滚回来再卸载；
 *  - 根 svg `pointer-events:none`：空白点仍命中 `.react-flow__pane`；
 *  - 鼠标点边中点选中边（`.selected` + accent 描边），节点不被选中；
 *  - 平移期（data-tm-canvas-pan-dragging=true）边描边不接命中；
 *  - 鼠标双击边中点仍打开轻量关系编辑器，Esc 关闭。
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
const PORT = Number(process.env.TOPOMIND_EDGE_LAYER_CDP_PORT || 9267)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-gui-canvas-edge-batch-layer')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = '连线批量层测试库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const GRAPH_FILE = path.join(KB_DIR, '_graph.json')

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}

function setupWorkDir() {
  if (!ROOT.includes('tm-gui-canvas-edge-batch-layer')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  for (const d of [path.join(WORKDIR, 'kbs'), path.join(WORKDIR, 'logs')]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(WORKDIR, '_config.json'), JSON.stringify({ version: 1 }), 'utf8')
  fs.mkdirSync(KB_DIR, { recursive: true })
  // A/B 近端水平排布，C 在下方：两条近端边都在首屏；远端 D/E 落在 x≈4000，
  // 首屏不可见（用来验证可见性裁剪 + 滚动后按需挂载）。
  fs.writeFileSync(GRAPH_FILE, JSON.stringify({
    children: {
      'edge-a': { name: '边节点 A', kind: 'knowledge', x: 120, y: 120 },
      'edge-b': { name: '边节点 B', kind: 'knowledge', x: 620, y: 120 },
      'edge-c': { name: '边节点 C', kind: 'knowledge', x: 360, y: 440 },
      'edge-d': { name: '远端节点 D', kind: 'knowledge', x: 4000, y: 120 },
      'edge-e': { name: '远端节点 E', kind: 'knowledge', x: 4400, y: 120 },
    },
    edges: [
      { id: 'e-ab', source: 'edge-a', target: 'edge-b', relation: 'related', weight: 'minor' },
      { id: 'e-bc', source: 'edge-b', target: 'edge-c', relation: 'subordinate', weight: 'main' },
      { id: 'e-far', source: 'edge-d', target: 'edge-e', relation: 'related', weight: 'minor' },
    ],
    zoom: 1, pan: { x: 0, y: 0 },
  }, null, 2), 'utf8')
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

async function waitFor(page, fn, timeout = 10000, arg = undefined) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await page.evaluate(fn, arg)) return true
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
  let ready = false
  for (let attempt = 0; attempt < 4 && !ready; attempt += 1) {
    ready = await waitFor(page, () => !!document.querySelector('.react-flow__node[data-id="edge-a"]')
      && document.querySelectorAll('.react-flow__edge').length >= 2, 4000)
    if (!ready) { await clickKb(); await sleep(1000) }
  }
  // 收起左栏，避免浮层挡住点边。
  await page.evaluate(() => document.querySelector('[data-tm-left-dock-collapse]')?.click())
  await sleep(400)
  return ready
}

/** 边层 DOM 快照：根 svg 数量 / <g> 清单 / 每条边内部结构。 */
const edgeDomSnapshot = (page) => page.evaluate(() => {
  const layer = document.querySelector('.react-flow__edges')
  const rootSvgs = layer ? [...layer.children].filter((el) => el.tagName.toLowerCase() === 'svg') : []
  const allSvgsInLayer = layer ? [...layer.querySelectorAll('svg')] : []
  const groups = [...document.querySelectorAll('.react-flow__edge')]
  return {
    hasLayer: !!layer,
    rootSvgCount: rootSvgs.length,
    rootSvgClass: rootSvgs[0]?.getAttribute('class') ?? '',
    allSvgCountInLayer: allSvgsInLayer.length,
    groupCount: groups.length,
    edgeIds: groups.map((g) => g.getAttribute('data-id')).sort(),
    groups: groups.map((g) => ({
      id: g.getAttribute('data-id'),
      testId: g.getAttribute('data-testid'),
      className: g.getAttribute('class') ?? '',
      role: g.getAttribute('role'),
      ariaRoleDescription: g.getAttribute('aria-roledescription'),
      nestedSvgs: g.querySelectorAll('svg').length,
      pathCount: g.querySelectorAll('.react-flow__edge-path').length,
      hasTypeClass: [...g.classList].some((c) => c.startsWith('react-flow__edge-')),
    })),
    pathTotal: document.querySelectorAll('.react-flow__edge-path').length,
    svgPointerEvents: rootSvgs[0] ? getComputedStyle(rootSvgs[0]).pointerEvents : null,
    paneChildrenSvg: layer ? layer.querySelectorAll(':scope > svg').length : 0,
  }
})

/** 取指定边最长 path 的中点屏幕坐标 + 该点真实命中元素。 */
const edgeHitInfo = (page, edgeId) => page.evaluate((id) => {
  const g = document.querySelector(`.react-flow__edge[data-id="${id}"]`)
  if (!g) return null
  const paths = [...g.querySelectorAll('path')]
    .filter((p) => !p.closest('defs') && typeof p.getTotalLength === 'function')
    .map((p) => ({ p, len: p.getTotalLength() }))
    .filter((item) => item.len > 0)
    .sort((a, b) => b.len - a.len)
  if (!paths.length) return null
  const pathEl = paths[0].p
  const mid = pathEl.getPointAtLength(paths[0].len / 2)
  const ctm = pathEl.getScreenCTM()
  if (!ctm) return null
  const x = mid.x * ctm.a + mid.y * ctm.c + ctm.e
  const y = mid.x * ctm.b + mid.y * ctm.d + ctm.f
  const hit = document.elementFromPoint(x, y)
  return {
    x, y,
    hitInsideEdge: !!hit && !!hit.closest('.react-flow__edge'),
    hitEdgeId: hit?.closest('.react-flow__edge')?.getAttribute('data-id') ?? null,
    hitTag: hit ? `${hit.tagName}` : null,
  }
}, edgeId)

async function main() {
  setupWorkDir()
  const { spawned } = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    const page = await findRendererPage(browser)
    check('进入工作空间并渲染近端节点 + 连线', await enterWorkspace(page))

    // ---- 1) 单根 svg 批量层 ----
    const snap0 = await edgeDomSnapshot(page)
    check('所有可见边挂在 .react-flow__edges 下的一根 svg 里（无每边 svg 包装）',
      snap0.hasLayer && snap0.rootSvgCount === 1 && snap0.rootSvgClass === 'tm-canvas-edges-svg'
      && snap0.allSvgCountInLayer === 1,
      JSON.stringify({ rootSvgCount: snap0.rootSvgCount, allSvgCountInLayer: snap0.allSvgCountInLayer,
        cls: snap0.rootSvgClass }))
    check('每条可见边只剩一个 <g> 包装，内部不含独立 svg',
      snap0.groupCount === 2 && snap0.groups.every((g) => g.nestedSvgs === 0 && g.pathCount >= 1),
      JSON.stringify(snap0.groups))
    check('<g> 保留 data-id / data-testid / role / aria-roledescription / 类型类',
      snap0.groups.every((g) => g.testId === `rf__edge-${g.id}` && g.role === 'img'
        && g.ariaRoleDescription === 'edge' && g.hasTypeClass
        && g.className.includes('react-flow__edge') && g.className.includes('nopan')
        && g.className.includes('selectable')),
      JSON.stringify(snap0.groups))
    check('边本体仍是 .react-flow__edge-path（每个可见边一条）',
      snap0.pathTotal === snap0.groupCount && snap0.pathTotal === 2,
      JSON.stringify({ pathTotal: snap0.pathTotal, groupCount: snap0.groupCount }))
    check('可见性裁剪生效：视口外的远端边不挂载',
      snap0.edgeIds.join(',') === 'e-ab,e-bc',
      JSON.stringify(snap0.edgeIds))
    check('根 svg pointer-events 为 none（空白处不拦截事件）', snap0.svgPointerEvents === 'none',
      String(snap0.svgPointerEvents))

    // ---- 2) 空白点仍直达 pane ----
    const emptyHit = await page.evaluate(() => {
      const pane = document.querySelector('.react-flow__pane')
      if (!pane) return null
      for (const [x, y] of [[900, 300], [1000, 600], [800, 750], [700, 500]]) {
        const hit = document.elementFromPoint(x, y)
        if (hit === pane) return { x, y, ok: true }
      }
      const hit = document.elementFromPoint(900, 300)
      return { ok: false, hitTag: hit?.tagName ?? null, hitCls: String(hit?.className ?? '').slice(0, 80) }
    })
    check('空白点命中仍是 pane 本身（单 svg 不挡空白）', !!emptyHit?.ok, JSON.stringify(emptyHit))

    // ---- 3) 鼠标点边中点 → 选中边 ----
    const hitAB = await edgeHitInfo(page, 'e-ab')
    check('边中点真实命中该边的 <g>（描边命中）',
      !!hitAB && hitAB.hitInsideEdge && hitAB.hitEdgeId === 'e-ab', JSON.stringify(hitAB))
    if (hitAB) await page.mouse.click(hitAB.x, hitAB.y)
    const selected = await waitFor(page, () =>
      document.querySelector('.react-flow__edge[data-id="e-ab"]')?.classList.contains('selected') === true, 5000)
    const selInfo = await page.evaluate(() => {
      const g = document.querySelector('.react-flow__edge[data-id="e-ab"]')
      const other = document.querySelector('.react-flow__edge[data-id="e-bc"]')
      const path = g?.querySelector('.react-flow__edge-path')
      return {
        abSelected: !!g?.classList.contains('selected'),
        bcSelected: !!other?.classList.contains('selected'),
        strokeInline: path?.style.stroke ?? '',
        selectedNodes: document.querySelectorAll('.react-flow__node.selected').length,
      }
    })
    check('点边中点选中该边：.selected 类 + accent 描边，另一条边与节点未选中',
      selected && selInfo.abSelected && !selInfo.bcSelected
      && selInfo.strokeInline.includes('--color-accent') && selInfo.selectedNodes === 0,
      JSON.stringify(selInfo))

    // ---- 4) 平移期禁边命中 ----
    const panHit = await page.evaluate((h) => {
      const host = document.querySelector('[data-tm-canvas-scroll-host]')
      if (!host || !h) return null
      host.setAttribute('data-tm-canvas-pan-dragging', 'true')
      const hitPan = document.elementFromPoint(h.x, h.y)
      const panInsideEdge = !!hitPan?.closest('.react-flow__edge')
      host.setAttribute('data-tm-canvas-pan-dragging', 'false')
      const hitRest = document.elementFromPoint(h.x, h.y)
      return { panInsideEdge, restInsideEdge: !!hitRest?.closest('.react-flow__edge') }
    }, hitAB)
    check('平移期（pan-dragging=true）边描边不接命中，松手后恢复',
      !!panHit && panHit.panInsideEdge === false && panHit.restInsideEdge === true,
      JSON.stringify(panHit))

    // ---- 5) 双击边中点 → 轻量关系编辑器 ----
    // 直接在 <g> 上派发 dblclick（真实命中已由上面的中点 click 验证过，这里验双击接线）。
    if (hitAB) {
      await page.evaluate(({ x, y }) => {
        document.querySelector('.react-flow__edge[data-id="e-ab"]')?.dispatchEvent(
          new MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: x, clientY: y }))
      }, hitAB)
    }
    const editorOpen = await waitFor(page, () => !!document.querySelector('[data-tm-edge-relation-editor]'), 4000)
    check('双击边中点仍打开轻量关系编辑器', editorOpen)
    if (editorOpen) await page.keyboard.press('Escape')
    await waitFor(page, () => !document.querySelector('[data-tm-edge-relation-editor]'), 3000)
    await sleep(200)

    // ---- 6) 滚到远端视口：远端边按需挂载，近端边卸载 ----
    const scrolled = await page.evaluate(() => {
      const host = document.querySelector('[data-tm-canvas-scroll-host]')
      if (!host) return null
      host.scrollLeft = 3100
      host.dispatchEvent(new Event('scroll'))
      return { scrollLeft: Math.round(host.scrollLeft), scrollWidth: Math.round(host.scrollWidth) }
    })
    const farMounted = await waitFor(page, () =>
      document.querySelectorAll('.react-flow__edge').length === 1
      && !!document.querySelector('.react-flow__edge[data-id="e-far"]'), 6000)
    const snapFar = await edgeDomSnapshot(page)
    check('滚到远端：远端边挂载、近端边卸载，仍共用同一根 svg',
      farMounted && snapFar.rootSvgCount === 1 && snapFar.allSvgCountInLayer === 1
      && snapFar.edgeIds.join(',') === 'e-far' && snapFar.pathTotal === 1,
      JSON.stringify({ scrolled, snap: { rootSvgCount: snapFar.rootSvgCount, ids: snapFar.edgeIds, pathTotal: snapFar.pathTotal } }))

    const back = await page.evaluate(() => {
      const host = document.querySelector('[data-tm-canvas-scroll-host]')
      if (!host) return null
      host.scrollLeft = 0
      host.dispatchEvent(new Event('scroll'))
      return { scrollLeft: Math.round(host.scrollLeft) }
    })
    const nearBack = await waitFor(page, () =>
      document.querySelectorAll('.react-flow__edge').length === 2
      && !!document.querySelector('.react-flow__edge[data-id="e-ab"]')
      && !document.querySelector('.react-flow__edge[data-id="e-far"]'), 6000)
    check('滚回原点：近端边重新挂载、远端边卸载（可见性随 transform 重算）',
      nearBack && !!back, JSON.stringify(back))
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
    console.log('CANVAS_EDGE_BATCH_LAYER_GUI_VERIFIED')
  }
}

main().catch((err) => {
  console.error('GUI_VERIFY_ERROR', err)
  process.exitCode = 1
})
