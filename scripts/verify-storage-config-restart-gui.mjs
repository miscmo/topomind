/**
 * 真机 GUI 冒烟：COS 配置「保存 → 重启软件 → 仍可读」。
 *
 * 事故背景：渲染层写 _config.json 时整文件覆盖，抹掉主进程独占的 storage 段，
 * 用户每次重启都要重新配置 COS。本夹具用独立端口 / 独立 profile / 独立工作区，
 * 只填假密钥（不调用测试连接、不访问 COS），验证非敏感配置与凭证状态持久化。
 *
 * 运行（需先 npm run build）：
 *   node scripts/verify-storage-config-restart-gui.mjs
 */
import puppeteer from 'puppeteer'
import fs from './lib/db-gui-fs.mjs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createRepository } from '../electron/db/repository.js'
import { closeAllDatabases } from '../electron/db/connection.js'

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.TOPOMIND_CONFIG_RESTART_CDP_PORT || 9265)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-gui-storage-config-restart')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = '配置持久化测试库'
const CONFIG_FILE = path.join(WORKDIR, '_config.json')
const BUCKET = 'tm-persistence-1250000000'
const REGION = 'ap-beijing'

const results = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}
function config() {
  return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
}

function setupWorkDir() {
  if (!ROOT.includes('tm-gui-storage-config-restart')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  fs.mkdirSync(WORKDIR, { recursive: true })
  fs.mkdirSync(path.join(WORKDIR, 'logs'), { recursive: true })
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ version: 1 }, null, 2), 'utf8')
  // 旧档自动迁移已下线：夹具直接按 SQLite 唯一真源建库，不再造 kbs/ 目录树。
  const core = createRepository({ getStorage: () => null, shell: {}, showDialog: async () => [] })
  core.createWorkDir(WORKDIR)
  core.createKbsDir(WORKDIR, KB_NAME)
  core.setGraphMeta(WORKDIR, KB_NAME, {
    children: { 'node-a': { name: '节点', kind: 'knowledge', x: 160, y: 160, width: 120, height: 72 } },
    edges: [], zoom: 1, pan: { x: 0, y: 0 },
  })
  closeAllDatabases()
}

async function reachable() {
  try {
    const r = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1200) })
    return r.ok
  } catch { return false }
}

async function launchApp() {
  if (await reachable()) throw new Error(`端口 ${PORT} 已被占用`)
  const exe = path.join(PROJECT, 'node_modules', 'electron', 'dist',
    process.platform === 'win32' ? 'electron.exe' : 'electron')
  const childEnv = { ...process.env }
  delete childEnv.ELECTRON_RUN_AS_NODE
  for (const key of Object.keys(childEnv)) {
    if (/^(TOPOMIND|COS)_COS_|^COS_(SECRET|BUCKET|REGION)/i.test(key)) delete childEnv[key]
  }
  const spawned = spawn(exe, ['.', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows'], {
    cwd: PROJECT, env: childEnv, stdio: 'ignore', detached: false,
  })
  for (let i = 0; i < 60; i += 1) {
    if (await reachable()) return spawned
    await sleep(500)
  }
  spawned.kill()
  throw new Error('Electron 调试端口未就绪: ' + CDP_URL)
}

