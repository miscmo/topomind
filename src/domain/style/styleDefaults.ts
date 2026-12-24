import type { StyleConfigDefaults } from './styleTypes'
import { NODE_STYLE_THEME_COLOR } from './nodeStyleColors.ts'

/**
 * 连线颜色的预设色板。右侧样式面板与画布浮窗菜单共用同一份定义，
 * 避免两处各写一套 hex（单色制铁律：颜色只定义一份）。
 */
export const EDGE_COLOR_PRESETS = ['#7f8c8d', '#3498db', '#2ecc71', '#f39c12', '#e74c3c', '#9b59b6'] as const

/** 颜色选择器 / 色块在空值时的兜底色（仅作为数据常量，组件不内联 hex）。 */
export const COLOR_INPUT_FALLBACK = '#ffffff'

export const EDITOR_FONT_FAMILIES = {
  documentSans: '"Inter", "SF Pro Display", "PingFang SC", "Helvetica Neue", "Microsoft YaHei", "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif',
  sans: '"Noto Sans SC", "PingFang SC", "Microsoft YaHei", "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif',
  serif: '"Source Han Serif SC", "Noto Serif SC", "Songti SC", "STSong", "SimSun", serif',
  lxgw: '"LXGW WenKai", "LXGW WenKai Screen", "Source Han Serif SC", "Noto Serif SC", serif',
  notoSans: '"Noto Sans SC", "Source Han Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif',
  kaiti: '"Kaiti SC", "STKaiti", "KaiTi", "楷体", serif',
} as const

export function resolveEditorFontFamily(fontFamily: string | null | undefined): string {
  switch (fontFamily) {
    case 'inherit':
    case 'document-sans':
    case '':
    case undefined:
    case null:
      return EDITOR_FONT_FAMILIES.documentSans
    case 'sans-serif':
      return EDITOR_FONT_FAMILIES.sans
    case 'serif':
      return EDITOR_FONT_FAMILIES.serif
    case 'lxgw':
      return EDITOR_FONT_FAMILIES.lxgw
    case 'noto-sans':
      return EDITOR_FONT_FAMILIES.notoSans
    case 'kaiti':
      return EDITOR_FONT_FAMILIES.kaiti
    default:
      return fontFamily
  }
}

export function resolveEditorFontChoice(fontFamily: string | null | undefined): string {
  if (!fontFamily || fontFamily === 'inherit' || fontFamily === EDITOR_FONT_FAMILIES.documentSans) {
    return 'document-sans'
  }
  if (fontFamily === 'sans-serif' || fontFamily === EDITOR_FONT_FAMILIES.sans) {
    return 'sans-serif'
  }
  if (fontFamily === 'serif' || fontFamily === EDITOR_FONT_FAMILIES.serif) {
    return 'serif'
  }
  if (fontFamily === 'lxgw' || fontFamily === EDITOR_FONT_FAMILIES.lxgw) {
    return 'lxgw'
  }
  if (fontFamily === 'noto-sans' || fontFamily === EDITOR_FONT_FAMILIES.notoSans) {
    return 'noto-sans'
  }
  if (fontFamily === 'kaiti' || fontFamily === EDITOR_FONT_FAMILIES.kaiti) {
    return 'kaiti'
  }
  return fontFamily
}

export const STYLE_CONFIG_DEFAULTS: StyleConfigDefaults = {
  defaultEdgeStyle: {
    lineMode: 'straight',
    lineStyle: 'solid',
    // 曲线缺省为直线控制点（归一化 {u:0.5, v:0} 由 edgeCurve 提供）；null 表示"未自定义"
    curveControl: null,
    color: '#7f8c8d',
    // 基础线宽；主线按 1.25 倍加粗 → 次线 1.2 / 主线 1.5，与改造前完全一致
    lineWidth: 1.2,
    arrow: true,
    // 形状/位置默认值沿用改造前 FloatingEdge 的硬编码表现（空心箭头、仅终点），
    // 保证已有图谱外观不因本次改动而变化。
    arrowSize: 12,
    arrowShape: 'hollow',
    arrowPosition: 'end',
  },
  defaultNodeStyle: {
    headerFontSize: 11,
    bodyFontSize: 12,
    // 三个颜色字段默认跟随主题（深色主题下自动换成深色 token，不再写死浅色值）。
    headerColor: NODE_STYLE_THEME_COLOR,
    headerBackgroundColor: NODE_STYLE_THEME_COLOR,
    headerFontWeight: 'normal',
    headerFontStyle: 'normal',
    // 标题文字默认居中：与模板化改造前的横向三段等分表现逐像素一致，老档零跳变。
    headerTextAlign: 'center',
    borderColor: NODE_STYLE_THEME_COLOR,
    borderWidth: 1,
    // 边框层恒直角：圆角会让四角弯离直线格线，破坏与格线的重合契约。
    // 该配置仍作用于卡片内部内容容器的裁切圆角，不影响边框描边层。
    borderRadius: 0,
  },
  // 格数：默认 4 列 × 3 行（30×24 格时 = 120×72 px）
  defaultNodeSize: {
    width: 4,
    height: 3,
  },
  defaultEditorStyle: {
    fontSize: 16,
    fontFamily: 'document-sans',
    lineHeight: 1.75,
    contentWidth: 1200,
    contentMarginRatio: 0.5,
    blockSpacing: 6,
    headingSpacingRatio: 1.5,
    letterSpacing: -0.003,
    fontWeight: 400,
    paperBackground: 'plain',
  },
}
