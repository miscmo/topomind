/**
 * 组选择层级的手势层：window 捕获分发 + 拖组事务 + 拉框事务 + click 穿透抑制。
 *
 * 【边界】只依赖「层级状态 + 领域几何 + graph 写动作」，不渲染任何东西；
 * 渲染层从这里的返回值派生视觉，菜单 / 角手柄 / 蒙版都不反向耦合到手势实现。
 *
 * 【性能】监听 effect 不依赖 selectedGroupId / groups / pointermove 高频状态：
 * 最新层级与组表一律通过 ref / storeApi.getState() 在事件发生时读，
 * 所以选组、切层级、拖组逐帧改组表都不会重建监听器，也不会打断正在进行的手势。
 * 组感知态的 pointermove 不做任何命中计算（淡色面由层级变化渲染一次）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useReactFlow } from '@xyflow/react'
import { useGraphStoreApi } from '../../../../stores/graphStore'
import { useGraphContext } from '../../../../contexts/GraphContext'
import {
  clampGroupFrameToMinimum,
  collectGroupLineage,
  isPointInsideGroup,
  planMinimumGroupFrame,
  resolveDropTargetGroup,
  shiftGroupFrame,
  type GridSizeLike,
  type GroupCellRect,
} from '../../../../domain/graph/nodeGroups'
import { toGroupNodes } from '../../../../domain/graph/nodeGroupMembers'
import { setGroupDropTargets } from '../../../../domain/graph/groupDropTargetRuntime'
import { resolveGroupPointerTarget } from './pointerTarget'
import type { GroupScopeController } from './useGroupScopeKey'
import type { ResizeCorner } from './resize'

/** 按下后移动超过这么多像素才算拖动，否则算点击。 */
export const DRAG_THRESHOLD_PX = 4

interface MoveSession {
  kind: 'move'
  groupId: string
  pointerId: number
  startClient: { x: number; y: number }
  startFlow: { x: number; y: number }
  /** 手势开始时的组矩形：与写回层 beginGroupMove 的基线同源，用于拖入高亮推算。 */
  startGroupFrame: GroupCellRect
  dragging: boolean
}

interface ResizeSession {
  kind: 'resize'
  groupId: string
  corner: ResizeCorner
  pointerId: number
  startFlow: { x: number; y: number }
  baseFrame: GroupCellRect
  /** 手势开始时算一次的最小框：逐帧钳制用它，避免 pointermove 里 O(N) 扫全图。 */
  minimumFrame: GroupCellRect | null
}

export interface GroupMenuState {
  groupId: string
  x: number
  y: number
}

export interface ResizePreview {
  groupId: string
  frame: GroupCellRect
}

export interface GroupGesture {
  moving: boolean
  menu: GroupMenuState | null
  setMenu: (menu: GroupMenuState | null) => void
  resizePreview: ResizePreview | null
  startResize: (
    event: React.PointerEvent<HTMLElement>,
    groupId: string,
    corner: ResizeCorner,
    baseFrame: GroupCellRect,
  ) => void
}

