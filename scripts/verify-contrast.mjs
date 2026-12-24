/**
 * 主题对比度门禁：两套主题（:root 浅色基准 / data-theme-base='dark' 深色覆盖块）
 * 的关键前景 / 背景对必须达到 WCAG 2.1 AA：
 *   - 普通文本 ≥ 4.5:1；
 *   - 焦点环、控件/输入边框等非文本识别信息 ≥ 3:1。
 *
 * 支持 rgba() soft 背景合成：先按 alpha 叠加到基色上，再计算对比度。
 * 只读 tokens.css 真源（不依赖浏览器），新增关键语义 token 时把配对待加入 PAIRS 即可。
 * 运行：npm run verify:contrast
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ACCENT_PRESETS } from '../src/domain/theme/accentPresets.ts'
import { buildAccentTokens } from '../src/domain/theme/accentColor.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TOKENS_PATH = path.join(ROOT, 'src', 'styles', 'tokens.css')
const css = fs.readFileSync(TOKENS_PATH, 'utf8')

const DARK_SELECTOR = "html[data-theme='dark'], html[data-theme-base='dark'], html.dark {"
const rootStart = css.indexOf(':root {')
const darkStart = css.indexOf(`\n${DARK_SELECTOR}`)
const paperStart = css.indexOf('/* 纸张主题的暗色变体')
if (rootStart < 0 || darkStart < rootStart || paperStart < darkStart) {
  console.error('CONTRAST_FAILED: tokens.css 结构异常，找不到 :root / 深色覆盖块 / 纸张暗色块标记')
  process.exit(1)
}

function parseDeclarations(block) {
  const out = {}
  for (const match of block.matchAll(/(--[a-zA-Z0-9-]+)\s*:\s*([^;]+);/g)) {
    out[match[1]] = match[2].trim()
  }
  return out
}

const light = parseDeclarations(css.slice(rootStart, darkStart))
const dark = { ...light, ...parseDeclarations(css.slice(darkStart, paperStart)) }

/** 在括号平衡的前提下找到顶层逗号。 */
function findTopLevelComma(text) {
  let depth = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    else if (ch === ',' && depth === 0) return i
  }
  return -1
}

/** 递归解析 var(--x, fallback)（支持 fallback 内嵌 rgba(...) 等带括号值）。 */
function resolveValue(input, theme, depth = 0) {
  if (depth > 12) return ''
  let value = input
  let guard = 0
  while (value.includes('var(') && guard < 12) {
    guard += 1
    const start = value.indexOf('var(')
    let level = 1
    let end = -1
    for (let i = start + 4; i < value.length; i += 1) {
      if (value[i] === '(') level += 1
      else if (value[i] === ')') {
        level -= 1
        if (level === 0) {
          end = i
          break
        }
      }
    }
    if (end < 0) break
    const inner = value.slice(start + 4, end)
    const comma = findTopLevelComma(inner)
    const ref = (comma < 0 ? inner : inner.slice(0, comma)).trim()
    const fallback = comma < 0 ? '' : inner.slice(comma + 1).trim()
    let replacement = ''
    if (theme[ref] !== undefined) replacement = resolveValue(theme[ref], theme, depth + 1)
    if (!replacement && fallback) replacement = resolveValue(fallback, theme, depth + 1)
    value = `${value.slice(0, start)}${replacement}${value.slice(end + 1)}`
  }
  return value.trim()
}

function resolveToken(name, theme) {
  return resolveValue(theme[name] ?? '', theme)
}

function parseColor(value) {
  if (/^#[0-9a-fA-F]{6}$/.test(value)) {
    return {
      r: parseInt(value.slice(1, 3), 16),
      g: parseInt(value.slice(3, 5), 16),
      b: parseInt(value.slice(5, 7), 16),
      a: 1,
    }
  }
  const match = value.match(/^rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\s*\)$/)
  if (!match) return null
  return { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]), a: match[4] ? Number(match[4]) : 1 }
}

function blend(fg, bg) {
  return {
    r: fg.r * fg.a + bg.r * (1 - fg.a),
    g: fg.g * fg.a + bg.g * (1 - fg.a),
    b: fg.b * fg.a + bg.b * (1 - fg.a),
    a: 1,
  }
}

