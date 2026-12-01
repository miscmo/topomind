/**
 * 「节点正文文档」端到端 GUI 冒烟。
 *
 * 用法（项目根目录执行）：
 *   node scripts/verify-node-body-gui.mjs
 *
 * 行为：
 *   - 独立 CDP 端口 9243 + 独立临时工作区 + 独立 Electron profile，绝不复用 9222。
 *   - 每次运行重建最小知识库：一个没有任何文档的节点，用来验证「首次创建」这条
 *     最容易断掉的链路（懒创建的入口不能藏在只有创建后才出现的正文区里）。
 *
 * 覆盖：初始无正文区 → 右键常驻入口 → 懒创建并写回 _graph.json → 节点出现
 *       只读正文区与「编辑」按钮 → 右栏打开同一篇文档 → 文档列表置顶徽标 →
 *       右栏输入保存后节点预览单向刷新 → reload 后按落盘指针恢复。
 */
import puppeteer from 'puppeteer'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.TOPOMIND_CDP_PORT || 9243)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-gui-node-body')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = '正文测试库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const GRAPH_FILE = path.join(KB_DIR, '_graph.json')
const DOCS_DIR = path.join(KB_DIR, 'body-node', '_docs')
const TREE_FILE = path.join(DOCS_DIR, 'tree.json')
const NODE_ID = 'body-node'
const MARKER = 'NODE_BODY_SYNC_MARKER_8848'

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readGraph = () => JSON.parse(fs.readFileSync(GRAPH_FILE, 'utf8'))

function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}

function setupWorkDir() {
  if (!ROOT.includes('tm-gui-node-body')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  for (const d of [path.join(WORKDIR, 'kbs'), path.join(WORKDIR, 'logs')]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(WORKDIR, '_config.json'), JSON.stringify({ version: 1 }), 'utf8')
  fs.mkdirSync(KB_DIR, { recursive: true })
  fs.writeFileSync(GRAPH_FILE, JSON.stringify({
    children: { [NODE_ID]: { name: '正文节点', kind: 'knowledge' } },
    edges: [], zoom: 1, pan: { x: 0, y: 0 },
  }, null, 2), 'utf8')
  // 空 manifest：节点没有任何文档，强制走「新建主文档」分支而非复用分支。
  fs.mkdirSync(DOCS_DIR, { recursive: true })
  fs.writeFileSync(TREE_FILE, JSON.stringify({ version: 2, documents: {} }, null, 2), 'utf8')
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

async function waitForGraph(fn, timeout = 12000) {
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
    localStorage.removeItem('topomind_node_tree_expanded_v2')
    // 文档列表侧栏产品默认折叠；本用例要断言「节点正文」徽标，夹具里显式展开。
    localStorage.setItem('topomind_detail_sidebar_collapsed', 'false')
  }, WORKDIR)
  await page.reload({ waitUntil: 'networkidle2' })
  await sleep(2200)
  await page.evaluate((name) => {
    const els = [...document.querySelectorAll('*')].filter((e) =>
      e.children.length === 0 && (e.textContent || '').includes(name))
    if (els.length) els[0].parentElement?.click()
  }, KB_NAME)
  return waitFor(page, () => !!document.querySelector('.react-flow__node[data-id="body-node"]'), 12000)
}

/** 与 verify-linked-documents-gui.mjs 同款：合成 contextmenu 走 React Flow 的 onNodeContextMenu。 */
async function openNodeMenu(page) {
  await page.evaluate((id) => {
    const n = document.querySelector(`.react-flow__node[data-id="${id}"]`)
    if (!n) return
    const r = n.getBoundingClientRect()
    n.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, button: 2, buttons: 2,
      clientX: Math.round(r.x + r.width / 2), clientY: Math.round(r.y + r.height / 2),
    }))
  }, NODE_ID)
  await sleep(450)
}