export function useGroupGesture(options: {
  grid: GridSizeLike
  dispatch: GroupScopeController['dispatch']
  scopeHeld: boolean
  selectedGroupId: string | null
}): GroupGesture {
  const { grid, dispatch, scopeHeld, selectedGroupId } = options
  const graph = useGraphContext()
  const storeApi = useGraphStoreApi()
  const reactFlow = useReactFlow()
  const graphRef = useRef(graph)
  useEffect(() => { graphRef.current = graph }, [graph])
  // 最新层级只在 effect 里同步进 ref：手势 effect 因此可以完全不依赖层级状态，
  // 选组 / 按松空格 / 拖组逐帧改组表都不会重建监听器，也不会打断手势。
  const scopeRef = useRef({ scopeHeld, selectedGroupId })
  useEffect(() => {
    scopeRef.current = { scopeHeld, selectedGroupId }
  }, [scopeHeld, selectedGroupId])
  const sessionRef = useRef<MoveSession | ResizeSession | null>(null)
  const resizePreviewRef = useRef<ResizePreview | null>(null)
  // 「选组 / 组内按下」这同一手势的 click 必须被吞掉，否则 xyflow 会选中下面的节点。
  const suppressClickRef = useRef<{ x: number; y: number } | null>(null)
  const [moving, setMoving] = useState(false)
  const [menu, setMenu] = useState<GroupMenuState | null>(null)
  const [resizePreview, setResizePreview] = useState<ResizePreview | null>(null)

  const finishMove = useCallback((session: MoveSession, cancelled: boolean) => {
    const actions = graphRef.current
    if (!session.dragging) {
      // 事务根本没启动（beginGroupMove 推迟到超过阈值之后），纯点击不产生历史。
      // 仍调一次 cancel 兜底：任何别的路径若把事务打开却没收口，这里也能恢复暂停的历史。
      actions.cancelGroupMove()
      // 只点击没拖动 = 退出组模态；若空格仍按着，则还处于层级选择态，不退出。
      if (!scopeRef.current.scopeHeld && !cancelled) dispatch({ kind: 'exit' })
      setMoving(false)
      return
    }
    if (cancelled) actions.cancelGroupMove()
    else void actions.endGroupMove()
    setMoving(false)
  }, [dispatch])

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      // 新按下先消费掉可能残留的 click 抑制（手势被外部打断时 click 不派发）。
      suppressClickRef.current = null
      setGroupDropTargets([])
      if (event.button !== 0) return
      const snapshot = scopeRef.current
      const flowPoint = reactFlow.screenToFlowPosition({ x: event.clientX, y: event.clientY })
      const hit = resolveGroupPointerTarget(event.target as Element | null, {
        clientX: event.clientX,
        clientY: event.clientY,
        flowPoint,
        groups: storeApi.getState().groups,
        grid,
        scopeHeld: snapshot.scopeHeld,
        selectedGroupId: snapshot.selectedGroupId,
      })
      if (hit.kind === 'passthrough') return
      if (hit.kind === 'exit') {
        // 点在组外：退出模态，不拦截画布（这一次点击照常作用于节点 / pane）。
        dispatch({ kind: 'exit' })
        return
      }
      /**
       * 关键：xyflow 在 NodeWrapper.onClick 里选中节点，pointerdown 的 preventDefault
       * 按规范不抑制 click。凡是我们要拦下的这同一手势（选组 / 组内按下），
       * 都登记一次 click 抑制，否则节点会被顺手选中。
       */
      event.stopPropagation()
      event.preventDefault()
      suppressClickRef.current = { x: event.clientX, y: event.clientY }
      setMenu(null)
      // scoped 态按落点可以切换层级（点子组区域选子组、点父组区域选父组），
      // 且「按住空格直接拖」当场就能移动刚选中的组，不需要二次点击。
      if (hit.groupId !== snapshot.selectedGroupId) dispatch({ kind: 'select', groupId: hit.groupId })
      // 事务推迟到真正开始拖动时才开：单击不该暂停撤销历史，也不该占用会话。
      sessionRef.current = {
        kind: 'move',
        groupId: hit.groupId,
        pointerId: event.pointerId,
        startClient: { x: event.clientX, y: event.clientY },
        startFlow: flowPoint,
        startGroupFrame: (storeApi.getState().groups[hit.groupId] as { frame: GroupCellRect }).frame,
        dragging: false,
      }
    }

    /** 吞掉「选组 / 组内按下」这同一手势的 click，防止它穿透到 xyflow 节点选中。 */
    const onClickCapture = (event: MouseEvent) => {
      const pending = suppressClickRef.current
      suppressClickRef.current = null
      if (!pending) return
      if (Math.hypot(event.clientX - pending.x, event.clientY - pending.y) > DRAG_THRESHOLD_PX) return
      event.stopPropagation()
      event.preventDefault()
    }

    const onPointerMove = (event: PointerEvent) => {
      const session = sessionRef.current
      if (!session || session.pointerId !== event.pointerId) return
      const current = reactFlow.screenToFlowPosition({ x: event.clientX, y: event.clientY })
      const dCol = Math.round((current.x - session.startFlow.x) / grid.width)
      const dRow = Math.round((current.y - session.startFlow.y) / grid.height)

      if (session.kind === 'resize') {
        // 按被拖的那个角推算新矩形，对侧角保持不动。
        const base = session.baseFrame
        const endCol = base.col + base.columns
        const endRow = base.row + base.rows
        let col = base.col
        let row = base.row
        let nextEndCol = endCol
        let nextEndRow = endRow
        if (session.corner === 'nw' || session.corner === 'sw') col = Math.max(0, Math.min(base.col + dCol, endCol - 1))
        else nextEndCol = Math.max(base.col + 1, endCol + dCol)
        if (session.corner === 'nw' || session.corner === 'ne') row = Math.max(0, Math.min(base.row + dRow, endRow - 1))
        else nextEndRow = Math.max(base.row + 1, endRow + dRow)
        // 预览与落盘用同一个最小框约束：继续缩小只会停住，松手不会弹回。
        const next = {
          groupId: session.groupId,
          frame: clampGroupFrameToMinimum(
            { col, row, columns: nextEndCol - col, rows: nextEndRow - row },
            session.minimumFrame,
          ),
        }
        resizePreviewRef.current = next
        setResizePreview(next)
        return
      }

      const moved = Math.hypot(
        event.clientX - session.startClient.x,
        event.clientY - session.startClient.y,
      )
      if (!session.dragging) {
        if (moved < DRAG_THRESHOLD_PX) return
        // 越过阈值才冻结基线 / 暂停历史；被写闸门拒绝时整条手势作废，不留悬挂事务。
        if (!graphRef.current.beginGroupMove(session.groupId)) {
          sessionRef.current = null
          return
        }
        session.dragging = true
        setMoving(true)
      }
      // 组在归属语义上就是一个节点：拖动中也给出「松手会编入哪个组」的高亮。
      // 与 endGroupMove 的落盘判定共用 resolveDropTargetGroup，口径完全一致。
      const currentGroups = storeApi.getState().groups
      const shifted = shiftGroupFrame(session.startGroupFrame, dCol, dRow)
      const target = shifted
        ? resolveDropTargetGroup(
          shifted, currentGroups,
          new Set(collectGroupLineage(currentGroups, session.groupId)),
        )
        : undefined
      setGroupDropTargets(target ? [target] : [])
      graphRef.current.applyGroupMove(dCol, dRow)
    }

    const finishSession = (pointerId: number, cancelled: boolean) => {
      setGroupDropTargets([])
      const session = sessionRef.current
      if (!session || session.pointerId !== pointerId) return
      sessionRef.current = null
      if (session.kind === 'resize') {
        const preview = resizePreviewRef.current
        resizePreviewRef.current = null
        setResizePreview(null)
        if (!cancelled && preview && preview.groupId === session.groupId) {
          void graphRef.current.updateGroupFrame(session.groupId, preview.frame)
        }
        return
      }
      finishMove(session, cancelled)
    }

    /** 手势被外部打断（窗口失焦 / Esc / 切 tab）时统一收口，绝不把事务留在写回层。 */
    const cancelActiveSession = () => {
      setGroupDropTargets([])
      const session = sessionRef.current
      if (!session) return
      // 还没越过阈值的「按下」根本没开事务，直接丢弃，不要顺带取消组选中。
      if (session.kind === 'move' && !session.dragging) {
        sessionRef.current = null
        return
      }
      finishSession(session.pointerId, true)
    }

    const onPointerUp = (event: PointerEvent) => finishSession(event.pointerId, false)
    const onPointerCancel = (event: PointerEvent) => finishSession(event.pointerId, true)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      cancelActiveSession()
      dispatch({ kind: 'exit' })
    }

    /** 组选中后组内任意位置右键 = 组管理菜单（盖掉节点自己的右键菜单）。 */
    const onContextMenu = (event: MouseEvent) => {
      const snapshot = scopeRef.current
      if (!snapshot.selectedGroupId) return
      const selected = storeApi.getState().groups[snapshot.selectedGroupId]
      if (!selected) return
      const point = reactFlow.screenToFlowPosition({ x: event.clientX, y: event.clientY })
      if (!isPointInsideGroup(point, selected, grid)) return
      event.preventDefault()
      event.stopPropagation()
      setMenu({ groupId: snapshot.selectedGroupId, x: event.clientX, y: event.clientY })
    }

    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('pointermove', onPointerMove, true)
    window.addEventListener('pointerup', onPointerUp, true)
    window.addEventListener('pointercancel', onPointerCancel, true)
    window.addEventListener('click', onClickCapture, true)
    window.addEventListener('contextmenu', onContextMenu, true)
    // 没有 setPointerCapture：指针拖出浏览器窗口再松手时 window 收不到 pointerup，
    // blur / Esc 是唯一的收口机会，否则 temporal.pause() 会一直挂着。
    window.addEventListener('blur', cancelActiveSession)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('pointermove', onPointerMove, true)
      window.removeEventListener('pointerup', onPointerUp, true)
      window.removeEventListener('pointercancel', onPointerCancel, true)
      window.removeEventListener('click', onClickCapture, true)
      window.removeEventListener('contextmenu', onContextMenu, true)
      window.removeEventListener('blur', cancelActiveSession)
      window.removeEventListener('keydown', onKeyDown)
      suppressClickRef.current = null
      // 只摘监听器：effect 可能因 grid 变化重建，在 cleanup 里取消事务会误伤手势。
      // 卸载兜底见下面的空依赖 effect。
    }
  }, [dispatch, finishMove, grid, reactFlow, storeApi])

  /** 只在组件真正卸载时收口：切 tab / 房间时不能把 temporal.pause() 留在写回层。 */
  useEffect(() => () => {
    setGroupDropTargets([])
    const pending = sessionRef.current
    sessionRef.current = null
    resizePreviewRef.current = null
    if (pending?.kind === 'move' && pending.dragging) graphRef.current.cancelGroupMove()
  }, [])

  const startResize = useCallback((
    event: React.PointerEvent<HTMLElement>,
    groupId: string,
    corner: ResizeCorner,
    baseFrame: GroupCellRect,
  ) => {
    if (event.button !== 0) return
    // 必须在捕获阶段拦：xyflow 的 pane 监听挂在祖先节点上，等冒泡到 React 根容器时
    // 画布平移已经开始了，角手柄的拉框手势会被它抢走。
    event.stopPropagation()
    event.preventDefault()
    setMenu(null)
    // 先记会话再捕获指针：setPointerCapture 抛错时手势仍然可用，不会静默失效。
    const store = storeApi.getState()
    sessionRef.current = {
      kind: 'resize',
      groupId,
      corner,
      pointerId: event.pointerId,
      startFlow: reactFlow.screenToFlowPosition({ x: event.clientX, y: event.clientY }),
      baseFrame,
      minimumFrame: planMinimumGroupFrame(store.groups, toGroupNodes(store.nodes), grid, groupId),
    }
  }, [grid, reactFlow, storeApi])

  return { moving, menu, setMenu, resizePreview, startResize }
}
