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
 * 【2026-12-22 轨迹层合成化】
 * 刻度带收进每条标头的 `.tm-canvas-ruler-track`，平移时只更新 track 的一条
 * translate3d(-offset)（合成层移动，不重绘刻度文字），刻度带按可见索引增删并
 * 保持固定世界位置；不再每帧写 50+ 条 band 的 style / data-position 属性。
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type { CanvasGridSize } from '../../../../domain/graph/canvasGrid'
import {
  MIN_COLUMN_LABEL_SPACING,
  MIN_ROW_LABEL_SPACING,
  computeCanvasRulerAxis,
  formatColumnLabel,
  formatRowLabel,
  pickRulerStep,
  rulerCellSizePx,
} from '../../../../domain/graph/canvasRuler'
import { TM_UI } from '../../../../shared/ui/controlStyles'
import { getCanvasRulerSnapshot, subscribeCanvasRuler } from '../model/canvasRulerRuntime'
import { cellRangeSelectionRegions } from '../../../../domain/graph/cellRangeSelection'
import { useActiveCellRangeSelection } from '../../../../stores/cellRangeSelectionStore'

type RulerAxis = 'column' | 'row'
type SelectionRegions = ReturnType<typeof cellRangeSelectionRegions>

interface RulerBandCache {
  label: string
  index: number
  base: number
  size: number
  selected: boolean
}

interface RulerAxisDomState {
  track: HTMLDivElement
  lastOffset: number
  lastStep: number
  lastCellSize: number
  lastViewportSize: number
  lastRegionsKey: string
  firstRenderedIndex: number
  lastRenderedIndex: number
}

const bandCache = new WeakMap<HTMLDivElement, RulerBandCache>()
const axisState = new WeakMap<HTMLDivElement, RulerAxisDomState>()

function setAttrIfChanged(el: Element, name: string, value: string): void {
  if (el.getAttribute(name) !== value) el.setAttribute(name, value)
}