function relativeLuminance(color) {
  const channel = (v) => {
    const x = v / 255
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(color.r)
    + 0.7152 * channel(color.g)
    + 0.0722 * channel(color.b)
}

function contrastRatio(a, b) {
  const la = relativeLuminance(a)
  const lb = relativeLuminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

/** [前景 token, 背景 token, 最低对比度, 说明, 可选：叠加在背景上的半透明层 token] */
const PAIRS = [
  ['--color-text-primary', '--color-bg-app', 4.5, '主文字 / 应用底色'],
  ['--color-text-primary', '--color-surface', 4.5, '主文字 / 表面'],
  ['--color-text-primary', '--color-bg-muted', 4.5, '主文字 / 弱化底'],
  ['--color-text-primary', '--color-panel-bg', 4.5, '主文字 / 面板底'],
  ['--color-text-primary', '--color-hover-bg', 4.5, '主文字 / 悬停底'],
  ['--color-text-primary', '--color-active-bg', 4.5, '主文字 / 激活底'],
  ['--color-text-secondary', '--color-surface', 4.5, '次文字 / 表面'],
  ['--color-text-secondary', '--color-bg-muted', 4.5, '次文字 / 弱化底'],
  ['--color-text-secondary', '--color-hover-bg', 4.5, '次文字 / 悬停底'],
  ['--color-text-secondary', '--color-active-bg', 4.5, '次文字 / 激活底'],
  ['--color-text-muted', '--color-surface', 4.5, '辅助文字 / 表面'],
  ['--color-text-muted', '--color-bg-app', 4.5, '辅助文字 / 应用底色'],
  ['--color-text-muted', '--color-bg-muted', 4.5, '辅助文字 / 弱化底'],
  ['--color-text-muted', '--color-panel-bg', 4.5, '辅助文字 / 面板底'],
  ['--color-text-muted', '--color-hover-bg', 4.5, '辅助文字 / 悬停底'],
  ['--color-text-muted', '--color-active-bg', 4.5, '辅助文字 / 激活底'],
  ['--color-text-muted', '--titlebar-bg', 4.5, '辅助文字 / 标题栏'],
  ['--color-text-inverse', '--color-primary', 4.5, '按钮反色文字 / 主色'],
  ['--color-text-inverse', '--color-accent', 4.5, '按钮反色文字 / 强调色'],
  ['--color-text-inverse', '--color-danger', 4.5, '按钮反色文字 / 危险色'],
  ['--color-accent', '--color-bg-app', 4.5, '强调色文字 / 应用底色'],
  ['--color-accent', '--color-surface', 4.5, '强调色文字 / 表面'],
  ['--color-accent', '--color-bg-muted', 4.5, '强调色文字 / 弱化底'],
  ['--color-accent', '--color-surface', 4.5, '强调色文字 / accent-soft 底', '--color-accent-soft'],
  ['--color-accent', '--color-surface', 4.5, '强调色文字 / selected 底', '--color-selected-bg'],
  ['--color-danger', '--color-bg-app', 4.5, '危险色 / 应用底色'],
  ['--color-danger', '--color-surface', 4.5, '危险色 / danger-soft 底', '--color-danger-soft'],
  ['--color-warning', '--color-bg-app', 4.5, '警告色 / 应用底色'],
  ['--color-warning', '--color-surface', 4.5, '警告色 / warning-soft 底', '--color-warning-soft'],
  ['--color-success', '--color-bg-app', 4.5, '成功色 / 应用底色'],
  ['--color-success', '--color-surface', 4.5, '成功色 / success-soft 底', '--color-success-soft'],
  ['--titlebar-text', '--titlebar-bg', 4.5, '标题栏文字 / 标题栏底'],
  ['--titlebar-muted', '--titlebar-bg', 4.5, '标题栏辅助文字 / 标题栏底'],
  ['--color-focus-ring', '--color-bg-app', 3, '焦点环 / 应用底色'],
  ['--color-focus-ring', '--color-surface', 3, '焦点环 / 表面'],
  ['--color-accent', '--titlebar-bg', 3, '强调色图标 / 标题栏上的 accent-soft 底', '--color-accent-soft'],
  ['--color-control-border', '--color-surface', 3, '控件边框 / 表面'],
  ['--color-border-strong', '--color-surface', 3, '强边框 / 表面'],
]

const failures = []
const checked = []
for (const [themeName, theme] of [['light', light], ['dark', dark]]) {
  for (const [fgToken, bgToken, min, label, softToken] of PAIRS) {
    const fgValue = resolveToken(fgToken, theme)
    const bgValue = resolveToken(bgToken, theme)
    const fg = parseColor(fgValue)
    const bg = parseColor(bgValue)
    const soft = softToken ? parseColor(resolveToken(softToken, theme)) : null
    if (!fg || !bg || (softToken && !soft)) {
      failures.push(`${themeName} ${label}: 无法解析颜色 ${fgToken}=${fgValue || '<missing>'} / ${bgToken}=${bgValue || '<missing>'}${softToken ? ` / ${softToken}=${resolveToken(softToken, theme) || '<missing>'}` : ''}`)
      continue
    }
    const composedBg = soft ? blend(soft, bg) : bg
    const composedFg = fg.a < 1 ? blend(fg, composedBg) : fg
    const ratio = contrastRatio(composedFg, composedBg)
    if (ratio < min) {
      failures.push(`${themeName} ${label}: ${fgToken} on ${bgToken}${softToken ? ` + ${softToken}` : ''} = ${ratio.toFixed(2)}:1 < ${min}:1`)
    } else {
      checked.push(`${themeName}:${fgToken}/${bgToken}${softToken ? `+${softToken}` : ''}=${ratio.toFixed(2)}`)
    }
  }
}

// 预设主题色与任意自定义色都必须满足同一套对比度下限：预设是一键切换入口，
// 自定义色走同一 harmonize / buildAccentTokens 派生链路，也要覆盖 bg-muted / soft / selected 底。
const checkAccentDerivation = (label, hex, themeName, theme) => {
  const surface = parseColor(resolveToken('--color-surface', theme))
  const muted = parseColor(resolveToken('--color-bg-muted', theme))
  const inverse = parseColor(resolveToken('--color-text-inverse', theme))
  const tokens = buildAccentTokens(hex, themeName)
  const accent = parseColor(tokens['--tm-brand-accent'])
  const primary = parseColor(tokens['--tm-brand-primary'])
  const soft = parseColor(tokens['--tm-brand-soft'])
  const selected = parseColor(tokens['--tm-brand-selected'])
  if (!surface || !muted || !inverse || !accent || !primary || !soft || !selected) {
    failures.push(`${themeName} ${label}(${hex}): 派生色阶无法解析`)
    return
  }
  const checks = [
    ['surface', accent, surface],
    ['bg-muted', accent, muted],
    ['accent-soft', accent, blend(soft, surface)],
    ['selected-bg', accent, blend(selected, surface)],
    ['inverse-on-primary', inverse, primary],
  ]
  for (const [bgLabel, fg, bg] of checks) {
    const ratio = contrastRatio(fg, bg)
    if (ratio < 4.5) {
      failures.push(`${themeName} ${label}(${hex}) ${bgLabel}: ${ratio.toFixed(2)}:1 < 4.5:1`)
    } else {
      checked.push(`${themeName}:${label}/${bgLabel}=${ratio.toFixed(2)}`)
    }
  }
}

for (const preset of ACCENT_PRESETS) {
  for (const [themeName, theme] of [['light', light], ['dark', dark]]) {
    checkAccentDerivation(`preset-${preset.id}`, preset.hex, themeName, theme)
  }
}
// 任意自定义色的对抗样本：曾经在 4.5 边界附近但会跌到 muted / soft 底以下的颜色。
const CUSTOM_ACCENT_PROBES = [
  '#ffff00', '#ff0000', '#00ff00', '#ffffcc', '#12828c', '#268740',
  '#808080', '#ffffff', '#000000', '#dddddd', '#0969da', '#c8102e',
]
for (const probe of CUSTOM_ACCENT_PROBES) {
  for (const [themeName, theme] of [['light', light], ['dark', dark]]) {
    checkAccentDerivation('custom', probe, themeName, theme)
  }
}

if (failures.length > 0) {
  console.error('CONTRAST_FAILED')
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
console.log(`CONTRAST_VERIFIED: ${checked.length} pairs across light/dark themes (WCAG AA)`)
