/**
 * 连线箭头 marker 的共享定义。
 *
 * 【为什么从每条边里搬出来】旧实现每条边自带一份
 * `<defs><marker id="topomind-arrow-${edgeId}">`，id 带 edge id ⇒ 永远无法跨边复用：
 * N 条边就是 N 份 `<defs>` + N 个 `<marker>` + N 条箭头 `<path>`，而它们的实际内容
 * 只由「颜色 / 箭头尺寸 / 实心或空心 / 不透明度」四个量决定，同一画布里通常只有
 * 寥寥几种组合（预设色板 6 色 × 选中态两种不透明度）。上千条边时这三样是连线层
 * DOM 的主要来源，纯属重复。
 *
 * 现在由画布层挂一个零尺寸 `<svg>`，按这四个量生成稳定 id 并去重；每条边只引用
 * `url(#id)`，不再自带 defs。同一 document 内 `url(#id)` 跨 `<svg>` 元素解析，
 * 因此 defs 不必与边在同一个 svg 里。
 *
 * 【单一真源】几何常量与 id 生成规则只在本文件；FloatingEdge 与本组件共用同一个
 * `resolveEdgeMarkerSpec`，杜绝两边各自推导算出不同 id（那会让箭头直接消失）。
 */
import { memo, useMemo } from 'react'
import type { CSSProperties } from 'react'
import { STYLE_CONFIG_DEFAULTS } from '../../../../domain/style/styleDefaults'
import { EDGE_ARROW_SIZE_LIMIT, clampNumber } from '../../../../domain/style/styleConstraints'
import type { KnowledgeEdge } from '../../../../types'
import { useCanvasPaintLite } from '../model/canvasPaintLite'

/**
 * 箭头几何：在 12x12 的 viewBox 内画一个朝右的箭头，尖端位于 x=12、垂直居中于 y=6。
 * 配合 markerUnits="userSpaceOnUse" 与 markerWidth=arrowSize，
 * viewBox 单位与像素 1:1，因此 arrowSize 就是箭头的像素长度。
 */
export const ARROW_VIEWBOX = 12
export const ARROW_PATH = 'M 0 0 L 12 6 L 0 12'
export const ARROW_STROKE_WIDTH = 1.2

export interface EdgeMarkerSpec {
  /** 稳定 id：同（颜色 / 尺寸 / 实心 / 不透明度）必得同一个 id，可跨边共享。 */
  id: string
  color: string
  arrowSize: number
  solid: boolean
  opacity: string | number | undefined
}

/** id 片段只留字母数字：颜色可能是 `#rrggbb` 或 `var(--color-accent)`，原样进 id 会被 CSS url() 解析打断。 */
function sanitizeIdPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9]/g, '_')
}

/**
 * 一条边用哪个箭头 marker。返回 null 表示这条边不画箭头。
 *
 * 推导口径与改造前 FloatingEdge 内部的逐字一致（arrow !== false、尺寸 clamp、
 * 颜色回落默认、形状回落默认），只是收敛到这一个函数里。
 */
export function resolveEdgeMarkerSpec(
  edgeData: KnowledgeEdge['data'] | undefined,
  style: CSSProperties | undefined,
  showArrows = true,
): EdgeMarkerSpec | null {
  const arrowEnabled = edgeData?.arrow !== false && showArrows
  if (!arrowEnabled) return null
  const defaults = STYLE_CONFIG_DEFAULTS.defaultEdgeStyle
  const arrowSize = clampNumber(
    edgeData?.arrowSize ?? defaults.arrowSize,
    EDGE_ARROW_SIZE_LIMIT.min,
    EDGE_ARROW_SIZE_LIMIT.max,
  )
  const solid = (edgeData?.arrowShape ?? defaults.arrowShape) === 'solid'
  const color = typeof style?.stroke === 'string' ? style.stroke : defaults.color
  const opacity = style?.opacity
  const id = [
    'topomind-arrow',
    solid ? 'solid' : 'hollow',
    String(arrowSize),
    sanitizeIdPart(color),
    sanitizeIdPart(String(opacity ?? '')),
  ].join('-')
  return { id, color, arrowSize, solid, opacity }
}

/**
 * 画布级共享 defs：按当前 edges 去重后一次性声明所有用到的 marker。
 *
 * 放在 GraphCanvas 根节点下（与 ReactFlow 同 document）即可；边只负责引用。
 * edges 为空 / 全部关掉箭头时不渲染任何 DOM。
 */
export default memo(function EdgeArrowMarkerDefs({ edges }: { edges: readonly KnowledgeEdge[] }) {
  // 【2026-12-22 手势期绘制降级 P0】平移 / 滚动进行中不渲染 marker defs：
  // 边的 url(#id) 引用失效即不画箭头（只翻转一次布尔，不跟随每帧画面）。
  const paintLite = useCanvasPaintLite()
  const specs = useMemo(() => {
    const byId = new Map<string, EdgeMarkerSpec>()
    for (const edge of edges) {
      const spec = resolveEdgeMarkerSpec(edge.data, edge.style)
      if (spec && !byId.has(spec.id)) byId.set(spec.id, spec)
    }
    return [...byId.values()]
  }, [edges])

  if (specs.length === 0 || paintLite) return null

  return (
    // 零尺寸 + absolute：不参与任何布局；绝不能用 display:none（Chromium 会让被引用的 marker 失效）。
    <svg
      aria-hidden="true"
      width={0}
      height={0}
      data-tm-edge-marker-defs=""
      style={{ position: 'absolute', pointerEvents: 'none' }}
    >
      <defs>
        {specs.map((spec) => (
          <marker
            key={spec.id}
            id={spec.id}
            viewBox={`0 0 ${ARROW_VIEWBOX} ${ARROW_VIEWBOX}`}
            markerWidth={spec.arrowSize}
            markerHeight={spec.arrowSize}
            refX={ARROW_VIEWBOX}
            refY={ARROW_VIEWBOX / 2}
            // orient="auto-start-reverse"：同一个箭头定义用于 marker-start 时会自动翻转 180°，
            // 因此起点箭头朝外，无需再定义一份反向的 marker。
            orient="auto-start-reverse"
            markerUnits="userSpaceOnUse"
          >
            <path
              d={spec.solid ? `${ARROW_PATH} Z` : ARROW_PATH}
              fill={spec.solid ? spec.color : 'none'}
              stroke={spec.color}
              strokeWidth={ARROW_STROKE_WIDTH}
              strokeLinejoin="round"
              strokeLinecap="round"
              opacity={spec.opacity}
            />
          </marker>
        ))}
      </defs>
    </svg>
  )
})
