/**
 * HTML 文档导入 GUI 端到端回归（独立临时工作区 / Electron profile / CDP 端口 9260）。
 *
 * 原生文件选择框 CDP 无法操作，因此导入走 `db:importLocalDocuments` 的
 * sourcePaths 显式入口（与对话框共用完全相同的校验 / 落盘链路）。
 *
 * 覆盖：右键菜单子项 → 字节复制 + 引用 JSON 不含正文 → 载荷不进文档列表
 *   → 上限 / 类型 / 数量拒绝 → 写保护 → 导出按 title 命名且字节保真
 *   → 改名 → 删除 / 回收站恢复载荷 → 导入为子文档 → 右栏 iframe 渲染与
 *   脚本交互 → 只读状态栏隐藏 → HTML 专属图标 → 文档行右键保留全部操作。
 *
 * 【UI 状态说明】右栏与文档侧栏产品默认都是折叠的，且单击节点只选中、不展开右栏。
 * 因此所有 DOM 断言之前必须显式走一次 enterWorkspace（reload 后重新点开知识库）
 * + openDetailWorkspace（选中节点 → 点卡片文档图标 openOwnDocument）。
 * reload 会回到启动视图，第二次进入不能只靠一次初始 enterWorkspace。
 */
import puppeteer from 'puppeteer'
import fs from './lib/db-gui-fs.mjs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { importLegacyWorkspace } from './legacy/migrate-legacy.js'
import { closeAllDatabases } from '../electron/db/connection.js'

const PORT = Number(process.env.TOPOMIND_HTML_IMPORT_CDP_PORT || 9260)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-html-import-gui-e2e')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = 'HTML导入测试库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const CARD_DIR = path.join(KB_DIR, 'plain-a')
const DOCS_DIR = path.join(CARD_DIR, '_docs')
const CARD_PATH = `${KB_NAME}/plain-a`
const NODE_ID = 'plain-a'
const TREE_PATH = path.join(DOCS_DIR, 'tree.json')
const PAYLOAD_DIR = path.join(DOCS_DIR, '_files')
const PROBE_PATH = path.join(ROOT, 'probe.html')
const TXT_PATH = path.join(ROOT, 'probe.txt')
const BIG_PATH = path.join(ROOT, 'oversize.html')
const TRASH_DOC_DIR = path.join(WORKDIR, '.trash', 'topo-documents')
const TRASH_PAYLOAD_DIR = path.join(WORKDIR, '.trash', 'topo-document-payloads')

const PROBE_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>交互探针</title></head>
<body>
<h1 id="title">HTML 导入探针</h1>
<button id="btn" type="button">点我</button>
<span id="count">0</span>
<a id="external" href="https://example.com/">外链</a>
<script>
  var n = 0;
  document.getElementById('btn').addEventListener('click', function () {
    n += 1;
    document.getElementById('count').textContent = String(n);
  });