async function main() {
  setupWorkDir()
  const { spawned } = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    const page = await findRendererPage(browser)

    check('隔离测试库构造完成', fs.existsSync(GRAPH_FILE) && fs.existsSync(TREE_FILE))
    check('进入工作空间并渲染测试节点', await enterWorkspace(page))

    const initial = await page.evaluate(() => ({
      hasBody: !!document.querySelector('[data-tm-node-body]'),
      hasEdit: !!document.querySelector('[data-tm-node-body-edit]'),
    }))
    const graphBefore = readGraph()
    check('初始节点没有正文区（懒创建，不给历史节点凭空造文档）',
      !initial.hasBody && !initial.hasEdit && !graphBefore.children[NODE_ID]?.primaryDocumentId,
      JSON.stringify({ initial, pointer: graphBefore.children[NODE_ID]?.primaryDocumentId ?? null }))

    await openNodeMenu(page)
    const labels = await page.evaluate(() =>
      [...document.querySelectorAll('[data-tm-context-menu-label]')]
        .map((e) => e.getAttribute('data-tm-context-menu-label')))
    check('节点右键菜单含常驻的「添加节点正文并编辑」',
      labels.includes('添加节点正文并编辑'), JSON.stringify(labels))

    const clicked = await page.evaluate(() => {
      const btn = document.querySelector('[data-tm-context-menu-label="添加节点正文并编辑"]')
      if (!btn) return false
      btn.click()
      return true
    })
    check('右键入口可点击', clicked)

    const bodyReady = await waitFor(page, () =>
      !!document.querySelector('[data-tm-node-body]') && !!document.querySelector('[data-tm-node-body-edit]'), 12000)
    // 右栏编辑器是异步挂载的：正文区出现时 .bn-editor 可能还没进 DOM。
    const editorReady = await waitFor(page, () => !!document.querySelector('.bn-editor'), 10000)
    const domAfter = await page.evaluate(() => ({
      docId: document.querySelector('[data-tm-node-body-document-id]')?.getAttribute('data-tm-node-body-document-id') || '',
      bodyCount: document.querySelectorAll('[data-tm-node-body]').length,
      hasEditor: !!document.querySelector('.bn-editor'),
    }))
    check('点击后出现节点正文区与「编辑」按钮，右栏打开同一篇文档',
      bodyReady && editorReady && domAfter.docId.startsWith('doc_') && domAfter.bodyCount === 1,
      JSON.stringify({ ...domAfter, bodyReady, editorReady }))
    const docId = domAfter.docId

    // 首次创建后、尚未在右栏输入任何内容时，只读预览也必须结束加载态。
    // 只读内容靠 storage.readTopoDocument 主动拉取，不能只等右栏 autosave 救场。
    await sleep(1200)
    const firstPreviewText = await page.evaluate(() =>
      document.querySelector('[data-tm-node-body]')?.textContent || '')
    check('首次创建后正文预览不卡在「正在加载」',
      !!firstPreviewText && !firstPreviewText.includes('正在加载节点正文'),
      JSON.stringify(firstPreviewText.slice(0, 140)))

    // 1:1 基准下 100% 的 viewport 就是 scale(1)，补偿值应为 1；正文预览靠
    // --tm-screen-comp 抵消 viewport + 视觉壳两层 transform，rect/offset 比值应回到 1。
    const screenMetrics = await page.evaluate(() => {
      const layer = document.querySelector('[data-tm-node-body-screen]')
      const body = document.querySelector('[data-tm-node-body]')
      if (!layer || !body) return null
      const r = layer.getBoundingClientRect()
      const b = body.getBoundingClientRect()
      return {
        ratio: Number((r.width / Math.max(1, layer.offsetWidth)).toFixed(4)),
        layerW: Number(r.width.toFixed(1)), bodyW: Number(b.width.toFixed(1)),
        layerH: Number(r.height.toFixed(1)), bodyH: Number(b.height.toFixed(1)),
      }
    })
    check('节点正文按屏幕像素 1:1 渲染（100% 基准下补偿为 1）',
      !!screenMetrics && Math.abs(screenMetrics.ratio - 1) < 0.06,
      JSON.stringify(screenMetrics))
    check('屏幕补偿层不溢出正文区（锚点壳与 fitView 不受影响）',
      !!screenMetrics
        && Math.abs(screenMetrics.layerW - screenMetrics.bodyW) < 2
        && Math.abs(screenMetrics.layerH - screenMetrics.bodyH) < 2,
      JSON.stringify(screenMetrics))

    const persisted = await waitForGraph(() =>
      readGraph().children[NODE_ID]?.primaryDocumentId === docId)
    const graphAfter = readGraph().children[NODE_ID]
    check('primaryDocumentId 落盘到 _graph.json 且与 DOM 指针一致',
      persisted && docId.startsWith('doc_'), JSON.stringify(graphAfter))

    const tree = JSON.parse(fs.readFileSync(TREE_FILE, 'utf8'))
    const docMeta = tree.documents?.[docId]
    check('主文档是 _docs 里一篇普通 smart 文档',
      !!docMeta && docMeta.type === 'smart', JSON.stringify(docMeta ?? null))

    await waitFor(page, () =>
      [...document.querySelectorAll('[data-tm-document-node-body-badge]')]
        .some((e) => (e.textContent || '').trim() === '节点正文'), 8000)
    const badge = await page.evaluate(() =>
      [...document.querySelectorAll('[data-tm-document-node-body-badge]')]
        .some((e) => (e.textContent || '').trim() === '节点正文'))
    const badgeDebug = await page.evaluate(() => ({
      badgeCount: document.querySelectorAll('[data-tm-document-node-body-badge]').length,
      rightPanel: !!document.querySelector('.right-panel-container'),
      rows: [...document.querySelectorAll('[role="treeitem"]')]
        .map((e) => (e.textContent || '').trim()).slice(0, 8),
    }))
    check('右栏文档列表出现「节点正文」标记', badge, JSON.stringify(badgeDebug))

    const editor = await page.$('.bn-editor[contenteditable="true"]')
    check('右栏主编辑器可输入', !!editor)
    if (editor) {
      await editor.click()
      await page.keyboard.type(MARKER)
      await sleep(900)
      await page.evaluate(() => document.querySelector('.bn-editor')?.blur?.())
      await sleep(4500)
      const docFile = path.join(DOCS_DIR, `${docId}.tdoc.json`)
      const saved = fs.existsSync(docFile) && fs.readFileSync(docFile, 'utf8').includes(MARKER)
      const preview = await page.evaluate(() =>
        document.querySelector('[data-tm-node-body-preview]')?.textContent || '')
      check('右栏保存后节点只读预览单向刷新',
        saved && preview.includes(MARKER),
        JSON.stringify({ saved, preview: preview.slice(0, 120) }))

      // 标题层级回归：右栏用 markdown 快捷键插入 H1。节点只读镜像现在与编辑器
      // 共用同一个 BlockNote DOM + 同一份 SmartDocumentEditor.css，所以不仅
      // 「标题/正文」比值要一致，绝对字号也必须逐像素相同（16px -> 28px）。
      // 用 Selection API 把光标钉在编辑器末尾再另起一块：直接 editor.click()
      // 会落在 MARKER 中间，后续 Enter 会把标记文本劈成两半，干扰刷新断言。
      await page.evaluate(() => {
        const editable = document.querySelector('.bn-editor[contenteditable="true"]')
        if (!editable) return
        editable.focus()
        const range = document.createRange()
        range.selectNodeContents(editable)
        range.collapse(false)
        const sel = window.getSelection()
        sel?.removeAllRanges()
        sel?.addRange(range)
      })
      await page.keyboard.press('Enter')
      await page.keyboard.type('# 标题层级校验')
      await sleep(900)
      await page.evaluate(() => document.querySelector('.bn-editor')?.blur?.())
      await sleep(4500)
      const headingRatio = await page.evaluate(() => {
        const px = (el) => (el ? parseFloat(getComputedStyle(el).fontSize) : NaN)
        // 两边现在都带 .smart-document-content，必须用「可写 / 只读」区分实例。
        const editorBody = document.querySelector('.bn-editor[contenteditable="true"].bn-default-styles')
        const editorHeading = editorBody?.querySelector('.bn-block-content[data-content-type="heading"]')
        const previewBody = document.querySelector('[data-tm-node-body-preview] .bn-editor.bn-default-styles')
        const previewHeading = document.querySelector('[data-tm-node-body-preview] .bn-block-content[data-content-type="heading"]')
        return {
          editorBodyPx: px(editorBody),
          editorHeadingPx: px(editorHeading),
          editorRatio: Number((px(editorHeading) / px(editorBody)).toFixed(3)),
          previewBodyPx: px(previewBody),
          previewHeadingPx: px(previewHeading),
          previewRatio: Number((px(previewHeading) / px(previewBody)).toFixed(3)),
          hasEditorH1: !!editorHeading?.querySelector('h1'),
          hasPreviewH1: !!previewHeading?.querySelector('h1'),
          hasLegacyProjection: !!document.querySelector('[data-tm-node-body-heading]'),
        }
      })
      check('节点预览 H1 字号与右栏编辑器逐像素一致（同一 DOM + 同一 CSS）',
        headingRatio.hasEditorH1 && headingRatio.hasPreviewH1
          && !headingRatio.hasLegacyProjection
          && headingRatio.previewHeadingPx > headingRatio.previewBodyPx * 1.2
          && Math.abs(headingRatio.editorRatio - headingRatio.previewRatio) < 0.08
          && Math.abs(headingRatio.editorBodyPx - headingRatio.previewBodyPx) < 0.5
          && Math.abs(headingRatio.editorHeadingPx - headingRatio.previewHeadingPx) < 0.5,
        JSON.stringify(headingRatio))
    }

    // 对齐回归：把已落盘 H1 的 textAlignment 改成 center 后重载。手写 DOM 投影
    // 时代这里根本没有对齐分支，居中永远不会生效；官方序列化器会原样输出
    // data-text-alignment，编辑器的 [data-text-alignment="center"] CSS 随即生效。
    const docFileForAlign = path.join(DOCS_DIR, `${docId}.tdoc.json`)
    if (fs.existsSync(docFileForAlign)) {
      const persistedContent = JSON.parse(fs.readFileSync(docFileForAlign, 'utf8'))
      const headingBlock = (persistedContent.blocks || []).find((b) => b && b.type === 'heading')
      if (headingBlock) {
        headingBlock.props = { ...(headingBlock.props || {}), textAlignment: 'center' }
        fs.writeFileSync(docFileForAlign, JSON.stringify(persistedContent))
      }
    }

    await enterWorkspace(page)
    await waitFor(page, () => !!document.querySelector('[data-tm-node-body]'), 8000)
    const afterReload = await page.evaluate(() => ({
      hasBody: !!document.querySelector('[data-tm-node-body]'),
      docId: document.querySelector('[data-tm-node-body-document-id]')?.getAttribute('data-tm-node-body-document-id') || '',
    }))
    check('刷新后按落盘指针恢复正文区',
      afterReload.hasBody && afterReload.docId === docId, JSON.stringify(afterReload))
    await sleep(1200)
    const reloadPreviewText = await page.evaluate(() =>
      document.querySelector('[data-tm-node-body]')?.textContent || '')
    check('刷新后正文预览能独立读到已落盘正文',
      reloadPreviewText.includes(MARKER) && !reloadPreviewText.includes('正在加载节点正文'),
      JSON.stringify(reloadPreviewText.slice(0, 140)))

    const alignment = await page.evaluate(() => {
      const root = document.querySelector('[data-tm-node-body-preview]')
      const marked = root?.querySelector('[data-text-alignment="center"]')
      const heading = root?.querySelector('.bn-block-content[data-content-type="heading"]')
      const h1 = heading?.querySelector('h1')
      return {
        hasBnEditor: !!root?.querySelector('.bn-editor.bn-default-styles'),
        hasHeadingBlock: !!heading,
        hasLegacyProjection: !!root?.querySelector('[data-tm-node-body-heading]'),
        attr: marked?.getAttribute('data-text-alignment') || '',
        markedAlign: marked ? getComputedStyle(marked).textAlign : '',
        headingAlign: heading ? getComputedStyle(heading).textAlign : '',
        h1Align: h1 ? getComputedStyle(h1).textAlign : '',
        previewText: (root?.textContent || '').slice(0, 80),
      }
    })
    check('节点预览复用编辑器 DOM 结构（bn-editor / bn-block-content，无手写投影残留）',
      alignment.hasBnEditor && alignment.hasHeadingBlock && !alignment.hasLegacyProjection,
      JSON.stringify(alignment))
    check('标题居中在节点预览生效（官方序列化器透传 data-text-alignment）',
      alignment.attr === 'center'
        && [alignment.markedAlign, alignment.headingAlign, alignment.h1Align].includes('center'),
      JSON.stringify(alignment))

    // 补偿量由 GraphCanvas 按连续 zoomLevel 写入，档位变化后必须跟着更新。
    await page.evaluate(() => {
      document.querySelector('[data-tm-canvas-zoom-percent]')?.__tmZoomTo?.(80)
    })
    await sleep(900)
    const zoomedRatio = await page.evaluate(() => {
      const layer = document.querySelector('[data-tm-node-body-screen]')
      if (!layer) return null
      const r = layer.getBoundingClientRect()
      return Number((r.width / Math.max(1, layer.offsetWidth)).toFixed(4))
    })
    check('缩到 80% 后正文仍保持屏幕像素 1:1',
      zoomedRatio !== null && Math.abs(zoomedRatio - 1) < 0.06,
      JSON.stringify({ zoomedRatio }))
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
    console.log('NODE_BODY_GUI_VERIFIED')
  }
}

main().catch((e) => {
  console.error('GUI_VERIFY_ERROR', e)
  process.exitCode = 1
})
