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
  clampGroupShiftDelta,
  collectGroupLineage,
  groupFramePixels,
  isPointInsideGroup,
  nodeCellRect,
  planGroupHeaderMinRow,
  planGroupHeaderPlacement,
  planMinimumGroupFrame,
  resolveDropTargetGroup,
  shiftGroupFrame,
  type GridSizeLike,
  type GroupCellRect,
  type GroupHeaderPlacement,
  type NodeGroup,
} from '../../../../domain/graph/nodeGroups'
import { NODE_TITLE_HEADER_HEIGHT } from '../nodes/KnowledgeCard/model/cardSizeLimits'
import { toGroupNodes } from '../../../../domain/graph/nodeGroupMembers'
import { setGroupDropTargets } from '../../../../domain/graph/groupDropTargetRuntime'
import { resolveGroupPointerTarget } from './pointerTarget'
import {
  beginCanvasDragSession,
  endCanvasDragSession,
} from '../model/canvasDragSession'
import type { GroupScopeController } from './useGroupScopeKey'
import type { ResizeCorner } from './resize'

/** 按下后移动超过这么多像素才算拖动，否则算点击。 */
export const DRAG_THRESHOLD_PX = 4

/**
 * 组框 row 的下限：保证 header 永远画得进框外上方。
 * 已经低于下限的历史组（成员贴世界原点）下限回落 0 —— 不强行往下推，只是不许继续往上。
 */
function resolveGroupRowFloor(baseRow: number, grid: GridSizeLike): number {
  const minRow = planGroupHeaderMinRow(NODE_TITLE_HEADER_HEIGHT, grid)
  return baseRow >= minRow ? minRow : 0
}

/**
 * 【2026-12-16】会话开始时把 header 放置冻结下来（above / below 各算一次）。
 * 判定仍走 `planGroupHeaderPlacement` 唯一真源；这里只是**在会话期间不再重算**，
 * 让历史组被拖离顶部时 header 不会在拖拽途中从框外下方瞬移到框外上方。
 */
function freezeHeaderPlacements(
  groupIds: readonly string[],
  groups: Readonly<Record<string, NodeGroup>>,
  grid: GridSizeLike,
): Map<string, GroupHeaderPlacement> {
  const frozen = new Map<string, GroupHeaderPlacement>()
  for (const id of groupIds) {
    const frame = groups[id]?.frame
    if (!frame) continue
    frozen.set(id, planGroupHeaderPlacement(groupFramePixels(frame, grid).y, NODE_TITLE_HEADER_HEIGHT))
  }
  return frozen
}

interface MoveSession {
  kind: 'move'
  groupId: string
  pointerId: number
  startClient: { x: number; y: number }
  startFlow: { x: number; y: number }
  /** 手势开始时的组矩形：与写回层 beginGroupMove 的基线同源，用于拖入高亮推算。 */
  startGroupFrame: GroupCellRect
  /** 手势开始时本组 + 全部后代组的矩形：位移钳制要保证它们都不越界。 */
  startShiftFrames: GroupCellRect[]
  /**
   * 【2026-12-16】手势开始时本组 + 全部后代组的 header 放置（above / below）。
   * 会话期间**冻结**：历史组（header 在框外下方）被往下拖到上方有空间的位置时，
   * header 不会在拖拽途中从框外下方瞬移到框外上方（跳变 = 框高 + header 高）。
   * 松手落盘后由渲染层按最终矩形重新判定，header 这时归位到上方。
   */
  startPlacements: Map<string, GroupHeaderPlacement>
  dragging: boolean
  /** 入口来源：header 是显式入口（单击 = 选中组），point 仍走「组内单击 = 退出模态」。 */
  via: 'point' | 'header'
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
  /** 拉框同样冻结 header 放置：往上 / 往下改上边时 header 不会在途中翻转。 */
  startPlacements: Map<string, GroupHeaderPlacement>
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
  /**
   * 【2026-12-16】拖拽 / 拉框会话期间冻结的 header 放置；null = 无会话（按矩形现算）。
   * 只在会话开始 / 结束时变一次，逐帧零开销。
   */
  headerPlacements: ReadonlyMap<string, GroupHeaderPlacement> | null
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
  /**
   * 【2026-12-16 拖拽会话】组 move / resize 期间也要打开全局拖拽会话：
   * 贴边自动滚（useCanvasDragAutoPan）与「拖拽期间包围盒不缩小」都认这一份真源。
   * 用 ref 记账而不是靠 begin/end 配对：手势有太多提前 return 的分支，
   * 配对错一次就会把跟随循环永久留在画布上。
   */
  const dragSessionOpenRef = useRef(false)
  const openDragSession = useCallback(() => {
    if (dragSessionOpenRef.current) return
    dragSessionOpenRef.current = true
    beginCanvasDragSession()
  }, [])
  const closeDragSession = useCallback(() => {
    if (!dragSessionOpenRef.current) return
    dragSessionOpenRef.current = false
    endCanvasDragSession()
  }, [])
  // 「选组 / 组内按下」这同一手势的 click 必须被吞掉，否则 xyflow 会选中下面的节点。
  const suppressClickRef = useRef<{ x: number; y: number } | null>(null)
  const [moving, setMoving] = useState(false)
  const [menu, setMenu] = useState<GroupMenuState | null>(null)
  const [resizePreview, setResizePreview] = useState<ResizePreview | null>(null)
  // 只在会话开始 / 结束时变一次：拖拽逐帧不触发任何重渲染。
  const [headerPlacements, setHeaderPlacements] =
    useState<ReadonlyMap<string, GroupHeaderPlacement> | null>(null)

