/**
 * Pi 会话树只读窗口真机 GUI 冒烟（不属于 npm run verify 全量门禁）。
 *
 * 独立临时工作区 / 独立 Electron profile / 独立 CDP 端口（默认 9245，
 * 可用 TOPOMIND_SESSION_TREE_CDP_PORT 覆盖），绝不复用 9222 或 9236~9244。
 * 启动前用主进程自己的 pi-session-store 在临时工作区种一个含 3 条 entry 的
 * JSONL 会话，因此断言的是真实磁盘数据经 IPC → 投影 → React 渲染后的结果。
 *
 * 覆盖：入口按钮、覆盖层几何 / 层级、四视图、概览条、单链零折叠控件且不缩进、
 * 树行与色标、点选详情与原始 JSON、过滤 / 搜索、原始 JSONL 逐行与筛选 / 高亮、
 * 运行期用 SDK branch() 造三分叉验证「1 主线 + 2 旁路头 + 树杈线 + 10 条分页 +
 * 收起分叉点不切断主线」、分支图的 lane 列 / 肘形折线 / 轨道模式 / 过滤只淡出 /
 * checkout 仅视觉预览与「回到当前」、与 AI 设置互斥、Esc 关闭、零未捕获渲染异常。
 *
 * 可选：TOPOMIND_SESSION_TREE_SCREENSHOT=<绝对路径.png> 会在 tree / lane / raw /
 * fork / fork-paged / lane-fork 六处留图（文件名自动加后缀），默认不写任何文件。
 */
import puppeteer from 'puppeteer'
import fs from './lib/db-gui-fs.mjs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { importLegacyWorkspace } from './legacy/migrate-legacy.js'
import { closeAllDatabases } from '../electron/db/connection.js'
import { pathToFileURL } from 'node:url'

const PORT = Number(process.env.TOPOMIND_SESSION_TREE_CDP_PORT || 9245)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-session-tree-gui-e2e')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = '会话树冒烟库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const GRAPH_FILE = path.join(KB_DIR, '_graph.json')
const SESSION_ID = 'gui-tree-001'

const results = []
const pageErrors = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 可选视觉留档：只在显式传 TOPOMIND_SESSION_TREE_SCREENSHOT 时写图，默认零副作用。 */
const SHOT_BASE = process.env.TOPOMIND_SESSION_TREE_SCREENSHOT || ''
async function shot(page, suffix) {
  if (!SHOT_BASE) return
  await page.screenshot({ path: SHOT_BASE.replace(/\.png$/i, `-${suffix}.png`) })
}

function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}

function setupWorkDir() {
  if (!ROOT.includes('tm-session-tree-gui-e2e')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(WORKDIR)) fs.rmSync(WORKDIR, { recursive: true, force: true })
  for (const d of ['kbs', 'logs']) fs.mkdirSync(path.join(WORKDIR, d), { recursive: true })
  fs.writeFileSync(path.join(WORKDIR, '_config.json'), JSON.stringify({ version: 1 }), 'utf8')
  fs.mkdirSync(KB_DIR, { recursive: true })
  fs.writeFileSync(GRAPH_FILE, JSON.stringify({
    children: {
      'plain-a': { name: '普通节点 A', kind: 'knowledge', x: 80, y: 80 },
    },
    edges: [], zoom: 1, pan: { x: 0, y: 0 },
  }, null, 2), 'utf8')
  // 旧档自动迁移已从运行时下线：夹具显式调用归档的离线迁移器把造好的目录导入 SQLite。
  importLegacyWorkspace(WORKDIR)
  closeAllDatabases()
}

/** 保留写盘 handle，供流程末尾在同一份 JSONL 上造分叉做真机验证。 */
let seedHandle = null

/** 用主进程适配层写一份真实 pi JSONL；绝不手写第二套 schema。 */
async function seedSession() {
  const sdk = await import('@earendil-works/pi-coding-agent')
  const storeUrl = pathToFileURL(path.join(process.cwd(), 'electron', 'services', 'pi-session-store.js')).href
  const { createPiSessionStore } = await import(storeUrl)
  const store = createPiSessionStore({ getWorkDir: () => WORKDIR, loadSdk: async () => sdk })
  const manager = await store.getSessionManager(SESSION_ID)
  manager.appendSessionInfo('GUI 会话树')
  manager.appendMessage({ role: 'user', content: '请解释会话树的 parentId 结构', timestamp: Date.now() })
  manager.appendMessage({
    role: 'assistant',
    content: [{ type: 'text', text: '每个条目用 parentId 指向父条目，getTree() 重建整棵树。' }],
    api: 'openai-completions', provider: 'mock', model: 'mock-model',
    usage: {
      input: 12, output: 24, cacheRead: 0, cacheWrite: 0, totalTokens: 36,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.002 },
    },
    stopReason: 'stop', timestamp: Date.now(),
  })
  const snap = await store.treeSnapshot(SESSION_ID)
  if (!snap.ok || snap.stats.totalEntries < 3 || snap.rawLines.length < 4) {
    throw new Error('种子会话写入失败：' + JSON.stringify(snap.stats))
  }
  seedHandle = { store, manager }
}

