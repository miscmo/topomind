/**
 * 「固定左上角」模式的 Excel 风格行列标头（2026-12-09）。
 *
 * 三条独立浮层，全部挂在 CanvasScrollFrame 的 sticky 层里，因此**天然冻结**：
 *  - 顶部列标条（A/B/C…）：只吃 scrollLeft，垂直滚动时纹丝不动；
 *  - 左侧行号条（1/2/3…）：只吃 scrollTop，水平滚动时纹丝不动；
 *  - 左上角角块：纯视觉，占位不显示内容。
 * 内容区（ReactFlow）从 (行号条宽, 列标条高) 开始，节点完全不被遮挡，
 * 世界原点 (0,0) 仍恒定贴在内容区左上角 —— 标头是独立标尺，不占内容坐标。
 *
 * 设计约束：
 *  - 刻度全由 domain/graph/canvasRuler.ts 的纯函数算，组件里绝不另算一遍；
 *  - pointer-events: none（CSS）：纯标识，不抢滚轮 / 拖拽 / 缩放手势；
 *  - 不写盘、不吸附、不参与节点放置，也不受「显示格线」开关影响。
 *
 * 【2026-12-19 刻度带直写 DOM】以前每条刻度带都是 React 子元素：平移每帧
 * 30+ 个 keyed 节点的 props（data-* / left / text）全量 diff，是 30% 缩放平移里
 * React 自耗时与 setAttribute 的主要来源。
 *
 * 【2026-12-22 P1 彻底脱离 React + transform 定位】
 *  - 组件不再订阅 useCanvasRuler 做每帧重渲染：挂载时订阅 canvasRulerRuntime 的
 *    rAF 合并通道，在回调里直接算轴并直写刻度带 / 容器语义属性；React 只在
 *    格子尺寸或选区变化时提交（低频）。语义宿主 / 类名 / data-* 与改造前一致。
 *  - 刻度带位置改用 transform: translate3d(...)（CSS 里 left/top 固定为 0），
 *    避免每帧写 left/top 标脏布局；宽度/高度只在真正变化时写。
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type { CanvasGridSize } from '../../../../domain/graph/canvasGrid'
import {
  MIN_COLUMN_LABEL_SPACING,
  MIN_ROW_LABEL_SPACING,
  computeCanvasRulerAxis,
  formatColumnLabel,
  formatRowLabel,
} from '../../../../domain/graph/canvasRuler'
import { TM_UI } from '../../../../shared/ui/controlStyles'
import { getCanvasRulerSnapshot, subscribeCanvasRuler } from '../model/canvasRulerRuntime'
import { cellRangeSelectionRegions } from '../../../../domain/graph/cellRangeSelection'
import { useActiveCellRangeSelection } from '../../../../stores/cellRangeSelectionStore'

type RulerAxis = 'column' | 'row'
type RulerBands = ReturnType<typeof computeCanvasRulerAxis>['bands']
type SelectionRegions = ReturnType<typeof cellRangeSelectionRegions>

interface RulerBandCache {
  label: string
  index: number
  position: number
  size: number
  selected: boolean
}

const bandCache = new WeakMap<HTMLDivElement, RulerBandCache>()

function setAttrIfChanged(el: Element, name: string, value: string): void {
  if (el.getAttribute(name) !== value) el.setAttribute(name, value)
}

function applyBandGeometry(el: HTMLDivElement, axis: RulerAxis, position: number, size: number): void {
  // 位置只走 transform（合成层平移，不触发布局）；CSS 已固定 left/top 为 0。
  if (axis === 'column') {
    el.style.width = `${size}px`
    el.style.transform = `translate3d(${position}px, 0, 0)`
  } else {
    el.style.height = `${size}px`
    el.style.transform = `translate3d(0, ${position}px, 0)`
  }
}

function applyBandSelected(el: HTMLDivElement, selected: boolean): void {
  if (selected) {
    el.style.background = 'var(--color-accent-soft)'
    el.style.color = 'var(--color-accent)'
    return
  }
  el.style.removeProperty('background')
  el.style.removeProperty('color')
}

/** 索引池化：第 i 个刻度带节点复用为 bands[i]，只在字段变化时才写 DOM。 */
function syncRulerBands(
  host: HTMLDivElement | null,
  axis: RulerAxis,
  bands: RulerBands,
  step: number,
  isSelected: (index: number, step: number) => boolean,
): void {
  if (!host) return
  while (host.children.length > bands.length) {
    const last = host.lastElementChild
    if (!last) break
    host.removeChild(last)
  }
  for (let i = 0; i < bands.length; i += 1) {
    const band = bands[i]
    const selected = isSelected(band.index, step)
    let el = host.children[i] as HTMLDivElement | undefined
    if (!el) {
      el = document.createElement('div')
      el.className = TM_UI.canvasRulerBand
      host.appendChild(el)
    }
    const cached = bandCache.get(el)
    if (!cached) {
      el.setAttribute('data-tm-canvas-ruler-label', band.label)
      el.setAttribute('data-tm-canvas-ruler-index', String(band.index))
      el.setAttribute('data-tm-canvas-ruler-position', String(band.positionPx))
      el.setAttribute('data-tm-canvas-ruler-selected', selected ? 'true' : 'false')
      applyBandGeometry(el, axis, band.positionPx, band.sizePx)
      if (selected) applyBandSelected(el, true)
      el.textContent = band.label
      bandCache.set(el, {
        label: band.label,
        index: band.index,
        position: band.positionPx,
        size: band.sizePx,
        selected,
      })
      continue
    }
    if (cached.label !== band.label) {
      cached.label = band.label
      el.textContent = band.label
      el.setAttribute('data-tm-canvas-ruler-label', band.label)
    }
    if (cached.index !== band.index) {
      cached.index = band.index
      el.setAttribute('data-tm-canvas-ruler-index', String(band.index))
    }
    const positionChanged = cached.position !== band.positionPx
    if (positionChanged) {
      cached.position = band.positionPx
      el.setAttribute('data-tm-canvas-ruler-position', String(band.positionPx))
    }
    const sizeChanged = cached.size !== band.sizePx
    if (sizeChanged) cached.size = band.sizePx
    if (positionChanged || sizeChanged) {
      applyBandGeometry(el, axis, band.positionPx, band.sizePx)
    }
    if (cached.selected !== selected) {
      cached.selected = selected
      el.setAttribute('data-tm-canvas-ruler-selected', selected ? 'true' : 'false')
      applyBandSelected(el, selected)
    }
  }
}

