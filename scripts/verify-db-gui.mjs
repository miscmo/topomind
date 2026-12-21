/**
 * SQLite 唯一真源 · 真实 Electron GUI 端到端冒烟（独立 CDP 端口 9271）。
 *
 * 夹具直接建 topomind.db（无 kbs/ 目录、无 _graph.json、无 tree.json），
 * 验证「渲染层 db-backend → 69 个 db:* IPC → db-service → SQLite」全链路：
 * 进入工作区、节点渲染、图/文档/配置读写、导入型文档字节协议、fs:* 已下线。
 * 运行前需 npm run build。
 */
import puppeteer from 'puppeteer'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { openDatabase, closeAllDatabases } from '../electron/db/connection.js'
import { newKbId, newRoomId } from '../electron/db/room-ids.js'

// 宿主可插拔：默认 Electron（行为完全不变）；`TOPOMIND_DB_GUI_HOST=tauri`
// 时启动 rust/tm-app 旁路宿主，复用同一套 13 项断言（阶段 2B-b D1）。
const HOST = process.env.TOPOMIND_DB_GUI_HOST === 'tauri' ? 'tauri' : 'electron'
const PORT = Number(process.env.TOPOMIND_DB_GUI_CDP_PORT || (HOST === 'tauri' ? 9321 : 9271))
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-db-gui-e2e')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB = 'SQLite测试库'
const NODE_ID = 'card-a'
const SCOPE = `${KB}/${NODE_ID}`
const DOC_ID = 'doc_' + 'a'.repeat(32)

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`)
}

function setup() {
  if (!ROOT.includes('tm-db-gui-e2e')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  fs.mkdirSync(path.join(WORKDIR, 'logs'), { recursive: true })
  fs.writeFileSync(path.join(WORKDIR, '_config.json'), JSON.stringify({ version: 1 }), 'utf8')
  const conn = openDatabase(WORKDIR)
  const db = conn.db
  const stamp = Date.now()
  const kbId = newKbId()
  const roomId = newRoomId()
  db.exec('BEGIN IMMEDIATE')
  db.prepare('INSERT INTO kbs(id, name, sort_order, created_at, legacy_id) VALUES (?, ?, 0, ?, ?)').run(kbId, KB, stamp, KB)
  db.prepare('INSERT INTO rooms(id, kb_id, parent_node_id, zoom, pan_x, pan_y, created_at, updated_at) VALUES (?, ?, NULL, 1, 0, 0, ?, ?)')
    .run(roomId, kbId, stamp, stamp)
  db.prepare(`INSERT INTO nodes(id, room_id, kb_id, name, kind, position_x, position_y, width, height, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'knowledge', 80, 80, 120, 52, ?, ?)`).run(NODE_ID, roomId, kbId, 'SQLite 节点', stamp, stamp)
  db.prepare(`INSERT INTO documents(id, node_id, legacy_scope, type, title, sort_order, version, created_at, updated_at, content_json)
    VALUES (?, ?, NULL, 'smart', 'SQLite 文档', 0, 1, ?, ?, ?)`)
    .run(DOC_ID, NODE_ID, stamp, stamp, JSON.stringify({ schema: 'topomind.smart-document', version: 1, title: 'SQLite 文档', blocks: [] }))
  db.prepare('INSERT INTO doc_fts(doc_id, node_id, title, body) VALUES (?, ?, ?, ?)').run(DOC_ID, NODE_ID, 'SQLite 文档', 'SQLite 文档')
  db.exec('COMMIT')
  closeAllDatabases()
}

async function cdpReachable() {
  try { return (await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1200) })).ok } catch { return false }
}

async function connectOrLaunch() {
  if (await cdpReachable()) return null
  if (HOST === 'tauri') {
    const exe = process.env.TOPOMIND_TAURI_HOST_EXE
      || path.join(process.cwd(), 'rust', 'tm-app', 'target', 'debug', process.platform === 'win32' ? 'tm-app.exe' : 'tm-app')
    if (!fs.existsSync(exe)) throw new Error('找不到 tm-app 旁路宿主（先运行 npm run build:tauri:host）: ' + exe)
    const env = { ...process.env, TM_CDP_PORT: String(PORT) }
    // 宿主 exe 所在目录决定本机沙箱下 Rust 进程的可写范围：复制一份到 %TEMP%
    // 运行，才能读写同样位于 %TEMP% 的夹具 topomind.db（直接跑仓库内产物会
    // 报 "unable to open database file"）。与 cdp-probe 的运行方式一致。
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-tauri-runtime-'))
    const runtimeExe = path.join(runtimeDir, process.platform === 'win32' ? 'tm-app.exe' : 'tm-app')
    fs.copyFileSync(exe, runtimeExe)
    const spawned = spawn(runtimeExe, [], { cwd: runtimeDir, env, stdio: ['ignore', 'pipe', 'pipe'] })
    spawned.__tmRuntimeDir = runtimeDir
    let appLog = ''
    spawned.stdout.on('data', (chunk) => { appLog += String(chunk) })
    spawned.stderr.on('data', (chunk) => { appLog += String(chunk) })
    for (let i = 0; i < 60; i += 1) {
      if (await cdpReachable()) return spawned
      await sleep(500)
    }
    console.error('Tauri host log:', appLog.slice(-2000) || '(empty)')
    spawned.kill()
    throw new Error('Tauri 宿主调试端口未就绪: ' + CDP_URL)
  }
  const exe = path.join(process.cwd(), 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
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
      try {
        // Tauri 的 frontendDist 入口 URL 是 http://tauri.localhost/（不带 index.html）。
        if (candidate.url().includes('index.html')
          || (HOST === 'tauri' && candidate.url().includes('tauri.localhost'))) return candidate
      } catch { /* not ready */ }
    }
    await sleep(300)
  }
  throw new Error('找不到 renderer 页面')
}
async function invoke(page, channel, ...args) {
  return page.evaluate(async ({ channel, args }) => {
    try { return { ok: true, value: await window.electronAPI.invoke(channel, ...args) } }
    catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) } }
  }, { channel, args })
}
async function enterWorkspace(page) {
  await page.setViewport({ width: 1400, height: 900 })
  await page.evaluate((dir) => {
    localStorage.setItem('topomind_last_workspace', dir)
    localStorage.setItem('topomind_recent_workspaces', JSON.stringify([{ path: dir, lastOpened: Date.now() }]))
    localStorage.setItem('topomind_detail_sidebar_collapsed', 'false')
  }, WORKDIR)
  await page.reload({ waitUntil: 'networkidle2' })
  // dist/index.html 的 meta CSP 是 Electron 口径（connect-src 'self'），
  // 会拦 WebView2 的 http://ipc.localhost IPC fetch；只在 Tauri 门禁里旁路，
  // 不改前端产物、不改 Electron 行为（Tauri 自身也有 postMessage fallback）。
  if (HOST === 'tauri') await page.setBypassCSP(true)
  await sleep(2200)
  const hasNode = () => !!document.querySelector('.react-flow__node[data-id="card-a"]')
  for (let i = 0; i < 3; i += 1) {
    if (await waitFor(page, hasNode, null, 2500)) break
    await page.evaluate((name) => {
      const els = [...document.querySelectorAll('*')].filter((e) =>
        e.children.length === 0 && (e.textContent || '').includes(name))
      if (els.length) els[0].parentElement?.click()
    }, KB)
    await sleep(1100)
  }
  return waitFor(page, hasNode, null, 12000)
}

async function main() {
  setup()
  const spawned = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    const page = await findRendererPage(browser)
    if (HOST === 'tauri') await page.setBypassCSP(true)

    check('夹具只有 topomind.db，没有 kbs/ 与 _graph.json / tree.json',
      fs.existsSync(path.join(WORKDIR, 'topomind.db'))
      && !fs.existsSync(path.join(WORKDIR, 'kbs'))
      && !fs.existsSync(path.join(WORKDIR, 'kbs', KB, '_graph.json'))
      && !fs.existsSync(path.join(WORKDIR, 'kbs', KB, '_docs', 'tree.json')))

    // 先走 app:enterWorkDir（启动归位），否则 requireActiveWorkDir 会拒绝 IPC。
    check('进入工作区并渲染 SQLite 里的节点', await enterWorkspace(page))
    const nodeCount = await page.evaluate(() => document.querySelectorAll('.react-flow__node').length)
    check('画布存在节点 DOM', nodeCount >= 1, `nodes=${nodeCount}`)

    const kbs = await invoke(page, 'db:listKBs', WORKDIR)
    check('db:listKBs 从 SQLite 读出知识库', kbs.ok && kbs.value?.[0]?.name === KB, JSON.stringify(kbs).slice(0, 160))

    const legacyChannel = await invoke(page, 'fs:listKBs', WORKDIR)
    check('fs:* 通道已从 preload 白名单下线', !legacyChannel.ok, JSON.stringify(legacyChannel).slice(0, 160))

    const meta = await invoke(page, 'db:readGraphMeta', WORKDIR, KB)
    check('db:readGraphMeta 由 SQL 组装节点与边', meta.ok
      && meta.value?.children?.[NODE_ID]?.name === 'SQLite 节点'
      && Array.isArray(meta.value?.edges), JSON.stringify(meta.value ?? '').slice(0, 200))

    const docs = await invoke(page, 'db:listTopoDocuments', WORKDIR, SCOPE)
    check('db:listTopoDocuments 从 documents 表读取', docs.ok && docs.value?.[0]?.id === DOC_ID,
      JSON.stringify(docs.value ?? '').slice(0, 160))

    const patch = await invoke(page, 'db:patchAppConfig', WORKDIR, { roomZoomModes: { [KB]: 'normal' } })
    const config = await invoke(page, 'db:readAppConfig', WORKDIR)
    check('db:patchAppConfig / db:readAppConfig 走 app_config 表', patch.ok
      && config.ok && config.value?.roomZoomModes?.[KB] === 'normal', JSON.stringify(config.value ?? '').slice(0, 180))

    const write = await invoke(page, 'db:writeGraphMeta', WORKDIR, KB, {
      children: { [NODE_ID]: { name: 'SQLite 节点改', kind: 'knowledge', x: 160, y: 80 } },
      edges: [], zoom: 1.5, pan: { x: 0, y: 0 },
    })
    const readBack = await invoke(page, 'db:readGraphMeta', WORKDIR, KB)
    check('db:writeGraphMeta 事务写入后可读回', write.ok
      && readBack.value?.children?.[NODE_ID]?.name === 'SQLite 节点改'
      && readBack.value?.zoom === 1.5, JSON.stringify(readBack.value ?? '').slice(0, 200))
    const row = openDatabase(WORKDIR).db.prepare('SELECT id, room_id, kb_id, position_x, legacy_scope FROM nodes WHERE id = ?').get(NODE_ID)
    check('写回后节点纯 ID 归属不变（无路径串列）', row?.id === NODE_ID && row?.position_x === 160
      && /^room_/.test(row?.room_id ?? '') && row?.legacy_scope == null, JSON.stringify(row))

    const content = await invoke(page, 'db:writeTopoDocument', WORKDIR, SCOPE, DOC_ID, {
      schema: 'topomind.smart-document', version: 1, title: 'SQLite 文档',
      blocks: [{ id: 'b1', type: 'paragraph', content: [{ type: 'text', text: 'SQLite 正文' }] }],
    })
    const readDoc = await invoke(page, 'db:readTopoDocument', WORKDIR, SCOPE, DOC_ID)
    check('文档正文写入 SQLite 并读回', content.ok !== false
      && readDoc.value?.blocks?.[0]?.content?.[0]?.text === 'SQLite 正文', JSON.stringify(readDoc).slice(0, 200))

    const candidates = await invoke(page, 'db:listDocumentCandidates', WORKDIR)
    const relations = await invoke(page, 'db:listDocumentRelations', WORKDIR, DOC_ID)
    const tree = await invoke(page, 'db:listUnifiedTreeLevel', WORKDIR, 'root')
    check('查询层能力（候选 / 双链 / 统一树）由 SQLite 提供', candidates.ok && relations.ok && tree.ok
      && Array.isArray(candidates.value) && Array.isArray(tree.value?.nodes),
      JSON.stringify({ c: candidates.value?.length, r: relations.value, t: tree.value?.nodes?.length }).slice(0, 200))

    const view = await invoke(page, 'db:readImportedDocument', WORKDIR, SCOPE, DOC_ID)
    check('非导入型文档不会误走字节协议', view.ok === false, JSON.stringify(view).slice(0, 160))
    closeAllDatabases()
  } finally {
    await browser.disconnect()
    if (spawned) {
      spawned.kill()
      if (spawned.__tmRuntimeDir) {
        try { fs.rmSync(spawned.__tmRuntimeDir, { recursive: true, force: true }) } catch { /* 进程退出前占用，尽力清理 */ }
      }
    }
  }
}

main().then(() => {
  const failed = results.filter((r) => !r.ok)
  console.log(`\nDB_GUI: ${results.length - failed.length}/${results.length} passed`)
  if (failed.length) {
    for (const f of failed) console.error(` - ${f.name}: ${f.detail}`)
    process.exit(1)
  }
}).catch((error) => {
  console.error('DB_GUI_FATAL', error)
  process.exit(1)
})
