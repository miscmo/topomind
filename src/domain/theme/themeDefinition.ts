/**
 * 主题注册表（主题系统唯一真源）。
 *
 * 一个主题 = 一组 tokens.css 变量（html[data-theme='<id>']）+ 一个明暗基类 base。
 * 新增主题只需要三步：
 *   1) 在 THEME_DEFINITIONS 追加一项（id / 展示名 / base / 原生窗口底色）；
 *   2) 在 tokens.css 写 html[data-theme='<id>'] 块，**只声明与该主题 base 不同的令牌**：
 *      base='light' 直接继承 :root，base='dark' 经 html[data-theme-base='dark'] 继承深色块；
 *   3) 若引入全新 id，同步 public/theme-init.js 的 THEME_BASES（首帧脚本无法 import 本模块）。
 * 其余消费点（标题栏菜单 / 设置页分段按钮 / 命令参数校验 / 主题色派生档位 /
 * color-scheme / .dark 类 / Electron 窗口底色）都从本表派生，不再各自 if 判断。
 *
 * 本文件是纯数据 + 纯函数（不触碰 DOM / store），Node 门禁可以直接 import 断言。
 */
export type ThemeBase = 'light' | 'dark'
export type ThemeId = 'github-light' | 'dark'

export const LIGHT_THEME: ThemeId = 'github-light'
export const DARK_THEME: ThemeId = 'dark'

export interface ThemeDefinition {
  readonly id: ThemeId
  /** 标题栏菜单与设置页分段按钮共用的展示名。 */
  readonly label: string
  /** 明暗基类：决定 accent 色阶档位、color-scheme、.dark 类与 tokens.css 的 base 继承。 */
  readonly base: ThemeBase
  /**
   * Electron 原生窗口底色（BrowserWindow backgroundColor）。
   * 必须与 tokens.css 中该主题 base 的 --color-bg-app 逐字一致，
   * 一致性由 scripts/verify-critical-regressions.mts 第 68b 组锁定。
   */
  readonly windowBackground: string
}

export const THEME_DEFINITIONS: readonly ThemeDefinition[] = [
  { id: LIGHT_THEME, label: '浅色', base: 'light', windowBackground: '#ffffff' },
  { id: DARK_THEME, label: '深色', base: 'dark', windowBackground: '#111111' },
]

export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === 'string' && THEME_DEFINITIONS.some((def) => def.id === value)
}

export function getThemeDefinition(theme: ThemeId): ThemeDefinition {
  // 传入值在类型上必为合法 id；find 兜底只是防御运行期脏数据，绝不让主题系统抛错。
  return THEME_DEFINITIONS.find((def) => def.id === theme) ?? THEME_DEFINITIONS[0]
}

export function themeBaseOf(theme: ThemeId): ThemeBase {
  return getThemeDefinition(theme).base
}

export function isDarkTheme(theme: ThemeId): boolean {
  return themeBaseOf(theme) === 'dark'
}
