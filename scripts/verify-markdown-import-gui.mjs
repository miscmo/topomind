/**
 * Markdown → 智能文档导入 真机 GUI 回归（独立临时工作区 / Electron profile / CDP 9264）。
 *
 * 原生文件选择框 CDP 无法操作，因此走与 HTML 导入同款的 sourcePaths 夹具：
 * 在页面里设置 window.__tmMarkdownImportSourcePaths 后点右键菜单，
 * 校验 / 转换 / 落盘链路与用户实际操作完全一致。
 *
 * 覆盖：取文件 IPC 边界 → 页面内校验与 BlockNote 真转换 → 菜单新入口 →
 *   smart 文档落盘（schema / blocks / 块 id）→ 编辑器可编辑可保存 →
 *   致命格式错误中止整批且不写盘 → HTML 只读导入入口不受影响。
 */
import puppeteer from 'puppeteer'
import fs from './lib/db-gui-fs.mjs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { importLegacyWorkspace } from './legacy/migrate-legacy.js'
import { closeAllDatabases } from '../electron/db/connection.js'

const PORT = Number(process.env.TOPOMIND_MARKDOWN_IMPORT_CDP_PORT || 9264)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-markdown-import-gui-e2e')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = 'Markdown导入测试库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const CARD_DIR = path.join(KB_DIR, 'plain-a')
const DOCS_DIR = path.join(CARD_DIR, '_docs')
const CARD_PATH = `${KB_NAME}/plain-a`
const NODE_ID = 'plain-a'
const TREE_PATH = path.join(DOCS_DIR, 'tree.json')

const GOOD_MD = `# 导入标题

普通段落，含 **加粗** 和 [链接](https://example.com)。

- 项目一
- 项目二
1. 有序项

\`\`\`js
const answer = 42
\`\`\`

| 名称 | 值 | 备注 |
| --- | --- | --- |
| A | 1 | 首行 |

> 引用内容
`
// 紧凑写法 + 缩进围栏 + 错列表格 + CRLF：全部应被兼容，且不能丢正文。
const COMPAT_MD = '\uFEFF#紧凑标题\r\n-紧凑项\r\n| 列1 | 列2 |\r\n| --- | --- |\r\n| 值1 | 值2 | 多一列 |\r\n'
const BAD_MD = '# 坏文件\n\n```js\nconst broken = true\n'
const BIG_PATH = path.join(ROOT, 'oversize.md')
const TXT_PATH = path.join(ROOT, 'wrong.txt')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const readJson = (filePath) => JSON.parse(fs.readFileSync(filePath, 'utf8'))
const treeItems = () => (fs.existsSync(TREE_PATH) ? Object.values(readJson(TREE_PATH).documents) : [])

function setup() {
  if (!ROOT.includes('tm-markdown-import-gui-e2e')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  for (const d of ['kbs', 'logs']) fs.mkdirSync(path.join(WORKDIR, d), { recursive: true })
  fs.mkdirSync(path.join(WORKDIR, '.trash'), { recursive: true })
  fs.mkdirSync(CARD_DIR, { recursive: true })
  fs.writeFileSync(path.join(WORKDIR, '_config.json'), JSON.stringify({ version: 1 }), 'utf8')
  fs.writeFileSync(path.join(KB_DIR, '_graph.json'), JSON.stringify({
    children: { 'plain-a': { name: '普通节点 A', kind: 'knowledge', x: 80, y: 80 } },
    edges: [], zoom: 1, pan: { x: 0, y: 0 },
  }, null, 2), 'utf8')
  fs.writeFileSync(path.join(ROOT, 'good.md'), GOOD_MD, 'utf8')
  fs.writeFileSync(path.join(ROOT, 'compat.md'), COMPAT_MD, 'utf8')
  fs.writeFileSync(path.join(ROOT, 'broken.md'), BAD_MD, 'utf8')
  fs.writeFileSync(TXT_PATH, 'not markdown', 'utf8')
  fs.writeFileSync(BIG_PATH, Buffer.alloc(9 * 1024 * 1024, 0x61))
  // 旧档自动迁移已从运行时下线：夹具显式调用归档的离线迁移器把造好的目录导入 SQLite。
  importLegacyWorkspace(WORKDIR)
  closeAllDatabases()
}

async function cdpReachable() {
  try {
    return (await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1200) })).ok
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
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows'], { cwd: process.cwd(), env, stdio: 'ignore' })
  for (let i = 0; i < 60; i += 1) {
    if (await cdpReachable()) return spawned
    await sleep(500)
  }
  spawned.kill()
  throw new Error('Electron 调试端口未就绪: ' + CDP_URL)
}

