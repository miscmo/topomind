/**
 * 编组样式模板：全局唯一预设（**单例，不是库**）。
 *
 * 【为什么是单例】节点模板是「库」（多套 + 默认 id + 可增删），组不需要：
 * 组不是节点、没有逐组外观快照，历史上组的边框色 / 线宽 / 标题字体全是写死的常量。
 * 这里只提供**一个**全局预设「编组样式」：不可删除、不可改名、只能编辑，
 * 所有编组默认跟随它；组表里显式写过的 `frameStyle` 仍然优先（组级覆盖）。
 *
 * 【适配编组：刻意剔除的节点外观项】
 *  - `bodyFontSize`：组没有正文，框内是成员节点，各自带自己的外观；
 *  - `headerBackgroundColor`：方案 3 之后 above 标题区**必须透明**（否则会盖掉
 *    显示框自己的内外线），below 兜底才用 surface 底色 —— 开放背景色会破坏这条铁律；
 *  - `borderRadius`：零留白铁律 `NODE_GROUP_FRAME_RADIUS_PX = 0`，组框必须压在成员
 *    最外侧格线上，圆角会让四角缩回去、与格线错位；
 *  - 标题显隐：仍是组级二元落盘字段 `showHeader`（只有显式 false 才落盘），
 *    模板不提供三态，否则「跟随模板」与「显式常驻」无法区分。
 *
 * 【颜色为什么有 theme】组是覆盖层，边框 / 标题色历史上跟随主题变量
 * （`--color-border-strong` / `--color-text-muted`）。模板默认存 `theme`
 * ⇒ 渲染层换回变量，**默认零视觉跳变**；用户改成具体 hex 后就是固定色。
 *
 * 【线宽为什么是「基准宽度」】历史常量是 双线外 1 / 内 1.5、单线 1.5。
 * 模板存基准宽度（默认 1），渲染层按 `GROUP_FRAME_INNER_RATIO` 换算，
 * 并保证「外线 + gap + 内线 ≤ NODE_GROUP_FRAME_BAND」（线宽全部向内，
 * 超出就会压到成员第一行）。默认配置换算结果与历史常量逐像素一致。
 *
 * 本模块零 React / 零浏览器全局，可被 Node 侧专项验收脚本直接 bundle 真跑。
 */
import {
  NODE_GROUP_FRAME_BAND,
  NODE_GROUP_FRAME_DOUBLE_GAP,
  NODE_GROUP_FRAME_STYLES,
  type NodeGroup,
} from '../graph/nodeGroups.ts'
import { NODE_TITLE_ALIGN_VALUES, type NodeTitleAlign } from './nodeTitleAlign.ts'
import { clampNumber, finiteNumber } from './styleConstraints.ts'

/** 模板 id / 名称恒定：单例预设，不允许改名、不允许删除。 */
export const GROUP_STYLE_TEMPLATE_ID = 'builtin-group-style'
export const GROUP_STYLE_TEMPLATE_NAME = '编组样式'

/** 颜色取「跟随主题」：渲染层换成对应 CSS 变量，模板不写死色值。 */
export const GROUP_STYLE_THEME_COLOR = 'theme'
/** 边框色跟随主题时用的变量（与改造前组框外线完全一致）。 */
export const GROUP_BORDER_THEME_VAR = 'var(--color-border-strong)'
/** 标题色跟随主题时用的变量（与改造前组 header 标题完全一致）。 */
export const GROUP_HEADER_THEME_VAR = 'var(--color-text-muted)'
/**
 * 从「跟随主题」切到自定义色时给取色器的**起始值**（亮色主题下上面两个变量的取值）。
 * 只用于 UI 播种，渲染永远走 `resolveGroupColor`；放在领域层是为了不往组件里塞字面色值。
 */
export const GROUP_BORDER_THEME_SAMPLE = '#afb8c1'
export const GROUP_HEADER_THEME_SAMPLE = '#6a737d'

export const GROUP_STYLE_NUMBER_LIMITS = {
  borderWidth: { min: 1, max: 4 },
  headerFontSize: { min: 8, max: 16 },
} as const

/**
 * 内线 / 单线相对基准宽度的倍率：1 → 双线外 1 / 内 1.5、单线 1.5，
 * 与 `NODE_GROUP_FRAME_OUTER_WIDTH` / `NODE_GROUP_FRAME_INNER_WIDTH` 同源。
 */
