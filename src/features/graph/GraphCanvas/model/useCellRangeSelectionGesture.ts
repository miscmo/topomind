/**
 * 「表格式格区域多选」手势层：Shift / Ctrl / 方向键的统一入口。
 *
 * 设计要点（2026-12-11 全模式统一）：
 *  - 按住 Shift 或 Ctrl/⌘ 时，左键按下**无条件**进入选区模式：起手落在空白、
 *    节点、连线上都一样，与自由 / 固定左上角平移模式无关。平移模式只决定「不按
 *    修饰键时空白拖拽」的含义，一行都不进这里。
 *  - 捕获阶段同时用「原生 + React 合成」两道监听：原生那道负责掐断 xyflow
 *    d3-drag 的 mousedown（pointerdown.preventDefault 会阻止兼容性鼠标事件），
 *    React 那道负责掐断 KnowledgeCard 的 onPointerDownCapture；两者用
 *    WeakSet 按原生事件去重，保证只 begin 一次。
 *  - pointermove 用 rAF 合帧、只在格坐标真正变化时才改 focus；
 *    「region 签名变化」才写一次 selectedNodeIds，不再每帧全量刷选中。
 *  - 选中集合唯一真源仍是 graphStore.selectedNodeIds，这里只负责派生与写入。
 */
import { useCallback, useEffect, useMemo, useRef } from 'react'
import { useReactFlow } from '../native/nativeFlow'
import { subscribeInput, type InputContext } from '../../../../shared/input/inputBus.ts'
import { suppressFollowUpClick } from '../../../../shared/input/suppressFollowUpClick.ts'
import { useGraphStore } from '../../../../stores/graphStore'
import { useGraphUiStore } from '../../../../stores/graphUiStore'
import {
  applyCellRangeSelectionAction,
  dismissCellRangeSelection,
  getCellRangeSelectionForTab,
  useCellRangeSelection,
} from '../../../../stores/cellRangeSelectionStore'
import {
  cellRangeSelectionRegions,
  cellRangeSelectionSignature,
  collectNodesInsideCellRanges,
  flowPointToCell,
  type CellPoint,
  type CellRangeSelectionState,
} from '../../../../domain/graph/cellRangeSelection'
import { isAutoScrolling, planCanvasAutoScroll } from '../../../../domain/graph/canvasAutoScroll'
import type { CellRegion } from '../../../../domain/graph/cellRegionShift'
import type { CanvasGridSize } from '../../../../domain/graph/canvasGrid'
import type { KnowledgeNode } from '../../../../types'

/** 这些目标保留自己的交互：输入 / 拉线手柄 / resize / 浮层 / 正文滚动区。 */
const RANGE_BLOCKED_SELECTOR = [
  'input', 'textarea', 'select',
  '[contenteditable="true"]', '[contenteditable=""]', '[role="textbox"]',
  '.react-flow__handle', '.react-flow__resize-control', '.react-flow__panel',
  '[data-tm-context-menu]', '[data-tm-context-menu-item]',
].join(', ')

const ARROW_DELTAS: Record<string, { dCol: number; dRow: number }> = {
  ArrowLeft: { dCol: -1, dRow: 0 },
  ArrowRight: { dCol: 1, dRow: 0 },
  ArrowUp: { dCol: 0, dRow: -1 },
  ArrowDown: { dCol: 0, dRow: 1 },
}

function rangeActionFor(event: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }): 'none' | 'replace' | 'append' {
  if (event.ctrlKey || event.metaKey) return 'append'
  if (event.shiftKey) return 'replace'
  return 'none'
}

/**
 * 手势结束后浏览器仍会合成一次 click，ReactFlow 的 onPaneClick / onNodeClick
 * 会把刚建立的选区清成「单选 / 无选中」。共用总线实现（订阅一次、自摘除、120ms 兜底）。
 */

export interface CellRangeGestureProps {
  tabId: string
  grid: CanvasGridSize
  containerRef: React.RefObject<HTMLDivElement | null>
  selectNodeIds: (ids: readonly string[]) => void
  deselectNode: () => void
}

export interface CellRangeGesture {
  selection: CellRangeSelectionState | null
  regions: CellRegion[]
  handlePointerDownCapture: (event: React.PointerEvent) => void
}

