/**
 * 画布可见性窗口（改造二）：
 *
 * React Flow 默认 onlyRenderVisibleElements 每帧按视口严格增删节点，平移时
 * React 重渲染 + DOM mount/unmount 每帧发生；DOM 结构频繁变动还会把整个绘制层
 * 拖进 Layerize。这里自己维护两套独立窗口：
 *  - 节点池窗口（0.2）：决定 React Flow 挂载哪些节点，触发频率低；池内但可见
 *    窗口外的节点由 canvasNodePoolVisibility 每帧直写 visibility:hidden；
 *  - 边窗口（0.06）：决定 CanvasEdgesLayer 挂载哪些边；必须独立收敛并同帧提交，
 *    否则视口越过旧窗口后新进入视口的边要等节点池换批才挂载（实测 30% 缩放
 *    最多缺 299 条）。同步提交的换批步长由外扩余量控制，提前刷新留出提交缓冲。
 *
 * 节点池成员按 poolRect 挂载，并纳入与池窗口相交的边的两端节点；成员集合
 * 不依赖边窗口，边窗口高频更新时 windowedNodes 引用不变，React Flow 不会重算
 * nodeLookup。
 *
 * 【2026-12-24 分片实验已回退】曾尝试「越界后每帧向目标窗口推进 25%」把单帧
 * 数百节点 / 边的挂载卸载摊到多帧：单帧尖峰确实从 196/312 降到 74/75，但代价是
 * 窗口在推进途中平均更大（1046→1442 节点、1909→2736 边）、连续平移时每帧都
 * startTransition 更新窗口；3 轮交错 A/B 中 2 轮出现协议超时 / 145s 单帧卡顿，
 * 唯一干净样本平均帧反而更差（28.8ms vs 24.9ms）。收益不成立且存在 transition
 * 饿死主线程的风险，故恢复为整窗替换。后续若再试分片，必须先证明 transition 不会
 * 在连续平移下反复重启。
 */
import { startTransition, useEffect, useMemo, useRef, useState } from 'react'
import type { Node } from '@xyflow/react'
import type { KnowledgeEdge } from '../../../../types'
import { getVisualViewport, subscribeVisualViewport } from './canvasViewportRuntime'

/** 可见窗口（边挂载 / 节点 visibility）相对视觉视口的外扩比例。 */
export const CANVAS_VISIBILITY_WINDOW_MARGIN_RATIO = 0.06
/**
 * 边窗口提前刷新余量：缓存窗口还剩这么多外扩时就开始同步换下一批，
 * 给新一批边挂载/提交留出数帧缓冲，避免视口正好压在旧窗口边缘时露边。
 */
const CANVAS_VISIBILITY_QUERY_RESERVE_RATIO = 0.04
/**
 * 池窗口（节点 React 挂载）相对视觉视口的外扩比例：比可见窗口大，换批频率更低。
 * 池内但可见窗口外的节点由 canvasNodePoolVisibility 直写 visibility:hidden，
 * 不产生 paint chunk（已由 --scenario=pooled-nodes 实验验证）。
 * 【0.12 vs 0.2 A/B】0.12 把单帧最坏值从 ~204ms 降到 ~139ms，但 p95 从 39ms
 * 恶化到 89ms、换批帧 1→3、JS 耗时 +43%，平滑度净损失，故保留 0.2。
 */
export const CANVAS_VISIBILITY_POOL_MARGIN_RATIO = 0.2

export interface CanvasVisibilityRect {
  left: number
  top: number
  right: number
  bottom: number
}

export interface CanvasVisibilityWindow {
  nodes: Node[]
  queryRect: CanvasVisibilityRect | null
  poolRect: CanvasVisibilityRect | null
  ready: boolean
}

interface NodeBox {
  left: number
  top: number
  right: number
  bottom: number
}

function nodeBox(node: Node): NodeBox {
  const x = node.position?.x ?? 0
  const y = node.position?.y ?? 0
    const width = node.width ?? node.measured?.width ?? node.initialWidth ?? 1
    const height = node.height ?? node.measured?.height ?? node.initialHeight ?? 1
  return {
    left: x,
    top: y,
    right: x + Math.max(1, width),
    bottom: y + Math.max(1, height),
  }
}

function intersects(a: NodeBox, b: CanvasVisibilityRect): boolean {
  return a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom
}

/**
 * 当前可见世界矩形（视口外扩可见窗口比例）。
 * 节点 visibility 直写用这一口径，与边窗口同源，避免节点/边可见边界错配。
 */
