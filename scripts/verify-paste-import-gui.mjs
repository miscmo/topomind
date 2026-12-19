/**
 * 「画布空白处右键 → 粘贴文本导入」端到端 GUI 冒烟。
 *
 * 跑法（项目根目录，源码改动后必须先 npm run build）：
 *   node scripts/verify-paste-import-gui.mjs
 *
 * 独立 CDP 端口 9246 + 独立临时工作区 + 独立 Electron profile，绝不复用 9222。
 * 覆盖：空白右键菜单入口 → 弹窗 → 源文本实时预览 → 推断开关 →
 * 预览面板设置全局默认占格（6×3）并保存 → 确认导入 → 36 个节点全部落在整格
 * 且尺寸跟随全局设置 → 落盘 → reload 后仍在、配置仍保留。
 */
import puppeteer from 'puppeteer'
import fs from './lib/db-gui-fs.mjs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { importLegacyWorkspace } from './legacy/migrate-legacy.js'
import { closeAllDatabases } from '../electron/db/connection.js'
import { fileURLToPath } from 'node:url'

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.TOPOMIND_CDP_PORT || 9246)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-gui-paste-import')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = '粘贴导入测试库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const GRAPH_FILE = path.join(KB_DIR, '_graph.json')
const CONFIG_FILE = path.join(WORKDIR, '_config.json')

const SAMPLE = [
  '复杂度\tO表达法\t时间\t空间',
  '排序\t比较\t冒泡排序\t插入排序\t选择排序\t快速排序',
  '堆排序\t归并排序\t希尔排序',
  '非比较\t计数排序\t桶排序\t基数排序',
  '查找\t顺序查找\t二分查找\t插值查找\t树表查找',
  '分块查找\t哈希查找',
  '动态规划',
  '贪心算法\t\t\t飞啊飞埃菲尔啊顺丰阿肥发',
  '回溯',
  '全排列\t回溯法\t非递归\t字典序法\t邻位对换法',
  '插入法\t递增进位制法\t\t递减进位制法\t\t ',
].join('\n')

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readGraph = () => JSON.parse(fs.readFileSync(GRAPH_FILE, 'utf8'))

function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}

