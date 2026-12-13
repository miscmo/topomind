/**
 * 附件存储配置界面真机 GUI 冒烟。
 *
 * 运行（需先 npm run build）：
 *   TOPOMIND_COS_SECRET_ID=xxx TOPOMIND_COS_SECRET_KEY=xxx \
 *   TOPOMIND_COS_BUCKET=xxx TOPOMIND_COS_REGION=xxx \
 *   node scripts/verify-storage-settings-gui.mjs
 *
 * 关键点：Electron 子进程显式剔除 COS 环境变量，全部凭证只通过设置页填进去，
 * 验证「不用环境变量 + 必须配置密钥才能开 COS」与「新机器口令解锁」两条链路。
 * 独立 CDP 端口 9254 / 独立工作区 / 独立 profile，所有对象写在独立前缀下并清理。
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
const PORT = Number(process.env.TOPOMIND_SETTINGS_CDP_PORT || 9254)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-gui-storage-settings')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE_A = path.join(ROOT, 'profile-a')
const PROFILE_B = path.join(ROOT, 'profile-b')
const KB_NAME = '配置界面测试库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const CONFIG_FILE = path.join(WORKDIR, '_config.json')
const PORTABLE_FILE = path.join(WORKDIR, '.topomind', 'storage', 'credentials.json')
const DEVICE_FILE = path.join(PROFILE_A, 'storage-credentials.json')
const PREFIX = 'topomind-settings-smoke'
const CARD_PATH = `${KB_NAME}/node-a`
const WRITTEN_KEY = `${CARD_PATH}/_attach/written.svg`
const PASSPHRASE = 'test-sync-pass'
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"></svg>'

const env = process.env
const secretId = env.TOPOMIND_COS_SECRET_ID || ''
const secretKey = env.TOPOMIND_COS_SECRET_KEY || ''
const bucket = env.TOPOMIND_COS_BUCKET || ''
const region = env.TOPOMIND_COS_REGION || ''
if (!bucket || !region || !secretId || !secretKey) {
  console.error('缺少 TOPOMIND_COS_SECRET_ID / TOPOMIND_COS_SECRET_KEY / TOPOMIND_COS_BUCKET / TOPOMIND_COS_REGION')
  process.exit(2)
}
// 脚本侧用它清对象和验对象；GUI 子进程的这套变量会被显式删除。
const storage = await createStorageFacade({
  config: {
    driver: 'cos',
    common: { keyPrefix: PREFIX, cache: { enabled: false } },
    private: { cos: { bucket, region, secretId, secretKey } },
  },
  workDir: os.tmpdir(),
})

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}

function setupWorkDir() {
  if (!ROOT.includes('tm-gui-storage-settings')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  fs.mkdirSync(path.join(WORKDIR, 'kbs'), { recursive: true })
  fs.mkdirSync(path.join(WORKDIR, 'logs'), { recursive: true })
  fs.mkdirSync(KB_DIR, { recursive: true })
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ version: 1 }, null, 2), 'utf8')
  fs.writeFileSync(path.join(KB_DIR, '_graph.json'), JSON.stringify({
    children: { 'node-a': { name: '节点', kind: 'knowledge', x: 160, y: 160, width: 120, height: 72 } },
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

async function launchApp(profile) {
  if (await cdpReachable()) throw new Error(`端口 ${PORT} 已被占用，先关闭已有实例`)
  const electronRoot = path.join(PROJECT, 'node_modules', 'electron')
  const exe = process.platform === 'win32'
    ? path.join(electronRoot, 'dist', 'electron.exe')
    : path.join(electronRoot, 'dist', process.platform === 'darwin'
      ? 'Electron.app/Contents/MacOS/Electron' : 'electron')
  const childEnv = { ...process.env }
  delete childEnv.ELECTRON_RUN_AS_NODE
  // 核心：GUI 进程没有任何 COS 环境变量，凭证只能来自设置页。
  for (const key of Object.keys(childEnv)) {
    if (/^(TOPOMIND|COS)_COS_|^COS_(SECRET|BUCKET|REGION)/i.test(key)) delete childEnv[key]
  }
  const spawned = spawn(exe, ['.', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows'], {
    cwd: PROJECT, env: childEnv, stdio: 'ignore', detached: false,
  })
  for (let i = 0; i < 60; i += 1) {
    if (await cdpReachable()) return spawned
    await sleep(500)
  }
  spawned.kill()
  throw new Error('Electron 调试端口未就绪: ' + CDP_URL)
}

async function stopApp(spawned) {
  if (spawned) spawned.kill()
  for (let i = 0; i < 30; i += 1) {
    if (!await cdpReachable()) return
    await sleep(300)
  }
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
  }, WORKDIR)
  await page.reload({ waitUntil: 'networkidle2' })
  await sleep(1600)
  await page.evaluate((name) => {
    const els = [...document.querySelectorAll('*')].filter((e) =>
      e.children.length === 0 && (e.textContent || '').includes(name))
    if (els.length) els[0].parentElement?.click()
  }, KB_NAME)
  return waitFor(page, () => !!document.querySelector('.react-flow__node'), 12000)
}

async function openSettings(page) {
  await page.evaluate(() => document.querySelector('[data-tm-nav-item="settings"]')?.click())
  return waitFor(page, () => !!document.querySelector('[data-tm-storage-settings]'), 10000)
}

async function fill(page, id, value) {
  await page.evaluate((selector, text) => {
    const el = document.querySelector(selector)
    if (el) {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(el, text)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }
  }, `#${id}`, value)
}

async function clickText(page, text) {
  return page.evaluate((label) => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)
    if (!btn || btn.disabled) return false
    btn.click()
    return true
  }, text)
}

async function status(page) {
  return page.evaluate(() => ({
    status: document.querySelector('[data-tm-storage-status]')?.textContent ?? '',
    message: document.querySelector('[data-tm-storage-message]')?.textContent ?? '',
    messageKind: document.querySelector('[data-tm-storage-message]')?.getAttribute('data-tm-storage-message') ?? '',
    cosActive: document.querySelector('[data-tm-storage-driver="cos"]')?.getAttribute('aria-pressed'),
    saveDisabled: [...document.querySelectorAll('button')]
      .find((b) => b.textContent?.trim() === '保存并启用')?.disabled,
  }))
}

async function main() {
  setupWorkDir()
  await storage.remove(WRITTEN_KEY).catch(() => {})
  let spawned = await launchApp(PROFILE_A)
  let browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    let page = await findRendererPage(browser)
    check('进入工作空间并打开设置页', await enterWorkspace(page) && await openSettings(page))
    check('默认强制 COS 且提示未配置密钥', (await status(page)).status.includes('未配置 COS 密钥'))
    check('不再提供本地文件驱动入口', await page.evaluate(() => !document.querySelector('[data-tm-storage-driver="local"]')))

    const initial = await status(page)
    check('无密钥时不允许启用 COS', initial.cosActive === 'true' && initial.saveDisabled === true)
    check('无密钥时给出明确提示', await waitFor(page, () =>
      (document.querySelector('[data-tm-storage-settings]')?.textContent ?? '').includes('必须先填写 SecretId')))

    await fill(page, 'storage-bucket', bucket)
    await fill(page, 'storage-region', region)
    await fill(page, 'storage-key-prefix', PREFIX)
    await fill(page, 'storage-secret-id', secretId)
    await fill(page, 'storage-secret-key', secretKey)
    check('填齐密钥后保存按钮可用', (await status(page)).saveDisabled === false)
    check('点击测试连接', await clickText(page, '测试连接'))
    check('连通性测试通过', await waitFor(page, () =>
      (document.querySelector('[data-tm-storage-message]')?.textContent ?? '').includes('连接成功'), 45000),
      (await status(page)).message)

    check('点击保存并启用', await clickText(page, '保存并启用'))
    const enabled = await waitFor(page, () =>
      (document.querySelector('[data-tm-storage-status]')?.textContent ?? '').includes('腾讯云 COS'), 12000)
    check('设置页显示已启用 COS', enabled, (await status(page)).status)
    const configRaw = fs.readFileSync(CONFIG_FILE, 'utf8')
    check('_config.json 不含明文密钥',
      !configRaw.includes(secretId) && !configRaw.includes(secretKey) && JSON.parse(configRaw).storage.driver === 'cos')
    check('凭证加密落在主进程 userData', fs.existsSync(DEVICE_FILE)
      && !fs.readFileSync(DEVICE_FILE, 'utf8').includes(secretId))

    const ref = await page.evaluate(async (dir, card, b64) =>
      window.electronAPI.invoke('db:writeAttachmentBase64', dir, card, 'written.svg', 'image/svg+xml', b64),
    WORKDIR, CARD_PATH, Buffer.from(SVG).toString('base64'))
    check('写入附件返回稳定引用', ref === '_attach/written.svg', String(ref))
    check('附件对象真的落在 COS', await storage.exists(WRITTEN_KEY), `${PREFIX}/${WRITTEN_KEY}`)

    await page.evaluate(() => document.querySelector('[data-tm-storage-mode="portable"]')?.click())
    await fill(page, 'storage-passphrase', PASSPHRASE)
    await fill(page, 'storage-secret-id', secretId)
    await fill(page, 'storage-secret-key', secretKey)
    check('保存为随工作区同步的凭证包', await clickText(page, '保存并启用'))
    await sleep(1500)
    const portableOk = fs.existsSync(PORTABLE_FILE)
      && !fs.readFileSync(PORTABLE_FILE, 'utf8').includes(secretId) && !fs.existsSync(DEVICE_FILE)
    check('凭证包随工作区加密分发且本机密文已清', portableOk)
    check('同步口令不出现在工作区文件里',
      !fs.readFileSync(PORTABLE_FILE, 'utf8').includes(PASSPHRASE))

    // 换一台机器：只同步工作区，userData 是全新的。
    await browser.disconnect()
    await stopApp(spawned)
    spawned = await launchApp(PROFILE_B)
    browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
    page = await findRendererPage(browser)
    check('新机器进入工作区并打开设置页', await enterWorkspace(page) && await openSettings(page))
    check('新机器提示凭证包需解锁', (await status(page)).status.includes('需解锁'))
    await fill(page, 'storage-unlock', PASSPHRASE)
    check('输入同步口令解锁', await clickText(page, '解锁'))
    const unlocked = await waitFor(page, () =>
      (document.querySelector('[data-tm-storage-message]')?.textContent ?? '').includes('已解锁'), 12000)
    check('新机器解锁后密钥可用且仍是 COS 驱动', unlocked
      && (await status(page)).status.includes('腾讯云 COS'), (await status(page)).status)

    check('清除密钥', await clickText(page, '清除密钥'))
    const cleared = await waitFor(page, () =>
      (document.querySelector('[data-tm-storage-status]')?.textContent ?? '').includes('未配置 COS 密钥'), 12000)
    check('清除后仍强制 COS 且凭证包已删除', cleared && !fs.existsSync(PORTABLE_FILE))
    check('清除后 _config.json 驱动仍为 cos', JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')).storage.driver === 'cos')
    check('清除密钥后储存显示未就绪', (await status(page)).status.includes('未配置 COS 密钥'))
  } finally {
    try { await browser.disconnect() } catch { /* 已断开 */ }
    await stopApp(spawned)
    await storage.remove(WRITTEN_KEY).catch(() => {})
    await storage.dispose()
  }
  const failed = results.filter((item) => !item.ok)
  console.log(`\n${failed.length ? 'FAILED' : 'PASSED'} ${results.length - failed.length}/${results.length} checks`)
  if (failed.length) process.exitCode = 1
}

await main()
