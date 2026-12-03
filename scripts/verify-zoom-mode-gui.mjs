/**
 * 「画布缩放模式」端到端 GUI 冒烟（默认远景 / 可选普通 / 按房间记忆）。
 *
 * 用法：npm run verify:zoom:mode:gui
 *
 * 独立 CDP 端口 9244 + 独立临时工作区 + 独立 Electron profile，绝不复用 9222。
 * 不纳入 verify-all（GUI 冒烟按项目惯例一律独立跑）。
 *
 * 覆盖：默认远景 → 缩小只读且字形补偿 → 切普通 → 放大到 160% 不被钳回 100%
 *       → 语义变量恒等 / 不只读 / 不隐藏节点 / 可拖动落盘 → reload 后按房间保持
 *       → 切回远景镜头被钳回 100%。
 */
import puppeteer from 'puppeteer'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.TOPOMIND_CDP_PORT || 9244)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-gui-zoom-mode')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = '缩放模式测试库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const GRAPH_FILE = path.join(KB_DIR, '_graph.json')
const CONFIG_FILE = path.join(WORKDIR, '_config.json')
const NODE_ID = 'zoom-a'
const NODE_IDS = ['zoom-a', 'zoom-b', 'zoom-c']

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readGraph = () => JSON.parse(fs.readFileSync(GRAPH_FILE, 'utf8'))
const readConfig = () => JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
const readDiskPos = () => {
  const c = readGraph().children?.[NODE_ID]
  return c ? { x: Number(c.x ?? 0), y: Number(c.y ?? 0) } : null
}

function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}

function setupWorkDir() {
  if (!ROOT.includes('tm-gui-zoom-mode')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  for (const d of [path.join(WORKDIR, 'kbs'), path.join(WORKDIR, 'logs')]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ version: 1 }), 'utf8')
  fs.mkdirSync(KB_DIR, { recursive: true })
  fs.writeFileSync(GRAPH_FILE, JSON.stringify({
    children: {
      'zoom-a': { name: '节点 A', kind: 'knowledge', x: 60, y: 80 },
      'zoom-b': { name: '节点 B', kind: 'knowledge', x: 360, y: 80 },
      'zoom-c': { name: '节点 C', kind: 'knowledge', x: 660, y: 80 },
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
  while (Date.now() < deadline) {
    let pages = []
    try { pages = await browser.pages() } catch { /* 启动期 CDP 偶发抖动 */ }
    for (const candidate of pages) {
      try { if (candidate.url().includes('index.html')) return candidate } catch { /* ignore */ }
    }
    await sleep(300)
  }
  throw new Error('找不到 renderer 页面')
}

async function waitFor(page, fn, timeout = 10000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await page.evaluate(fn)) return true
    await sleep(250)
  }
  return false
}

async function waitForDisk(fn, timeout = 12000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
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
  }, WORKDIR)
  await page.reload({ waitUntil: 'networkidle2' })
  await sleep(2200)
  await page.evaluate((name) => {
    const els = [...document.querySelectorAll('*')].filter((e) =>
      e.children.length === 0 && (e.textContent || '').includes(name))
    if (els.length) els[0].parentElement?.click()
  }, KB_NAME)
  return waitFor(page, () => !!document.querySelector('.react-flow__node[data-id="zoom-a"]'), 12000)
}

async function openCanvasSettings(page) {
  await page.evaluate(() => {
    const rail = document.querySelector('[data-tm-nav-rail-root]')
    if (rail?.getAttribute('data-tm-nav-rail-visible') === 'false') {
      document.querySelector('button[aria-label="展开全局导航栏"]')?.click()
    }
  })
  await waitFor(page, () => !!document.querySelector('[data-tm-left-dock-tab="canvasSettings"]'))
  await page.evaluate(() => {
    if (!document.querySelector('[data-tm-left-dock-panel="canvasSettings"]')) {
      document.querySelector('[data-tm-left-dock-tab="canvasSettings"]')?.click()
    }
  })
  await waitFor(page, () => !!document.querySelector('[data-tm-canvas-view-settings]'))
}

async function closeCanvasSettings(page) {
  await page.evaluate(() => document.querySelector('[data-tm-left-dock-tab="tree"]')?.click())
  await sleep(250)
}