export function useCellRangeSelectionGesture({
  tabId,
  grid,
  containerRef,
  selectNodeIds,
  deselectNode,
}: CellRangeGestureProps): CellRangeGesture {
  const selection = useCellRangeSelection(tabId)
  const regions = useMemo(() => cellRangeSelectionRegions(selection), [selection])
  const nodes = useGraphStore((s) => s.nodes)
  const reactFlow = useReactFlow()

  const gridRef = useRef(grid)
  const flowRef = useRef(reactFlow)
  const handledRef = useRef(new WeakSet<Event>())
  const signatureRef = useRef('')
  // 高频手势读的都是「最新」格子尺寸 / xyflow 实例，但不能在渲染期写 ref。
  useEffect(() => {
    gridRef.current = grid
    flowRef.current = reactFlow
  }, [grid, reactFlow])

  /**
   * 屏幕坐标 → 连续世界坐标。**必须显式关掉 snapToGrid**：画布配了
   * snapToGrid=true + snapGrid=[格宽,格高]，xyflow 默认会把结果就近吸附到格点
   * (Math.round(x/grid)*grid)。若拿吸附值再交给 flowPointToCell 做 floor，
   * 判定边界就从格线提前到「格中心」，点格子中心右/下半边会跳到相邻右/下格。
   * 离散化由领域层唯一负责，这里只做纯坐标换算。
   */
  const pointToCell = useCallback((clientX: number, clientY: number): CellPoint => {
    const world = flowRef.current.screenToFlowPosition(
      { x: clientX, y: clientY },
      { snapToGrid: false },
    )
    return flowPointToCell(world, gridRef.current)
  }, [])

  // region 变化才重算命中集合：一次拖动中鼠标在同一格里抖动不写 store。
  useEffect(() => {
    const signature = cellRangeSelectionSignature(selection)
    if (signature === signatureRef.current) return
    signatureRef.current = signature
    if (regions.length === 0) return
    const ids = collectNodesInsideCellRanges(
      nodes as unknown as readonly KnowledgeNode[],
      gridRef.current,
      regions,
    )
    selectNodeIds(ids)
  }, [selection, regions, nodes, selectNodeIds])

  const beginFromNative = useCallback((native: PointerEvent, ctx: InputContext | null) => {
    if (handledRef.current.has(native)) return
    const action = rangeActionFor(native)
    if (action === 'none') return
    const target = native.target
    if (target instanceof Element && target.closest(RANGE_BLOCKED_SELECTOR)) return
    const ui = useGraphUiStore.getState()
    // 格式刷是更高优先级的输入模式，让位给它（唯一一处输入仲裁）。
    if (ui.nodeTemplatePainterId !== null || ui.edgeFormatPainterStyle !== null) return
    handledRef.current.add(native)
    /**
     * 总线路径用标记位消费（原生传播由总线统一掐一次，浮层栈仍然收得到事件）；
     * React 合成路径仍走原生 API —— 它要挡的是同层 React 处理器，没有仲裁诉求。
     */
    if (ctx) {
      ctx.consume('cell-range:pointerdown')
      ctx.requestNativeStop()
      ctx.requestPreventDefault()
    } else {
      native.preventDefault()
      native.stopPropagation()
    }
    applyCellRangeSelectionAction(tabId, {
      kind: 'begin',
      cell: pointToCell(native.clientX, native.clientY),
      additive: action === 'append',
    })
  }, [tabId, pointToCell])

  // 输入总线：挡在 xyflow 的 d3-drag（mousedown / touchstart）与组 / 平移手势之后
  // （priority 40 < 平移 50 < 组 100），顺序显式声明，不再靠 DOM 层级碰运气。
  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    return subscribeInput<PointerEvent>({
      id: 'cell-range-selection',
      phase: 'gesture',
      priority: 40,
      types: ['pointerdown'],
      handle: (ctx) => {
        const event = ctx.event as PointerEvent
        if (event.button !== 0) return
        if (!container.contains(event.target as Node)) return
        beginFromNative(event, ctx)
      },
    })
  }, [containerRef, beginFromNative])

  // React 合成捕获：挡在 KnowledgeCard.onPointerDownCapture 之前。
  const handlePointerDownCapture = useCallback((event: React.PointerEvent) => {
    if (event.button !== 0) return
    beginFromNative(event.nativeEvent as PointerEvent, null)
  }, [beginFromNative])

  // 拖动期间：rAF 合帧改 focus；松手 / 修饰键松开 / 指针取消收口。
  //
  // 【2026-12-16 镜头跟随】指针越出画布可视区时，每帧按 planCanvasAutoScroll 滚
  // 原生滚动宿主（镜头唯一真源仍是 scrollLeft/Top，绝不直接写 transform），
  // 并用**最后已知指针位置**重算焦点 —— 指针停在画布外不动，选区也会持续向外扩，
  // 于是一次拖拽就能把视野外的节点一起选进来。指针在画布内时速度恒为 0，
  // 既有选区手感一行不变。
  useEffect(() => {
    if (!selection?.dragging) return
    const host = containerRef.current?.querySelector('[data-tm-canvas-scroll-host]') as HTMLElement | null
    let raf: number | null = null
    let autoRaf = 0
    let lastX = 0
    let lastY = 0
    let hasPointer = false
    /** 【2026-12-19】包围盒一次解析、resize 时失效重测：跟随循环不再每帧读布局。 */
    let hostRect: DOMRect | null = null
    const extend = () => {
      if (!hasPointer) return
      applyCellRangeSelectionAction(tabId, {
        kind: 'extend',
        cell: pointToCell(lastX, lastY),
      })
    }
    const onMove = (event: PointerEvent) => {
      lastX = event.clientX
      lastY = event.clientY
      hasPointer = true
      if (raf !== null) return
      raf = window.requestAnimationFrame(() => {
        raf = null
        extend()
      })
    }
    // 跟随循环：整个拖拽期间常驻，越界才真正写 scroll（不越界时零副作用）。
    const step = () => {
      autoRaf = window.requestAnimationFrame(step)
      if (!host || !hasPointer) return
      if (!hostRect) hostRect = host.getBoundingClientRect()
      const delta = planCanvasAutoScroll({ x: lastX, y: lastY }, hostRect)
      if (!isAutoScrolling(delta)) return
      host.scrollLeft += delta.dx
      host.scrollTop += delta.dy
      extend()
    }
    autoRaf = window.requestAnimationFrame(step)
    const onEnd = () => {
      applyCellRangeSelectionAction(tabId, { kind: 'end' })
      suppressFollowUpClick()
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Shift' || event.key === 'Control' || event.key === 'Meta') onEnd()
    }
    const unsubscribe = subscribeInput({
      id: 'cell-range-selection:drag',
      phase: 'gesture',
      priority: 40,
      types: ['pointermove', 'pointerup', 'pointercancel', 'keyup', 'resize'],
      handle: (ctx) => {
        switch (ctx.type) {
          case 'pointermove': onMove(ctx.event as PointerEvent); break
          case 'pointerup':
          case 'pointercancel': onEnd(); break
          case 'keyup': onKeyUp(ctx.event as KeyboardEvent); break
          case 'resize': hostRect = null; break
        }
      },
    })
    return () => {
      unsubscribe()
      if (raf !== null) window.cancelAnimationFrame(raf)
      // 跟随循环必须跟着手势一起收：松手后还在滚会把镜头带离用户松手的位置。
      if (autoRaf) window.cancelAnimationFrame(autoRaf)
    }
  }, [selection?.dragging, tabId, pointToCell, containerRef])

  // Esc 放弃选区；Shift + 方向键扩展焦点（表格的键盘版，同一状态机）。
  useEffect(() => subscribeInput<KeyboardEvent>({
    id: 'cell-range-selection:keys',
    phase: 'gesture',
    priority: 40,
    types: ['keydown'],
    handle: (ctx) => {
      const event = ctx.event as KeyboardEvent
      if (event.key === 'Escape') {
        if (!getCellRangeSelectionForTab(tabId)) return
        dismissCellRangeSelection(tabId)
        // 等本轮同步事件与 React 提交跑完再清选中：紧接着同步清会被 xyflow
        // 随后派发的 select change 重新选回主选中节点（GUI 实测残留 1 个）。
        window.requestAnimationFrame(() => deselectNode())
        return
      }
      if (!event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
      const delta = ARROW_DELTAS[event.key]
      if (!delta) return
      if (!getCellRangeSelectionForTab(tabId)) return
      const active = document.activeElement
      if (active instanceof HTMLElement
        && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)) return
      ctx.consume('cell-range-selection:arrow')
      ctx.requestNativeStop()
      ctx.requestPreventDefault()
      applyCellRangeSelectionAction(tabId, { kind: 'nudge', ...delta })
    },
  }), [tabId, deselectNode])

  return {
    selection,
    regions,
    handlePointerDownCapture,
  }
}
