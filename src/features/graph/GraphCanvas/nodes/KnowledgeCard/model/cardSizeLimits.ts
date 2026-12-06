import type { CSSProperties } from 'react'

/**
 * 节点标题的截断与正文区高度常量。
 *
 * 节点尺寸已改成「格数 × 当前房间格子尺寸」，不再按标题文字自动测量：
 * autoSize.ts 已删除，这里只保留 DOM 渲染侧真正消费的常量：
 *   - 标题最多 4 行 + 省略号（getTitleClampStyle / MAX_TITLE_LINES）；
 *   - 带节点正文且显示标题时，标题栏取固定高度，剩余全部留给正文区。
 * 节点整体高度由格子决定，标题变长只会折行 + 截断，绝不会把卡片撑大。
 */

/** 标题最多渲染的行数，超出部分显示省略号。 */
export const MAX_TITLE_LINES = 4

/** 带正文且显示标题时标题栏的固定高度；节点整体高度由格子决定，正文吃掉剩余空间。 */
export const NODE_TITLE_HEADER_HEIGHT = 28

/** 正文区最小可见高度：把节点压到很矮时仍优先保证标题不被挤掉。 */
export const NODE_BODY_MIN_HEIGHT = 36

/**
 * 标题文本元素的截断样式。行数上限由 MAX_TITLE_LINES 单点定义，
 * 省略号由 -webkit-line-clamp 自动生成，无需 text-overflow。
 */
export function getTitleClampStyle(): CSSProperties {
  return {
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: MAX_TITLE_LINES,
    overflow: 'hidden',
  }
}
