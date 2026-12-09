import type { KnowledgeNodeData, KnowledgeNodeStyle } from '../../../../../../types'
import { deriveNodeDecorationScale } from '../../../../../../domain/style/nodeDecorationScale'

/**
 * 标题栏「装饰」的唯一事实来源（single source of truth）。
 *
 * 历史 bug：KnowledgeCard.tsx 在标题前新增了关联文档链环（flex item，真实占位），
 * 但当时的 Canvas 影子测量与 useMemo 依赖都没列 linkedDocuments，四处同时漏，
 * 表现为「加了关联文档后节点宽度不再自适应、标题被挤成多行又被裁掉」。
 *
 * 根因是「DOM 渲染」与「影子测量」两套事实来源靠人工同步。现在节点尺寸一律
 * 由格数决定，autoSize.ts 已删除，本模块只服务渲染：KnowledgeCard.tsx 消费
 * descriptor 决定显示什么，signature 由渲染输入整体序列化得来，新增装饰字段
 * 自动进入签名，上游 useMemo 因此自动失效，不再需要手工维护依赖数组。
 *
 * 以后新增装饰：只需在 renderInputs 加一个字段、在 JSX 里消费它，
 * 渲染与缓存失效同时生效，不可能再出现「只改渲染、忘了描述」。
 *
 * 【2026-12-09 装饰尺寸联动】徽章 / 文档图标 / 表情宽度一律由标题字号经
 * deriveNodeDecorationScale 派生，与渲染侧共用同一个系数；原先 1.78em 的
 * emoji 历史估算值（实际渲染只有 1.1664em）和 16 / 22 两个绝对 px 下限已下线，
 * 字号变化时不再出现「图标没跟上」或「预留过宽挤掉标题」。
 */

/**
 * 标题栏唯一的水平内边距：只留 2px 防止文字贴到节点描边，其余宽度全部交给内容。
 * 历史上这里曾取 8px 并为右侧绝对槽位预留 paddingRight（trailingWidth），
 * 装饰改成流内三段后这些预留都下线了；再加任何段间 gap / 预留都会让原本
 * 放得下的标题被迫折行。渲染侧只消费这一个真源，禁止另写常量。
 */
const TITLE_HORIZONTAL_PADDING = 2
/** 标题 flex 容器 gap-[3px]：仅用于装饰宽度估算，渲染侧不得再加段间 gap */
const TITLE_ITEM_GAP = 3
/** 链环 button px-[2px] × 2 */
const LINK_CHIP_PADDING = 4
/** 链环 button fontSize 0.92em，图标 width/height 1em */
const LINK_ICON_EM = 0.92
/** 链环数量数字 0.82em，数字字形宽度约 0.62em/字符 */
const LINK_COUNT_EM = 0.82
const DIGIT_WIDTH_EM = 0.62
/** 链环 button 内部 gap-[1px] */
const LINK_INNER_GAP = 1
/** emoji 容器 gap-[2px] */
const EMOJI_GAP = 2
/** 单个 emoji 容器左右 padding px-[2px] × 2；渲染宽度本身由 nodeDecorationScale 派生 */
const EMOJI_ITEM_PADDING = 4
/** 右槽位 right-[6px] + 余量 */
const RIGHT_SLOT_BASE_WIDTH = 8
/**
 * 右槽位最小宽度按标题字号派生，不再写死 16 / 22 两个绝对 px 下限：
 * 默认 11px 时 1.45× 与 2× 恰好回到历史值（存量逐像素不变），
 * 字号变大 / 变小时下限随之一起变，不会再「小字号却预留一大块空白」。
 */
const RIGHT_SLOT_ICON_MIN_RATIO = 1.45
const RIGHT_SLOT_BADGE_MIN_RATIO = 2
/** 右槽位 gap-[2px] */
const RIGHT_SLOT_ITEM_GAP = 2

/** 一切会影响标题栏宽度/显示的输入。签名直接序列化它，勿手工枚举字段子集。 */
export interface KnowledgeCardTitleDecorationInputs {
  linkedDocumentCount: number
  emojis: string[]
  hasDetail: boolean
  childCount: number
  badgeSize: number
  fontSize: number
}

