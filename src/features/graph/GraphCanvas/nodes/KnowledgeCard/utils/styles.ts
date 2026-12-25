import type { CSSProperties } from 'react'
import type { KnowledgeNodeStyle } from '../../../../../../types'
import { deriveNodeDecorationScale } from '../../../../../../domain/style/nodeDecorationScale'
import { resolveNodeStyleColor } from '../../../../../../domain/style/nodeStyleColors'

/**
 * 徽章 / 文档图标尺寸一律由标题字号派生（nodeDecorationScale 唯一真源）：
 * 改模板里的标题字号，徽章跟着长到合适尺寸，不再有独立的装饰尺寸配置。
 * 第二参只供回归夹具注入不同字号下的派生尺寸，正常调用请省略。
 */
export function getKnowledgeCardStyles(
  nodeStyle: KnowledgeNodeStyle,
  badgeSizeOverride?: number
) {
  const scale = deriveNodeDecorationScale(nodeStyle.headerFontSize ?? 11)
  const badgeSize = badgeSizeOverride ?? scale.badgeSize
  const borderRadius = `${nodeStyle.borderRadius}px`
  const compactDocIconSize = Math.max(8, Math.round(badgeSize * 0.72))
  
  const badgeStyle: CSSProperties = {
    minWidth: badgeSize,
    height: badgeSize,
    borderRadius: badgeSize / 2,
    fontSize: Math.max(8, Math.round(badgeSize * 0.64)),
    lineHeight: 1,
  }
  
  const docIconStyle: CSSProperties = {
    width: compactDocIconSize,
    height: badgeSize,
  }
  const docIconSvgStyle: CSSProperties = {
    width: compactDocIconSize,
    height: compactDocIconSize,
  }
  // 模板颜色存的是语义引用（'theme' / var(--color-*)）或固定 hex，渲染前统一解析成 CSS 值。
  const headerBackgroundColor = nodeStyle.headerBackgroundColor
    ? resolveNodeStyleColor('headerBackgroundColor', nodeStyle.headerBackgroundColor)
    : undefined
  const headerColor = nodeStyle.headerColor
    ? resolveNodeStyleColor('headerColor', nodeStyle.headerColor)
    : undefined
  const headerStyle: CSSProperties = {
    width: '100%',
    height: '100%',
    borderRadius,
    ...(headerBackgroundColor ? { backgroundColor: headerBackgroundColor } : {}),
    ...(headerColor ? { color: headerColor } : {}),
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
    ...(headerColor ? { color: headerColor } : {}),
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
 * 【2026-12-07 为什么不是 outline】曾经用 `outline: W solid` + `outlineOffset: -W/2`
 * 实现同一契约，CSS 几何上确实落在 [x-W/2, x+W/2]，但 Chromium 光栅化会对 1px
 * outline 做像素对齐，而且**自由边与接缝边落点不同**：
 *   - 自由边（右侧留空）只有一条线，整条向左取整 → 中心偏离格线 0.5~0.95px；
 *   - 接缝边（右侧紧邻邻居）有左右两个节点各一条线，两条 snap 方向相反，
 *     合并后中心反而回到格线。
 * 于是同一条格线上的竖边在「有邻居 / 没邻居」的节点之间跳变，整列看起来歪歪扭扭。
 * 实测（headless Chromium，纯整数格数据、与应用同构的 DOM，8 个 zoom 档）：
 * outline 方案同列竖边离散 0.30~0.95px，本方案 0.04~0.18px。
 *
 * 【实现】内外各 W/2 的 box-shadow 合成一条以 x 为中心的 W 宽描边：
 * 外扩层 `0 0 0 W/2` 覆盖 [x, x+W/2]（向盒外），内嵌层 `inset 0 0 0 W/2` 覆盖
 * [x-W/2, x]（向盒内），合起来就是 [x-W/2, x+W/2]，中心线恒为盒边界 x = 格线坐标。
 * box-shadow 走的是另一条光栅化路径，不做 outline 那种整体取整，自由边与接缝边
 * 落点一致。相邻节点 A 的右边框与 B 的左边框仍然描在同一段上（完全重叠，不是
 * 并排），改粗细 / 颜色 / 未来双线也只是在同一条中心线上换描边权重，格线与节点
 * 坐标都不动。
 *
 * 【调用方必须把描边画在内容之上】inset 那一半位于「背景之上、内容之下」，标题栏
 * （默认跟随主题底色不透明、无正文时铺满整张卡）/ 正文预览 / 容器预览都会整块盖掉它，
 * 只剩外扩的 0.5px；接缝处这半边又被邻居的不透明底色盖掉 —— 真机实测「右边留空」
 * 的竖边落在边界右侧 1px、「右边有邻居」的落在左侧 1px。所以描边必须挂在视觉壳的
 * **最后一个子节点**（绝对定位铺满 + pointer-events-none）上，不能挂在视觉壳自己身上。
 *
 * 【双线预留】描边组以 x 为对称中心：未来加双线只需把这一层换成两条各 W/2
 * 的描边、分别位于 x ± (gap/2 + W/4)。线宽与偏移都由同一个 W 派生，扩展时
 * 不用碰坐标、落盘、格子或格线。
 */
export function buildCenteredNodeStroke(width: number): CSSProperties {
  const w = Number.isFinite(width) && width > 0 ? width : 0
  if (w <= 0) return { boxShadow: 'none' }
  const half = `${w / 2}px`
  return {
    boxShadow: `0 0 0 ${half} var(--tm-card-border), inset 0 0 0 ${half} var(--tm-card-border)`,
  }
}

/**
 * 相邻节点公共边融合：把被更高优先级节点接管的方向从描边层裁掉，只保留
 * 其余方向的完整居中描边（含盒外半条阴影）。返回 CSS `clip-path` 值；
 * 没有需要裁的边时返回 undefined（保持原 box-shadow 渲染路径零变化）。
 */
export function buildNodeBorderClipPath(
  width: number,
  height: number,
  borderWidth: number,
  hiddenSides?: string,
): string | undefined {
  if (!hiddenSides || !Number.isFinite(width) || !Number.isFinite(height)) return undefined
  const hidden = new Set(hiddenSides.split(',').map((s) => s.trim()).filter(Boolean))
  if (hidden.size === 0) return undefined
  const w = Number.isFinite(borderWidth) && borderWidth > 0 ? borderWidth : 0
  if (w <= 0) return undefined
  const half = w / 2
  const sides = ['top', 'right', 'bottom', 'left'].filter((side) => !hidden.has(side))
  if (sides.length === 4) return undefined
  if (sides.length === 0) return 'inset(50%)'
  const rects: Array<[number, number, number, number]> = []
  for (const side of sides) {
    if (side === 'top') rects.push([-half, -half, width + half, half])
    else if (side === 'right') rects.push([width - half, -half, width + half, height + half])
    else if (side === 'bottom') rects.push([-half, height - half, width + half, height + half])
    else rects.push([-half, -half, half, height + half])
  }
  const fmt = (value: number) => Number(value.toFixed(3))
  const d = rects.map(([x1, y1, x2, y2]) => (
    `M ${fmt(x1)} ${fmt(y1)} H ${fmt(x2)} V ${fmt(y2)} H ${fmt(x1)} Z`
  )).join(' ')
  return `path("${d}")`
}