/** 画布根容器上的无界面语义桥（产品侧不消费）。 */
async function setZoomPercent(page, percent) {
  await page.evaluate((p) => {
    document.querySelector('[data-tm-canvas-zoom-percent]')?.__tmZoomTo?.(p)
  }, percent)
  await sleep(450)
}

async function readCanvas(page) {
  return page.evaluate(() => {
    const el = document.querySelector('[data-tm-canvas-zoom-percent]')
    if (!el) return null
    const style = getComputedStyle(el)
    const num = (key) => Number(style.getPropertyValue(key).trim())
    return {
      mode: el.getAttribute('data-tm-canvas-zoom-mode'),
      percent: el.getAttribute('data-tm-canvas-zoom-percent'),
      readonly: el.getAttribute('data-tm-canvas-readonly'),
      reason: el.getAttribute('data-tm-canvas-readonly-reason'),
      hidden: Number(el.getAttribute('data-tm-canvas-readonly-hidden') || 0),
      glyphComp: num('--tm-glyph-comp'),
      detailAlpha: num('--tm-detail-alpha'),
      screenComp: num('--tm-screen-comp'),
      visibleNodes: document.querySelectorAll('.react-flow__node').length,
    }
  })
}

async function clickZoomMode(page, mode) {
  return page.evaluate((value) => {
    const btn = document.querySelector(`[data-tm-zoom-mode="${value}"]`)
    if (!btn) return false
    btn.click()
    return true
  }, mode)
}

async function ensureNodeVisible(page, id) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const visible = await page.evaluate((nodeId) => {
      const n = document.querySelector(`.react-flow__node[data-id="${nodeId}"]`)
      if (!n) return false
      const r = n.getBoundingClientRect()
      const el = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
      return !!el && n.contains(el)
    }, id)
    if (visible) return true
    await page.mouse.move(700, 620)
    await sleep(120)
    await page.mouse.down()
    await page.mouse.move(1060, 800, { steps: 12 })
    await sleep(120)
    await page.mouse.up()
    await sleep(500)
  }
  return false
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