function applyBandGeometry(el: HTMLDivElement, axis: RulerAxis, base: number, size: number): void {
  // 刻度带在自己的轨迹坐标系内固定；平移由父 track 的一次 translate3d 完成。
  if (axis === 'column') {
    el.style.width = `${size}px`
    el.style.transform = `translate3d(${base}px, 0, 0)`
  } else {
    el.style.height = `${size}px`
    el.style.transform = `translate3d(0, ${base}px, 0)`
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

function ensureAxisState(host: HTMLDivElement): RulerAxisDomState {
  let state = axisState.get(host)
  if (state) return state
  // 热更新 / 旧版本 stub 可能在同一宿主里留下多条轨迹或直挂刻度带；
  // 新建模块级状态时统一收敛成唯一一条 track，避免滚动时出现两层标号。
  const staleChildren = Array.from(host.children)
  const existingTrack = staleChildren.find((child) => child.classList.contains(TM_UI.canvasRulerTrack)) as HTMLDivElement | undefined
  const track = existingTrack ?? document.createElement('div')
  track.className = TM_UI.canvasRulerTrack
  track.replaceChildren()
  host.replaceChildren(track)
  state = {
    track,
    lastOffset: Number.NaN,
    lastStep: Number.NaN,
    lastCellSize: Number.NaN,
    lastViewportSize: Number.NaN,
    lastRegionsKey: '',
    firstRenderedIndex: -1,
    lastRenderedIndex: -1,
  }
  axisState.set(host, state)
  return state
}

interface SyncRulerAxisOptions {
  host: HTMLDivElement | null
  axis: RulerAxis
  offsetPx: number
  zoom: number
  worldCellSize: number
  viewportSizePx: number
  minSpacingPx: number
  formatLabel: (index: number) => string
  isSelected: (index: number, step: number) => boolean
  regionsKey: string
}

/**
 * 单条标尺同步：
 *  - 领域纯函数给出当前可见的 bands（按 index 升序）；
 *  - 只对新增 / 离开可见范围的刻度带做 DOM 增删与字段写入，留下的带不动；
 *  - 平移时只写 track.style.transform 与 host.data-offset 两个属性。
 */
function syncRulerAxis({
  host,
  axis,
  offsetPx,
  zoom,
  worldCellSize,
  viewportSizePx,
  minSpacingPx,
  formatLabel,
  isSelected,
  regionsKey,
}: SyncRulerAxisOptions): void {
  if (!host) return
  const state = ensureAxisState(host)
  const cellSizePx = rulerCellSizePx(worldCellSize, zoom)
  const step = pickRulerStep(cellSizePx, minSpacingPx)
  const bandSize = cellSizePx * step
  setAttrIfChanged(host, 'data-tm-canvas-ruler-step', String(step))
  setAttrIfChanged(host, 'data-tm-canvas-ruler-offset', String(Math.round(offsetPx)))
  setAttrIfChanged(host, 'data-tm-canvas-ruler-cell', String(cellSizePx))

  const selectionDirty = state.lastRegionsKey !== regionsKey || state.lastStep !== step
  state.lastRegionsKey = regionsKey

  const refreshSelection = () => {
    for (const child of Array.from(state.track.children) as HTMLDivElement[]) {
      const cached = bandCache.get(child)
      if (!cached) continue
      const selected = isSelected(cached.index, step)
      if (cached.selected === selected) continue
      cached.selected = selected
      child.setAttribute('data-tm-canvas-ruler-selected', selected ? 'true' : 'false')
      applyBandSelected(child, selected)
    }
  }

  // 平移只改变 track 位移：只要当前可见带都在已渲染索引范围内、且 step / cell /
  // 视口未变，就完全跳过 computeCanvasRulerAxis 与刻度 DOM 同步。
  let canReuse = false
  if (bandSize > 0 && state.lastStep === step && state.lastCellSize === cellSizePx
    && state.lastViewportSize === viewportSizePx && state.lastRenderedIndex >= state.firstRenderedIndex) {
    const firstVisibleBand = Math.max(0, Math.floor(offsetPx / bandSize))
    const lastVisibleBand = Math.max(firstVisibleBand, Math.ceil((offsetPx + viewportSizePx) / bandSize) - 1)
    const firstVisibleIndex = firstVisibleBand * step
    const lastVisibleIndex = lastVisibleBand * step
    canReuse = firstVisibleIndex >= state.firstRenderedIndex && lastVisibleIndex <= state.lastRenderedIndex
  }
  if (canReuse) {
    if (selectionDirty) refreshSelection()
    if (state.lastOffset !== offsetPx) {
      state.lastOffset = offsetPx
      state.track.style.transform = axis === 'column'
        ? `translate3d(${-offsetPx}px, 0, 0)`
        : `translate3d(0, ${-offsetPx}px, 0)`
    }
    return
  }

  const computed = computeCanvasRulerAxis({
    offsetPx,
    worldCellSize,
    zoom,
    viewportSizePx,
    minSpacingPx,
    formatLabel,
  })
  const { bands } = computed
  state.lastStep = step
  state.lastCellSize = cellSizePx
  state.lastViewportSize = viewportSizePx
  state.firstRenderedIndex = bands.length > 0 ? bands[0].index : -1
  state.lastRenderedIndex = bands.length > 0 ? bands[bands.length - 1].index : -1

  const existing = Array.from(state.track.children) as HTMLDivElement[]
  let existingIndex = 0
  for (const band of bands) {
    let el: HTMLDivElement | undefined
    while (existingIndex < existing.length) {
      const candidate = existing[existingIndex]
      const cachedCandidate = bandCache.get(candidate)
      if (cachedCandidate && cachedCandidate.index < band.index) {
        state.track.removeChild(candidate)
        existingIndex += 1
        continue
      }
      if (cachedCandidate && cachedCandidate.index === band.index) {
        el = candidate
        existingIndex += 1
      }
      break
    }
    if (!el) {
      el = document.createElement('div')
      el.className = TM_UI.canvasRulerBand
      if (existingIndex < existing.length) state.track.insertBefore(el, existing[existingIndex])
      else state.track.appendChild(el)
    }
    const base = band.index * cellSizePx
    const cached = bandCache.get(el)
    if (!cached) {
      const selected = isSelected(band.index, step)
      el.setAttribute('data-tm-canvas-ruler-label', band.label)
      el.setAttribute('data-tm-canvas-ruler-index', String(band.index))
      el.setAttribute('data-tm-canvas-ruler-position', String(base))
      el.setAttribute('data-tm-canvas-ruler-selected', selected ? 'true' : 'false')
      applyBandGeometry(el, axis, base, band.sizePx)
      if (selected) applyBandSelected(el, true)
      el.textContent = band.label
      bandCache.set(el, { label: band.label, index: band.index, base, size: band.sizePx, selected })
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
    if (cached.base !== base || cached.size !== band.sizePx) {
      cached.base = base
      cached.size = band.sizePx
      el.setAttribute('data-tm-canvas-ruler-position', String(base))
      applyBandGeometry(el, axis, base, band.sizePx)
    }
    if (selectionDirty) {
      const selected = isSelected(band.index, step)
      if (cached.selected !== selected) {
        cached.selected = selected
        el.setAttribute('data-tm-canvas-ruler-selected', selected ? 'true' : 'false')
        applyBandSelected(el, selected)
      }
    }
  }
  while (existingIndex < existing.length) {
    state.track.removeChild(existing[existingIndex])
    existingIndex += 1
  }
  if (state.lastOffset !== offsetPx) {
    state.lastOffset = offsetPx
    state.track.style.transform = axis === 'column'
      ? `translate3d(${-offsetPx}px, 0, 0)`
      : `translate3d(0, ${-offsetPx}px, 0)`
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
    const regionsKey = activeRegions
      .map((r) => `${r.startCol},${r.endCol},${r.startRow},${r.endRow}`)
      .join('|')
    const columnSelected = (index: number, step: number) =>
      activeRegions.some((r) => index <= r.endCol && index + step - 1 >= r.startCol)
    const rowSelected = (index: number, step: number) =>
      activeRegions.some((r) => index <= r.endRow && index + step - 1 >= r.startRow)

    syncRulerAxis({
      host: columnRef.current,
      axis: 'column',
      offsetPx: snap.scrollLeft,
      zoom: snap.zoom,
      worldCellSize: gridSize.width,
      viewportSizePx: snap.viewportWidth,
      minSpacingPx: MIN_COLUMN_LABEL_SPACING,
      formatLabel: formatColumnLabel,
      isSelected: columnSelected,
      regionsKey,
    })
    syncRulerAxis({
      host: rowRef.current,
      axis: 'row',
      offsetPx: snap.scrollTop,
      zoom: snap.zoom,
      worldCellSize: gridSize.height,
      viewportSizePx: snap.viewportHeight,
      minSpacingPx: MIN_ROW_LABEL_SPACING,
      formatLabel: formatRowLabel,
      isSelected: rowSelected,
      regionsKey,
    })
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
