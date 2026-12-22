/**
 * 节点样式模板颜色字段的取值模型（2026-12-21 深色适配）。
 *
 * 模板只存**语义引用**或固定色，渲染层再解析成 CSS 值，切换主题无需重算：
 *  - `'theme'`             跟随该字段的默认语义变量（NODE_STYLE_THEME_VARS）；
 *  - `'var(--color-xxx)'`  显式绑定某个语义变量（预设「极简」用它表达与卡片同底的标题区）；
 *  - `'#rrggbb'`           固定色（用户自选 / 彩色预设，深浅色下保持本色）。
 *
 * 与编组样式（groupStyleTemplate.ts 的 GROUP_STYLE_THEME_COLOR）同一套哨兵范式。
 * 「跟随主题」时取色器给用户播种的是亮色主题下的样本色（NODE_STYLE_THEME_SAMPLES），
 * 只用于 UI，不放渲染路径；集中在这里是为了不往组件里塞字面色值。
 */
import type { DefaultNodeStyle } from './styleTypes.ts'

export type NodeStyleColorKey = 'headerColor' | 'headerBackgroundColor' | 'borderColor'

export const NODE_STYLE_COLOR_KEYS: readonly NodeStyleColorKey[] = [
  'headerColor',
  'headerBackgroundColor',
  'borderColor',
]

/** 颜色取「跟随主题」：渲染层换成对应 CSS 变量，模板不写死色值。 */
export const NODE_STYLE_THEME_COLOR = 'theme'

/**
 * 各颜色字段「跟随主题」时用的语义变量。
 * 亮色下取值为：#57606a（原 #475569）/ #f6f8fa（原 #f8fafc）/ #e1e6ec（原 #e2e8f0），
 * 与改造前「清爽」默认外观观感一致；深色下自动换成深色 token。
 */
export const NODE_STYLE_THEME_VARS: Record<NodeStyleColorKey, string> = {
  headerColor: 'var(--color-text-secondary)',
  headerBackgroundColor: 'var(--color-bg-muted)',
  borderColor: 'var(--color-border-light)',
}

/** 亮色主题下上面三个变量的取值：仅作「跟随主题」切到自定义色时取色器的起始值。 */
export const NODE_STYLE_THEME_SAMPLES: Record<NodeStyleColorKey, string> = {
  headerColor: '#57606a',
  headerBackgroundColor: '#f6f8fa',
  borderColor: '#e1e6ec',
}

export interface NodeStyleColorUpgrade {
  legacy: string
  next: string
}

export type NodeStyleColorUpgradeMap = Partial<Record<NodeStyleColorKey, NodeStyleColorUpgrade>>

/**
 * 旧版全局默认样式里写死的浅色默认值 → 语义引用。
 * 读 `_config.json` 时升级，老档默认样式在深色主题下不再残留近白横条。
 */
export const LEGACY_DEFAULT_NODE_COLORS: NodeStyleColorUpgradeMap = {
  headerColor: { legacy: '#475569', next: NODE_STYLE_THEME_COLOR },
  headerBackgroundColor: { legacy: '#f8fafc', next: NODE_STYLE_THEME_COLOR },
  borderColor: { legacy: '#e2e8f0', next: NODE_STYLE_THEME_COLOR },
}

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/
const THEME_VAR = /^var\(--[a-z0-9-]+\)$/

/** 读回边界：只放行 `'theme'` / `var(--...)` / `#rrggbb`，脏值回落 fallback。 */
export function normalizeNodeStyleColor(raw: unknown, fallback: string): string {
  if (raw === NODE_STYLE_THEME_COLOR) return NODE_STYLE_THEME_COLOR
  if (typeof raw === 'string' && (HEX_COLOR.test(raw) || THEME_VAR.test(raw))) return raw
  return fallback
}

/** 该值是否属于「跟随主题」类（哨兵或显式语义变量），供设置页 UI 判定。 */
export function isNodeThemeColor(raw: unknown): boolean {
  return raw === NODE_STYLE_THEME_COLOR || (typeof raw === 'string' && THEME_VAR.test(raw))
}

/** 颜色 → 渲染用 CSS 值：`'theme'` 换字段默认变量；显式变量 / hex 原样返回。 */
export function resolveNodeStyleColor(key: NodeStyleColorKey, value: string): string {
  return value === NODE_STYLE_THEME_COLOR ? NODE_STYLE_THEME_VARS[key] : value
}

/**
 * 存量迁移：逐字段把「等于旧字面值」的颜色改写成语义引用，用户改过的字段保持原样。
 * 原地写入新建的归一化对象并返回（幂等：升级后的值不会再命中 legacy）。
 */
export function applyLegacyNodeStyleColorUpgrade<T extends Pick<DefaultNodeStyle, NodeStyleColorKey>>(
  style: T,
  upgrades: NodeStyleColorUpgradeMap,
): T {
  for (const key of NODE_STYLE_COLOR_KEYS) {
    const upgrade = upgrades[key]
    if (upgrade && style[key] === upgrade.legacy) style[key] = upgrade.next
  }
  return style
}
