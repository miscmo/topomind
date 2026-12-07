import type { CSSProperties } from 'react'
import type { KnowledgeNodeStyle } from '../../../../../../types'

export function getKnowledgeCardStyles(
  nodeStyle: KnowledgeNodeStyle,
  nodeBadgeSize: number
) {
  const borderRadius = `${nodeStyle.borderRadius}px`
  const compactDocIconSize = Math.max(8, Math.round(nodeBadgeSize * 0.72))
  
  const badgeStyle: CSSProperties = {
    minWidth: nodeBadgeSize,
    height: nodeBadgeSize,
    borderRadius: nodeBadgeSize / 2,
    fontSize: Math.max(8, Math.round(nodeBadgeSize * 0.64)),
    lineHeight: 1,
  }
  
  const docIconStyle: CSSProperties = {
    width: compactDocIconSize,
    height: nodeBadgeSize,
  }
  const docIconSvgStyle: CSSProperties = {
    width: compactDocIconSize,
    height: compactDocIconSize,
  }
  const headerStyle: CSSProperties = {
    width: '100%',
    height: '100%',
    borderRadius,
    ...(nodeStyle.headerBackgroundColor ? { backgroundColor: nodeStyle.headerBackgroundColor } : {}),
    ...(nodeStyle.headerColor ? { color: nodeStyle.headerColor } : {}),
  }
  const titleFieldStyle: CSSProperties = {
    flex: '1 1 auto',
    minWidth: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    textAlign: 'center',
    lineHeight: 1.3,
    ...(nodeStyle.headerFontSize ? { fontSize: nodeStyle.headerFontSize } : {}),
    ...(nodeStyle.headerColor ? { color: nodeStyle.headerColor } : {}),
    ...(nodeStyle.headerFontWeight ? { fontWeight: nodeStyle.headerFontWeight } : {}),
    ...(nodeStyle.headerFontStyle ? { fontStyle: nodeStyle.headerFontStyle } : {}),
  }

  return {
    borderRadius,
    badgeStyle,
    docIconStyle,
    docIconSvgStyle,
    headerStyle,
    titleFieldStyle
  }
}

/**
 * 节点边框的「中心线描边」：画布节点边框与格线的唯一重合契约。
 *
 * 格线固定不动、只作定位背景；节点自带可变的边框；两者的**描边中心线**必须
 * 落在同一条格线坐标 x 上。CSS border 受 box-sizing:border-box 影响，永远画在
 * 盒子内侧（右边框 [x-W, x]，中心 x-W/2），与以格点 x 为中心的格线天然错开；
 * 相邻两个节点更会各画一条、并排成 2W，看起来就是接缝变深。
 *
 * outline 默认沿 border-box 外侧 [x, x+W] 绘制，配 outlineOffset: -W/2 后落在
 * [x-W/2, x+W/2]，中心线恒为盒边界 x = 格线坐标。于是 A 的右边框与 B 的
 * 左边框描在同一段上（完全重叠，不是并排），改粗细 / 颜色 / 未来双线也只是在
 * 同一条中心线上换描边权重，格线与节点坐标都不动。
 *
 * 【双线预留】描边组以 x 为对称中心：未来加双线只需把这一层换成两条各 W/2
 * 的描边、分别位于 x ± (gap/2 + W/4)。线宽与偏移都由同一个 W 派生，扩展时
 * 不用碰坐标、落盘、格子或格线。
 */
export function buildCenteredNodeStroke(width: number): CSSProperties {
  const w = Number.isFinite(width) && width > 0 ? width : 0
  return {
    outlineStyle: 'solid',
    outlineWidth: `${w}px`,
    outlineColor: 'var(--tm-card-border)',
    outlineOffset: `${-w / 2}px`,
  }
}
