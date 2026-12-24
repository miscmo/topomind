/**
 * 画布层的 portal 宿主解析（2026-12-19）。
 *
 * 【为什么不用 xyflow 的 EdgeLabelRenderer / ViewportPortal】
 * 两者内部都是 `useStore((s) => s.domNode?.querySelector('.react-flow__edgelabel-renderer'))`
 * 这类 selector：每次 store 更新（平移每帧一次 transform、拖节点每帧一次 nodes）都会
 * 对**每一个**订阅者重跑一次 querySelector。一份 650 条边的画布在 30% 缩放下
 * 一次平移就会打出 5 万次 querySelector（实测 114ms 自耗时 + 每边一个 store 订阅）。
 *
 * 这里把两件事拆开：
 *  - 全画布只保留**一个** `useStore(s => s.domNode)` 订阅（属性读取，O(1)）；
 *  - domNode 就绪后用 WeakMap 按 domNode 缓存两个宿主元素，各边 / 覆盖层通过
 *    React context 直接拿元素做 createPortal，不再订阅 store、也不再查询 DOM。
 *
 * 【语义与 xyflow 原实现一致】
 *  - 宿主不存在（domNode 尚未就绪）时返回 null，不渲染任何东西；
 *  - 仍 portal 进 `.react-flow__viewport` 的对应层，transform / 层级 / 事件冒泡不变；
 *  - React context 能穿过 ReactFlow 的子树（边与覆盖层都是 GraphCanvas 的后代）。
 */
import { createContext, useContext, useMemo, type ReactNode } from 'react'
import { useStore } from '@xyflow/react'
import { createPortal } from 'react-dom'

interface CanvasLayerContainers {
  edgeLabel: HTMLElement | null
  viewport: HTMLElement | null
  /** 边层宿主（`.react-flow__edges`）：批量绘制层唯一 `<svg>` 的挂载点，保持节点下方 z-order。 */
  edges: HTMLElement | null
  /** 手势投影画布宿主（`.react-flow__renderer`）：z-index 3 处于节点层(2)与面板(5)之间。 */
  renderer: HTMLElement | null
}

const CanvasLayerPortalsContext = createContext<CanvasLayerContainers | null>(null)

interface ResolvedCanvasLayers {
  edgeLabel: HTMLElement | null
  viewport: HTMLElement | null
  edges: HTMLElement | null
  renderer: HTMLElement | null
}

const resolvedLayersByDomNode = new WeakMap<Element, ResolvedCanvasLayers>()

function resolveCanvasLayers(domNode: Element | null | undefined): ResolvedCanvasLayers | null {
  if (!domNode) return null
  const cached = resolvedLayersByDomNode.get(domNode)
  if (cached) return cached
  const resolved: ResolvedCanvasLayers = {
    edgeLabel: domNode.querySelector<HTMLElement>('.react-flow__edgelabel-renderer'),
    viewport: domNode.querySelector<HTMLElement>('.react-flow__viewport-portal'),
    edges: domNode.querySelector<HTMLElement>('.react-flow__edges'),
    renderer: domNode.querySelector<HTMLElement>('.react-flow__renderer'),
  }
  // 四个宿主都由 FlowRenderer 与画布同一次 DOM 提交产生；真遇到尚未挂载的情况
  // 不缓存缺项，避免永远停在 null。
  if (resolved.edgeLabel && resolved.viewport && resolved.edges && resolved.renderer) {
    resolvedLayersByDomNode.set(domNode, resolved)
  }
  return resolved
}

/** 包在 ReactFlow 外层：唯一订阅 domNode 并通过 context 下发 portal 宿主。 */
export function CanvasLayerPortalProvider({ children }: { children: ReactNode }) {
  const domNode = useStore((state) => state.domNode)
  const containers = useMemo<CanvasLayerContainers | null>(() => {
    const resolved = resolveCanvasLayers(domNode)
    if (!resolved) return null
    return {
      edgeLabel: resolved.edgeLabel,
      viewport: resolved.viewport,
      edges: resolved.edges,
      renderer: resolved.renderer,
    }
  }, [domNode])
  return (
    <CanvasLayerPortalsContext.Provider value={containers}>
      {children}
    </CanvasLayerPortalsContext.Provider>
  )
}

/** 手势投影层宿主：渲染到 renderer 内才能位于节点/边之上、Panel 之下。 */
export function useCanvasRendererHost(): HTMLElement | null {
  const containers = useContext(CanvasLayerPortalsContext)
  return containers?.renderer ?? null
}

/** 连线浮层（关系名 / 锚点手柄 / 弯曲手柄 / 快捷工具栏）的 portal，替代 EdgeLabelRenderer。 */
export function CanvasEdgeLabelPortal({ children }: { children: ReactNode }) {
  const containers = useContext(CanvasLayerPortalsContext)
  if (!containers?.edgeLabel) return null
  return createPortal(children, containers.edgeLabel)
}

/** 世界坐标覆盖层（选区 / 平移预览 / 编组框）的 portal，替代 ViewportPortal。 */
export function CanvasViewportPortal({ children }: { children: ReactNode }) {
  const containers = useContext(CanvasLayerPortalsContext)
  if (!containers?.viewport) return null
  return createPortal(children, containers.viewport)
}

/**
 * 连线批量绘制层的 portal：替代 xyflow 的 EdgeRenderer（它为每条边各建一个
 * `<svg><g class="react-flow__edge">` 包装 + 两个 store 订阅 + 7 个事件处理器）。
 * 挂进 `.react-flow__edges` 而不是 `.react-flow__viewport-portal`：后者在节点层之后，
 * 会把连线画到卡片上面，破坏「连线在节点下方」的既有层级。
 */
export function CanvasEdgesPortal({ children }: { children: ReactNode }) {
  const containers = useContext(CanvasLayerPortalsContext)
  if (!containers?.edges) return null
  return createPortal(children, containers.edges)
}
