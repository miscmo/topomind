/**
 * 可插拔存储 COS 真机 GUI 冒烟。
 *
 * 运行（需先 npm run build）：
 *   TOPOMIND_COS_SECRET_ID=xxx TOPOMIND_COS_SECRET_KEY=xxx \
 *   TOPOMIND_COS_BUCKET=xxx TOPOMIND_COS_REGION=xxx \
 *   node scripts/verify-storage-cos-gui.mjs
 *
 * 独立 CDP 端口 9253 / 独立临时工作区 / 独立 Electron profile，不复用 9222。
 * 用真实 COS 私有读桶验证：文档内图片经统一抽象回源到稳定 local-file:// 并真实
 * 加载、断源后缓存仍可读、附件写入与地址解析的完整 IPC 链路。
 * 所有对象都写在独立前缀 `topomind-gui-smoke` 下，结束时清理。
 */
import puppeteer from 'puppeteer'
import fs from './lib/db-gui-fs.mjs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createStorageFacade } from '../electron/services/storage/storage-facade.js'
import { importLegacyWorkspace } from './legacy/migrate-legacy.js'
import { closeAllDatabases } from '../electron/db/connection.js'

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.TOPOMIND_COS_CDP_PORT || 9253)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-gui-storage-cos')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = '云存储测试库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const GRAPH_FILE = path.join(KB_DIR, '_graph.json')
const DOCS_DIR = path.join(KB_DIR, 'node-a', '_docs')
const CONFIG_FILE = path.join(WORKDIR, '_config.json')
const CACHE_DIR = path.join(WORKDIR, '.topomind', 'storage-cache')
const NODE_ID = 'node-a'
// cardPath 是相对 kbs 根的节点路径，含知识库名；文档附件解析与 IPC 必须用同一个值。
const CARD_PATH = `${KB_NAME}/${NODE_ID}`
const PREFIX = 'topomind-gui-smoke'
const IMAGE_NAME = 'cloud.svg'
const IMAGE_REF = `_attach/${IMAGE_NAME}`
const STORAGE_KEY = `${CARD_PATH}/${IMAGE_REF}`
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8" viewBox="0 0 8 8"><rect width="8" height="8" fill="#d33"/></svg>'

const env = process.env
const secretId = env.TOPOMIND_COS_SECRET_ID || ''
const secretKey = env.TOPOMIND_COS_SECRET_KEY || ''
const bucket = env.TOPOMIND_COS_BUCKET || ''
const region = env.TOPOMIND_COS_REGION || ''
if (!bucket || !region || !secretId || !secretKey) {
  console.error('缺少 TOPOMIND_COS_SECRET_ID / TOPOMIND_COS_SECRET_KEY / TOPOMIND_COS_BUCKET / TOPOMIND_COS_REGION')
  process.exit(2)
}

const config = {
  driver: 'cos',
  common: { keyPrefix: PREFIX, cache: { enabled: true } },
  private: { cos: { bucket, region, secretId: '${ENV:TOPOMIND_COS_SECRET_ID}', secretKey: '${ENV:TOPOMIND_COS_SECRET_KEY}' } },
}
// 脚本侧用临时 workDir，缓存不会落进 GUI 工作区，强制 GUI 首次访问真的回源。
const storage = await createStorageFacade({ config, workDir: os.tmpdir() })

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}

function cacheFiles() {
  if (!fs.existsSync(CACHE_DIR)) return []
  const out = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(target)
      else out.push(target)
    }
  }
  walk(CACHE_DIR)
  return out
}