export function getCanvasVisibleWorldRect(scope: string): CanvasVisibilityRect | null {
  const vp = getVisualViewport(scope)
  if (!(vp.width > 0) || !(vp.height > 0) || !Number.isFinite(vp.zoom) || vp.zoom <= 0) return null
  const left = -vp.x / vp.zoom
  const top = -vp.y / vp.zoom
  const width = vp.width / vp.zoom
  const height = vp.height / vp.zoom
  const padX = width * CANVAS_VISIBILITY_WINDOW_MARGIN_RATIO
  const padY = height * CANVAS_VISIBILITY_WINDOW_MARGIN_RATIO
  return {
    left: left - padX,
    top: top - padY,
    right: left + width + padX,
    bottom: top + height + padY,
  }
}

function rectsEqual(a: CanvasVisibilityRect | null, b: CanvasVisibilityRect | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return Math.abs(a.left - b.left) < 1e-6
    && Math.abs(a.top - b.top) < 1e-6
    && Math.abs(a.right - b.right) < 1e-6
    && Math.abs(a.bottom - b.bottom) < 1e-6
}

interface InitialVisibilityRects {
  poolRect: CanvasVisibilityRect
  queryRect: CanvasVisibilityRect
}

/**
 * 从当前视觉视口同步推导首帧的池窗口 / 可见窗口。
 *
 * 首帧不能回退成「全量挂载」（大房间一次 mount 上千张卡片是首屏尖峰主因），
 * 也不能凭空造窗口；视觉视口尚未发布（0×0）时返回 null，此时渲染空集合，
 * 等 CanvasScrollFrame 首次 publishVisualViewport 后由订阅回调补齐。
 */
function readInitialVisibilityRects(scope: string): InitialVisibilityRects | null {
  const vp = getVisualViewport(scope)
  if (!(vp.width > 0) || !(vp.height > 0) || !Number.isFinite(vp.zoom) || vp.zoom <= 0) return null
  const left = -vp.x / vp.zoom
  const top = -vp.y / vp.zoom
  const width = vp.width / vp.zoom
  const height = vp.height / vp.zoom
  const padX = width * CANVAS_VISIBILITY_WINDOW_MARGIN_RATIO
  const padY = height * CANVAS_VISIBILITY_WINDOW_MARGIN_RATIO
  const poolPadX = width * CANVAS_VISIBILITY_POOL_MARGIN_RATIO
  const poolPadY = height * CANVAS_VISIBILITY_POOL_MARGIN_RATIO
  return {
    poolRect: {
      left: left - poolPadX,
      top: top - poolPadY,
      right: left + width + poolPadX,
      bottom: top + height + poolPadY,
    },
    queryRect: {
      left: left - padX,
      top: top - padY,
      right: left + width + padX,
      bottom: top + height + padY,
    },
  }
}

/** 首帧无有效视觉视口 / 窗口未就绪时返回稳定空数组，绝不回退全量 nodes。 */
const EMPTY_WINDOWED_NODES: Node[] = []

