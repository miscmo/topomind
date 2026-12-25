/**
 * 画布格线背景（React Flow Background 的无 React 重渲染实现）。
 *
 * 原 `<Background>` 会订阅 store.transform，平移/缩放每一帧都触发一次 React
 * render + commit 并重写 SVG `<pattern>`；真实 DOM 直出模式下节点层本身已经是
 * 主要绘制成本，这层固定的 React/SVG diff 属于纯额外开销。
 *
 * 这里保留与 React Flow Background 完全一致的 DOM 结构、class、data-testid 与
 * 几何公式（`verify-canvas-grid` / GUI 回归均按同一结构断言），只把高频的
 * pattern 属性更新改为 store 订阅回调里直写 DOM；React 只在 gap/offset/颜色变化时
 * 提交一次。
 */
import { memo, useEffect, useId, useMemo, useRef, type CSSProperties } from 'react'
import { useStoreApi } from '../native/nativeFlow'
import { getVisualViewport, subscribeVisualViewport } from '../model/canvasViewportRuntime'

interface CanvasGridBackgroundProps {
  id: string
  gap: readonly [number, number]
  offset: readonly [number, number]
  lineWidth: number
  color: string
}

interface GridPatternGeometry {
  x: number
  y: number
  width: number
  height: number
  patternTransform: string
  d: string
}

const BACKGROUND_CONTAINER_STYLE: CSSProperties = {
  position: 'absolute',
  width: '100%',
  height: '100%',
  top: 0,
  left: 0,
}

function computePatternGeometry(
  gap: readonly [number, number],
  offset: readonly [number, number],
  transform: readonly [number, number, number],
): GridPatternGeometry {
  const zoom = transform[2]
  const width = gap[0] * zoom || 1
  const height = gap[1] * zoom || 1
  const scaledOffsetX = offset[0] * zoom || 1 + width / 2
  const scaledOffsetY = offset[1] * zoom || 1 + height / 2
  return {
    x: transform[0] % width,
    y: transform[1] % height,
    width,
    height,
    patternTransform: `translate(-${scaledOffsetX},-${scaledOffsetY})`,
    d: `M${width / 2} 0 V${height} M0 ${height / 2} H${width}`,
  }
}

export default memo(function CanvasGridBackground({
  id,
  gap,
  offset,
  lineWidth,
  color,
}: CanvasGridBackgroundProps) {
  const store = useStoreApi()
  const patternRef = useRef<SVGPatternElement | null>(null)
  const lineRef = useRef<SVGPathElement | null>(null)
  const lastRef = useRef<GridPatternGeometry | null>(null)
  const reactId = useId()
  const patternId = useMemo(() => {
    // tabId 可能来自知识库/房间名（可含空格、冒号等），直接拼进 SVG id 会让
    // fill="url(#...)" 解析失败导致整张网格消失；只保留 CSS/SVG 安全字符。
    const rfId = store.getState().rfId ?? ''
    const safe = `${rfId}${id}`.replace(/[^a-zA-Z0-9_-]/g, '_')
    return `pattern-${safe}-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`
  }, [id, reactId, store])
  const geometry = computePatternGeometry(gap, offset, store.getState().transform)

  useEffect(() => {
    lastRef.current = null
    const apply = (transform: readonly [number, number, number]) => {
      const pattern = patternRef.current
      const line = lineRef.current
      if (!pattern || !line) return
      const next = computePatternGeometry(gap, offset, transform)
      const last = lastRef.current
      if (!last || last.width !== next.width) pattern.setAttribute('width', String(next.width))
      if (!last || last.height !== next.height) pattern.setAttribute('height', String(next.height))
      if (!last || last.x !== next.x) pattern.setAttribute('x', String(next.x))
      if (!last || last.y !== next.y) pattern.setAttribute('y', String(next.y))
      if (!last || last.patternTransform !== next.patternTransform) {
        pattern.setAttribute('patternTransform', next.patternTransform)
      }
      if (!last || last.d !== next.d) line.setAttribute('d', next.d)
      lastRef.current = next
    }
    const initial = getVisualViewport(id)
    const storeTransform = store.getState().transform
    apply(initial.width > 0 && initial.height > 0
      ? [initial.x, initial.y, initial.zoom]
      : storeTransform)
    return subscribeVisualViewport(id, () => {
      const vp = getVisualViewport(id)
      apply([vp.x, vp.y, vp.zoom])
    })
  }, [gap, id, offset, store])

  return (
    <svg
      className="react-flow__background"
      data-testid="rf__background"
      style={{
        ...BACKGROUND_CONTAINER_STYLE,
        ['--xy-background-pattern-color-props' as string]: color,
      } as CSSProperties}
    >
      <pattern
        ref={patternRef}
        id={patternId}
        x={geometry.x}
        y={geometry.y}
        width={geometry.width}
        height={geometry.height}
        patternUnits="userSpaceOnUse"
        patternTransform={geometry.patternTransform}
      >
        <path
          ref={lineRef}
          className="react-flow__background-pattern lines"
          strokeWidth={lineWidth}
          d={geometry.d}
        />
      </pattern>
      <rect x="0" y="0" width="100%" height="100%" fill={`url(#${patternId})`} />
    </svg>
  )
})