async function waitFor(page, fn, arg, timeout = 10000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await page.evaluate(fn, arg)) return true
    await sleep(200)
  }
  return false
}

async function findRendererPage(browser) {
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    for (const candidate of await browser.pages()) {
      try { if (candidate.url().includes('index.html')) return candidate } catch { /* not ready */ }
    }
    await sleep(300)
  }
  throw new Error('找不到 renderer 页面')
}

async function enterWorkspace(page) {
  await page.setViewport({ width: 1400, height: 900 })
  await page.evaluate((dir) => {
    localStorage.setItem('topomind_last_workspace', dir)
    localStorage.setItem('topomind_recent_workspaces', JSON.stringify([{ path: dir, lastOpened: Date.now() }]))
    localStorage.setItem('topomind_detail_sidebar_collapsed', 'false')
  }, WORKDIR)
  await page.reload({ waitUntil: 'networkidle2' })
  await sleep(2200)
  const hasNode = () => !!document.querySelector('.react-flow__node[data-id="plain-a"]')
  for (let i = 0; i < 3; i += 1) {
    if (await waitFor(page, hasNode, null, 2500)) break
    await page.evaluate((name) => {
      const els = [...document.querySelectorAll('*')].filter((e) =>
        e.children.length === 0 && (e.textContent || '').includes(name))
      if (els.length) els[0].parentElement?.click()
    }, KB_NAME)
    await sleep(1100)
  }
  return waitFor(page, hasNode, null, 12000)
}

async function openDetailWorkspace(page) {
  await page.evaluate((id) => {
    const node = document.querySelector(`.react-flow__node[data-id="${id}"]`)
    if (!node) return
    const r = node.getBoundingClientRect()
    node.dispatchEvent(new MouseEvent('click', {
      bubbles: true, cancelable: true, button: 0, buttons: 1,
      clientX: Math.round(r.x + r.width / 2), clientY: Math.round(r.y + r.height / 2),
    }))
  }, NODE_ID)
  await sleep(400)
  const iconSelector = `.react-flow__node[data-id="${NODE_ID}"] [data-tm-doc-icon="${NODE_ID}"]`
  const iconBox = await page.evaluate((selector) => {
    const btn = document.querySelector(selector)
    if (!btn) return null
    const r = btn.getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  }, iconSelector)
  if (iconBox) {
    await page.evaluate((selector) => document.querySelector(selector)?.click(), iconSelector)
    await sleep(500)
    if (!await waitFor(page, () => !!document.querySelector('[data-document-sidebar-root]'), null, 3000)) {
      await page.mouse.click(iconBox.x, iconBox.y)
      await sleep(600)
    }
  } else {
    await page.keyboard.down('Control')
    await page.keyboard.press('Tab')
    await page.keyboard.up('Control')
    await sleep(500)
  }
  return waitFor(page, () => !!document.querySelector('[data-document-sidebar-root]')
    && !!document.querySelector('#detail-panel'), null, 12000)
}

async function invoke(page, channel, ...args) {
  return page.evaluate(async ({ channel, args }) => {
    try {
      return { ok: true, value: await window.electronAPI.invoke(channel, ...args) }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }, { channel, args })
}

/** 右键文档列表空白处 → 展开「导入」子菜单（分两步：React 状态更新需要一帧）。 */
async function openImportSubmenu(page) {
  await page.evaluate(() => {
    const root = document.querySelector('[data-document-sidebar-root]')
    root?.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, button: 2, buttons: 2, clientX: 300, clientY: 400,
    }))
  })
  await sleep(350)
  const box = await page.evaluate(() => {
    const buttons = [...document.querySelectorAll('#document-context-menu button')]
    const target = buttons.find((b) => (b.textContent || '').trim() === '导入')
    if (!target) return null
    target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    const r = target.getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  })
  if (box) await page.mouse.move(box.x, box.y)
  await sleep(300)
  return Boolean(box)
}