export interface KnowledgeCardTitleDecorations extends KnowledgeCardTitleDecorationInputs {
  /** 标题左侧装饰（链环 + emoji）占位宽度，不含基础 padding */
  leadingWidth: number
  /** 标题右侧槽位（文档图标 + 子节点徽章）需预留的宽度，含基础 padding 下限 */
  trailingWidth: number
  /** 基础左右内边距 */
  horizontalPadding: number
  /** 由 renderInputs 整体序列化，任何装饰/字号/徽章尺寸变化都会改变它 */
  signature: string
}

function computeLeadingWidth(inputs: KnowledgeCardTitleDecorationInputs): number {
  let width = 0

  if (inputs.linkedDocumentCount > 0) {
    width += LINK_CHIP_PADDING + Math.ceil(inputs.fontSize * LINK_ICON_EM)
    if (inputs.linkedDocumentCount > 1) {
      const digits = String(inputs.linkedDocumentCount).length
      width += LINK_INNER_GAP + Math.ceil(inputs.fontSize * LINK_COUNT_EM * DIGIT_WIDTH_EM * digits)
    }
    width += TITLE_ITEM_GAP
  }

  if (inputs.emojis.length > 0) {
    // 渲染宽度 = 容器 1.08em × 字形 1.08em；占位估算与渲染共用同一个系数，
    // 不再按历史 1.78em 多预留，字号越大也不会把标题挤成多行。
    const emojiWidth = Math.ceil(
      inputs.fontSize * deriveNodeDecorationScale(inputs.fontSize).emojiWidthEm
      + EMOJI_ITEM_PADDING,
    )
    width += inputs.emojis.length * emojiWidth
      + Math.max(0, inputs.emojis.length - 1) * EMOJI_GAP
      + TITLE_ITEM_GAP
  }

  return width
}

function computeTrailingWidth(inputs: KnowledgeCardTitleDecorationInputs): number {
  let width = RIGHT_SLOT_BASE_WIDTH
  const scale = deriveNodeDecorationScale(inputs.fontSize)
  if (inputs.hasDetail) {
    width += Math.max(
      Math.round(inputs.fontSize * RIGHT_SLOT_ICON_MIN_RATIO),
      scale.docIconSize + RIGHT_SLOT_ITEM_GAP,
    )
  }
  if (inputs.childCount > 0) {
    width += Math.max(
      Math.round(inputs.fontSize * RIGHT_SLOT_BADGE_MIN_RATIO),
      inputs.badgeSize + RIGHT_SLOT_ITEM_GAP,
    )
  }
  return width
}

/**
 * 第三参只供回归夹具注入不同字号下的派生徽章尺寸，正常调用请省略：
 * 徽章尺寸恒由 nodeStyle.headerFontSize 经 deriveNodeDecorationScale 派生。
 */
export function describeKnowledgeCardTitle(
  data: KnowledgeNodeData,
  nodeStyle: KnowledgeNodeStyle,
  badgeSizeOverride?: number,
): KnowledgeCardTitleDecorations {
  const fontSize = nodeStyle.headerFontSize ?? 11
  const renderInputs: KnowledgeCardTitleDecorationInputs = {
    linkedDocumentCount: data.linkedDocuments?.length ?? 0,
    emojis: data.emojis ?? [],
    hasDetail: data.hasDetail === true,
    childCount: data.childCount ?? 0,
    badgeSize: badgeSizeOverride ?? deriveNodeDecorationScale(fontSize).badgeSize,
    fontSize,
  }

  return {
    ...renderInputs,
    leadingWidth: computeLeadingWidth(renderInputs),
    trailingWidth: computeTrailingWidth(renderInputs),
    horizontalPadding: TITLE_HORIZONTAL_PADDING,
    // 直接序列化「渲染输入」而不是手工拼字段：以后往 renderInputs 加装饰，
    // 签名自动覆盖，上游 useMemo 自动失效，无需再改依赖数组。
    signature: JSON.stringify(renderInputs),
  }
}
