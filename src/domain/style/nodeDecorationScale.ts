/**
 * 节点标题栏装饰尺寸的唯一真源（零 import 纯函数，Node 可直跑）。
 *
 * 历史问题：徽章 / 文档图标吃绝对像素 nodeBadgeSize（默认 14，可手调 8~28），
 * 表情吃 1.08em 却按 1.78em 预留宽度 —— 标题字号一变，三者就互不协调，
 * 这才逼出了「徽章大小」这个本不该存在的手动配置入口。
 *
 * 现在一律由 headerFontSize 派生：模板里的标题字号一改，徽章、文档图标、
 * 表情占位同步长到合适尺寸，不再有任何装饰尺寸配置项。
 */
export interface NodeDecorationScale {
  /** 子节点数徽章直径（px） */
  badgeSize: number
  /** 徽章内数字字号（px） */
  badgeFontSize: number
  /** 自身文档纸片图标边长（px） */
  docIconSize: number
  /** 表情渲染宽度相对标题字号的 em 系数：容器 1.08em × 字形 1.08em */
  emojiWidthEm: number
}

/** 默认标题字号 11px → 徽章 14px，与改造前逐像素一致，存量节点外观不跳动。 */
const BASE_FONT_SIZE = 11
const BASE_BADGE_SIZE = 14
const BADGE_RATIO = BASE_BADGE_SIZE / BASE_FONT_SIZE
const BADGE_MIN = 10
const BADGE_MAX = 36
/** 表情容器 font-size 1.08em 与 EmojiGlyph size 1.08em 的复合结果。 */
const EMOJI_CONTAINER_EM = 1.08
const EMOJI_GLYPH_EM = 1.08
export const EMOJI_WIDTH_EM = EMOJI_CONTAINER_EM * EMOJI_GLYPH_EM

/** 防御性输入边界：调用方传入的是已 clamp 过的标题字号，这里只兜住脏数据。 */
const FONT_SIZE_MIN = 1
const FONT_SIZE_MAX = 64

export function deriveNodeDecorationScale(headerFontSize: number): NodeDecorationScale {
  const raw = Number.isFinite(headerFontSize) ? headerFontSize : BASE_FONT_SIZE
  const fontSize = Math.min(Math.max(raw, FONT_SIZE_MIN), FONT_SIZE_MAX)
  const badgeSize = Math.min(Math.max(Math.round(fontSize * BADGE_RATIO), BADGE_MIN), BADGE_MAX)
  return {
    badgeSize,
    badgeFontSize: Math.max(8, Math.round(badgeSize * 0.64)),
    docIconSize: Math.max(8, Math.round(badgeSize * 0.72)),
    emojiWidthEm: EMOJI_WIDTH_EM,
  }
}
