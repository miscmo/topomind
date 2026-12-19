/**
 * 画布远景 detail 预算（L0/L1/L2）真机冒烟。
 *
 * 用法（项目根目录执行）：node scripts/verify-canvas-detail-budget-gui.mjs
 *
 * 独立 CDP 端口 9272 + 独立临时工作区 + 独立 Electron profile，绝不复用 9222。
 * 契约：100% = L0（与历史一致：关系标签 / 选中 resize 手柄都在）；60% = L1
 * （标签浮层收起、resize 控件不挂载、标题/视觉壳/描边仍在）；30% = L2（只留壳 +
 * 标题 + 描边 + 边本体，节点仍 3/3 在 DOM、标题仍可读）；滞回在真机同口径生效；
 * 回到 100% 全部恢复。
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
const PORT = Number(process.env.TOPOMIND_CDP_PORT || 9272)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-gui-canvas-detail-budget')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = '细节预算测试库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const GRAPH_FILE = path.join(KB_DIR, '_graph.json')
const NODE_IDS = ['detail-a', 'detail-b', 'detail-c']

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}

function setupWorkDir() {
  if (!ROOT.includes('tm-gui-canvas-detail-budget')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  for (const d of [path.join(WORKDIR, 'kbs'), path.join(WORKDIR, 'logs')]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(WORKDIR, '_config.json'), JSON.stringify({ version: 1 }), 'utf8')
  fs.mkdirSync(KB_DIR, { recursive: true })
  fs.writeFileSync(GRAPH_FILE, JSON.stringify({
    children: {
      'detail-a': { name: '细节节点 A', kind: 'knowledge', x: 120, y: 120 },
      'detail-b': { name: '细节节点 B', kind: 'knowledge', x: 420, y: 120 },
      'detail-c': { name: '细节节点 C', kind: 'knowledge', x: 720, y: 120 },
    },
    edges: [
      { id: 'detail-e1', source: 'detail-a', target: 'detail-c', relation: 'related', weight: 'minor' },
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

async function waitFor(page, fn, timeout = 10000, arg = undefined) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await page.evaluate(fn, arg)) return true
    await sleep(250)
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
  await page.evaluate((name) => {
    const els = [...document.querySelectorAll('*')].filter((e) =>
      e.children.length === 0 && (e.textContent || '').includes(name))
    if (els.length) els[0].parentElement?.click()
  }, KB_NAME)
  const ready = await waitFor(page, () =>
    !!document.querySelector('.react-flow__node[data-id="detail-a"]')
    && !!document.querySelector('.react-flow__edge-path'), 15000)
  // 收起左栏，避免节点点击被浮层挡住。
  await page.evaluate(() => document.querySelector('[data-tm-left-dock-collapse]')?.click())
  await sleep(400)
  return ready
}

async function zoomTo(page, percent, expectedTier, timeout = 9000) {
  await page.evaluate((p) => {
    document.querySelector('[data-tm-canvas-zoom-percent]')?.__tmZoomTo?.(p)
  }, percent)
  await sleep(350)
  return waitFor(page, ({ percent, tier }) => {
    const a = document.querySelector('[data-tm-canvas-zoom-percent]')
    const s = document.querySelector('[data-shortcut-scope="canvas"]')
    return a?.getAttribute('data-tm-canvas-zoom-percent') === `${percent}%`
      && s?.getAttribute('data-tm-canvas-detail-tier') === String(tier)
  }, timeout, { percent, tier: expectedTier })
}

async function snapshot(page) {
  return page.evaluate((nodeIds) => {
    const scope = document.querySelector('[data-shortcut-scope="canvas"]')
    const percentHost = document.querySelector('[data-tm-canvas-zoom-percent]')
    const nodes = nodeIds.map((id) => {
      const n = document.querySelector(`.react-flow__node[data-id="${id}"]`)
      if (!n) return { id, present: false }
      const layer = n.querySelector('[data-tm-glyph-layer="true"]')
      const stroke = n.querySelector('[data-tm-node-stroke="true"]')
      const title = n.querySelector('[data-tm-glyph-layer] span[title]')
      return {
        id,
        present: true,
        glyph: !!layer,
        glyphTransform: layer ? getComputedStyle(layer).transform : '',
        stroke: !!stroke,
        strokeBoxShadow: stroke?.style.boxShadow ?? '',
        title: title?.textContent ?? '',
        titleFontPx: title ? Number.parseFloat(getComputedStyle(title).fontSize) : 0,
        handles: n.querySelectorAll('.react-flow__handle').length,
        resizeControls: n.querySelectorAll('.react-flow__resize-control').length,
        descendants: n.querySelectorAll('*').length,
        selected: Number(n.style.zIndex) >= 1000,
        border: n.querySelector('[data-tm-card-anchor]')?.style.getPropertyValue('--tm-card-border') ?? '',
      }
    })
    return {
      tier: scope?.getAttribute('data-tm-canvas-detail-tier') ?? '',
      zoomPercent: percentHost?.getAttribute('data-tm-canvas-zoom-percent') ?? '',
      nodes,
      relationLabels: document.querySelectorAll('[data-tm-edge-relation-label]').length,
      edgePaths: document.querySelectorAll('.react-flow__edge-path').length,
      resizeLabel: !!document.querySelector('[data-tm-resize-label]'),
    }
  }, NODE_IDS)
}

async function main() {
  setupWorkDir()
  const { spawned } = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    const page = await findRendererPage(browser)
    check('进入工作空间并渲染 3 节点 + 1 条关联边', await enterWorkspace(page))

    // ---- L0：100% 完整档（与历史逐像素一致的关键部件全在） ----
    const l0 = await snapshot(page)
    check('100% 挂 L0 完整档', l0.tier === '0' && l0.zoomPercent === '100%',
      JSON.stringify({ tier: l0.tier, zoom: l0.zoomPercent }))
    check('L0：3 节点全在、壳 / 标题 / 描边 / Handle 齐全',
      l0.nodes.every((n) => n.present && n.glyph && n.glyphTransform === 'none' && n.stroke
        && n.strokeBoxShadow.includes('var(--tm-card-border)') && n.title && n.titleFontPx > 0 && n.handles >= 2),
      JSON.stringify(l0.nodes))
    const l0Descendants = l0.nodes.reduce((s, n) => s + n.descendants, 0)
    check('L0：关系名标签与边本体都在', l0.relationLabels >= 1 && l0.edgePaths >= 1,
      JSON.stringify({ labels: l0.relationLabels, paths: l0.edgePaths }))

    // ---- L0 选中：四角 resize 手柄在位 ----
    const centerC = await page.evaluate(() => {
      const n = document.querySelector('.react-flow__node[data-id="detail-c"]')
      const r = n?.getBoundingClientRect()
      return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null
    })
    if (centerC) await page.mouse.click(centerC.x, centerC.y)
    await sleep(400)
    const l0Selected = await snapshot(page)
    check('L0：点击选中出现 hover 外的四角 resize 手柄（控件恒完整）',
      !!centerC && l0Selected.nodes[2].selected && l0Selected.nodes[2].resizeControls >= 4,
      JSON.stringify(l0Selected.nodes[2]))

    // ---- L1：60% 低细节档 ----
    check('缩到 60% 降入 L1', await zoomTo(page, 60, 1))
    await sleep(300)
    const l1 = await snapshot(page)
    check('L1：3 节点仍全在，壳（无 transform）/ 标题 / 居中描边 / Handle 都保留',
      l1.nodes.every((n) => n.present && n.glyph && n.glyphTransform === 'none' && n.stroke
        && n.strokeBoxShadow.includes('var(--tm-card-border)') && n.title && n.titleFontPx > 0 && n.handles >= 2),
      JSON.stringify(l1.nodes))
    check('L1：中点浮层收起（关系标签 0），边本体仍在',
      l1.relationLabels === 0 && l1.edgePaths >= 1,
      JSON.stringify({ labels: l1.relationLabels, paths: l1.edgePaths }))
    check('L1：选中态仍在（描边转 accent / 抬层），但 resize 控件与尺寸标签不再挂载',
      l1.nodes[2].resizeControls === 0 && !l1.resizeLabel
      && l1.nodes[2].border.includes('--color-accent'),
      JSON.stringify({ node: l1.nodes[2], resizeLabel: l1.resizeLabel }))
    check('L1：节点 DOM 子树比 L0 更轻（选中节点的四角 resize 控件整组不挂载）',
      l1.nodes[2].descendants < l0Selected.nodes[2].descendants,
      JSON.stringify({ l0SelectedDescendants: l0Selected.nodes[2].descendants, l1Descendants: l1.nodes[2].descendants }))

    // ---- 滞回：60% → 76% 仍在滞回带内保持 L1；80% 才回 L0 ----
    await page.evaluate(() => document.querySelector('[data-tm-canvas-zoom-percent]')?.__tmZoomTo?.(76))
    await sleep(700)
    const at76 = await snapshot(page)
    check('滞回：从 L1 回到 76%（< 80%）仍保持 L1',
      at76.zoomPercent === '76%' && at76.tier === '1',
      JSON.stringify({ zoom: at76.zoomPercent, tier: at76.tier }))
    check('滞回：越过 80% 回到 L0', await zoomTo(page, 80, 0))
    await sleep(300)
    const at80 = await snapshot(page)
    check('L0 恢复：关系标签回来、选中节点 resize 手柄回来',
      at80.relationLabels >= 1 && at80.nodes[2].resizeControls >= 4,
      JSON.stringify({ labels: at80.relationLabels, resizeControls: at80.nodes[2].resizeControls }))

    // ---- L2：30% 远景档 ----
    check('缩到 30% 降入 L2（拓扑 1:1、节点不隐藏）', await zoomTo(page, 30, 2))
    await sleep(400)
    const l2 = await snapshot(page)
    check('L2：3 节点仍全在（无节点隐藏 / 无折叠徽标）',
      l2.nodes.every((n) => n.present) && l2.nodes.length === 3,
      JSON.stringify(l2.nodes.map((n) => n.id)))
    check('L2：只剩壳 + 标题 + 描边 + Handle 元素（标题 span 仍可读）',
      l2.nodes.every((n) => n.glyph && n.glyphTransform === 'none' && n.stroke
        && n.strokeBoxShadow.includes('var(--tm-card-border)') && n.title && n.titleFontPx > 0 && n.handles >= 2),
      JSON.stringify(l2.nodes))
    check('L2：控件 / 标签 / 尺寸提示全部不挂载，边本体仍在',
      l2.nodes.every((n) => n.resizeControls === 0) && !l2.resizeLabel
      && l2.relationLabels === 0 && l2.edgePaths >= 1,
      JSON.stringify({ labels: l2.relationLabels, paths: l2.edgePaths, resizeLabel: l2.resizeLabel }))
    const l2Descendants = l2.nodes.reduce((s, n) => s + n.descendants, 0)
    check('L2：单节点 DOM 子树逼近最小壳（明显低于 L1）',
      l2Descendants < l1.nodes.reduce((s, n) => s + n.descendants, 0),
      JSON.stringify({ l0Descendants, l2Descendants }))

    // ---- L2 滞回：30% → 52% 仍在 L2（< 55%）；55% 回 L1；52% 保持 L1（未跌破 50%） ----
    await page.evaluate(() => document.querySelector('[data-tm-canvas-zoom-percent]')?.__tmZoomTo?.(52))
    await sleep(700)
    check('滞回：L2 回到 52%（< 55%）仍保持 L2',
      await page.evaluate(() => document.querySelector('[data-shortcut-scope="canvas"]')
        ?.getAttribute('data-tm-canvas-detail-tier') === '2'))
    check('滞回：越过 55% 回到 L1', await zoomTo(page, 55, 1))
    await page.evaluate(() => document.querySelector('[data-tm-canvas-zoom-percent]')?.__tmZoomTo?.(52))
    await sleep(700)
    check('滞回：L1 回到 52%（未跌破 50%）保持 L1，不会来回翻档',
      await page.evaluate(() => document.querySelector('[data-shortcut-scope="canvas"]')
        ?.getAttribute('data-tm-canvas-detail-tier') === '1'))
    check('跌破 50%（49%）重新进入 L2', await zoomTo(page, 49, 2))

    // ---- 回到 100%：完整恢复 ----
    await page.evaluate(() => document.querySelector('[data-tm-canvas-zoom-percent]')?.__tmResetViewport?.())
    check('复位回 100% 挂回 L0', await waitFor(page, () => {
      const a = document.querySelector('[data-tm-canvas-zoom-percent]')
      const s = document.querySelector('[data-shortcut-scope="canvas"]')
      return a?.getAttribute('data-tm-canvas-zoom-percent') === '100%'
        && s?.getAttribute('data-tm-canvas-detail-tier') === '0'
    }, 9000))
    await sleep(400)
    const back = await snapshot(page)
    const backDescendants = back.nodes.reduce((s, n) => s + n.descendants, 0)
    check('L0 完整恢复：标签 / 控件 / DOM 规模全部回来（与首次选中态逐项相等）',
      back.relationLabels >= 1 && back.nodes.every((n) => n.present && n.glyph && n.stroke && n.title)
      && backDescendants === l0Selected.nodes.reduce((s, n) => s + n.descendants, 0),
      JSON.stringify({ labels: back.relationLabels, descendants: backDescendants,
        expected: l0Selected.nodes.reduce((s, n) => s + n.descendants, 0) }))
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
    console.log('CANVAS_DETAIL_BUDGET_GUI_VERIFIED')
  }
}

main().catch((e) => {
  console.error('GUI_VERIFY_ERROR', e)
  process.exitCode = 1
})