export function useCanvasVisibilityWindow(
  scope: string,
  nodes: Node[],
  edges: readonly KnowledgeEdge[],
): CanvasVisibilityWindow {
  // 首帧同步初始化：有有效视觉视口就按它开窗，没有则先渲染空集合（等首次 publish）。
  const [initialRects] = useState<InitialVisibilityRects | null>(() => readInitialVisibilityRects(scope))
  const [poolRect, setPoolRect] = useState<CanvasVisibilityRect | null>(initialRects?.poolRect ?? null)
  const [queryRect, setQueryRect] = useState<CanvasVisibilityRect | null>(initialRects?.queryRect ?? null)
  const poolRectRef = useRef<CanvasVisibilityRect | null>(initialRects?.poolRect ?? null)
  const queryRectRef = useRef<CanvasVisibilityRect | null>(initialRects?.queryRect ?? null)

  useEffect(() => {
    // 挂载 / scope 切换时把 refs 对齐到当前 scope 的同步首帧窗口；scope 切换后
    // 旧窗口立即失效，避免沿用上一个标签页的矩形。
    const initial = readInitialVisibilityRects(scope)
    poolRectRef.current = initial?.poolRect ?? null
    queryRectRef.current = initial?.queryRect ?? null
    setPoolRect((previous) => (rectsEqual(previous, poolRectRef.current) ? previous : poolRectRef.current))
    setQueryRect((previous) => (rectsEqual(previous, queryRectRef.current) ? previous : queryRectRef.current))
    const recompute = (force: boolean) => {
      const vp = getVisualViewport(scope)
      if (!(vp.width > 0) || !(vp.height > 0) || !Number.isFinite(vp.zoom) || vp.zoom <= 0) return
      const left = -vp.x / vp.zoom
      const top = -vp.y / vp.zoom
      const width = vp.width / vp.zoom
      const height = vp.height / vp.zoom
      const padX = width * CANVAS_VISIBILITY_WINDOW_MARGIN_RATIO
      const padY = height * CANVAS_VISIBILITY_WINDOW_MARGIN_RATIO
      const reserveX = width * CANVAS_VISIBILITY_QUERY_RESERVE_RATIO
      const reserveY = height * CANVAS_VISIBILITY_QUERY_RESERVE_RATIO

      const cachedPool = poolRectRef.current
      // 池窗口必须覆盖「视口 + 可见边窗外扩」：边窗口随视口移动时始终落在池内，
      // 边窗口相交的边端点才能只按 poolRect 稳定纳入，不随边换批抖动节点挂载。
      const needPool = force || !cachedPool
        || left - padX < cachedPool.left || top - padY < cachedPool.top
        || left + width + padX > cachedPool.right
        || top + height + padY > cachedPool.bottom
      if (needPool) {
        const poolPadX = width * CANVAS_VISIBILITY_POOL_MARGIN_RATIO
        const poolPadY = height * CANVAS_VISIBILITY_POOL_MARGIN_RATIO
        const nextPool: CanvasVisibilityRect = {
          left: left - poolPadX,
          top: top - poolPadY,
          right: left + width + poolPadX,
          bottom: top + height + poolPadY,
        }
        poolRectRef.current = nextPool
        // 节点池换批走 transition：不阻塞当前 scroll/compositor 帧；池外扩余量
        // 覆盖并发渲染提交前的位移，避免露白。
        startTransition(() => setPoolRect(nextPool))
      }

      const cachedQuery = queryRectRef.current
      const needQuery = force || !cachedQuery
        || left - reserveX < cachedQuery.left || top - reserveY < cachedQuery.top
        || left + width + reserveX > cachedQuery.right
        || top + height + reserveY > cachedQuery.bottom
      if (needQuery) {
        const nextQuery: CanvasVisibilityRect = {
          left: left - padX,
          top: top - padY,
          right: left + width + padX,
          bottom: top + height + padY,
        }
        queryRectRef.current = nextQuery
        // 边窗口换批同帧提交：startTransition 在连续滚轮/拖拽输入期间会被持续
        // 打断，实测延迟 5~6 帧才提交，期间新进入视口的整段边缺失。
        setQueryRect(nextQuery)
      }
    }
    // refs 已按当前 scope 对齐：false 表示「仅在窗口不够大时换批」，避免挂载时
    // 同几何矩形再 setState 一次（会白白重算 windowedNodes / 重建节点池缓存）。
    recompute(false)
    return subscribeVisualViewport(scope, () => recompute(false))
  }, [scope])

  const windowedNodes = useMemo(() => {
    if (!poolRect) return EMPTY_WINDOWED_NODES
    const include = new Set<string>()
    const boxes = new Map<string, NodeBox>()
    for (const node of nodes) {
      const box = nodeBox(node)
      boxes.set(node.id, box)
      if (!node.hidden && intersects(box, poolRect)) include.add(node.id)
    }
    // 边窗口始终落在池窗口内，因此与边窗口相交的边的两端必然也与池窗口相交；
    // 按 poolRect 纳入端点可让 windowedNodes 只随池换批变化，不随边换批抖动。
    for (const edge of edges) {
      if (edge.hidden) continue
      if (include.has(edge.source) && include.has(edge.target)) continue
      const sourceBox = boxes.get(edge.source)
      const targetBox = boxes.get(edge.target)
      if (!sourceBox || !targetBox) continue
      const union: NodeBox = {
        left: Math.min(sourceBox.left, targetBox.left),
        top: Math.min(sourceBox.top, targetBox.top),
        right: Math.max(sourceBox.right, targetBox.right),
        bottom: Math.max(sourceBox.bottom, targetBox.bottom),
      }
      if (!intersects(union, poolRect)) continue
      include.add(edge.source)
      include.add(edge.target)
    }
    if (include.size === nodes.length) return nodes
    return nodes.filter((node) => include.has(node.id))
  }, [nodes, edges, poolRect])

  return {
    nodes: windowedNodes,
    queryRect,
    poolRect,
    ready: poolRect !== null && queryRect !== null,
  }
}
