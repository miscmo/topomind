/**
 * 「输入控件聚焦不画主题色矩形框」真机回归。
 *
 * 用法（项目根目录执行）：node scripts/verify-input-focus-gui.mjs
 *
 * 独立 CDP 端口 9252 + 独立临时工作区 + 独立 Electron profile，绝不复用 9222。
 * 覆盖画布节点搜索 / 双击重命名两处，并做全页扫描：当前渲染出的每个
 * input/textarea/select 聚焦后 computed outline 都必须是 none。
 * 同时确认契约控件没有因此失去焦点反馈 —— .tm-input 聚焦后边框变为强调色。
 */
import puppeteer from 'puppeteer'
import fs from './lib/db-gui-fs.mjs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { importLegacyWorkspace } from './legacy/migrate-legacy.js'
import { closeAllDatabases } from '../electron/db/connection.js'

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.TOPOMIND_CDP_PORT || 9252)
const CDP_URL = `http://127.0.0.1:${PORT}`
const ROOT = path.join(os.tmpdir(), 'tm-gui-input-focus')
const WORKDIR = path.join(ROOT, 'workdir')
const PROFILE = path.join(ROOT, 'profile')
const KB_NAME = '焦点回归库'
const KB_DIR = path.join(WORKDIR, 'kbs', KB_NAME)
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const results = []