async function stopApp(spawned, page) {
  // 必须走应用自己的安全退出链路：强杀 Electron 会让 Windows safeStorage 的
  // 加密状态来不及落盘，下一次进程解密失败——那是夹具制造的假阳性，不是产品问题。
  if (page) {
    try {
      await page.evaluate(() => {
        void window.electronAPI.invoke('app:window:close').catch(() => {})
      })
    } catch { /* 窗口关闭会让 evaluate 上下文销毁 */ }
  }
  for (let i = 0; i < 30; i += 1) {
    if (!await reachable()) return
    await sleep(300)
  }
  if (spawned) spawned.kill()
  for (let i = 0; i < 30; i += 1) {
    if (!await reachable()) return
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

async function enterWorkspace(page, reload) {
  await page.setViewport({ width: 1400, height: 900 })
  await sleep(1200)
  if (reload) {
    await page.evaluate((dir) => {
      localStorage.setItem('topomind_last_workspace', dir)
      localStorage.setItem('topomind_recent_workspaces', JSON.stringify([{ path: dir, lastOpened: Date.now() }]))
    }, WORKDIR)
    await page.reload({ waitUntil: 'networkidle2' })
    await sleep(1600)
  }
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
    if (!el) return
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(el, text)
    el.dispatchEvent(new Event('input', { bubbles: true }))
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

async function storageForm(page) {
  return page.evaluate(() => ({
    bucket: document.querySelector('#storage-bucket')?.value ?? '',
    region: document.querySelector('#storage-region')?.value ?? '',
    status: document.querySelector('[data-tm-storage-status]')?.textContent ?? '',
    message: document.querySelector('[data-tm-storage-message]')?.textContent ?? '',
    kind: document.querySelector('[data-tm-storage-message]')?.getAttribute('data-tm-storage-message') ?? '',
  }))
}

async function main() {
  setupWorkDir()
  let spawned = await launchApp()
  let browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    let page = await findRendererPage(browser)
    check('首次启动进入工作区并打开设置页', await enterWorkspace(page, true) && await openSettings(page))

    await fill(page, 'storage-bucket', BUCKET)
    await fill(page, 'storage-region', REGION)
    await fill(page, 'storage-secret-id', 'fake-secret-id-for-persistence-test')
    await fill(page, 'storage-secret-key', 'fake-secret-key-for-persistence-test')
    // 方案 B：保存前挂上渲染侧监听，验证「不重启也收到配置变更广播」。
    await page.evaluate(() => {
      window.__tmConfigChanged = []
      window.electronAPI.on('storage:config-changed', (payload) => window.__tmConfigChanged.push(payload))
    })
    check('点击保存并启用', await clickText(page, '保存并启用'))
    check('保存成功提示', await waitFor(page, () =>
      document.querySelector('[data-tm-storage-message]')?.getAttribute('data-tm-storage-message') === 'ok'))
    check('方案 B：保存后不重启即收到配置变更广播',
      await waitFor(page, () => (window.__tmConfigChanged || []).length >= 1))
    check('方案 B：广播载荷含 workDir 与 epoch',
      await page.evaluate(() => {
        const payload = (window.__tmConfigChanged || [])[0] || {}
        return typeof payload.workDir === 'string' && typeof payload.epoch === 'number'
      }))
    const saved = config()
    check('storage 段落盘且含桶/地域',
      saved.storage?.private?.cos?.bucket === BUCKET && saved.storage?.private?.cos?.region === REGION)
    check('_config.json 不含明文密钥', !fs.readFileSync(CONFIG_FILE, 'utf8').includes('fake-secret'))
    const firstConfig = await page.evaluate(() => window.electronAPI.invoke('storage:config:get'))
    console.log('DIAG first-run credentials=', JSON.stringify(firstConfig.credentials),
      'profileFiles=', fs.readdirSync(PROFILE).filter((name) => /credential|passphrase/i.test(name)))

    // 模拟正常使用中渲染层反复写自己的配置（合并写入 + 整文件写入双保险）。
    await page.evaluate((dir) => window.electronAPI.invoke('db:patchAppConfig', dir, {
      nodeStyleTemplates: [{ id: 'preset-clean' }], kbOrder: ['测试顺序'],
    }), WORKDIR)
    await page.evaluate((dir) => window.electronAPI.invoke('db:writeAppConfig', dir, {
      defaultNodeStyle: { borderWidth: 2 },
    }), WORKDIR)
    const afterWrites = config()
    check('渲染层写配置后 storage 段仍在',
      afterWrites.storage?.private?.cos?.bucket === BUCKET && afterWrites.storage?.private?.cos?.region === REGION)

    // 重启软件（同一 profile / 同一工作区），验证设置页能读回配置。
    await stopApp(spawned, page)
    try { await browser.disconnect() } catch { /* 已断开 */ }
    spawned = await launchApp()
    browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
    page = await findRendererPage(browser)
    check('重启后自动回到工作区并打开设置页', await enterWorkspace(page, false) && await openSettings(page))
    const reopened = await storageForm(page)
    const reopenedConfig = await page.evaluate(() => window.electronAPI.invoke('storage:config:get'))
    console.log('DIAG second-run credentials=', JSON.stringify(reopenedConfig.credentials),
      'profileFiles=', fs.readdirSync(PROFILE).filter((name) => /credential|passphrase/i.test(name)))
    check('重启后 Bucket 未丢失', reopened.bucket === BUCKET, reopened.bucket)
    check('重启后 Region 未丢失', reopened.region === REGION, reopened.region)
    check('重启后密钥状态仍就绪', reopened.status.includes('腾讯云 COS') && !reopened.status.includes('未配置'),
      reopened.status)
    check('重启后文件里 storage 段完整', config().storage?.private?.cos?.bucket === BUCKET)
  } finally {
    try { await browser.disconnect() } catch { /* 已断开 */ }
    await stopApp(spawned)
    if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  }
}

try {
  await main()
} catch (error) {
  console.error('GUI_VERIFY_ERROR', error)
  results.push({ name: '夹具执行', ok: false })
}
const failed = results.filter((item) => !item.ok)
console.log(`\n${failed.length ? 'FAILED' : 'PASSED'}  ${results.length - failed.length}/${results.length}`)
if (failed.length) process.exit(1)