</script>
</body></html>`

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const readJson = (filePath) => JSON.parse(fs.readFileSync(filePath, 'utf8'))

function setup() {
  if (!ROOT.includes('tm-html-import-gui-e2e')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  for (const d of ['kbs', 'logs']) fs.mkdirSync(path.join(WORKDIR, d), { recursive: true })
  fs.mkdirSync(path.join(WORKDIR, '.trash'), { recursive: true })
  fs.mkdirSync(CARD_DIR, { recursive: true })
  fs.writeFileSync(path.join(WORKDIR, '_config.json'), JSON.stringify({ version: 1 }), 'utf8')
  fs.writeFileSync(path.join(KB_DIR, '_graph.json'), JSON.stringify({
    children: {
      'plain-a': { name: '普通节点 A', kind: 'knowledge', x: 80, y: 80 },
    },
    edges: [], zoom: 1, pan: { x: 0, y: 0 },
  }, null, 2), 'utf8')
  fs.writeFileSync(PROBE_PATH, PROBE_HTML, 'utf8')
  fs.writeFileSync(TXT_PATH, 'not html', 'utf8')
  fs.writeFileSync(BIG_PATH, Buffer.alloc(21 * 1024 * 1024, 0x61))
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

/** reload 后回到启动视图，必须重新点开知识库；侧栏 / 右栏默认折叠，这里显式展开文档侧栏。 */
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

/**
 * 建立 DOM 断言所需的 UI 状态：选中节点 → 展开右栏 → detail tab → own 视图。
 * 与 verify-dock-layout / verify-linked-documents 同款：合成 click 绕开浮层遮挡，
 * 卡片文档图标的 openOwnDocument 一次完成剩下三件事。
 */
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
    // 程序化 click 的 detail === 0，命中 KnowledgeCard 的键盘/程序化兜底分支。
    await page.evaluate((selector) => document.querySelector(selector)?.click(), iconSelector)
    await sleep(500)
    if (!await waitFor(page, () => !!document.querySelector('[data-document-sidebar-root]'), null, 3000)) {
      await page.mouse.click(iconBox.x, iconBox.y)
      await sleep(600)
    }
  } else {
    // 无文档节点没有文档图标：Ctrl+Tab 显式展开右栏（dock-layout 兜底路径）。
    await page.keyboard.down('Control')
    await page.keyboard.press('Tab')
    await page.keyboard.up('Control')
    await sleep(500)
  }
  return waitFor(page, () => !!document.querySelector('[data-document-sidebar-root]')
    && !!document.querySelector('#detail-panel'), null, 12000)
}

/** 在 renderer 里直接调用白名单 IPC（等价于菜单动作背后的主进程链路）。 */
async function invoke(page, channel, ...args) {
  return page.evaluate(async ({ channel, args }) => {
    try {
      return { ok: true, value: await window.electronAPI.invoke(channel, ...args) }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }, { channel, args })
}

async function main() {
  setup()
  const spawned = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    const page = await findRendererPage(browser)
    check('进入隔离工作空间并渲染测试节点', await enterWorkspace(page))

    // ---- 1. 主进程导入：引用 JSON + 载荷字节 ----
    const imported = await invoke(page, 'db:importLocalDocuments', WORKDIR, CARD_PATH,
      { type: 'html', parentId: null, sourcePaths: [PROBE_PATH] })
    check('导入返回 1 个 html 清单项，标题保持原文件名', imported.ok
      && Array.isArray(imported.value) && imported.value.length === 1
      && imported.value[0].type === 'html' && imported.value[0].title === 'probe',
      JSON.stringify(imported).slice(0, 240))
    const docId = imported.ok && imported.value?.[0]?.id
    if (!docId) throw new Error('导入未返回文档 id，后续用例无法继续')

    const tree = readJson(TREE_PATH)
    const item = tree.documents[docId]
    const referencePath = path.join(DOCS_DIR, item.path)
    const referenceText = fs.readFileSync(referencePath, 'utf8')
    const payloads = fs.readdirSync(PAYLOAD_DIR)
    const payloadBytes = fs.readFileSync(path.join(PAYLOAD_DIR, payloads[0]))
    check('tree.json 登记 html 类型，引用 JSON 不含任何正文',
      item?.type === 'html' && !referenceText.includes('<!doctype')
      && !referenceText.includes('HTML 导入探针') && referenceText.includes('topomind.imported-document'))
    check('源文件按原始字节复制到 _docs/_files/ 且不在文档列表顶层',
      payloads.length === 1 && payloadBytes.toString('utf8') === PROBE_HTML
      && !fs.readdirSync(DOCS_DIR, { withFileTypes: true }).some((e) => e.isFile() && e.name.endsWith('.html')))
    check('引用 JSON 的 payload.path 受控且带 sha256',
      readJson(referencePath).payload.path === `_files/${payloads[0]}`
      && /^[a-f0-9]{64}$/.test(readJson(referencePath).payload.sha256))

    // ---- 2. 上限 / 类型 / 数量拒绝，且不污染清单 ----
    const badType = await invoke(page, 'db:importLocalDocuments', WORKDIR, CARD_PATH,
      { type: 'html', parentId: null, sourcePaths: [TXT_PATH] })
    const oversize = await invoke(page, 'db:importLocalDocuments', WORKDIR, CARD_PATH,
      { type: 'html', parentId: null, sourcePaths: [BIG_PATH] })
    const tooMany = await invoke(page, 'db:importLocalDocuments', WORKDIR, CARD_PATH,
      { type: 'html', parentId: null, sourcePaths: Array(21).fill(PROBE_PATH) })
    check('非法扩展名 / 超过 20MB / 超过 20 个文件都被拒绝',
      !badType.ok && /不支持的文件类型/.test(badType.error)
      && !oversize.ok && /MB 上限/.test(oversize.error)
      && !tooMany.ok && /最多导入 20 个/.test(tooMany.error),
      JSON.stringify({ badType, oversize, tooMany }).slice(0, 260))
    check('被拒绝的导入不写入清单、不留孤儿载荷',
      Object.keys(readJson(TREE_PATH).documents).length === 1 && fs.readdirSync(PAYLOAD_DIR).length === 1)

    // ---- 3. 写保护 / 阅读视图 / 导出 / 改名 ----
    const denied = await invoke(page, 'db:writeTopoDocument', WORKDIR, CARD_PATH, docId, { blocks: [] })
    check('导入型文档拒绝任何正文写入', !denied.ok && /只读/.test(denied.error), denied.error)

    const view = await invoke(page, 'db:readImportedDocument', WORKDIR, CARD_PATH, docId)
    check('阅读视图只返回 local-file:// URL 与元数据',
      view.ok && view.value.missing === false && view.value.url.startsWith('local-file://tm-db/')
      && view.value.url.includes(docId) && !String(view.value.url).includes(PROBE_HTML.slice(0, 20)),
      JSON.stringify(view.value).slice(0, 220))

    await invoke(page, 'db:renameTopoDocument', WORKDIR, CARD_PATH, docId, '我的报告')
    const exported = await invoke(page, 'db:exportTopoDocument', WORKDIR, CARD_PATH, docId)
    const exportedBytes = exported.ok && exported.value.contentBase64
      ? Buffer.from(exported.value.contentBase64, 'base64') : null
    check('改名后导出按列表 title 命名，字节与源文件完全一致',
      exported.ok && exported.value.fileName === '我的报告.html'
      && exported.value.mimeType === 'text/html'
      && exportedBytes?.toString('utf8') === PROBE_HTML,
      JSON.stringify({ fileName: exported.value?.fileName, mimeType: exported.value?.mimeType }))

    // ---- 4. 删除 → 回收站成对恢复 ----
    await invoke(page, 'db:deleteTopoDocument', WORKDIR, CARD_PATH, docId)
    const trashDocs = fs.existsSync(TRASH_DOC_DIR) ? fs.readdirSync(TRASH_DOC_DIR) : []
    const trashPayloads = fs.existsSync(TRASH_PAYLOAD_DIR) ? fs.readdirSync(TRASH_PAYLOAD_DIR) : []
    check('删除时引用 JSON 与载荷文件成对进入回收站',
      trashDocs.some((n) => n.endsWith('.thtml.json')) && trashPayloads.some((n) => n.endsWith('.html')),
      JSON.stringify({ trashDocs, trashPayloads }))
    const trashList = await invoke(page, 'db:listTrashTopoDocuments', WORKDIR, CARD_PATH)
    const trashName = trashList.ok && trashList.value?.find((t) => t.documentId === docId)?.trashName
    const restored = trashName
      ? await invoke(page, 'db:restoreTrashTopoDocument', WORKDIR, CARD_PATH, trashName)
      : { ok: false, error: '回收站条目未找到' }
    const restoredTree = readJson(TREE_PATH)
    const restoredItem = restored.ok ? Object.values(restoredTree.documents).find((d) => d.type === 'html') : null
    const restoredRef = restoredItem ? readJson(path.join(DOCS_DIR, restoredItem.path)) : null
    const restoredView = restoredItem
      ? await invoke(page, 'db:readImportedDocument', WORKDIR, CARD_PATH, restoredItem.id)
      : null
    check('回收站恢复后载荷回到 _files 且引用 JSON 的 path 同步更新',
      Boolean(restoredItem) && restoredRef?.payload?.path?.startsWith('_files/')
      && fs.existsSync(path.join(DOCS_DIR, restoredRef.payload.path))
      && restoredView?.ok && restoredView.value.missing === false,
      JSON.stringify({ restored: restored.ok, path: restoredRef?.payload?.path }))

    // ---- 5. UI：重新进入工作区（reload 后必须重新点开 KB），建立右栏详情状态 ----
    check('二次进入工作空间并渲染测试节点', await enterWorkspace(page))
    const uiReady = await openDetailWorkspace(page)
    console.log('DIAG_UI', JSON.stringify(await page.evaluate(() => ({
      node: !!document.querySelector('.react-flow__node[data-id="plain-a"]'),
      selected: document.querySelectorAll('.react-flow__node.selected').length,
      docIcon: !!document.querySelector('[data-tm-doc-icon="plain-a"]'),
      sidebarRoot: !!document.querySelector('[data-document-sidebar-root]'),
      detailPanel: !!document.querySelector('#detail-panel'),
      viewer: !!document.querySelector('[data-tm-html-document-viewer]'),
      frame: !!document.querySelector('[data-tm-html-document-frame]'),
      statusBar: !!document.querySelector('[data-tm-document-status-bar]'),
      text: (document.body.textContent || '').slice(0, 160),
    }))))
    check('右栏详情与文档列表侧栏正常挂载', uiReady)

    const viewerReady = await waitFor(page, () => !!document.querySelector('[data-tm-html-document-viewer]'), null, 15000)
    check('右栏在原编辑器内容区域渲染只读阅读器', viewerReady)
    if (viewerReady) {
      const frameInfo = await page.evaluate(() => {
        const frame = document.querySelector('[data-tm-html-document-frame]')
        return frame ? { src: frame.getAttribute('src'), sandbox: frame.getAttribute('sandbox') } : null
      })
      check('iframe 用 local-file:// 加载且 sandbox 只放行脚本与表单',
        frameInfo?.src?.startsWith('local-file://')
        && frameInfo.sandbox === 'allow-scripts allow-forms',
        JSON.stringify(frameInfo))
      check('只读文档隐藏编辑器状态栏', await page.evaluate(() =>
        !document.querySelector('[data-tm-document-status-bar]')
        && !document.body.textContent.includes('已保存于')))
      let frame = null
      const frameDeadline = Date.now() + 12000
      while (Date.now() < frameDeadline && !frame) {
        frame = page.frames().find((f) => f.url().startsWith('local-file://')) || null
        if (!frame) await sleep(200)
      }
      if (frame) {
        const loaded = await waitFor(frame, () => !!document.getElementById('count'), null, 10000)
        const before = loaded ? await frame.evaluate(() => document.getElementById('count')?.textContent ?? '') : ''
        await frame.evaluate(() => document.getElementById('btn')?.click())
        const after = await frame.evaluate(() => document.getElementById('count')?.textContent ?? '')
        check('可交互 HTML 的脚本与按钮在阅读器内正常工作',
          loaded && before === '0' && after === '1', JSON.stringify({ loaded, before, after }))
      } else {
        check('可交互 HTML 的脚本与按钮在阅读器内正常工作', false, '找不到 local-file frame')
      }
    } else {
      check('iframe 用 local-file:// 加载且 sandbox 只放行脚本与表单', false, '阅读器未挂载')
      check('只读文档隐藏编辑器状态栏', false, '阅读器未挂载')
      check('可交互 HTML 的脚本与按钮在阅读器内正常工作', false, '阅读器未挂载')
    }

    const rowInfo = await page.evaluate(() => {
      const row = document.querySelector('[data-document-sidebar-root] [role="treeitem"]')
      return {
        text: (row?.textContent || '').trim().slice(0, 60),
        iconClass: row?.querySelector('svg')?.getAttribute('class') || '',
      }
    })
    check('导入后的 HTML 在文档列表中保留标题且用专属图标区分',
      rowInfo.text.includes('我的报告') && /file-code/.test(rowInfo.iconClass),
      JSON.stringify(rowInfo))

    // ---- 6. 右键菜单：根部「导入」一级项 + 注册表子项 + 文档行上全部原有操作 ----
    if (uiReady) {
      await page.evaluate(() => {
        const root = document.querySelector('[data-document-sidebar-root]')
        root?.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true, cancelable: true, button: 2, buttons: 2, clientX: 300, clientY: 400,
        }))
      })
      await sleep(350)
      const menuText = await page.evaluate(() => document.querySelector('#document-context-menu')?.textContent || '')
      check('文档列表右键菜单提供「导入」一级项', menuText.includes('导入'), menuText.slice(0, 80))
      const importBox = await page.evaluate(() => {
        const buttons = [...document.querySelectorAll('#document-context-menu button')]
        const target = buttons.find((b) => (b.textContent || '').trim() === '导入')
        if (!target) return null
        target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
        const r = target.getBoundingClientRect()
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
      })
      if (importBox) await page.mouse.move(importBox.x, importBox.y)
      await sleep(300)
      const importItem = await page.evaluate(() => !!document.querySelector('[data-tm-doc-import-item="html"]'))
      check('「导入」子菜单由注册表生成 HTML 文档项', Boolean(importBox) && importItem)
      await page.evaluate(() => document.body.dispatchEvent(new MouseEvent('click', { bubbles: true })))
      await sleep(250)

      // 文档行上右键：分隔线后仍有重命名 / 删除等原有操作，说明 targetId 正确，
      // 也就是「导入为该文档的子文档」这条链路拿到了父文档 id。
      const rowRightClicked = await page.evaluate(() => {
        const row = document.querySelector('[data-document-sidebar-root] [role="treeitem"]')
        if (!row) return false
        row.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true, cancelable: true, button: 2, buttons: 2, clientX: 320, clientY: 420,
        }))
        return true
      })
      await sleep(300)
      const rowMenu = await page.evaluate(() => document.querySelector('#document-context-menu')?.textContent || '')
      check('文档行右键保留全部原有操作（子文档导入入口可用）',
        rowRightClicked && rowMenu.includes('导入') && rowMenu.includes('重命名') && rowMenu.includes('删除'),
        rowMenu.slice(0, 120))
      await page.evaluate(() => document.body.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    } else {
      check('文档列表右键菜单提供「导入」一级项', false, '侧栏未挂载')
      check('「导入」子菜单由注册表生成 HTML 文档项', false, '侧栏未挂载')
      check('文档行右键保留全部原有操作（子文档导入入口可用）', false, '侧栏未挂载')
    }

    // ---- 7. 以文档行为父节点导入：parentId 真正写进清单（放在最后，不影响 UI 断言） ----
    if (restoredItem) {
      const childImport = await invoke(page, 'db:importLocalDocuments', WORKDIR, CARD_PATH,
        { type: 'html', parentId: restoredItem.id, sourcePaths: [PROBE_PATH] })
      const childId = childImport.ok && childImport.value?.[0]?.id
      const childItem = childId ? readJson(TREE_PATH).documents[childId] : null
      check('以文档行为父节点导入时写为该文档的子文档',
        Boolean(childItem) && childItem.parentId === restoredItem.id && childItem.type === 'html',
        JSON.stringify({ parentId: restoredItem.id, childParentId: childItem?.parentId }))
    } else {
      check('以文档行为父节点导入时写为该文档的子文档', false, '恢复后的父文档未找到')
    }
  } finally {
    await browser.disconnect()
    if (spawned) spawned.kill()
  }

  const failed = results.filter((r) => !r.ok)
  console.log(`\nHTML_IMPORT_GUI_${failed.length === 0 ? 'PASSED' : 'FAILED'}: ${results.length - failed.length}/${results.length}`)
  if (failed.length) {
    failed.forEach((r) => console.error(`  - ${r.name} ${r.detail}`))
    process.exitCode = 1
  }
}

main().catch((error) => {
  console.error('HTML_IMPORT_GUI_ERROR', error)
  process.exitCode = 1
})