/** 右键文档列表空白处 → 展开「导入」子菜单 → 点击指定导入项。 */
async function clickImportMenuItem(page, action) {
  await openImportSubmenu(page)
  const clicked = await page.evaluate((item) => {
    const btn = document.querySelector(`[data-tm-doc-import-item="${item}"]`)
    if (!btn) return false
    btn.click()
    return true
  }, action)
  await sleep(300)
  return clicked
}

async function main() {
  setup()
  const spawned = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    const page = await findRendererPage(browser)
    check('进入隔离工作空间并渲染测试节点', await enterWorkspace(page))
    const uiReady = await openDetailWorkspace(page)
    check('右栏详情与文档列表侧栏正常挂载', uiReady)

    // ---- 1. 取文件 IPC：只读文本、边界拒绝 ----
    const goodPath = path.join(ROOT, 'good.md')
    const read = await invoke(page, 'db:readLocalMarkdownFiles', WORKDIR, CARD_PATH,
      { parentId: null, sourcePaths: [goodPath] })
    check('主进程返回 Markdown 源文本与文件名标题',
      read.ok && read.value?.files?.length === 1
      && read.value.files[0].title === 'good'
      && read.value.files[0].text.includes('# 导入标题'),
      JSON.stringify(read).slice(0, 220))
    check('取文件阶段完全不落盘', !fs.existsSync(TREE_PATH))
    const badType = await invoke(page, 'db:readLocalMarkdownFiles', WORKDIR, CARD_PATH,
      { parentId: null, sourcePaths: [TXT_PATH] })
    const oversize = await invoke(page, 'db:readLocalMarkdownFiles', WORKDIR, CARD_PATH,
      { parentId: null, sourcePaths: [BIG_PATH] })
    check('非法扩展名 / 超过 8MB 被拒绝',
      !badType.ok && /不支持的文件类型/.test(badType.error)
      && !oversize.ok && /MB 上限/.test(oversize.error),
      JSON.stringify({ badType, oversize }).slice(0, 220))

    // ---- 2. 页面内真转换：headless BlockNote editor ----
    // 转换器已改为按需 chunk（不拖进 GraphPage 主包）：先让页面动态加载模块挂上探针。
    await page.evaluate(async () => {
      if (typeof window.__tmLoadMarkdownImportProbe === 'function') {
        await window.__tmLoadMarkdownImportProbe()
      }
    })
    const probeReady = await waitFor(page, () => !!window.__tmMarkdownImportProbe, null, 10000)
    check('校验/转换探针已在页面装载', probeReady)
    if (probeReady) {
      const probe = await page.evaluate(({ good, bad, compat }) => {
        const api = window.__tmMarkdownImportProbe
        const goodValidation = api.validate(good, 'good.md')
        const badValidation = api.validate(bad, 'broken.md')
        const compatValidation = api.validate(compat, 'compat.md')
        let blocks = null
        let convertError = ''
        try { blocks = api.convert(goodValidation.markdown, 'good.md') } catch (e) { convertError = String(e) }
        return {
          goodFatal: goodValidation.fatal,
          badFatal: badValidation.fatal,
          compatFatal: compatValidation.fatal,
          compatWarnings: compatValidation.warnings.length,
          compatText: compatValidation.markdown,
          types: blocks ? blocks.map((b) => b.type) : [],
          ids: blocks ? blocks.filter((b) => typeof b.id === 'string' && b.id).length : 0,
          blockCount: blocks ? blocks.length : 0,
          convertError,
        }
      }, { good: GOOD_MD, bad: BAD_MD, compat: COMPAT_MD })
      check('真机校验：合法文件无致命错误、坏文件报未闭合围栏',
        probe.goodFatal.length === 0
        && probe.badFatal.some((i) => i.message.includes('围栏') && i.line === 3),
        JSON.stringify(probe.badFatal))
      check('真机兼容：BOM/CRLF/紧凑标记/错列表格都只记 warning',
        probe.compatFatal.length === 0 && probe.compatWarnings > 0
        && probe.compatText.includes('# 紧凑标题') && probe.compatText.includes('- 紧凑项'),
        JSON.stringify({ fatal: probe.compatFatal, warnings: probe.compatWarnings }))
      check('真机转换生成智能文档块（标题/列表/代码块/表格）',
        probe.convertError === '' && probe.blockCount > 5
        && ['heading', 'paragraph', 'bulletListItem', 'codeBlock'].every((t) => probe.types.includes(t)),
        JSON.stringify({ count: probe.blockCount, types: [...new Set(probe.types)], error: probe.convertError }))
      check('转换产物每个块都有稳定 id', probe.ids === probe.blockCount,
        `${probe.ids}/${probe.blockCount}`)
    } else {
      check('真机校验：合法文件无致命错误、坏文件报未闭合围栏', false, '探针未挂载')
      check('真机兼容：BOM/CRLF/紧凑标记/错列表格都只记 warning', false, '探针未挂载')
      check('真机转换生成智能文档块（标题/列表/代码块/表格）', false, '探针未挂载')
      check('转换产物每个块都有稳定 id', false, '探针未挂载')
    }

    // ---- 3. 菜单入口与端到端导入 ----
    const submenuOpened = await openImportSubmenu(page)
    const menuHasBoth = await page.evaluate(() => ({
      html: !!document.querySelector('[data-tm-doc-import-item="html"]'),
      markdown: !!document.querySelector('[data-tm-doc-import-item="markdown"]'),
      label: document.querySelector('[data-tm-doc-import-item="markdown"]')?.textContent?.trim(),
    }))
    check('导入子菜单同时保留 HTML 只读导入与 Markdown 转智能文档',
      submenuOpened && menuHasBoth.html && menuHasBoth.markdown && menuHasBoth.label?.includes('Markdown'),
      JSON.stringify({ submenuOpened, ...menuHasBoth }))
    await page.evaluate(() => document.body.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await sleep(250)

    await page.evaluate((paths) => { window.__tmMarkdownImportSourcePaths = paths }, [goodPath])
    const clicked = await clickImportMenuItem(page, 'markdown')
    check('点击「Markdown 转智能文档」入口', clicked)
    const imported = await waitFor(page, () => {
      const btn = document.querySelector('[data-document-sidebar-root] [role="treeitem"]')
      return !!btn && (btn.textContent || '').includes('good')
    }, null, 20000)
    const items = treeItems()
    const smartItem = items.find((item) => item.type === 'smart')
    const body = smartItem ? readJson(path.join(DOCS_DIR, smartItem.path)) : null
    check('落盘产物是 smart 类型，且是软件认可的智能文档结构',
      imported && items.length === 1 && smartItem?.title === 'good'
      && body?.schema === 'topomind.smart-document' && body?.version === 1
      && Array.isArray(body?.blocks) && body.blocks.length > 5,
      JSON.stringify({ count: items.length, type: smartItem?.type, blocks: body?.blocks?.length }))
    check('落盘 blocks 带稳定 id 且无只读引用/载荷文件',
      Boolean(body) && body.blocks.every((b) => typeof b.id === 'string' && b.id)
      && !fs.existsSync(path.join(DOCS_DIR, '_files'))
      && !smartItem.path.endsWith('.thtml.json'))

    const editable = await waitFor(page, () => {
      const editor = document.querySelector('.bn-editor')
      if (!editor) return false
      return (editor.getAttribute('contenteditable') === 'true'
        || !!editor.querySelector('[contenteditable="true"]'))
        && !document.querySelector('[data-tm-html-document-viewer]')
    }, null, 15000)
    const editorState = await page.evaluate(() => {
      const editor = document.querySelector('.bn-editor')
      return {
        tag: editor?.tagName,
        contenteditable: editor?.getAttribute('contenteditable'),
        innerEditable: !!editor?.querySelector('[contenteditable="true"]'),
        viewer: !!document.querySelector('[data-tm-html-document-viewer]'),
        text: (editor?.textContent || '').slice(0, 60),
      }
    })
    check('导入后由智能文档编辑器打开，可自由编辑（非只读阅读器）', editable,
      JSON.stringify(editorState))
    const savedFormat = await page.evaluate(() => ({
      statusBar: !!document.querySelector('[data-tm-document-status-bar]'),
      dirty: !!document.querySelector('[data-tm-document-status-bar]'),
    }))
    check('智能文档状态栏（保存链路）可用', savedFormat.statusBar,
      JSON.stringify(savedFormat))

    // ---- 4. 致命格式错误：整批停止，一篇都不写 ----
    const beforeFatal = treeItems().length
    await page.evaluate((paths) => { window.__tmMarkdownImportSourcePaths = paths }, [
      path.join(ROOT, 'broken.md'), path.join(ROOT, 'compat.md'),
    ])
    const clickedFatal = await clickImportMenuItem(page, 'markdown')
    const fatalToast = await waitFor(page, () => (document.body.textContent || '').includes('已停止导入'), null, 12000)
    const fatalText = await page.evaluate(() => {
      const nodes = [...document.querySelectorAll('[role="alert"]')]
      return nodes.map((n) => n.textContent || '').join(' | ')
    })
    check('致命错误弹出逐条报错（含文件名与行号）',
      clickedFatal && fatalToast && fatalText.includes('broken.md') && fatalText.includes('第 3 行'),
      fatalText.slice(0, 260))
    check('整批导入被中止，未写入任何新文档',
      treeItems().length === beforeFatal && !treeItems().some((item) => item.title === 'compat'),
      JSON.stringify(treeItems().map((i) => i.title)))
    const submenuAfterError = await openImportSubmenu(page)
    const htmlItemAfterError = await page.evaluate(() => ({
      html: !!document.querySelector('[data-tm-doc-import-item="html"]'),
      markdown: !!document.querySelector('[data-tm-doc-import-item="markdown"]'),
    }))
    check('报错后 HTML 只读导入入口仍然存在',
      submenuAfterError && htmlItemAfterError.html && htmlItemAfterError.markdown,
      JSON.stringify({ submenuAfterError, ...htmlItemAfterError }))
    // ---- 5. 导入后的文档真的能编辑并自动保存落盘 ----
    const editorFocused = await page.evaluate(() => {
      const editor = document.querySelector('.bn-editor')
      if (!editor) return false
      const paragraph = editor.querySelector('p') || editor
      const selection = window.getSelection()
      const range = document.createRange()
      range.selectNodeContents(paragraph)
      range.collapse(false)
      selection?.removeAllRanges()
      selection?.addRange(range)
      editor.focus()
      return true
    })
    if (editorFocused) {
      await page.keyboard.type('EDIT_AFTER_IMPORT')
      await sleep(3200)
    }
    const afterEdit = smartItem ? readJson(path.join(DOCS_DIR, smartItem.path)) : null
    const savedText = JSON.stringify(afterEdit?.blocks || [])
    check('导入后的智能文档可自由编辑并自动保存落盘',
      editorFocused && savedText.includes('EDIT_AFTER_IMPORT'),
      savedText.slice(0, 200))

    await page.evaluate(() => { delete window.__tmMarkdownImportSourcePaths })
  } finally {
    await browser.disconnect()
    if (spawned) spawned.kill()
  }

  const failed = results.filter((r) => !r.ok)
  console.log(`\n${failed.length === 0 ? 'MARKDOWN_IMPORT_GUI_PASSED' : 'MARKDOWN_IMPORT_GUI_FAILED'}: ${results.length - failed.length}/${results.length} checks passed`)
  if (failed.length) process.exitCode = 1
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