function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: String(detail) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`)
}
function setupWorkDir() {
  if (!ROOT.includes('tm-gui-input-focus')) throw new Error('拒绝重建非测试目录: ' + ROOT)
  if (fs.existsSync(ROOT)) fs.rmSync(ROOT, { recursive: true, force: true })
  for (const d of [path.join(WORKDIR, 'kbs'), path.join(WORKDIR, 'logs')]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(WORKDIR, '_config.json'), JSON.stringify({ version: 1 }), 'utf8')
  fs.mkdirSync(KB_DIR, { recursive: true })
  fs.writeFileSync(path.join(KB_DIR, '_graph.json'), JSON.stringify({
    children: { 'focus-node': { name: '焦点测试节点', kind: 'knowledge', x: 60, y: 48 } },
    edges: [], zoom: 1, pan: { x: 0, y: 0 },
  }, null, 2), 'utf8')
  // 旧档自动迁移已从运行时下线：夹具必须显式把造好的 kbs/ 目录导入 SQLite，
  // 否则工作区里没有 topomind.db，「进入工作空间」第一步就整体跪。
  importLegacyWorkspace(WORKDIR)
  closeAllDatabases()
}
async function cdpReachable() {
  try { return (await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1200) })).ok } catch { return false }
}
async function connectOrLaunch() {
  if (await cdpReachable()) return null
  const electronRoot = path.join(PROJECT, 'node_modules', 'electron')
  const exe = path.join(electronRoot, 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
  if (!fs.existsSync(exe)) throw new Error('找不到 electron 可执行文件: ' + exe)
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const spawned = spawn(exe, ['.', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
  { cwd: PROJECT, env, stdio: 'ignore', detached: false })
  for (let i = 0; i < 60; i += 1) { if (await cdpReachable()) return spawned; await sleep(500) }
  spawned.kill()
  throw new Error('Electron 调试端口未就绪: ' + CDP_URL)
}
async function findRendererPage(browser) {
  for (let i = 0; i < 60; i += 1) {
    for (const p of await browser.pages()) { try { if (p.url().includes('index.html')) return p } catch { /* 页面正在切换 */ } }
    await sleep(300)
  }
  throw new Error('找不到 renderer 页面')
}
async function waitFor(page, fn, timeout = 12000) {
  const end = Date.now() + timeout
  while (Date.now() < end) { if (await page.evaluate(fn)) return true; await sleep(250) }
  return false
}
/** 读取当前活跃控件的焦点态；文本文件控件鼠标点击也匹配 :focus-visible。 */
async function focusState(page) {
  return page.evaluate(() => {
    const e = document.activeElement
    if (!e) return null
    const c = getComputedStyle(e)
    return {
      tag: e.tagName, cls: String(e.className).slice(0, 100),
      outlineStyle: c.outlineStyle, outlineWidth: c.outlineWidth, outlineOffset: c.outlineOffset,
      outlineColor: c.outlineColor, borderColor: c.borderTopColor,
      focusVisible: e.matches(':focus-visible'),
      accent: getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim(),
    }
  })
}
function noOutline(s) {
  return !!s && s.outlineStyle === 'none' && (s.outlineWidth === '0px' || s.outlineWidth === '0')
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
    const els = [...document.querySelectorAll('*')].filter(e => e.children.length === 0 && (e.textContent || '').includes(name))
    if (els.length) els[0].parentElement?.click()
  }, KB_NAME)
  return waitFor(page, () => !!document.querySelector('.react-flow__node[data-id="focus-node"]'))
}

async function main() {
  setupWorkDir()
  const spawned = await connectOrLaunch()
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null, protocolTimeout: 300000 })
  try {
    const page = await findRendererPage(browser)
    check('进入工作空间并渲染测试节点', await enterWorkspace(page))
    // 左栏默认展开会盖住左上角的测试节点，先按唯一开关收起再测焦点。
    await page.evaluate(() => document.querySelector('[data-tm-left-dock-collapse]')?.click())
    await waitFor(page, () => !document.querySelector('[data-tm-node-tree-panel]'), 4000)

    // 1) 画布节点搜索框（Ctrl+F）
    await page.mouse.click(700, 500)
    await page.keyboard.down('Control'); await page.keyboard.press('f'); await page.keyboard.up('Control')
    await sleep(600)
    await page.click('input[placeholder="搜索画布中的节点..."]')
    const canvasSearch = await focusState(page)
    check('画布节点搜索框：鼠标聚焦无主题色矩形框',
      noOutline(canvasSearch) && canvasSearch.focusVisible, JSON.stringify(canvasSearch))
    await page.keyboard.press('Escape'); await sleep(300)

    // 2) 节点双击重命名
    const center = await page.evaluate(() => {
      const n = document.querySelector('.react-flow__node[data-id="focus-node"]')
      const r = n?.getBoundingClientRect(); return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null
    })
    if (center) { await page.mouse.click(center.x, center.y); await sleep(300) }
    const titlePt = await page.evaluate(() => {
      const e = document.querySelector('.react-flow__node[data-id="focus-node"] [title="双击编辑标题"]')
      const r = e?.getBoundingClientRect(); return r ? { x: r.x + r.width / 2, y: r.y + 12 } : null
    })
    if (titlePt) { await page.mouse.click(titlePt.x, titlePt.y, { clickCount: 2, delay: 80 }); await sleep(500) }
    const rename = await focusState(page)
    check('节点双击重命名输入框：聚焦无主题色矩形框',
      !!titlePt && !!rename && rename.tag === 'INPUT' && noOutline(rename) && rename.focusVisible,
      JSON.stringify(rename))
    await page.keyboard.press('Escape'); await sleep(200)

    // 4) 全页扫描：当前渲染的每个输入控件聚焦后都不画 outline
    const offenders = await page.evaluate(() => {
      const out = []
      for (const e of document.querySelectorAll('input, textarea, select')) {
        e.focus()
        const c = getComputedStyle(e)
        if (c.outlineStyle !== 'none' && c.outlineStyle !== '') {
          out.push({ tag: e.tagName, cls: String(e.className).slice(0, 80), outline: `${c.outlineStyle} ${c.outlineWidth} ${c.outlineColor}` })
        }
      }
      return out
    })
    check('全页扫描：无任一 input/textarea/select 带 outline', offenders.length === 0, JSON.stringify(offenders))

    // 5) 契约控件仍保有反馈：.tm-input 聚焦后边框变强调色（等 150ms 过渡）
    await page.evaluate(() => document.querySelector('[data-tm-left-dock-tab="canvasSettings"]')?.click())
    await sleep(400)
    const idle = await page.evaluate(() => getComputedStyle(document.querySelector('[data-tm-canvas-grid-width]')).borderTopColor)
    await page.click('[data-tm-canvas-grid-width]')
    await sleep(300)
    const contract = await focusState(page)
    const accentRgb = await page.evaluate(() => {
      const el = document.createElement('span'); el.style.color = 'var(--color-accent)'
      document.body.appendChild(el); const v = getComputedStyle(el).color; el.remove(); return v
    })
    check('契约控件 .tm-input 无 outline', noOutline(contract), JSON.stringify(contract))
    check('契约控件聚焦仍有反馈（边框变强调色）',
      !!contract && contract.borderColor !== idle && contract.borderColor === accentRgb,
      JSON.stringify({ idle, focused: contract?.borderColor, accentRgb }))
  } finally {
    await browser.disconnect()
    if (spawned) spawned.kill()
  }
  const failed = results.filter(r => !r.ok)
  console.log(`\n${failed.length ? 'FAILED' : 'PASSED'} (${results.length - failed.length}/${results.length})`)
  if (failed.length) process.exitCode = 1
}
main().catch(e => { console.error('GUI_ERROR', e); process.exit(1) })