function setupWorkDir() {
  if (!ROOT.includes('tm-gui-paste-import')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  for (const d of [path.join(WORKDIR, 'kbs'), path.join(WORKDIR, 'logs')]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(WORKDIR, '_config.json'), JSON.stringify({ version: 1 }), 'utf8')
  fs.mkdirSync(KB_DIR, { recursive: true })
  fs.writeFileSync(GRAPH_FILE, JSON.stringify({
    children: {}, edges: [], zoom: 1, pan: { x: 0, y: 0 },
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
  let lastError = null
  while (deadline > Date.now()) {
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
  }, WORKDIR)
  await page.reload({ waitUntil: 'networkidle2' })
  await sleep(2200)
  await page.evaluate((name) => {
    const els = [...document.querySelectorAll('*')].filter((e) =>
      e.children.length === 0 && (e.textContent || '').includes(name))
    if (els.length) els[0].parentElement?.click()
  }, KB_NAME)
  return waitFor(page, () => !!document.querySelector('.react-flow__pane'), 12000)
}

async function setNumberInput(page, selector, value) {
  await page.evaluate((sel, v) => {
    const el = document.querySelector(sel)
    if (!el) return
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(el, String(v))
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  }, selector, value)
  await sleep(250)
}

async function setTextarea(page, value) {
  await page.evaluate((text) => {
    const ta = document.querySelector('[data-tm-paste-import-textarea]')
    if (!ta) return
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
    setter?.call(ta, text)
    ta.dispatchEvent(new Event('input', { bubbles: true }))
  }, value)
  await sleep(350)
}

async function main() {
  setupWorkDir()
  const { spawned } = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    const page = await findRendererPage(browser)
    check('隔离测试库构造完成', fs.existsSync(GRAPH_FILE))
    check('进入工作空间并渲染画布', await enterWorkspace(page))

    // 画布空白处真实右键；坐标避开左栏节点树与右栏浮层。
    await page.mouse.click(720, 420, { button: 'right' })
    await sleep(450)
    const labels = await page.evaluate(() =>
      [...document.querySelectorAll('[data-tm-context-menu-label]')]
        .map((e) => e.getAttribute('data-tm-context-menu-label')))
    check('空白右键菜单含「粘贴文本导入…」', labels.includes('粘贴文本导入…'), JSON.stringify(labels))

    const opened = await page.evaluate(() => {
      const btn = document.querySelector('[data-tm-context-menu-label="粘贴文本导入…"]')
      if (!btn) return false
      btn.click()
      return true
    })
    check('右键入口可点击', opened)
    check('导入弹窗打开', await waitFor(page, () => !!document.querySelector('[data-tm-paste-import-dialog]')))

    await setTextarea(page, SAMPLE)
    const preview = await page.evaluate(() => ({
      cells: document.querySelectorAll('[data-tm-paste-import-node]').length,
      inferred: document.querySelectorAll('[data-tm-paste-import-inferred="true"]').length,
      count: document.querySelector('[data-tm-paste-import-count]')?.textContent ?? '',
      first: document.querySelector('[data-tm-paste-import-node]')?.textContent ?? '',
    }))
    check('预览按样本生成 36 个节点', preview.cells === 36, JSON.stringify(preview))
    check('预览首格是「复杂度」', preview.first.includes('复杂度'), preview.first)
    check('推断补齐的行被标注', preview.inferred === 5, `inferred=${preview.inferred}`)

    // ===== 预览面板：全局默认「新建节点占格」 =====
    const initialSize = await page.evaluate(() => {
      const host = document.querySelector('[data-tm-paste-import-size]')
      return {
        exists: !!host,
        current: host?.getAttribute('data-tm-paste-import-size-current') ?? null,
        saved: host?.getAttribute('data-tm-paste-import-size-saved') ?? null,
        columns: document.querySelector('[data-tm-paste-import-size-columns]')?.value ?? null,
        rows: document.querySelector('[data-tm-paste-import-size-rows]')?.value ?? null,
      }
    })
    check('预览面板提供全局默认占格设置且未设置时为 4×2',
      initialSize.exists && initialSize.current === '4x2' && initialSize.saved === 'false'
      && initialSize.columns === '4' && initialSize.rows === '2', JSON.stringify(initialSize))

    await setNumberInput(page, '[data-tm-paste-import-size-columns]', 6)
    await setNumberInput(page, '[data-tm-paste-import-size-rows]', 3)
    const sizePreview = await page.evaluate(() => ({
      current: document.querySelector('[data-tm-paste-import-size]')?.getAttribute('data-tm-paste-import-size-current') ?? null,
      hint: [...document.querySelectorAll('span')].map((e) => e.textContent || '').find((t) => t.includes('每格占')) ?? '',
    }))
    check('改占格后预览实时跟随（6×3）',
      sizePreview.current === '6x3' && sizePreview.hint.includes('6 × 3'), JSON.stringify(sizePreview))

    await page.evaluate(() => document.querySelector('[data-tm-paste-import-size-save]')?.click())
    await sleep(900)
    const savedConfig = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
    const savedFlag = await page.evaluate(() =>
      document.querySelector('[data-tm-paste-import-size]')?.getAttribute('data-tm-paste-import-size-saved') ?? null)
    check('点保存 → 写入 _config.json 且 UI 标记为已保存',
      savedConfig.pasteImportNodeSize?.columns === 6 && savedConfig.pasteImportNodeSize?.rows === 3
      && savedFlag === 'true', `cfg=${JSON.stringify(savedConfig.pasteImportNodeSize)} flag=${savedFlag}`)

    await page.evaluate(() => {
      const toggle = document.querySelector('[data-tm-paste-import-pad-toggle]')
      toggle?.click()
    })
    await sleep(300)
    const noPad = await page.evaluate(() => ({
      cells: document.querySelectorAll('[data-tm-paste-import-node]').length,
      inferred: document.querySelectorAll('[data-tm-paste-import-inferred="true"]').length,
    }))
    check('关闭补齐后节点数不变', noPad.cells === 36, JSON.stringify(noPad))
    check('关闭补齐后不再有推断标记', noPad.inferred === 0, `inferred=${noPad.inferred}`)
    await page.evaluate(() => {
      const toggle = document.querySelector('[data-tm-paste-import-pad-toggle]')
      toggle?.click()
    })
    await sleep(300)

    const confirmed = await page.evaluate(() => {
      const btn = document.querySelector('[data-tm-paste-import-confirm]')
      if (!btn || btn.disabled) return false
      btn.click()
      return true
    })
    check('确认按钮可点击', confirmed)
    check('弹窗确认后关闭', await waitFor(page, () => !document.querySelector('[data-tm-paste-import-dialog]'), 12000))
    // 画布有 LOD：视口外的节点不进 DOM。本次全局默认占格调成 6×3，节点比历史
    // 4×2 更大，视口内可见数量从 30+ 降到约 21；真源是下方落盘 children 数量，
    // 这里只要求确实渲染出一批节点，避免把 LOD 误判成导入失败。
    check('画布渲染出导入的节点', await waitFor(page, () =>
      document.querySelectorAll('.react-flow__node').length >= 15, 15000),
      await page.evaluate(() => String(document.querySelectorAll('.react-flow__node').length)))

    const persisted = await waitForGraph(() => Object.keys(readGraph().children ?? {}).length === 36, 15000)
    const graph = readGraph()
    const nodes = Object.values(graph.children ?? {})
    check('36 个节点已落盘', persisted && nodes.length === 36, `count=${nodes.length}`)
    check('节点尺寸跟随全局默认占格 6×3 格（180×72）',
      nodes.every((n) => n.width === 180 && n.height === 72),
      JSON.stringify(nodes.slice(0, 2).map((n) => [n.width, n.height])))
    check('节点位置全部落在整格', nodes.every((n) => n.x % 30 === 0 && n.y % 24 === 0),
      JSON.stringify(nodes.slice(0, 3).map((n) => [n.x, n.y])))
    check('内容未丢失（含长文本单元格）', nodes.some((n) => n.name === '飞啊飞埃菲尔啊顺丰阿肥发'))

    // reload 后应用回到工作区列表，需要重新点进 KB 才会挂载画布。
    await page.reload({ waitUntil: 'networkidle2' })
    await sleep(2200)
    await page.evaluate((name) => {
      const els = [...document.querySelectorAll('*')].filter((e) =>
        e.children.length === 0 && (e.textContent || '').includes(name))
      if (els.length) els[0].parentElement?.click()
    }, KB_NAME)
    const reloaded = await waitFor(page, () =>
      document.querySelectorAll('.react-flow__node').length >= 15, 15000)
    const afterReload = await page.evaluate(() => document.querySelectorAll('.react-flow__node').length)
    check('reload 后节点仍在', reloaded && afterReload >= 15, `count=${afterReload}`)
    check('reload 后全局默认占格仍保存在 _config.json',
      JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')).pasteImportNodeSize?.columns === 6,
      JSON.stringify(JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')).pasteImportNodeSize))
  } finally {
    await browser.disconnect()
    if (spawned) spawned.kill()
  }

  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} 通过`)
  if (failed.length) process.exitCode = 1
}

main().catch((error) => {
  console.error('GUI 验证异常:', error)
  process.exitCode = 1
})