  const finishMove = useCallback((session: MoveSession, cancelled: boolean) => {
    const actions = graphRef.current
    if (!session.dragging) {
      // 事务根本没启动（beginGroupMove 推迟到超过阈值之后），纯点击不产生历史。
      // 仍调一次 cancel 兜底：任何别的路径若把事务打开却没收口，这里也能恢复暂停的历史。
      actions.cancelGroupMove()
      if (cancelled) {
        setMoving(false)
        return
      }
      // header 是显式入口：点它 = 选中组（幂等，已选中则保持）；
      // 组内落点仍沿用既有语义「单击 = 退出模态」（空格仍按着时不退出）。
      if (session.via === 'header') dispatch({ kind: 'select', groupId: session.groupId })
      else if (!scopeRef.current.scopeHeld) dispatch({ kind: 'exit' })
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
      /**
       * 【2026-12-16】上一次手势若因「窗口外松手」没收到 pointerup，会话可能还开着：
       * 必须**连事务一起**收口。只关镜头会话是不够的 —— 写回层的拖组事务不收口，
       * 之后每一次拖组都会被它拒绝（组再也拖不动，只能刷新页面）。
       * cancelActiveSession 在没有会话时等价于原来的 closeDragSession。
       */
      cancelActiveSession()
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
      // 组可能刚被解散（header 还挂在 DOM 上一帧）：没有组表条目就整条手势放行。
      const hitGroup = storeApi.getState().groups[hit.groupId]
      if (!hitGroup) return
      /**
       * 关键：xyflow 在 NodeWrapper.onClick 里选中节点，pointerdown 的 preventDefault
       * 按规范不抑制 click。凡是我们要拦下的这同一手势（选组 / 组内按下 / 按 header），
       * 都登记一次 click 抑制，否则节点会被顺手选中。
       */
      event.stopPropagation()
      event.preventDefault()
      suppressClickRef.current = { x: event.clientX, y: event.clientY }
      setMenu(null)
      // scoped 态按落点可以切换层级（点子组区域选子组、点父组区域选父组），
      // 且「按住空格直接拖」当场就能移动刚选中的组，不需要二次点击。
      // header 入口不立刻切层级：拖动只移动、单击才选中（由 finishMove 决定）。
      if (hit.via === 'point' && hit.groupId !== snapshot.selectedGroupId) {
        dispatch({ kind: 'select', groupId: hit.groupId })
      }
      // 事务推迟到真正开始拖动时才开：单击不该暂停撤销历史，也不该占用会话。
      // 位移钳制的参与框 = 本组 + 全部后代组的矩形 **+ 全部成员节点的格矩形**
      // （与写回层拖组事务的 baseline 完全同源，预览与落点不会分叉）。
      const startState = storeApi.getState()
      const startGroups = startState.groups
      const lineageIds = collectGroupLineage(startGroups, hit.groupId)
      const lineageSet = new Set(lineageIds)
      const startShiftFrames: GroupCellRect[] = lineageIds
        .map((id) => startGroups[id]?.frame)
        .filter((frame): frame is GroupCellRect => !!frame)
      for (const node of toGroupNodes(startState.nodes)) {
        if (node.groupId && lineageSet.has(node.groupId)) {
          startShiftFrames.push(nodeCellRect(node, grid))
        }
      }
      sessionRef.current = {
        kind: 'move',
        groupId: hit.groupId,
        pointerId: event.pointerId,
        startClient: { x: event.clientX, y: event.clientY },
        startFlow: flowPoint,
        startGroupFrame: hitGroup.frame,
        startShiftFrames,
        startPlacements: freezeHeaderPlacements(lineageIds, startGroups, grid),
        dragging: false,
        via: hit.via,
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
      /**
       * 【2026-12-16】收不到 pointerup 的兜底：真实事件但一个按键都没按 ⇒ 手势早就结束了。
       * 旧实现只让镜头会话 reset，组仍会跟着指针「幽灵移动」，事务也一直挂着
       * （temporal.pause() 冻结撤销历史 + 后续组拖拽被 beginGroupMove 拒绝）。
       * 合成事件（自动滚补发）isTrusted 为 false 且恒带 buttons:1，不会误触发。
       */
      if (event.isTrusted && event.buttons === 0) {
        cancelActiveSession()
        return
      }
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
        // 上边不得越过 header 的下限：否则 header 只能改画到框外下方，拉框途中会跳位。
        const rowFloor = resolveGroupRowFloor(base.row, grid)
        if (session.corner === 'nw' || session.corner === 'sw') col = Math.max(0, Math.min(base.col + dCol, endCol - 1))
        else nextEndCol = Math.max(base.col + 1, endCol + dCol)
        if (session.corner === 'nw' || session.corner === 'ne') row = Math.max(rowFloor, Math.min(base.row + dRow, endRow - 1))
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
        // 会话开始即冻结 header 放置：拖拽途中不再随 frame.y 重新判定。
        setHeaderPlacements(session.startPlacements)
        // 真正开始拖组了才打开全局拖拽会话（单击不该让镜头跟随循环空转）。
        openDragSession()
      }
      // 组在归属语义上就是一个节点：拖动中也给出「松手会编入哪个组」的高亮。
      // 与 endGroupMove 的落盘判定共用 resolveDropTargetGroup，口径完全一致。
      // 预览用**钳制后**的位移：与写回层 applyGroupMove 的钳制同源，高亮与落点不会不一致。
      const currentGroups = storeApi.getState().groups
      const clamped = clampGroupShiftDelta(
        session.startShiftFrames,
        dCol,
        dRow,
        planGroupHeaderMinRow(NODE_TITLE_HEADER_HEIGHT, grid),
        session.startGroupFrame,
      )
      const shifted = shiftGroupFrame(session.startGroupFrame, clamped.dCol, clamped.dRow)
      const target = shifted
        ? resolveDropTargetGroup(
          shifted, currentGroups,
          new Set(collectGroupLineage(currentGroups, session.groupId)),
        )
        : undefined
      setGroupDropTargets(target ? [target] : [])
      /**
       * 【2026-12-16 P5】写回层拒绝（脏 baseline 矩形 ⇒ shiftGroupFrame 返回 null）时
       * **整条手势作废**：旧实现忽略返回值继续拖，松手仍会 endGroupMove() 提交一条
       * 「什么都没变」的撤销记录，还白跑一次落盘。取消会回到拖动前的位置且不产生历史；
       * 继续拖一个写不动的组也没有意义。
       */
      if (!graphRef.current.applyGroupMove(dCol, dRow)) {
        cancelActiveSession()
        return
      }
    }

    const finishSession = (pointerId: number, cancelled: boolean) => {
      setGroupDropTargets([])
      setHeaderPlacements(null)
      const session = sessionRef.current
      if (!session || session.pointerId !== pointerId) return
      sessionRef.current = null
      closeDragSession()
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
      setHeaderPlacements(null)
      const session = sessionRef.current
      if (!session) {
        closeDragSession()
        return
      }
      // 还没越过阈值的「按下」根本没开事务，直接丢弃，不要顺带取消组选中。
      if (session.kind === 'move' && !session.dragging) {
        sessionRef.current = null
        closeDragSession()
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
      const target = event.target as Element | null
      // header 是显式入口：右键 header 直接开组菜单，**不需要先选中组**，
      // 也不改变当前选中态（与既有「弹菜单不改变组选中状态」契约一致）。
      const headerEl = target?.closest?.('[data-tm-group-header]')
      if (headerEl && !target?.closest?.('[data-tm-group-header-control], input, textarea')) {
        const headerGroupId = headerEl.getAttribute('data-tm-group-id')
        if (headerGroupId && storeApi.getState().groups[headerGroupId]) {
          event.preventDefault()
          event.stopPropagation()
          setMenu({ groupId: headerGroupId, x: event.clientX, y: event.clientY })
          return
        }
      }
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
  }, [dispatch, finishMove, grid, reactFlow, storeApi, openDragSession, closeDragSession])

  /** 只在组件真正卸载时收口：切 tab / 房间时不能把 temporal.pause() 留在写回层。 */
  useEffect(() => () => {
    setGroupDropTargets([])
    setHeaderPlacements(null)
    const pending = sessionRef.current
    sessionRef.current = null
    resizePreviewRef.current = null
    closeDragSession()
    if (pending?.kind === 'move' && pending.dragging) graphRef.current.cancelGroupMove()
  }, [closeDragSession])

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
    const frozen = freezeHeaderPlacements([groupId], store.groups, grid)
    sessionRef.current = {
      kind: 'resize',
      groupId,
      corner,
      pointerId: event.pointerId,
      startFlow: reactFlow.screenToFlowPosition({ x: event.clientX, y: event.clientY }),
      baseFrame,
      minimumFrame: planMinimumGroupFrame(store.groups, toGroupNodes(store.nodes), grid, groupId),
      startPlacements: frozen,
    }
    // 拉框同样冻结 header 放置：改上边时 header 不会在途中在上下之间翻转。
    setHeaderPlacements(frozen)
    // 拉框同样算「正在拖」：贴边要自动滚，拖拽期间画布也不该缩小。
    openDragSession()
  }, [grid, reactFlow, storeApi, openDragSession])

  return { moving, menu, setMenu, resizePreview, headerPlacements, startResize }
}
