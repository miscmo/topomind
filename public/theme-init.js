/**
 * 首帧主题初始化（经典脚本，同步执行于 <head> 解析期）。
 *
 * 为什么必须独立成文件：生产 CSP 为 `script-src 'self' 'wasm-unsafe-eval'`，
 * 不含 'unsafe-inline'，内联 <script> 会被直接拦截（卡片文档内联脚本被拦也是同一原因）。
 * 用同源外部小脚本，浏览器在解析 <head> 时同步执行，早于首帧绘制，
 * 深色主题用户启动时不再先闪一下浅色界面再跳深色。
 *
 * 逻辑必须与 src/domain/theme/themeDefinition.ts + src/stores/themeStore.ts 保持一致：
 *   - 存储键 topomind:theme-mode；
 *   - 合法主题 id 与明暗基类见 THEME_BASES（与 THEME_DEFINITIONS 的 id/base 一一对应）；
 *   - 已下线主题按 RETIRED_THEME_MAP 一次性映射；
 *   - 无存档 / 非法值回落系统偏好（prefers-color-scheme）。
 * 一致性由 scripts/verify-critical-regressions.mts 在 vm 沙箱里逐项断言，
 * 改主题注册表 / 迁移表 / 存储键时务必同步这里。
 */
(function () {
  var THEME_STORAGE_KEY = 'topomind:theme-mode'
  var LIGHT_THEME = 'github-light'
  var DARK_THEME = 'dark'
  var RETIRED_THEME_MAP = {
    'light': LIGHT_THEME,
    'notion-light': LIGHT_THEME,
    'linear-light': LIGHT_THEME,
    'nord-light': LIGHT_THEME,
    'rose-pine-dawn': LIGHT_THEME,
    'catppuccin-latte': LIGHT_THEME,
    'solarized-light': LIGHT_THEME,
    'dracula': DARK_THEME,
    'monokai': DARK_THEME,
    'github-dark': DARK_THEME,
    'solarized-dark': DARK_THEME,
    'one-dark-pro': DARK_THEME,
    'tokyo-night': DARK_THEME,
    'catppuccin-mocha': DARK_THEME
  }
  // 主题 id → 明暗基类，必须与 themeDefinition.THEME_DEFINITIONS 的 id / base 逐项一致。
  var THEME_BASES = {
    'github-light': 'light',
    'dark': 'dark'
  }

  var theme = null
  try {
    var raw = window.localStorage.getItem(THEME_STORAGE_KEY)
    if (raw && Object.prototype.hasOwnProperty.call(THEME_BASES, raw)) {
      theme = raw
    } else if (raw && Object.prototype.hasOwnProperty.call(RETIRED_THEME_MAP, raw)) {
      theme = RETIRED_THEME_MAP[raw]
    }
  } catch {
    // localStorage 不可用（隐私模式 / 存储被禁）时按系统偏好走，与 store 的回落一致。
  }
  if (!theme) {
    var prefersDark = typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-color-scheme: dark)').matches
    theme = prefersDark ? DARK_THEME : LIGHT_THEME
  }

  var base = THEME_BASES[theme] || THEME_BASES[LIGHT_THEME]
  var root = document.documentElement
  root.dataset.theme = theme
  root.dataset.themeBase = base
  root.style.colorScheme = base
  if (base === 'dark') {
    root.classList.add('dark')
  } else {
    root.classList.remove('dark')
  }
})()
