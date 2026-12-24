/**
 * 画布主题计算值读取：Canvas 2D 不认 `var(--...)`，只能在绘制前把当前主题的
 * 语义 token 解析成具体色值。与 sketchRenderer 的纯几何逻辑分开放置：
 * 本模块触碰 DOM，只在预览 / 编辑态组件里调用，门禁脚本导入渲染器时不会被拉起。
 */
import { DEFAULT_SKETCH_CANVAS_THEME, type SketchCanvasTheme } from './sketchRenderer'
import { isDarkTheme } from '@/domain/theme/themeDefinition'
import type { ThemeMode } from '@/stores/themeStore'

/** 极端情况下（样式尚未注入）按主题明暗兜底，色值与 tokens.css 逐字一致。 */
const DARK_SKETCH_CANVAS_FALLBACK: SketchCanvasTheme = {
  background: '#181818',
  gridLine: '#343434',
  ink: '#f2f2f2',
  accent: '#fa758b',
}

function readToken(styles: CSSStyleDeclaration, name: string, fallback: string): string {
  const value = styles.getPropertyValue(name).trim()
  return value || fallback
}

/**
 * 读取当前主题下的画布配色。调用方必须订阅 useThemeStore 的 theme / accentColor，
 * 并在 useMemo 里以两者为依赖调用本函数 —— 主题切换时先应用 tokens 再触发重渲染，
 * 因此这里读到的是新主题的计算值。
 */
export function readSketchCanvasTheme(theme: ThemeMode, accentColor: string): SketchCanvasTheme {
  const fallback = isDarkTheme(theme) ? DARK_SKETCH_CANVAS_FALLBACK : DEFAULT_SKETCH_CANVAS_THEME
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return fallback
  const styles = getComputedStyle(document.documentElement)
  return {
    background: readToken(styles, '--color-surface', fallback.background),
    gridLine: readToken(styles, '--color-border', fallback.gridLine),
    ink: readToken(styles, '--color-text-primary', fallback.ink),
    accent: readToken(styles, '--color-accent', accentColor || fallback.accent),
  }
}
