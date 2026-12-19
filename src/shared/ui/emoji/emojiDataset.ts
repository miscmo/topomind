/**
 * 表情选择器的中文词库（v5 picker 自定义数据集）。
 *
 * 词库约 480KB，只有用户真正打开选择器时才需要；单独成模块，避免 EmojiGlyph
 * 等常驻展示位经由 emojiData.ts 把它静态带进画布 / 文档 chunk。
 */
import type { EmojiData } from 'emoji-picker-react'
import rawData from './emojiData.zh.json'

/** v5 picker 的自定义数据集：中文名 / 中文别名 / 拼音 / 首字母 / 英文关键词。 */
export const EMOJI_DATA_ZH = rawData as unknown as EmojiData
