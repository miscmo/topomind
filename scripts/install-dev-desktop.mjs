/**
 * 为 Linux dev 模式安装用户级桌面入口（dock 图标）。
 *
 * 背景：Electron 41 在 Wayland 会话默认走原生 Wayland Ozone，窗口没有
 * `_NET_WM_ICON`（那是 X11 属性），所以 `electron/main.js` 里 BrowserWindow
 * 的 `icon` 选项对 GNOME / Ubuntu Dock 无效。Dock 只能用窗口 app_id
 * （≈ WM_CLASS，等于 package.json 的 `name` = topomind）去匹配
 * `~/.local/share/applications/*.desktop` 的 `StartupWMClass`，再取该文件的
 * `Icon=`。打包版由 electron-builder 自动生成 .desktop，dev 模式没有这一环。
 *
 * 约束：
 * - 只在 Linux 生效，且只写用户级 applications，绝不碰系统目录；
 * - 幂等：内容一致时不重写，避免每次 dev 都触发 GNOME 重扫应用目录；
 * - `update-desktop-database` 缺失/失败不阻断 dev（GNOME 靠 GAppInfoMonitor 自动重载）。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TEMPLATE = join(ROOT, 'scripts', 'topomind-dev.desktop.in')
const ICON = join(ROOT, 'build', 'icon.png')
const DESKTOP_ID = 'topomind.desktop'

function main() {
  if (process.platform !== 'linux') {
    console.log('[dev-desktop] 非 Linux 平台，跳过')
    return
  }

  if (!existsSync(ICON)) {
    console.error(`[dev-desktop] 缺少图标 ${ICON}，请先准备 build/icon.png`)
    process.exit(1)
  }

  const dataHome = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share')
  const appDir = join(dataHome, 'applications')
  const target = join(appDir, DESKTOP_ID)
  const content = readFileSync(TEMPLATE, 'utf8').replaceAll('@ROOT@', ROOT)
  if (/@[A-Z_]+@/.test(content)) {
    console.error('[dev-desktop] 模板仍有未替换的占位符')
    process.exit(1)
  }

  mkdirSync(appDir, { recursive: true })
  const unchanged = existsSync(target) && readFileSync(target, 'utf8') === content
  if (unchanged) {
    console.log(`[dev-desktop] 已是最新，跳过 ${target}`)
  } else {
    writeFileSync(target, content, 'utf8')
    console.log(`[dev-desktop] 已安装 ${target}`)
  }

  // 刷新 desktop 数据库只影响 mime 缓存，失败不该阻断 dev 启动。
  const update = spawnSync('update-desktop-database', [appDir], { stdio: 'ignore' })
  if (update.error || update.status !== 0) {
    console.log('[dev-desktop] update-desktop-database 不可用，跳过（不影响 dock 匹配）')
  }
}

main()