export const GROUP_FRAME_INNER_RATIO = 1.5

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/

export interface GroupStyle {
  /** 边框样式默认（组表显式 frameStyle 仍优先）。 */
  frameStyle: 'double' | 'solid'
  /** 'theme' = 跟随主题变量；否则 #rrggbb。 */
  borderColor: string
  /** 基准线宽（px）；实际外 / 内线宽由 resolveGroupFrameLineWidths 换算。 */
  borderWidth: number
  headerFontSize: number
  /** 'theme' = 跟随主题变量；否则 #rrggbb。 */
  headerColor: string
  headerFontWeight: 'normal' | 'bold'
  headerFontStyle: 'normal' | 'italic'
  headerTextAlign: NodeTitleAlign
}

export interface GroupStyleTemplate {
  id: string
  name: string
  style: GroupStyle
  /** 恒 true：内置预设，只能编辑 / 恢复默认，不可删除、不可改名。 */
  builtin: true
}

/**
 * 默认值 = 改造前组外观的逐像素快照：
 * 双线、线宽 1（外 1 / 内 1.5）、边框色与标题色跟随主题、标题 10px 左对齐常规体。
 */
export const DEFAULT_GROUP_STYLE: GroupStyle = {
  frameStyle: 'double',
  borderColor: GROUP_STYLE_THEME_COLOR,
  borderWidth: 1,
  headerFontSize: 10,
  headerColor: GROUP_STYLE_THEME_COLOR,
  headerFontWeight: 'normal',
  headerFontStyle: 'normal',
  headerTextAlign: 'left',
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function normalizeColor(raw: unknown, fallback: string): string {
  if (raw === GROUP_STYLE_THEME_COLOR) return GROUP_STYLE_THEME_COLOR
  return typeof raw === 'string' && HEX_COLOR.test(raw) ? raw : fallback
}

function normalizeAlign(raw: unknown, fallback: NodeTitleAlign): NodeTitleAlign {
  return (NODE_TITLE_ALIGN_VALUES as readonly string[]).includes(raw as string)
    ? raw as NodeTitleAlign
    : fallback
}

/** _config.json 读回边界：逐字段归一化 + 钳制，脏值一律回落默认（老档零跳变）。 */
export function normalizeGroupStyle(raw: unknown): GroupStyle {
  const style = isRecord(raw) ? raw : {}
  const defaults = DEFAULT_GROUP_STYLE
  return {
    frameStyle: (NODE_GROUP_FRAME_STYLES as readonly string[]).includes(style.frameStyle as string)
      ? style.frameStyle as GroupStyle['frameStyle']
      : defaults.frameStyle,
    borderColor: normalizeColor(style.borderColor, defaults.borderColor),
    borderWidth: clampNumber(
      finiteNumber(style.borderWidth, defaults.borderWidth),
      GROUP_STYLE_NUMBER_LIMITS.borderWidth.min,
      GROUP_STYLE_NUMBER_LIMITS.borderWidth.max,
    ),
    headerFontSize: clampNumber(
      finiteNumber(style.headerFontSize, defaults.headerFontSize),
      GROUP_STYLE_NUMBER_LIMITS.headerFontSize.min,
      GROUP_STYLE_NUMBER_LIMITS.headerFontSize.max,
    ),
    headerColor: normalizeColor(style.headerColor, defaults.headerColor),
    headerFontWeight: style.headerFontWeight === 'bold' ? 'bold' : defaults.headerFontWeight,
    headerFontStyle: style.headerFontStyle === 'italic' ? 'italic' : defaults.headerFontStyle,
    headerTextAlign: normalizeAlign(style.headerTextAlign, defaults.headerTextAlign),
  }
}

export function cloneDefaultGroupStyleTemplate(): GroupStyleTemplate {
  return {
    id: GROUP_STYLE_TEMPLATE_ID,
    name: GROUP_STYLE_TEMPLATE_NAME,
    style: { ...DEFAULT_GROUP_STYLE },
    builtin: true,
  }
}

/**
 * 读回边界：id / name / builtin **恒为内置值**（单例预设不可改名、不可删除），
 * 只有 style 会被读回 —— 落盘里写了别的 id / name 一律被忽略。
 */
export function normalizeGroupStyleTemplate(raw: unknown): GroupStyleTemplate {
  if (!isRecord(raw)) return cloneDefaultGroupStyleTemplate()
  return {
    id: GROUP_STYLE_TEMPLATE_ID,
    name: GROUP_STYLE_TEMPLATE_NAME,
    style: normalizeGroupStyle(raw.style),
    builtin: true,
  }
}

/** 唯一变更入口：只能改 style（纯函数，幂等）。 */
export function updateGroupStyleTemplate(
  template: GroupStyleTemplate,
  patch: Partial<GroupStyle>,
): GroupStyleTemplate {
  const current = normalizeGroupStyleTemplate(template)
  return { ...current, style: normalizeGroupStyle({ ...current.style, ...patch }) }
}

/** 颜色 → 渲染用 CSS 值：theme 换回主题变量。 */
export function resolveGroupColor(value: string, themeVar: string): string {
  return value === GROUP_STYLE_THEME_COLOR ? themeVar : value
}

/**
 * 基准线宽 → 实际外 / 内线宽（px）。
 *
 * 铁律：线宽全部向内（box-sizing: border-box），因此
 * `外线 + gap + 内线 ≤ NODE_GROUP_FRAME_BAND`，超出就压到成员第一行。
 * 默认基准 1 ⇒ 双线外 1 / 内 1.5、单线 1.5，与历史常量逐像素一致。
 */
export function resolveGroupFrameLineWidths(
  frameStyle: string,
  borderWidth: number,
): { outer: number; inner: number } {
  const base = clampNumber(
    finiteNumber(borderWidth, DEFAULT_GROUP_STYLE.borderWidth),
    GROUP_STYLE_NUMBER_LIMITS.borderWidth.min,
    GROUP_STYLE_NUMBER_LIMITS.borderWidth.max,
  )
  if (frameStyle !== 'double') {
    return { outer: Math.min(base * GROUP_FRAME_INNER_RATIO, NODE_GROUP_FRAME_BAND), inner: 0 }
  }
  const maxOuter = (NODE_GROUP_FRAME_BAND - NODE_GROUP_FRAME_DOUBLE_GAP) / (1 + GROUP_FRAME_INNER_RATIO)
  const outer = Math.min(base, maxOuter)
  return { outer, inner: outer * GROUP_FRAME_INNER_RATIO }
}

export interface ResolvedGroupAppearance {
  frameStyle: 'double' | 'solid'
  /** 组表上是否显式写了 frameStyle（false = 跟随模板）。 */
  frameStyleExplicit: boolean
  /** 渲染用边框色（theme 已换成变量）。 */
  borderColor: string
  outerWidth: number
  innerWidth: number
  headerFontSize: number
  /** 渲染用标题色（theme 已换成变量）。 */
  headerColor: string
  headerFontWeight: 'normal' | 'bold'
  headerFontStyle: 'normal' | 'italic'
  headerTextAlign: NodeTitleAlign
}

/**
 * 渲染 / 菜单唯一解析入口：**模板给默认，组表显式 `frameStyle` 覆盖**。
 * 组级只覆盖边框样式这一项（其它外观组表里根本没有字段），因此不会与模板打架。
 */
export function resolveGroupAppearance(
  template: GroupStyleTemplate,
  group: Pick<NodeGroup, 'frameStyle'> | null | undefined,
): ResolvedGroupAppearance {
  const style = normalizeGroupStyleTemplate(template).style
  const raw = typeof group?.frameStyle === 'string' ? group.frameStyle.trim() : ''
  const explicit = (NODE_GROUP_FRAME_STYLES as readonly string[]).includes(raw)
  const frameStyle = (explicit ? raw : style.frameStyle) as 'double' | 'solid'
  const widths = resolveGroupFrameLineWidths(frameStyle, style.borderWidth)
  return {
    frameStyle,
    frameStyleExplicit: explicit,
    borderColor: resolveGroupColor(style.borderColor, GROUP_BORDER_THEME_VAR),
    outerWidth: widths.outer,
    innerWidth: widths.inner,
    headerFontSize: style.headerFontSize,
    headerColor: resolveGroupColor(style.headerColor, GROUP_HEADER_THEME_VAR),
    headerFontWeight: style.headerFontWeight,
    headerFontStyle: style.headerFontStyle,
    headerTextAlign: style.headerTextAlign,
  }
}