/**
 * 从第一条 user 消息连开两次分支，造出「1 条主线 + 2 条旁路」的三分叉，
 * 其中一条旁路有 12 条消息用于实测每次 10 条的分页。全程用 SDK 的 branch()，
 * 绝不手写第二套 JSONL schema。
 */
async function seedTripleFork() {
  const manager = seedHandle.manager
  const from = manager.getEntries()
    .find((entry) => entry.type === 'message' && entry.message?.role === 'user')
  if (!from) throw new Error('找不到分叉起点')

  // 旁路 A：12 条消息，默认只露头节点，需要两次「查看更多」才走完。
  manager.branch(from.id)
  for (let i = 0; i < 12; i += 1) {
    manager.appendMessage({
      role: 'user', content: `旁路 A 第 ${i + 1} 条`, timestamp: Date.now() + i,
    })
  }
  // 旁路 B 成为当前生效路径（主线），原始 assistant 消息成为第一条历史旁路。
  manager.branch(from.id)
  manager.appendMessage({
    role: 'user', content: '主线继续：换个问法', timestamp: Date.now() + 100,
  })

  const snap = await seedHandle.store.treeSnapshot(SESSION_ID)
  if (snap.stats.branchPoints < 1) throw new Error('分叉写入失败：' + JSON.stringify(snap.stats))
  return snap
}

async function cdpReachable() {
  try {
    const r = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1200) })
    return r.ok
  } catch {
    return false
  }
}

async function launchApp() {
  const electronRoot = path.join(process.cwd(), 'node_modules', 'electron')
  const exe = path.join(electronRoot, 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
  if (!fs.existsSync(exe)) throw new Error('找不到 electron 可执行文件: ' + exe)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const proc = spawn(exe, ['.', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows'], {
    cwd: process.cwd(), env, stdio: 'ignore', detached: false,
  })
  for (let i = 0; i < 60; i += 1) {
    if (await cdpReachable()) return proc
    await sleep(500)
  }
  proc.kill()
  throw new Error('Electron 调试端口未就绪: ' + CDP_URL)
}

async function waitFor(page, fn, timeout = 10000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await page.evaluate(fn)) return true
    await sleep(200)
  }
  return false
}