function setupWorkDir() {
  if (!ROOT.includes('tm-gui-storage-cos')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  fs.mkdirSync(path.join(WORKDIR, 'kbs'), { recursive: true })
  fs.mkdirSync(path.join(WORKDIR, 'logs'), { recursive: true })
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ version: 1, storage: config }, null, 2), 'utf8')
  fs.mkdirSync(KB_DIR, { recursive: true })
  fs.writeFileSync(GRAPH_FILE, JSON.stringify({
    children: { [NODE_ID]: { name: '云端节点', kind: 'knowledge', x: 160, y: 160, width: 120, height: 72 } },
    edges: [], zoom: 1, pan: { x: 0, y: 0 },
  }, null, 2), 'utf8')
  fs.mkdirSync(DOCS_DIR, { recursive: true })
  fs.writeFileSync(path.join(DOCS_DIR, 'tree.json'), JSON.stringify({
    version: 2,
    documents: {
      doc_cloud: {
        id: 'doc_cloud', type: 'smart', title: '云存储图片文档',
        path: 'doc_cloud.tdoc.json', parentId: null, sortOrder: 0,
      },
    },
  }, null, 2), 'utf8')
  fs.writeFileSync(path.join(DOCS_DIR, 'doc_cloud.tdoc.json'), JSON.stringify({
    schema: 'topomind.smart-document', version: 1, title: '云存储图片文档',
    blocks: [
      { id: 'block-1', type: 'paragraph', content: 'COS 附件回源冒烟' },
      { id: 'block-2', type: 'image', props: { url: IMAGE_REF, attachmentRef: IMAGE_REF, name: IMAGE_NAME, caption: '' } },
    ],
    metadata: { createdAt: Date.now(), updatedAt: Date.now(), editor: 'blocknote', blocknoteVersion: '0.51.2' },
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
  const exe = process.platform === 'win32'
    ? path.join(electronRoot, 'dist', 'electron.exe')
    : path.join(electronRoot, 'dist', process.platform === 'darwin'
      ? 'Electron.app/Contents/MacOS/Electron' : 'electron')
  if (!fs.existsSync(exe)) throw new Error('找不到 electron 可执行文件: ' + exe)
  const childEnv = { ...process.env }
  delete childEnv.ELECTRON_RUN_AS_NODE
  const spawned = spawn(exe, ['.', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows'], {
    cwd: PROJECT, env: childEnv, stdio: 'ignore', detached: false,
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
    try { pages = await browser.pages() } catch { /* 页面还在启动 */ }
    for (const candidate of pages) {
      try { if (candidate.url().includes('index.html')) return candidate } catch { /* 页面刚关闭 */ }
    }
    await sleep(300)
  }
  throw new Error('找不到 renderer 页面')
}

async function waitFor(page, fn, timeout = 12000, ...args) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await page.evaluate(fn, ...args)) return true
    await sleep(250)
  }
  return false
}

async function enterWorkspace(page) {
  await page.setViewport({ width: 1400, height: 900 })
  await page.evaluate((dir) => {
    localStorage.setItem('topomind_last_workspace', dir)
    localStorage.setItem('topomind_recent_workspaces', JSON.stringify([{ path: dir, lastOpened: Date.now() }]))
    localStorage.setItem('topomind_detail_sidebar_collapsed', 'false')
  }, WORKDIR)
  await page.reload({ waitUntil: 'networkidle2' })
  await sleep(1800)
  await page.evaluate((name) => {
    const els = [...document.querySelectorAll('*')].filter((e) =>
      e.children.length === 0 && (e.textContent || '').includes(name))
    if (els.length) els[0].parentElement?.click()
  }, KB_NAME)
  return waitFor(page, (id) => !!document.querySelector(`.react-flow__node[data-id="${id}"]`), 12000, NODE_ID)
}

async function openDocument(page) {
  await page.evaluate((id) => document.querySelector(`[data-tm-doc-icon="${id}"]`)?.click(), NODE_ID)
  return waitFor(page, () => !!document.querySelector('.bn-editor[contenteditable="true"]'))
}

function imageStateScript() {
  return [...document.querySelectorAll('.bn-editor img')].map((img) => {
    const src = img.getAttribute('src') ?? ''
    return {
      // 签名 URL 的 query 含密钥 ID，日志里只留形态不留签名参数。
      src: src.includes('?') ? `${src.split('?')[0]}?<signed>` : src,
      complete: img.complete,
      naturalWidth: img.naturalWidth,
    }
  })
}