async function main() {
  setupWorkDir()
  const { spawned } = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    const page = await findRendererPage(browser)

    check('隔离测试库构造完成', fs.existsSync(GRAPH_FILE) && fs.existsSync(CONFIG_FILE))
    check('进入工作空间并渲染测试节点', await enterWorkspace(page))

    const initial = await readCanvas(page)
    check('默认是远景缩放模式', initial?.mode === 'far', JSON.stringify(initial))
    check('远景 100% 时语义变量恒等且可编辑',
      initial?.percent === '100%' && initial?.readonly === 'false'
      && Math.abs(initial.glyphComp - 1) < 0.001 && Math.abs(initial.detailAlpha - 1) < 0.001,
      JSON.stringify(initial))

    await openCanvasSettings(page)
    const buttons = await page.evaluate(() => ({
      far: !!document.querySelector('[data-tm-zoom-mode="far"]'),
      normal: !!document.querySelector('[data-tm-zoom-mode="normal"]'),
      farPressed: document.querySelector('[data-tm-zoom-mode="far"]')?.getAttribute('aria-pressed'),
      hint: document.querySelector('[data-tm-canvas-zoom-mode-hint]')?.textContent || '',
    }))
    check('画布设置「视图」分区提供远景 / 普通两态开关',
      buttons.far && buttons.normal && buttons.farPressed === 'true' && buttons.hint.includes('房间'),
      JSON.stringify(buttons))
    await closeCanvasSettings(page)

    // 刻意用 40% 而不是 50%：raw 0.5 是 2026-11-08 基准下的历史默认值，
    // 远景的 rebaseViewportZoom 白名单会把它拉回 100%（既有行为，非本轮引入）。
    await setZoomPercent(page, 40)
    await waitFor(page, () => document.querySelector('[data-tm-canvas-zoom-percent]')?.getAttribute('data-tm-canvas-zoom-percent') === '40%')
    const farSmall = await readCanvas(page)
    check('远景缩到 40% 会只读并施加字形补偿',
      farSmall?.readonly === 'true' && farSmall?.glyphComp > 1 && farSmall?.detailAlpha < 1,
      JSON.stringify(farSmall))
    await setZoomPercent(page, 100)

    await openCanvasSettings(page)
    check('点击「普通缩放」按钮', await clickZoomMode(page, 'normal'))
    await sleep(500)
    const afterSwitch = await readCanvas(page)
    check('画布切到普通缩放模式', afterSwitch?.mode === 'normal', JSON.stringify(afterSwitch))
    check('模式按房间写进 _config.json', await waitForDisk(() =>
      Object.values(readConfig().roomZoomModes || {}).includes('normal')),
      JSON.stringify(readConfig().roomZoomModes || {}))
    const disabled = await page.evaluate(() => ({
      lod: document.querySelector('[data-tm-lod-mode="force"]')?.disabled,
      depth: document.querySelector('[data-tm-lod-preserved-depth-select]')?.disabled,
      hint: !!document.querySelector('[data-tm-lod-disabled-hint]'),
    }))
    check('普通模式下远景专属控件禁用并有说明',
      disabled.lod === true && disabled.depth === true && disabled.hint, JSON.stringify(disabled))
    await closeCanvasSettings(page)

    await setZoomPercent(page, 160)
    check('普通模式可放大到 160%（不再被 100% 上限钳住）', await waitFor(page, () =>
      document.querySelector('[data-tm-canvas-zoom-percent]')?.getAttribute('data-tm-canvas-zoom-percent') === '160%', 8000))
    const normalLarge = await readCanvas(page)
    check('普通模式 160%：语义变量恒等、不只读、节点不隐藏',
      normalLarge?.readonly === 'false' && normalLarge?.hidden === 0
      && Math.abs(normalLarge.glyphComp - 1) < 0.001
      && Math.abs(normalLarge.detailAlpha - 1) < 0.001
      && Math.abs(normalLarge.screenComp - 1) < 0.001,
      JSON.stringify(normalLarge))

    await setZoomPercent(page, 50)
    const normalSmall = await readCanvas(page)
    check('普通模式缩到 50% 仍可编辑、仍等比缩放',
      normalSmall?.percent === '50%' && normalSmall?.readonly === 'false'
      && Math.abs(normalSmall.glyphComp - 1) < 0.001
      && Math.abs(normalSmall.screenComp - 1) < 0.001,
      JSON.stringify(normalSmall))
    check('普通模式不隐藏任何节点', normalSmall?.visibleNodes === NODE_IDS.length,
      JSON.stringify({ visibleNodes: normalSmall?.visibleNodes, expected: NODE_IDS.length }))

    await setZoomPercent(page, 100)
    check('夹具节点进入可见区', await ensureNodeVisible(page, NODE_ID))
    const before = readDiskPos()
    await dragNodeBy(page, NODE_ID, 55, 35)
    const moved = await waitForDisk(() => {
      const p = readDiskPos()
      return !!p && !!before && (Math.abs(p.x - before.x) > 2 || Math.abs(p.y - before.y) > 2)
    })
    check('普通模式缩小后仍可拖动节点并落盘', moved,
      JSON.stringify({ before, after: readDiskPos() }))

    check('刷新后重新进入工作空间', await enterWorkspace(page))
    const reloaded = await readCanvas(page)
    check('reload 后按房间保持普通缩放模式', reloaded?.mode === 'normal', JSON.stringify(reloaded))

    await openCanvasSettings(page)
    check('点击「远景缩放」按钮', await clickZoomMode(page, 'far'))
    await sleep(500)
    const backToFar = await readCanvas(page)
    check('切回远景：模式与 100% 边界恢复',
      backToFar?.mode === 'far' && backToFar?.percent === '100%', JSON.stringify(backToFar))
    check('切回远景也按房间写盘', await waitForDisk(() =>
      Object.values(readConfig().roomZoomModes || {}).includes('far')),
      JSON.stringify(readConfig().roomZoomModes || {}))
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
    console.log('ZOOM_MODE_GUI_VERIFIED')
  }
}

main().catch((e) => {
  console.error('GUI_VERIFY_ERROR', e)
  process.exitCode = 1
})