async function findRendererPage(browser) {
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    const pages = await browser.pages().catch(() => [])
    const found = pages.find((p) => p.url().includes('index.html'))
    if (found) return found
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

async function ensureCanvas(page) {
  if (await waitFor(page, () => !!document.querySelector('.react-flow__node[data-id="plain-a"]'), 4000)) return true
  for (let i = 0; i < 3; i += 1) {
    await page.evaluate(() => document.querySelector('[data-tm-nav-item="home"]')?.click())
    await sleep(450)
    await openKnowledgeBase(page)
    await sleep(900)
    if (await waitFor(page, () => !!document.querySelector('.react-flow__node[data-id="plain-a"]'), 4000)) return true
  }
  return false
}

async function enterWorkspace(page) {
  await page.setViewport({ width: 1400, height: 900 })
  await page.evaluate((dir, sessionId) => {
    localStorage.setItem('topomind_last_workspace', dir)
    localStorage.setItem('topomind_recent_workspaces', JSON.stringify([{ path: dir, lastOpened: Date.now() }]))
    localStorage.setItem('topomind_left_dock_width_v1', '280')
    localStorage.setItem('topomind:ai-active-session', sessionId)
    localStorage.removeItem('topomind_node_tree_panel_v1')
  }, WORKDIR, SESSION_ID)
  await page.reload({ waitUntil: 'networkidle2' })
  await sleep(2200)
  return ensureCanvas(page)
}

async function openAgentPanel(page) {
  if (!await ensureCanvas(page)) return false
  if (await page.evaluate(() => !!document.querySelector('[data-tm-ai-agent-panel]'))) return true
  await page.evaluate(() => {
    // 默认页已改为 AI Agent：点当前激活 tab 会折叠，先确认目标页是否已展开。
    if (document.querySelector('[data-tm-node-tree-panel]')?.getAttribute('data-tm-left-dock-active-panel') === 'agent') return
    document.querySelector('[data-tm-left-dock-tab="agent"]')?.click()
  })
  return waitFor(page, () => !!document.querySelector('[data-tm-ai-agent-panel]'), 10000)
}

async function clearSearch(page) {
  await page.click('[data-tm-ai-tree-search]')
  await page.keyboard.down('Control')
  await page.keyboard.press('KeyA')
  await page.keyboard.up('Control')
  await page.keyboard.press('Backspace')
  await sleep(250)
}

async function main() {
  setupWorkDir()
  await seedSession()
  const spawned = await launchApp()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null })
  const page = await findRendererPage(browser)
  page.on('pageerror', (error) => pageErrors.push(error.message))

  try {
    check('进入工作空间并渲染画布节点', await enterWorkspace(page))
    check('打开左栏 AI Agent 对话页', await openAgentPanel(page))
    check('智能体下拉列表旁出现会话树按钮',
      await waitFor(page, () => !!document.querySelector('[data-tm-ai-agent-controls] [data-tm-ai-tree-toggle]'), 6000))

    // ===== A. 打开窗口 + 几何 / 层级契约 =====
    await page.evaluate(() => document.querySelector('[data-tm-ai-tree-toggle]')?.click())
    check('会话树按钮打开覆盖式只读窗口',
      await waitFor(page, () => !!document.querySelector('[data-tm-ai-tree-window]'), 8000))
    await sleep(500)

    const geo = await page.evaluate(() => {
      const win = document.querySelector('[data-tm-ai-tree-window]')
      const dock = document.querySelector('[data-tm-node-tree-panel]')
      const layout = document.querySelector('#app-layout')
      const right = document.querySelector('.right-panel-container')
      if (!win || !layout) return null
      const rect = (el) => el ? {
        left: Math.round(el.getBoundingClientRect().left),
        right: Math.round(el.getBoundingClientRect().right),
        top: Math.round(el.getBoundingClientRect().top),
        bottom: Math.round(el.getBoundingClientRect().bottom),
        width: Math.round(el.getBoundingClientRect().width),
      } : null
      return {
        win: rect(win), dock: rect(dock), layout: rect(layout), right: rect(right),
        winZ: Number(getComputedStyle(win).zIndex) || 0,
        rightZ: right ? Number(getComputedStyle(right).zIndex) || 0 : 0,
        boundary: dock && layout
          ? Math.round(dock.getBoundingClientRect().right - layout.getBoundingClientRect().left)
          : 0,
        keepRightPanel: win.hasAttribute('data-tm-keep-right-panel'),
      }
    })
    check('窗口左边界 = 左栏对话页右缘、右边界贴应用右缘、上下铺满',
      !!geo && Math.abs(geo.win.left - geo.dock.right) <= 2
      && Math.abs(geo.win.left - (geo.layout.left + geo.boundary)) <= 2
      && Math.abs(geo.win.right - geo.layout.right) <= 2
      && Math.abs(geo.win.top - geo.layout.top) <= 2
      && Math.abs(geo.win.bottom - geo.layout.bottom) <= 2,
      JSON.stringify({ winLeft: geo?.win.left, dockRight: geo?.dock.right, boundary: geo?.boundary }))
    check('窗口层级高于右栏且带 keep-right-panel 契约',
      !!geo && geo.winZ > geo.rightZ && geo.winZ >= 40 && geo.keepRightPanel,
      JSON.stringify({ winZ: geo?.winZ, rightZ: geo?.rightZ }))

    // ===== B. 三视图 + 树内容 =====
    const tabs = await page.evaluate(() => [...document.querySelectorAll('[data-tm-ai-tree-tab]')]
      .map((el) => ({ id: el.getAttribute('data-tm-ai-tree-tab'), selected: el.getAttribute('aria-selected') })))
    check('顶部四视图：会话时间线 / 当前路径 / 原始 JSONL / 分支图，默认停在树',
      tabs.length === 4 && tabs[0].id === 'tree' && tabs[0].selected === 'true'
      && tabs[1].id === 'path' && tabs[2].id === 'raw' && tabs[3].id === 'lane',
      JSON.stringify(tabs))

    const rows = await page.evaluate(() => [...document.querySelectorAll('[data-tm-ai-tree-row]')].map((el) => ({
      id: el.getAttribute('data-tm-tree-entry-id'),
      kind: el.querySelector('.tm-session-tree-kind')?.textContent ?? '',
      preview: el.querySelector('.tm-session-tree-preview')?.textContent ?? '',
      tone: el.querySelector('.tm-session-tree-dot')?.getAttribute('data-tm-tree-tone') ?? '',
      inPath: el.getAttribute('data-tm-tree-in-path'),
      leaf: el.textContent.includes('leaf'),
    })))
    check('树渲染 3 条真实 JSONL entry（会话信息 / USER / ASSISTANT）',
      rows.length === 3 && rows.some((r) => r.kind === 'USER') && rows.some((r) => r.kind === 'ASSISTANT')
      && rows.every((r) => !!r.id && !!r.tone && r.inPath === 'true'),
      JSON.stringify(rows.map((r) => ({ kind: r.kind, tone: r.tone }))))
    check('类型色标区分 user / assistant / meta，且当前 leaf 有徽标',
      rows.some((r) => r.tone === 'user') && rows.some((r) => r.tone === 'assistant')
      && rows.some((r) => r.tone === 'meta') && rows.filter((r) => r.leaf).length === 1)

    // 用户定调：父子连成串就是链表，链表上不存在展开折叠状态。
    const rail = await page.evaluate(() => ({
      depths: [...document.querySelectorAll('[data-tm-ai-tree-row]')]
        .map((el) => Number(el.getAttribute('data-tm-tree-rail-depth'))),
      lefts: [...document.querySelectorAll('.tm-session-tree-row-main')]
        .map((el) => Math.round(el.getBoundingClientRect().left)),
      toggles: document.querySelectorAll('[data-tm-ai-tree-fork-toggle], [data-tm-ai-tree-more-inline]').length,
      sideRows: document.querySelectorAll('[data-tm-ai-tree-row][data-tm-tree-side="true"]').length,
      moreRows: document.querySelectorAll('[data-tm-ai-tree-more]').length,
    }))
    check('单链 = 纯列表：全部对齐同一轨道，零折叠控件、零旁路、零分页',
      rail.depths.length === 3 && rail.depths.every((depth) => depth === 0)
      && new Set(rail.lefts).size === 1
      && rail.toggles === 0 && rail.sideRows === 0 && rail.moreRows === 0,
      JSON.stringify(rail))

    const summary = await page.evaluate(() => document.querySelector('[data-tm-ai-tree-summary]')?.textContent ?? '')
    check('顶部概览条显示条目 / 消息 / 分支点 / tokens / 成本',
      ['条目', '消息', '分支点', 'tokens', '成本'].every((word) => summary.includes(word)),
      summary.slice(0, 120))
    await shot(page, 'tree')

    // ===== B2. 分支图（lane）视图：单链 1 列、轨道模式、过滤只淡出不删行 =====
    await page.evaluate(() => document.querySelector('[data-tm-ai-tree-tab="lane"]')?.click())
    await sleep(350)
    const laneLinear = await page.evaluate(() => {
      const stage = document.querySelector('[data-tm-ai-tree-lane-stage]')
      const svg = document.querySelector('[data-tm-ai-tree-lane-svg]')
      const rows = [...document.querySelectorAll('[data-tm-ai-tree-lane-row]')]
      return {
        rows: rows.length,
        lanes: Number(stage?.getAttribute('data-tm-lane-lanes')),
        columns: [...new Set(rows.map((el) => el.getAttribute('data-tm-lane-column')))],
        svgPaths: svg?.querySelectorAll('path').length ?? 0,
        ticks: svg?.querySelectorAll('path[data-tm-lane-kind="tick"]').length ?? 0,
        elbows: svg?.querySelectorAll('path[data-tm-lane-kind="elbow"]').length ?? 0,
        stats: document.querySelector('[data-tm-ai-tree-lane-stats]')?.textContent ?? '',
        modes: [...document.querySelectorAll('[data-tm-ai-tree-lane-mode]')]
          .map((el) => el.getAttribute('data-tm-ai-tree-lane-mode')),
      }
    })
    check('分支图：单链 3 行全在 lane 0，只有同列竖线与 tick，没有肘形',
      laneLinear.rows === 3 && laneLinear.lanes === 1
      && laneLinear.columns.length === 1 && laneLinear.columns[0] === '0'
      && laneLinear.ticks === 3 && laneLinear.elbows === 0 && laneLinear.svgPaths >= 5
      && laneLinear.stats.includes('1 列')
      && laneLinear.modes.join(',') === 'hybrid,rail',
      JSON.stringify(laneLinear))

    await page.evaluate(() => document.querySelector('[data-tm-ai-tree-lane-mode="rail"]')?.click())
    await sleep(250)
    const railHeights = await page.evaluate(
      () => [...document.querySelectorAll('[data-tm-ai-tree-lane-row]')]
        .map((el) => Math.round(el.getBoundingClientRect().height)),
    )
    check('轨道模式把所有行压成等高细条',
      railHeights.length === 3 && new Set(railHeights).size === 1 && railHeights[0] <= 30,
      JSON.stringify(railHeights))

    await page.evaluate(() => document.querySelector('[data-tm-ai-tree-filter="userOnly"]')?.click())
    await sleep(250)
    const laneFiltered = await page.evaluate(() => ({
      rows: document.querySelectorAll('[data-tm-ai-tree-lane-row]').length,
      dimmed: document.querySelectorAll('[data-tm-ai-tree-lane-row][data-tm-lane-dimmed="true"]').length,
      paths: document.querySelectorAll('[data-tm-ai-tree-lane-svg] path').length,
    }))
    check('分支图过滤只淡出不删行，折线与 tick 保持完整',
      laneFiltered.rows === 3 && laneFiltered.dimmed === 2 && laneFiltered.paths >= 5,
      JSON.stringify(laneFiltered))

    await page.evaluate(() => document.querySelector('[data-tm-ai-tree-filter="all"]')?.click())
    await page.evaluate(() => document.querySelector('[data-tm-ai-tree-lane-mode="hybrid"]')?.click())
    await sleep(250)
    await page.evaluate(() => document.querySelectorAll('[data-tm-ai-tree-lane-row]')[1]?.click())
    await sleep(250)
    const laneDetail = await page.evaluate(() => ({
      detail: document.querySelector('[data-tm-ai-tree-detail]')?.textContent ?? '',
      preview: !!document.querySelector('[data-tm-ai-tree-lane-preview]'),
    }))
    check('点分支图行联动右栏详情；点主线节点不产生 checkout 预览态',
      laneDetail.detail.includes('条目详情') && !laneDetail.preview,
      JSON.stringify(laneDetail))
    await shot(page, 'lane')
    await page.evaluate(() => document.querySelector('[data-tm-ai-tree-tab="tree"]')?.click())
    await sleep(250)

    const footer = await page.evaluate(() => document.querySelector('[data-tm-ai-tree-footer]')?.textContent ?? '')
    check('底栏显示条目数 / tokens / 文件路径与「一期只读」声明',
      footer.includes('3 条') && footer.includes('36 tokens') && footer.includes('只读'),
      footer.slice(0, 160))

    // ===== C. 点选详情 + 按需取原始 JSON =====
    await page.evaluate(() => document.querySelectorAll('[data-tm-ai-tree-row]')[1]?.click())
    check('点树行后右栏显示条目详情（含 entry id）',
      await waitFor(page, () => {
        const text = document.querySelector('[data-tm-ai-tree-detail]')?.textContent ?? ''
        return text.includes('条目详情') && text.includes('entry id')
      }, 6000))
    await page.evaluate(() => document.querySelector('[data-tm-ai-tree-json-toggle]')?.click())
    check('展开原始 JSON 能按需读到该 entry 的完整内容',
      await waitFor(page, () => {
        const json = document.querySelector('[data-tm-ai-tree-entry-json]')?.textContent ?? ''
        return json.includes('"role": "user"') && json.includes('parentId')
      }, 8000))

    // ===== D. 过滤 / 搜索 =====
    await page.evaluate(() => document.querySelector('[data-tm-ai-tree-filter="userOnly"]')?.click())
    await sleep(300)
    const userOnly = await page.evaluate(() => [...document.querySelectorAll('[data-tm-ai-tree-row]')]
      .map((el) => el.querySelector('.tm-session-tree-kind')?.textContent ?? ''))
    check('「仅提问」过滤只留 USER（父节点降级为路径容器）',
      userOnly.length >= 1 && userOnly[userOnly.length - 1] === 'USER'
      && !userOnly.includes('ASSISTANT'), JSON.stringify(userOnly))

    await page.evaluate(() => document.querySelector('[data-tm-ai-tree-filter="all"]')?.click())
    await sleep(250)
    const noToggle = await page.evaluate(() => ({
      toggles: document.querySelectorAll('[data-tm-ai-tree-fork-toggle]').length,
      rows: document.querySelectorAll('[data-tm-ai-tree-row]').length,
    }))
    check('线性会话任何节点都没有子树折叠入口，切换过滤后仍是完整列表',
      noToggle.toggles === 0 && noToggle.rows === 3, JSON.stringify(noToggle))
    // 「请解释」只在中间那条 user 消息里：不命中的 assistant 后代隐藏，
    // 根节点作为 dimmed 路径容器保留 —— 同时覆盖搜索与过滤两种语义。
    await page.click('[data-tm-ai-tree-search]')
    await page.type('[data-tm-ai-tree-search]', '请解释')
    await sleep(300)
    const searched = await page.evaluate(() => ({
      count: document.querySelectorAll('[data-tm-ai-tree-row]').length,
      kinds: [...document.querySelectorAll('[data-tm-ai-tree-row]')]
        .map((el) => el.querySelector('.tm-session-tree-kind')?.textContent ?? ''),
      dimmed: [...document.querySelectorAll('[data-tm-ai-tree-row]')]
        .some((el) => el.getAttribute('data-tm-tree-dimmed') === 'true'),
    }))
    check('搜索忽略折叠、展开命中分支、隐藏不命中后代并保留路径容器',
      searched.count === 2 && searched.kinds.includes('USER')
      && !searched.kinds.includes('ASSISTANT') && searched.dimmed,
      JSON.stringify(searched))
    await clearSearch(page)

    // ===== E. 当前路径 / 原始 JSONL =====
    await page.evaluate(() => document.querySelector('[data-tm-ai-tree-tab="path"]')?.click())
    await sleep(250)
    const pathView = await page.evaluate(() => ({
      rows: document.querySelectorAll('[data-tm-ai-tree-row]').length,
      depths: [...document.querySelectorAll('[data-tm-ai-tree-row]')]
        .map((el) => Number(el.getAttribute('data-tm-tree-rail-depth'))),
      toggles: document.querySelectorAll('[data-tm-ai-tree-fork-toggle]').length,
      sideRows: document.querySelectorAll('[data-tm-ai-tree-row][data-tm-tree-side="true"]').length,
    }))
    check('「当前路径」视图只留 root → leaf 主线：全链、零缩进、零折叠、零旁路',
      pathView.rows === 3 && pathView.depths.every((depth) => depth === 0)
      && pathView.toggles === 0 && pathView.sideRows === 0,
      JSON.stringify(pathView))
    await page.evaluate(() => document.querySelector('[data-tm-ai-tree-tab="raw"]')?.click())
    await sleep(250)
    const raw = await page.evaluate(() => ({
      lines: document.querySelectorAll('.tm-session-tree-rawline').length,
      first: document.querySelector('.tm-session-tree-rawline')?.textContent ?? '',
    }))
    check('「原始 JSONL」按磁盘行号展示 header + 3 条 entry',
      raw.lines >= 4 && raw.first.includes('"type":"session"'), JSON.stringify(raw).slice(0, 180))
    await shot(page, 'raw')

    // 「原始 JSONL」必须和树视图共用同一组过滤 / 搜索状态（此前筛选点了没反应）。
    await page.evaluate(() => document.querySelector('[data-tm-ai-tree-filter="userOnly"]')?.click())
    await sleep(300)
    const rawFiltered = await page.evaluate(() => ({
      lines: document.querySelectorAll('.tm-session-tree-rawline').length,
      types: [...document.querySelectorAll('.tm-session-tree-rawline')]
        .map((el) => el.getAttribute('data-tm-tree-raw-type')),
      counter: document.querySelector('[data-tm-ai-tree-raw-count]')?.textContent ?? '',
    }))
    check('原始 JSONL 视图的「仅提问」过滤生效（行数收敛且只留 message 行）',
      rawFiltered.lines === 1 && rawFiltered.types.every((type) => type === 'message')
      && rawFiltered.counter.includes('显示 1'),
      JSON.stringify(rawFiltered))

    await page.evaluate(() => document.querySelector('[data-tm-ai-tree-filter="all"]')?.click())
    await page.click('[data-tm-ai-tree-search]')
    await page.type('[data-tm-ai-tree-search]', 'parentId')
    await sleep(300)
    const marks = await page.evaluate(() => document.querySelectorAll('.tm-session-tree-mark').length)
    check('原始 JSONL 搜索命中高亮', marks > 0, String(marks))
    await clearSearch(page)

    await page.evaluate(() => document.querySelector('[data-tm-ai-tree-tab="tree"]')?.click())

    // ===== F. 与 AI 设置互斥 / Esc =====
    await page.evaluate(() => document.querySelector('[data-tm-ai-settings-toggle]')?.click())
    check('打开 AI 设置时会话树自动收起（同一覆盖层互斥）',
      await waitFor(page, () => !!document.querySelector('[data-tm-ai-settings-window]')
        && !document.querySelector('[data-tm-ai-tree-window]'), 6000))
    await page.evaluate(() => document.querySelector('[data-tm-ai-settings-close]')?.click())
    await page.evaluate(() => document.querySelector('[data-tm-ai-tree-toggle]')?.click())
    check('关掉 AI 设置后会话树按钮仍可重新打开',
      await waitFor(page, () => !!document.querySelector('[data-tm-ai-tree-window]'), 6000))

    // ===== G. 运行期造真实三分叉：主线平铺 + 旁路头 + 树杈线 + 分页 + 收起 =====
    await seedTripleFork()
    await page.evaluate(() => document.querySelector('[data-tm-ai-tree-refresh]')?.click())
    await sleep(1000)
    const forkUi = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('[data-tm-ai-tree-row]')]
      const mainRows = rows.filter((el) => el.getAttribute('data-tm-tree-side') === 'false')
      const heads = [...document.querySelectorAll('[data-tm-ai-tree-row][data-tm-tree-side-head="true"]')]
      const toggle = document.querySelector('[data-tm-ai-tree-fork-toggle]')
      return {
        forkCount: document.querySelectorAll('[data-tm-ai-tree-fork-toggle]').length,
        forkLabel: toggle?.getAttribute('aria-label') ?? '',
        forkExpanded: toggle?.getAttribute('data-tm-tree-fork-expanded') ?? '',
        headCount: heads.length,
        headDepths: heads.map((el) => Number(el.getAttribute('data-tm-tree-rail-depth'))),
        headSides: heads.map((el) => el.getAttribute('data-tm-tree-side')),
        headLefts: heads.map((el) => Math.round(
          el.querySelector('.tm-session-tree-row-main')?.getBoundingClientRect().left ?? 0,
        )),
        forkTwigs: heads.map((el) => {
          const stem = getComputedStyle(el, '::before')
          const twig = getComputedStyle(el, '::after')
          return {
            // Electron 有页面缩放，声明的 2px 在 computed style 里可能是 1.6px，
            // 因此只校验「线确实被画出来」，不写死像素值。
            ok: stem.content !== 'none' && twig.content !== 'none'
              && parseFloat(stem.borderLeftWidth) >= 1.5
              && parseFloat(twig.borderTopWidth) >= 1.5
              && parseFloat(twig.width) >= 10,
            stemContent: stem.content,
            stemWidth: stem.borderLeftWidth,
            twigContent: twig.content,
            twigWidth: twig.borderTopWidth,
            twigRealWidth: twig.width,
          }
        }),
        mainCount: mainRows.length,
        mainDepths: mainRows.map((el) => Number(el.getAttribute('data-tm-tree-rail-depth'))),
        sideCount: rows.filter((el) => el.getAttribute('data-tm-tree-side') === 'true').length,
        moreCount: document.querySelectorAll('[data-tm-ai-tree-more]').length,
        moreLabel: document.querySelector('[data-tm-ai-tree-more-btn]')?.textContent ?? '',
        summary: document.querySelector('[data-tm-ai-tree-summary]')?.textContent ?? '',
      }
    })
    check('三分叉 = 1 条主线 + 2 个旁路头，主线不缩进且分叉点默认展开',
      forkUi.forkCount === 1 && forkUi.forkExpanded === 'true'
      && forkUi.forkLabel.includes('2 条旁路')
      && forkUi.headCount === 2
      && forkUi.headDepths.every((depth) => depth === 1)
      && forkUi.headSides.every((side) => side === 'true')
      && new Set(forkUi.headLefts).size === 1
      && forkUi.mainCount >= 3 && forkUi.mainDepths.every((depth) => depth === 0)
      && forkUi.sideCount === 2 && forkUi.summary.includes('处分叉'),
      JSON.stringify(forkUi))
    check('每个旁路头都有一条从父节点分出的树杈线',
      forkUi.forkTwigs.length === 2 && forkUi.forkTwigs.every((item) => item.ok),
      JSON.stringify(forkUi.forkTwigs))
    check('旁路默认只露首条，长旁路下方给出「查看更多 10 条」',
      forkUi.moreCount === 1 && forkUi.moreLabel.includes('10 条'),
      forkUi.moreLabel)
    await shot(page, 'fork')

    // 每次「查看更多」+10：两个头各 1 条 → 长旁路再给 10 条 → 共 12 条旁路行。
    await page.evaluate(() => document.querySelector('[data-tm-ai-tree-more-btn]')?.click())
    await sleep(300)
    const paged = await page.evaluate(() => ({
      sideRows: document.querySelectorAll('[data-tm-ai-tree-row][data-tm-tree-side="true"]').length,
      mainRows: [...document.querySelectorAll('[data-tm-ai-tree-row]')]
        .filter((el) => el.getAttribute('data-tm-tree-side') === 'false').length,
      moreLabel: document.querySelector('[data-tm-ai-tree-more-btn]')?.textContent ?? '',
    }))
    check('点击「查看更多」一次多给 10 条，主线行数不受影响',
      paged.sideRows === 12 && paged.mainRows >= 3,
      JSON.stringify(paged))
    await shot(page, 'fork-paged')

    // 收起分叉点只藏旁路：主线一条都不能少。
    await page.evaluate(() => document.querySelector('[data-tm-ai-tree-fork-toggle]')?.click())
    await sleep(300)
    const collapsed = await page.evaluate(() => ({
      mainRows: [...document.querySelectorAll('[data-tm-ai-tree-row]')]
        .filter((el) => el.getAttribute('data-tm-tree-side') === 'false').length,
      sideRows: document.querySelectorAll('[data-tm-ai-tree-row][data-tm-tree-side="true"]').length,
      moreCount: document.querySelectorAll('[data-tm-ai-tree-more]').length,
      expanded: document.querySelector('[data-tm-ai-tree-fork-toggle]')?.getAttribute('data-tm-tree-fork-expanded'),
    }))
    check('收起分叉点只隐藏旁路，主线一条不少',
      collapsed.mainRows >= 3 && collapsed.sideRows === 0
      && collapsed.moreCount === 0 && collapsed.expanded === 'false',
      JSON.stringify(collapsed))

    // ===== H. 分支图在三分叉下：多列 + 肘形 + checkout 只做视觉预览 =====
    await page.evaluate(() => document.querySelector('[data-tm-ai-tree-tab="lane"]')?.click())
    await sleep(400)
    const laneFork = await page.evaluate(() => {
      const stage = document.querySelector('[data-tm-ai-tree-lane-stage]')
      const svg = document.querySelector('[data-tm-ai-tree-lane-svg]')
      const rows = [...document.querySelectorAll('[data-tm-ai-tree-lane-row]')]
      return {
        lanes: Number(stage?.getAttribute('data-tm-lane-lanes')),
        segments: Number(stage?.getAttribute('data-tm-lane-segments')),
        rows: rows.length,
        columns: [...new Set(rows.map((el) => el.getAttribute('data-tm-lane-column')))],
        elbows: svg?.querySelectorAll('path[data-tm-lane-kind="elbow"]').length ?? 0,
        headDots: svg?.querySelectorAll('circle[data-tm-lane-head="true"]').length ?? 0,
      }
    })
    check('三分叉在分支图里开出 ≥2 列、画出肘形折线，且只有一个 head',
      laneFork.lanes >= 2 && laneFork.segments >= 2
      && laneFork.columns.length >= 2 && laneFork.elbows >= 2
      && laneFork.headDots === 1 && laneFork.rows >= 15,
      JSON.stringify(laneFork))

    const beforePreview = await page.evaluate(
      () => [...document.querySelectorAll('[data-tm-ai-tree-lane-row]')]
        .map((el) => el.getAttribute('data-tm-lane-column')),
    )
    await page.evaluate(() => document.querySelector(
      '[data-tm-ai-tree-lane-row][data-tm-lane-active="false"]',
    )?.click())
    await sleep(350)
    const previewUi = await page.evaluate(() => ({
      hint: document.querySelector('[data-tm-ai-tree-lane-preview]')?.textContent ?? '',
      reset: !!document.querySelector('[data-tm-ai-tree-lane-reset]'),
      activeCols: [...document.querySelectorAll('[data-tm-ai-tree-lane-row][data-tm-lane-active="true"]')]
        .map((el) => el.getAttribute('data-tm-lane-column')),
      headDots: document.querySelectorAll('circle[data-tm-lane-head="true"][data-tm-lane-active="true"]').length,
      detail: document.querySelector('[data-tm-ai-tree-detail]')?.textContent ?? '',
    }))
    check('checkout 只做视觉预览：旁支变主线回到最左列，右栏详情仍联动、真实 head 不变',
      previewUi.hint.includes('预览分支') && previewUi.hint.includes('不影响会话')
      && previewUi.reset && previewUi.activeCols.length > 0
      && previewUi.activeCols.every((col) => col === '0')
      && previewUi.headDots === 1 && previewUi.detail.includes('条目详情'),
      JSON.stringify(previewUi))
    await shot(page, 'lane-fork')

    await page.evaluate(() => document.querySelector('[data-tm-ai-tree-lane-reset]')?.click())
    await sleep(300)
    const restored = await page.evaluate(() => ({
      hint: !!document.querySelector('[data-tm-ai-tree-lane-preview]'),
      cols: [...document.querySelectorAll('[data-tm-ai-tree-lane-row]')]
        .map((el) => el.getAttribute('data-tm-lane-column')),
    }))
    check('「回到当前」恢复真实 head 的列分配',
      !restored.hint && JSON.stringify(restored.cols) === JSON.stringify(beforePreview),
      JSON.stringify(restored))
    await page.evaluate(() => document.querySelector('[data-tm-ai-tree-tab="tree"]')?.click())
    await sleep(250)

    await page.keyboard.press('Escape')
    check('Esc 关闭会话树窗口',
      await waitFor(page, () => !document.querySelector('[data-tm-ai-tree-window]'), 6000))
    check('关闭后左栏对话仍可用',
      await page.evaluate(() => !!document.querySelector('[data-tm-ai-agent-panel]')))

    check('全流程零未捕获渲染异常', pageErrors.length === 0, JSON.stringify(pageErrors.slice(0, 3)))
  } finally {
    browser.disconnect()
    spawned.kill()
  }

  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
  if (failed.length) {
    console.log('FAILED: ' + failed.map((f) => f.name).join(' | '))
    process.exitCode = 1
  } else {
    console.log('SESSION_TREE_GUI_VERIFIED')
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