async function main() {
  setupWorkDir()
  await storage.remove(STORAGE_KEY).catch(() => {})
  await storage.upload(STORAGE_KEY, Buffer.from(SVG))
  const { spawned } = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    const page = await findRendererPage(browser)
    check('夹具就绪且 COS 上已有图片对象', fs.existsSync(GRAPH_FILE) && await storage.exists(STORAGE_KEY))
    check('进入工作空间并渲染节点', await enterWorkspace(page))
    check('打开右栏智能文档', await openDocument(page))

    const loaded = await waitFor(page, () => {
      const imgs = [...document.querySelectorAll('.bn-editor img')]
      return imgs.some((img) => (img.getAttribute('src') ?? '').startsWith('local-file://')
        && img.complete && img.naturalWidth > 0)
    }, 20000)
    const images = await page.evaluate(imageStateScript)
    check('COS 图片回源后经 local-file:// 真实加载（非签名 URL）', loaded, JSON.stringify(images))
    const localFiles = cacheFiles()
    check('本地回源缓存落盘且内容正确',
      localFiles.some((file) => file.endsWith(IMAGE_NAME) && fs.readFileSync(file, 'utf8') === SVG),
      JSON.stringify(localFiles.map((f) => path.relative(CACHE_DIR, f))))

    // 断源：删掉 COS 对象后重载页面，缓存必须独立撑起图片显示。
    await storage.remove(STORAGE_KEY)
    await enterWorkspace(page)
    const reopened = await openDocument(page)
    const offlineLoaded = await waitFor(page, () => {
      const imgs = [...document.querySelectorAll('.bn-editor img')]
      return imgs.some((img) => (img.getAttribute('src') ?? '').startsWith('local-file://')
        && img.complete && img.naturalWidth > 0)
    }, 20000)
    const offlineState = await page.evaluate(() => ({
      editors: document.querySelectorAll('.bn-editor').length,
      imgs: [...document.querySelectorAll('.bn-editor img')].map((img) => ({
        src: (img.getAttribute('src') ?? '').split('?')[0],
        complete: img.complete,
        naturalWidth: img.naturalWidth,
      })),
    }))
    check('删除云端对象后重载仍可读（离线缓存生效）', reopened && offlineLoaded,
      JSON.stringify({ reopened, ...offlineState }))

    // 写链路：真实 IPC 写入附件 → COS 对象 → 地址解析 → 缓存写穿。
    const written = await page.evaluate(async (dir, nodeId, name, svg) => {
      const base64 = btoa(unescape(encodeURIComponent(svg)))
      return window.electronAPI.invoke('db:writeAttachmentBase64', dir, nodeId, name, 'image/svg+xml', base64)
    }, WORKDIR, CARD_PATH, 'written.svg', SVG)
    const writtenKey = `${CARD_PATH}/_attach/written.svg`
    check('渲染进程 IPC 写入附件并返回 attachmentRef', written === '_attach/written.svg', String(written))
    check('新附件写入当前驱动的 COS', await storage.exists(writtenKey))
    check('本地 _attach 目录不再接收新附件',
      !fs.existsSync(path.join(KB_DIR, NODE_ID, '_attach', 'written.svg')))
    const writtenUrl = await page.evaluate(async (dir, nodeId, ref) =>
      window.electronAPI.invoke('db:getAttachmentAbsoluteUrl', dir, nodeId, ref),
    WORKDIR, CARD_PATH, written)
    check('地址解析返回稳定本地地址', /^local-file:\/\//.test(writtenUrl || ''), String(writtenUrl).slice(0, 160))
    const list = await page.evaluate(async (dir, cardPath) =>
      window.electronAPI.invoke('db:listAttachments', dir, cardPath), WORKDIR, CARD_PATH)
    check('附件面板列表由统一抽象合并云端对象',
      Array.isArray(list) && list.length === 1 && list[0].name === 'written.svg', JSON.stringify(list))
    // 容器媒体（图片容器 / CardSpec）同样收口到统一抽象。
    const assetKey = `${CARD_PATH}/_docs/assets/asset.svg`
    await storage.upload(assetKey, Buffer.from(SVG))
    const assetUrl = await page.evaluate(async (dir, cardPath, rel) =>
      window.electronAPI.invoke('db:resolveCardAssetUrl', dir, cardPath, rel),
    WORKDIR, CARD_PATH, 'assets/asset.svg')
    check('容器媒体地址由统一抽象生成', /^local-file:\/\//.test(assetUrl || ''), String(assetUrl).slice(0, 160))
    check('容器媒体可真实加载', await page.evaluate(async (src) => {
      const img = document.createElement('img')
      img.src = src
      document.body.appendChild(img)
      await new Promise((resolve) => {
        const end = Date.now() + 15000
        const tick = () => (img.complete || Date.now() > end) ? resolve() : setTimeout(tick, 100)
        tick()
      })
      const ok = img.naturalWidth > 0
      img.remove()
      return ok
    }, assetUrl))
    await storage.remove(assetKey).catch(() => {})
    await storage.remove(writtenKey).catch(() => {})
  } finally {
    if (spawned) spawned.kill()
    await browser.disconnect().catch(() => {})
    await storage.remove(STORAGE_KEY).catch(() => {})
    await storage.remove(`${CARD_PATH}/_attach/written.svg`).catch(() => {})
    await storage.remove(`${CARD_PATH}/_docs/assets/asset.svg`).catch(() => {})
    await storage.dispose()
  }
}

main().then(() => {
  const failed = results.filter((r) => !r.ok)
  console.log(`\n${failed.length ? 'FAILED' : 'COS_STORAGE_GUI_PASSED'} (${results.length - failed.length}/${results.length})`)
  if (failed.length) process.exitCode = 1
}, (error) => {
  console.error('GUI 冒烟异常:', error)
  process.exitCode = 1
})
