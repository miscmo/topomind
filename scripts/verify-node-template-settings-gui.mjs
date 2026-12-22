/**
 * P2 真机冒烟（GUI）：画布设置的「节点样式模板」「选中节点」两个分区。
 *
 * 用法：node scripts/verify-node-template-settings-gui.mjs
 * 独立 CDP 端口 9263 + 独立临时工作区 + 独立 Electron profile，绝不复用 9222。
 * 覆盖 P2（分区渲染 / 模板 CRUD 写 _config.json / 字段编辑 / 选中节点切模板落盘）、
 * P3（渲染按 templateId 解析、改模板实时影响引用节点、未引用节点不受影响）
 * 与 P4（旧入口下线 / 浮动工具栏消失 / 节点格式刷删除 / 旧外观快照惰性清理落盘）。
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
const PORT = Number(process.env.TOPOMIND_TEMPLATE_CDP_PORT || 9263)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-gui-node-template')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = '模板设置测试库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const GRAPH_FILE = path.join(KB_DIR, '_graph.json')
const CONFIG_FILE = path.join(WORKDIR, '_config.json')

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readConfig = () => JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
const readGraphText = () => fs.readFileSync(GRAPH_FILE, 'utf8')

function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}

function setupWorkDir() {
  if (!ROOT.includes('tm-gui-node-template')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  for (const d of [path.join(WORKDIR, 'kbs'), path.join(WORKDIR, 'logs')]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ version: 1 }), 'utf8')
  fs.mkdirSync(KB_DIR, { recursive: true })
  fs.writeFileSync(GRAPH_FILE, JSON.stringify({
    children: {
      'tpl-node-a': { name: '甲节点', kind: 'knowledge', x: 60, y: 60 },
      'tpl-node-b': { name: '乙节点', kind: 'knowledge', x: 360, y: 60 },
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
      && document.querySelectorAll('.react-flow__node').length >= 1, 4000)) return true
    await clickKb()
    await sleep(1000)
  }
  return false
}

/** 幂等打开左栏画布设置：先判断目标页是否已展开再点击。 */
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
  return waitFor(page, () => !!document.querySelector('[data-tm-node-template-settings]'), 8000)
}

const countItems = (page) => page.evaluate(() => document.querySelectorAll('[data-tm-node-template-item]').length)
const clickSel = (page, sel) => page.evaluate((s) => document.querySelector(s)?.click(), sel)

async function setInputValue(page, sel, value) {
  await page.evaluate((s, v) => {
    const el = document.querySelector(s)
    if (!el) return
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(el, String(v))
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  }, sel, value)
}
const setNumberInput = async (page, sel, value) => { await setInputValue(page, sel, value); await sleep(500) }
const setColorInput = async (page, sel, value) => { await setInputValue(page, sel, value); await sleep(900) }

/** 读画布节点的 --tm-card-border（inline style，选中态会被临时换成 accent）。 */
const borderOf = (page, nodeId) => page.evaluate((id) => {
  const rf = document.querySelector(`.react-flow__node[data-id="${id}"]`)
  return rf?.querySelector('[data-tm-card-anchor]')?.style.getPropertyValue('--tm-card-border').trim() ?? ''
}, nodeId)