export default memo(function CanvasRulerHeaders({ grid }: { grid: CanvasGridSize }) {
  const selection = useActiveCellRangeSelection()
  const columnRef = useRef<HTMLDivElement | null>(null)
  const rowRef = useRef<HTMLDivElement | null>(null)
  // 选区高亮是同一份 region 的派生：标头不自己算「谁被选中」。
  // 与画布矩形同生命周期：只在拖拽期间高亮，松手即收，避免留下「框没了标头还亮着」的幽灵状态。
  const regions = useMemo<SelectionRegions>(
    () => (selection?.dragging ? cellRangeSelectionRegions(selection) : []),
    [selection],
  )
  const gridRef = useRef(grid)
  const regionsRef = useRef(regions)

  /** 高频入口（rAF 合并后 / 选区变化时）：直接算轴并直写 DOM，不经过 React。 */
  const syncRulerNow = useCallback(() => {
    const snap = getCanvasRulerSnapshot()
    const gridSize = gridRef.current
    const activeRegions = regionsRef.current
    const columns = computeCanvasRulerAxis({
      offsetPx: snap.scrollLeft,
      worldCellSize: gridSize.width,
      zoom: snap.zoom,
      viewportSizePx: snap.viewportWidth,
      minSpacingPx: MIN_COLUMN_LABEL_SPACING,
      formatLabel: formatColumnLabel,
    })
    const rows = computeCanvasRulerAxis({
      offsetPx: snap.scrollTop,
      worldCellSize: gridSize.height,
      zoom: snap.zoom,
      viewportSizePx: snap.viewportHeight,
      minSpacingPx: MIN_ROW_LABEL_SPACING,
      formatLabel: formatRowLabel,
    })
    const columnHost = columnRef.current
    if (columnHost) {
      setAttrIfChanged(columnHost, 'data-tm-canvas-ruler-step', String(columns.step))
      setAttrIfChanged(columnHost, 'data-tm-canvas-ruler-offset', String(Math.round(snap.scrollLeft)))
      setAttrIfChanged(columnHost, 'data-tm-canvas-ruler-cell', String(columns.cellSizePx))
      const columnSelected = (index: number, step: number) =>
        activeRegions.some((r) => index <= r.endCol && index + step - 1 >= r.startCol)
      syncRulerBands(columnHost, 'column', columns.bands, columns.step, columnSelected)
    }
    const rowHost = rowRef.current
    if (rowHost) {
      setAttrIfChanged(rowHost, 'data-tm-canvas-ruler-step', String(rows.step))
      setAttrIfChanged(rowHost, 'data-tm-canvas-ruler-offset', String(Math.round(snap.scrollTop)))
      setAttrIfChanged(rowHost, 'data-tm-canvas-ruler-cell', String(rows.cellSizePx))
      const rowSelected = (index: number, step: number) =>
        activeRegions.some((r) => index <= r.endRow && index + step - 1 >= r.startRow)
      syncRulerBands(rowHost, 'row', rows.bands, rows.step, rowSelected)
    }
  }, [])

  // 格子尺寸 / 选区变化：更新 ref 后立即重算一次（挂载首帧在绘制前完成，语义属性齐全）。
  useLayoutEffect(() => {
    gridRef.current = grid
    regionsRef.current = regions
    syncRulerNow()
  }, [grid, regions, syncRulerNow])

  // 高频通道：rAF 合并后的通知里直写 DOM，组件自身零重渲染。
  useEffect(() => {
    syncRulerNow()
    return subscribeCanvasRuler(syncRulerNow)
  }, [syncRulerNow])

  return (
    <>
      <div
        className={TM_UI.canvasRulerCorner}
        data-tm-canvas-ruler-corner=""
        aria-hidden="true"
      />
      <div
        ref={columnRef}
        className={TM_UI.canvasRulerColumn}
        data-tm-canvas-ruler-column=""
        aria-hidden="true"
      />
      <div
        ref={rowRef}
        className={TM_UI.canvasRulerRow}
        data-tm-canvas-ruler-row=""
        aria-hidden="true"
      />
    </>
  )
})
