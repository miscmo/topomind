/**
 * 深浅主题真机冒烟：独立 Electron profile / 独立 CDP 端口（默认 9255，
 * 可用 TOPOMIND_THEME_CDP_PORT 覆盖），验证首帧主题脚本 + themeStore 在真实
 * Chromium 里把 data-theme / data-theme-base / .dark / 计算色全部切到正确主题。
 *
 * 只验证全局主题 token 与计算后的 body 前景/背景色；页面级视觉细节（编辑器、
 * Excalidraw、HTML 卡片等）仍以 verify:contrast + 人工走查为主。
 *
 * 用法：npm run verify:theme:gui
 */
import puppeteer from 'puppeteer'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.TOPOMIND_THEME_CDP_PORT || 9255)
const CDP_URL = `http://127.0.0.1:${PORT}`
const PROFILE = path.join(os.tmpdir(), 'tm-theme-gui-profile')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function reachable() {
  try {
    return (await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1200) })).ok
  } catch {
    return false
  }
}

let child = null
try {
  if (!(await reachable())) {
    const exe = path.join(
      PROJECT, 'node_modules', 'electron', 'dist',
      process.platform === 'win32' ? 'electron.exe' : 'electron',
    )
    if (!fs.existsSync(exe)) throw new Error(`找不到 electron 可执行文件: ${exe}`)
    fs.rmSync(PROFILE, { recursive: true, force: true })
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    child = spawn(exe, ['.', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`], {
      cwd: PROJECT,
      env,
      stdio: 'ignore',
    })
    for (let i = 0; i < 60; i += 1) {
      if (await reachable()) break
      await sleep(500)
    }
    if (!(await reachable())) throw new Error(`Electron 调试端口未就绪: ${CDP_URL}`)
  }

  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null })
  let page = null
  for (let i = 0; i < 60 && !page; i += 1) {
    for (const candidate of await browser.pages()) {
      try {
        if (candidate.url().includes('index.html')) { page = candidate; break }
      } catch {
        // 页面切换中
      }
    }
    if (!page) await sleep(300)
  }
  if (!page) throw new Error('找不到 renderer 页面')
  await page.waitForSelector('#root', { timeout: 15000 })

  const readTheme = () => page.evaluate(() => {
    const root = document.documentElement
    const cs = getComputedStyle(root)
    const body = getComputedStyle(document.body)
    const setup = document.querySelector('#setup-page')
    const setupStyle = setup ? getComputedStyle(setup) : null
    return {
      datasetTheme: root.dataset.theme,
      datasetBase: root.dataset.themeBase,
      darkClass: root.classList.contains('dark'),
      colorScheme: root.style.colorScheme,
      bgApp: cs.getPropertyValue('--color-bg-app').trim(),
      textPrimary: cs.getPropertyValue('--color-text-primary').trim(),
      accent: cs.getPropertyValue('--color-accent').trim(),
      controlBorder: cs.getPropertyValue('--color-control-border').trim(),
      focusRing: cs.getPropertyValue('--color-focus-ring').trim(),
      bodyBg: body.backgroundColor,
      bodyColor: body.color,
      setupBg: setupStyle ? setupStyle.backgroundColor : null,
    }
  })

  const setThemeAndRead = async (theme) => {
    await page.evaluate((value) => localStorage.setItem('topomind:theme-mode', value), theme)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('#root', { timeout: 15000 })
    await sleep(400)
    return readTheme()
  }

  const light = await setThemeAndRead('light')
  const dark = await setThemeAndRead('dark')

  const results = []
  const check = (name, ok, detail = '') => {
    results.push({ name, ok: Boolean(ok) })
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  → ${detail}` : ''}`)
  }
  check('浅色主题基线', light.datasetTheme === 'github-light' && light.datasetBase === 'light'
    && light.darkClass === false && light.colorScheme === 'light'
    && light.bgApp === '#ffffff' && light.textPrimary === '#111111' && light.accent === '#c8102e'
    && light.controlBorder === '#8a8a8a' && light.focusRing === '#c8102e'
    && light.setupBg === 'rgb(255, 255, 255)', JSON.stringify(light))
  check('深色主题基线', dark.datasetTheme === 'dark' && dark.datasetBase === 'dark'
    && dark.darkClass === true && dark.colorScheme === 'dark'
    && dark.bgApp === '#111111' && dark.textPrimary === '#f2f2f2' && dark.accent === '#fa758b'
    && dark.controlBorder === '#6a6a6a' && dark.focusRing === '#fa758b'
    && dark.setupBg === 'rgb(17, 17, 17)', JSON.stringify(dark))
  check('浅色计算色', light.bodyBg === 'rgb(255, 255, 255)' && light.bodyColor === 'rgb(17, 17, 17)',
    `${light.bodyBg} / ${light.bodyColor}`)
  check('深色计算色', dark.bodyBg === 'rgb(17, 17, 17)' && dark.bodyColor === 'rgb(242, 242, 242)',
    `${dark.bodyBg} / ${dark.bodyColor}`)

  await browser.disconnect()
  const failed = results.filter((item) => !item.ok)
  if (failed.length > 0) {
    console.error(`THEME_GUI_FAILED (${results.length - failed.length}/${results.length})`)
    process.exitCode = 1
  } else {
    console.log(`THEME_GUI_VERIFIED (${results.length}/${results.length})`)
  }
} finally {
  if (child && !child.killed) child.kill()
  await sleep(300)
  try { fs.rmSync(PROFILE, { recursive: true, force: true }) } catch { /* ignore */ }
}