async function main() {
  setupWorkDir()
  const { spawned } = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    const page = await findRendererPage(browser)
    check('进入工作空间并渲染夹具节点', await enterWorkspace(page))

    check('打开左栏画布设置并渲染模板管理分区', await openCanvasSettings(page))
    check('选中节点分区同时渲染', await page.evaluate(
      () => !!document.querySelector('[data-tm-selected-node-settings]')))

    // ===== P4：旧入口下线，连线分区保持原位 =====
    check('P4 「当前画布节点」分区已删除', await page.evaluate(() =>
      !document.querySelector('[data-tm-canvas-settings-section="nodes"]')
      && !document.querySelector('[data-tm-canvas-node-style]')))
    check('P4 连线样式分区仍在且改名', await page.evaluate(() => {
      const section = document.querySelector('[data-tm-canvas-settings-section="style"]')
      return !!section && (section.textContent || '').includes('连线样式与关系')
        && !!section.querySelector('[data-tm-canvas-settings-style]')
    }))
    check('P4 「节点卡片」Tab 已下线，连线两个 Tab 保留', await page.evaluate(() => {
      const tabs = [...document.querySelectorAll('[data-tm-canvas-settings-style] [aria-label="样式面板分区"] button')]
      const labels = tabs.map((tab) => (tab.textContent || '').trim())
      return tabs.length === 2 && labels.includes('连线样式') && labels.includes('连线关系')
        && !labels.some((label) => label.includes('节点卡片'))
    }))

    const initial = await countItems(page)
    check('首次启用自动补齐 5 个内置预设', initial === 5, `实际 ${initial}`)
    check('选中节点区初始无选中', await page.evaluate(
      () => document.querySelector('[data-tm-selected-node-settings]')?.getAttribute('data-tm-selected-node-count') === '0'))
    check('选中节点区不含任何外观控件', await page.evaluate(() => {
      const host = document.querySelector('[data-tm-selected-node-settings]')
      return !!host && host.querySelectorAll('[data-tm-node-template-field]').length === 0
    }))

    // 新建模板 → 列表 +1，且 writeConfig 真写进 _config.json。
    await clickSel(page, '[data-tm-node-template-create]')
    await sleep(900)
    const afterCreate = await countItems(page)
    const cfgAfterCreate = readConfig()
    check('新建模板即时出现在列表', afterCreate === 6, `实际 ${afterCreate}`)
    check('新建模板写进 _config.json 白名单',
      cfgAfterCreate.nodeStyleTemplates?.templates?.length === 6,
      `实际 ${cfgAfterCreate.nodeStyleTemplates?.templates?.length ?? 0}`)

    // 编辑模板外观（标题字号）→ 全局库对应模板的 style 更新。
    const editingId = await page.evaluate(
      () => document.querySelector('[data-tm-node-template-editor]')?.getAttribute('data-tm-node-template-editing'))
    await setNumberInput(page, '[data-tm-node-template-field="headerFontSize"]', 21)
    await sleep(900)
    const edited = readConfig().nodeStyleTemplates?.templates?.find((t) => t.id === editingId)
    check('编辑模板外观即时写盘', edited?.style?.headerFontSize === 21,
      `${editingId} → ${edited?.style?.headerFontSize}`)
    check('模板编辑区展示影响节点数', await page.evaluate(
      () => document.querySelector('[data-tm-node-template-impact]')?.hasAttribute('data-tm-node-template-impact')))

    // 选中一个节点 → 切模板 → 节点写回 _graph.json 带 templateId。
    await page.evaluate(() => {
      const node = document.querySelector('.react-flow__node')
      if (node) node.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    await page.evaluate(() => {
      const node = document.querySelector('.react-flow__node')
      if (node) node.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await sleep(700)
    const selectedCount = await page.evaluate(
      () => document.querySelector('[data-tm-selected-node-settings]')?.getAttribute('data-tm-selected-node-count'))
    check('点击节点后选中节点区显示 1 个选中', selectedCount === '1', `实际 ${selectedCount}`)
    check('P4 选中节点不再弹出上方浮动工具栏 / 节点格式刷', await page.evaluate(() =>
      !document.querySelector('[data-tm-node-font-color]')
      && !document.querySelector('[data-tm-node-layout-toggle]')
      && !document.querySelector('[data-tm-node-title-toggle]')
      && !document.querySelector('.format-painter-active')))

    if (selectedCount === '1') {
      await page.evaluate(() => {
        const select = document.querySelector('[data-tm-selected-node-template]')
        if (!select) return
        const target = [...select.options].find((option) => option.value === 'preset-contrast')
        if (!target) return
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
        setter?.call(select, target.value)
        select.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await sleep(1800)
      const status = await page.evaluate(
        () => document.querySelector('[data-tm-selected-node-status]')?.textContent ?? '')
      check('切换模板给出即时反馈', status.includes('1 个节点'), status)
      check('切模板经 saveLater 写回 _graph.json',
        readGraphText().includes('templateId') && readGraphText().includes('preset-contrast'))
    }

    // 重载后模板库仍在（normalizeConfig 字段白名单没有写完即丢）。
    const reentered = await enterWorkspace(page)
    await openCanvasSettings(page)
    const afterReload = await countItems(page)
    check('重载后模板库仍为 6 套', reentered && afterReload === 6, `实际 ${afterReload}`)

    // ===== P3：渲染解析真源（改模板 → 引用节点实时变，未引用节点不变） =====
    await page.evaluate(() => {
      const pane = document.querySelector('.react-flow__pane')
      pane?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      pane?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await sleep(600)

    const cfgAfterReload = readConfig()
    const graphAfterReload = JSON.parse(readGraphText())
    const nodeA = graphAfterReload.children?.['tpl-node-a'] ?? {}
    const nodeB = graphAfterReload.children?.['tpl-node-b'] ?? {}
    const borderFor = (templateId) => cfgAfterReload.nodeStyleTemplates?.templates
      ?.find((item) => item.id === templateId)?.style?.borderColor ?? ''
    const beforeA = await borderOf(page, 'tpl-node-a')
    const beforeB = await borderOf(page, 'tpl-node-b')
    check('P3 节点边框色来自所引用模板（不再读域色 / 散装外观）',
      nodeA.templateId === 'preset-contrast' && beforeA === borderFor('preset-contrast')
        && !beforeA.includes('var(--color-accent)'),
      `A=${nodeA.templateId} / ${beforeA} / 期望 ${borderFor('preset-contrast')}`)

    await clickSel(page, '[data-tm-node-template-id="preset-contrast"]')
    await sleep(400)
    await setColorInput(page, '[data-tm-node-template-field="borderColor"]', '#ff8800')
    const afterA = await borderOf(page, 'tpl-node-a')
    const afterB = await borderOf(page, 'tpl-node-b')
    const savedBorder = readConfig().nodeStyleTemplates?.templates
      ?.find((item) => item.id === 'preset-contrast')?.style?.borderColor
    check('P3 编辑模板外观即时写盘', savedBorder === '#ff8800', `实际 ${savedBorder}`)
    check('P3 改模板 → 引用节点外观实时跟随（引用语义）', afterA === '#ff8800', `实际 ${afterA}`)
    check('P3 改模板 → 未引用该模板的节点保持不变',
      nodeB.templateId !== 'preset-contrast' && beforeB !== '' && afterB === beforeB,
      `B=${nodeB.templateId ?? '无引用'} / ${beforeB} → ${afterB}`)

    // ===== P4：老档「已有 templateId + 散装外观快照」的惰性清理落盘 =====
    // 直接改写磁盘模拟 P1 迁移后、P4 清理前的老档，重载让 loadRoom 跑一次清理。
    const legacyGraph = JSON.parse(readGraphText())
    legacyGraph.children['tpl-node-b'] = {
      ...(legacyGraph.children['tpl-node-b'] ?? {}),
      templateId: 'preset-blue',
      style: {
        headerFontSize: 24, bodyFontSize: 15, headerColor: '#112233',
        headerBackgroundColor: '#445566', headerFontWeight: 'bold', headerFontStyle: 'italic',
        borderColor: '#778899', borderWidth: 3, borderRadius: 8, headerTextAlign: 'right',
        showNodeTitle: true, titleLayout: 'vertical',
      },
    }
    fs.writeFileSync(GRAPH_FILE, JSON.stringify(legacyGraph, null, 2), 'utf8')
    const reloadedForCleanup = await enterWorkspace(page)
    const cleaned = await (async () => {
      const end = Date.now() + 12000
      while (Date.now() < end) {
        try {
          const style = JSON.parse(readGraphText()).children?.['tpl-node-b']?.style
          if (style && !('headerFontSize' in style) && !('borderColor' in style)) return style
        } catch { /* 写盘中，稍后重试 */ }
        await sleep(300)
      }
      return null
    })()
    check('P4 重载后老档散装外观快照被清理并落盘',
      reloadedForCleanup && cleaned !== null,
      `style=${JSON.stringify(cleaned)}`)
    check('P4 清理只剥 10 项外观，节点级排版两键与 templateId 保留',
      cleaned?.showNodeTitle === true && cleaned?.titleLayout === 'vertical'
        && Object.keys(cleaned ?? {}).length === 2
        && JSON.parse(readGraphText()).children?.['tpl-node-b']?.templateId === 'preset-blue',
      `keys=${Object.keys(cleaned ?? {}).join(',')}`)
    // 幂等：再重载一次，style 仍是两个排版键，不产生新的写盘抖动
    await enterWorkspace(page)
    await sleep(1200)
    const stableStyle = JSON.parse(readGraphText()).children?.['tpl-node-b']?.style
    check('P4 清理幂等（二次重载不回写外观键）',
      Object.keys(stableStyle ?? {}).length === 2
        && !('headerFontSize' in (stableStyle ?? {})),
      `keys=${Object.keys(stableStyle ?? {}).join(',')}`)

    // ===== 2026-12-10：标题文字对齐（仅横向生效，竖向恒居中） =====
    const titleAlignOf = (nodeId) => page.evaluate((id) => {
      const rf = document.querySelector(`.react-flow__node[data-id="${id}"]`)
      return rf?.querySelector('[data-tm-node-title]')?.getAttribute('data-tm-node-title-align') ?? null
    }, nodeId)
    const savedAlignOf = (templateId) => readConfig().nodeStyleTemplates?.templates
      ?.find((t) => t.id === templateId)?.style?.headerTextAlign ?? null

    check('（前置）重新打开画布设置页', await openCanvasSettings(page))
    const alignButtons = await page.evaluate(() =>
      [...document.querySelectorAll('[data-tm-node-template-align]')]
        .map((btn) => `${btn.getAttribute('data-tm-node-template-align')}:${btn.getAttribute('aria-pressed')}`))
    check('模板编辑区提供左 / 居中 / 右三档且默认居中',
      alignButtons.join('|') === 'left:false|center:true|right:false', alignButtons.join('|'))

    // 选中节点 A 引用的模板 preset-contrast，改对齐后 A 必须实时跟随。
    await clickSel(page, '[data-tm-node-template-id="preset-contrast"]')
    await sleep(500)
    const alignBefore = await titleAlignOf('tpl-node-a')
    await clickSel(page, '[data-tm-node-template-align="left"]')
    await sleep(900)
    check('点「左」→ 模板写盘且横向节点实时变左对齐',
      alignBefore === 'center' && savedAlignOf('preset-contrast') === 'left'
        && (await titleAlignOf('tpl-node-a')) === 'left',
      `before=${alignBefore} cfg=${savedAlignOf('preset-contrast')} dom=${await titleAlignOf('tpl-node-a')}`)

    // 把 A 切成竖向：DOM 对齐必须回落到 center（模板配置仍在），再切回横向恢复 left。
    await page.evaluate(() => {
      const node = document.querySelector('.react-flow__node[data-id="tpl-node-a"]')
      if (!node) return
      node.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      node.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await sleep(700)
    await clickSel(page, '[data-tm-selected-node-layout-vertical]')
    await sleep(900)
    const verticalLayout = await page.evaluate(() =>
      document.querySelector('.react-flow__node[data-id="tpl-node-a"] [data-tm-node-title]')
        ?.getAttribute('data-tm-node-title-layout') ?? null)
    check('竖向排列保持现状居中（不读模板对齐）',
      verticalLayout === 'vertical' && (await titleAlignOf('tpl-node-a')) === 'center',
      `layout=${verticalLayout} align=${await titleAlignOf('tpl-node-a')}`)

    await clickSel(page, '[data-tm-selected-node-layout-horizontal]')
    await sleep(900)
    check('切回横向 → 恢复模板里的左对齐', (await titleAlignOf('tpl-node-a')) === 'left')

    await clickSel(page, '[data-tm-node-template-align="right"]')
    await sleep(900)
    check('点「右」→ 横向节点变右对齐',
      (await titleAlignOf('tpl-node-a')) === 'right' && savedAlignOf('preset-contrast') === 'right',
      `dom=${await titleAlignOf('tpl-node-a')} cfg=${savedAlignOf('preset-contrast')}`)

    // ===== 未绑定模板的节点：面板按「默认模板」显示，渲染也必须跟随 =====
    // 用户实测：大量老档节点没有 templateId，选中节点分区显示「清爽」，改清爽却不生效。
    const unboundGraph = JSON.parse(readGraphText())
    delete unboundGraph.children['tpl-node-a'].templateId
    fs.writeFileSync(GRAPH_FILE, JSON.stringify(unboundGraph, null, 2), 'utf8')
    await enterWorkspace(page)
    await openCanvasSettings(page)
    await clickSel(page, '[data-tm-node-template-id="preset-clean"]')
    await sleep(400)
    await clickSel(page, '[data-tm-node-template-align="right"]')
    await sleep(900)
    check('未绑定模板的节点跟随默认模板（改清爽即时生效）',
      JSON.parse(readGraphText()).children?.['tpl-node-a']?.templateId === undefined
        && savedAlignOf('preset-clean') === 'right'
        && (await titleAlignOf('tpl-node-a')) === 'right',
      `dom=${await titleAlignOf('tpl-node-a')} cfg=${savedAlignOf('preset-clean')}`)

    // ===== 2026-12-21：深色适配（跟随主题哨兵 → 语义变量 → 深色 token） =====
    const savedStyleOf = (templateId) => readConfig().nodeStyleTemplates?.templates
      ?.find((t) => t.id === templateId)?.style ?? {}
    await clickSel(page, '[data-tm-node-template-id="preset-clean"]')
    await sleep(400)
    const cleanStyle = savedStyleOf('preset-clean')
    check('清爽预设默认三色跟随主题（哨兵 theme）',
      cleanStyle.headerColor === 'theme' && cleanStyle.headerBackgroundColor === 'theme'
        && cleanStyle.borderColor === 'theme',
      JSON.stringify(cleanStyle))
    check('跟随主题时取色器以亮色样本播种且开关按下', await page.evaluate(() => {
      const input = document.querySelector('[data-tm-node-template-field="borderColor"]')
      const btn = document.querySelector('[data-tm-node-template-theme="borderColor"]')
      return input?.value === '#e1e6ec' && btn?.getAttribute('aria-pressed') === 'true'
    }))
    const themedBorder = await borderOf(page, 'tpl-node-a')
    check('跟随主题时节点边框直接绑定语义变量', themedBorder === 'var(--color-border-light)', `实际 ${themedBorder}`)

    await clickSel(page, '[data-tm-node-template-theme="borderColor"]')
    await sleep(900)
    const fixedBorderSaved = savedStyleOf('preset-clean').borderColor
    check('取消跟随主题 → 落盘固定样本色且节点边框同步',
      fixedBorderSaved === '#e1e6ec' && (await borderOf(page, 'tpl-node-a')) === '#e1e6ec',
      `cfg=${fixedBorderSaved} dom=${await borderOf(page, 'tpl-node-a')}`)
    await clickSel(page, '[data-tm-node-template-theme="borderColor"]')
    await sleep(900)
    check('再次点跟随主题 → 恢复语义哨兵',
      savedStyleOf('preset-clean').borderColor === 'theme'
        && (await borderOf(page, 'tpl-node-a')) === 'var(--color-border-light)',
      `cfg=${savedStyleOf('preset-clean').borderColor} dom=${await borderOf(page, 'tpl-node-a')}`)

    // 真机切深色主题：默认模板卡片的标题底色 / 字色必须落到深色 token。
    const headerComputedOf = (nodeId) => page.evaluate((id) => {
      const el = document.querySelector(`[data-tm-node-title="${id}"]`)
      if (!el) return null
      const cs = getComputedStyle(el)
      return { backgroundColor: cs.backgroundColor, color: cs.color }
    }, nodeId)
    const lightHeader = await headerComputedOf('tpl-node-a')
    check('浅色下默认卡片标题底色 / 字色取亮色 token',
      lightHeader?.backgroundColor === 'rgb(246, 248, 250)' && lightHeader?.color === 'rgb(87, 96, 106)',
      JSON.stringify(lightHeader))
    await page.evaluate(() => { localStorage.setItem('topomind:theme-mode', 'dark') })
    await enterWorkspace(page)
    const darkHeader = await headerComputedOf('tpl-node-a')
    check('切深色主题后默认卡片标题底色 / 字色跟随深色 token（不再残留浅色）',
      darkHeader?.backgroundColor === 'rgb(32, 42, 55)' && darkHeader?.color === 'rgb(170, 182, 199)',
      JSON.stringify(darkHeader))
    await page.evaluate(() => { localStorage.setItem('topomind:theme-mode', 'github-light') })
    await enterWorkspace(page)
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
    console.log('NODE_TEMPLATE_SETTINGS_GUI_VERIFIED')
  }
}

main().catch((e) => {
  console.error('GUI_VERIFY_ERROR', e)
  process.exitCode = 1
})
