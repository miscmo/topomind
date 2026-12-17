/**
 * 编组写回层：把 domain 纯函数的结果写回 store 并保存。
 *
 * 【模型 2026-12-11】**矩形与归属都是落盘真源、互不派生**：组矩形与 parentGroupId 在
 * 组表，节点的 groupId 在 nodes 里；组在归属语义上就是一个节点。归属只在三种显式
 * 动作下写入：编组、组内新建（见 nodeCrudOperations）、从组外完整拖入；拖出（含跨组）
 * 是对称解除。移动组、拉框扩缩、缩放、撤销等几何变化**只读不写**归属。
 *
 * 关键点：
 *  - **组表与节点归属同进一次事务**：pause 历史 → 同时写组表与节点 data → resume →
 *    提交一条历史，避免「解除 + 编入」被拆成两条撤销记录；
 *  - **拖整组是一次事务**：暂停历史 → 同时写节点位置与组矩形 → 恢复 → 手动提交一条历史，
 *    松手才落盘。逐帧只改内存，不写盘；搬运对象由显式归属递归展开，不再按矩形现算；
 *  - 节点与组矩形**同向同量**，向左 / 向上越界整条不动；
 *  - 拉框 resize 钳到「包含所有直接成员 + 直接子组」的最小框，绝不缩小到成员出框。
 */
import type { StoreApi } from 'zustand'
import {
  captureGraphHistorySnapshot,
  commitGraphHistorySnapshot,
  graphNodeIndexCache,
  type GraphState,
  type GraphStoreApi,
} from '../../stores/graphStore'
import { computeIncrementalNodes } from '../../domain/graph/incrementalNodes'
import { toGroupNodes } from '../../domain/graph/nodeGroupMembers'
import {
  canAssignGroupParent,
  clampGroupFrameToMinimum,
  clampGroupShiftDelta,
  collectGroupLineage,
  collectMoveTargets,
  DEFAULT_NODE_GROUP_NAME,
  isGroupHeaderPinned,
  NODE_GROUP_ID_PREFIX,
  normalizeNodeGroupFrameStyle,
  nodeCellRect,
  planGroupFrameFromNodeRects,
  planGroupHeaderBandRows,
  planMinimumGroupFrame,
  resolveDropTargetGroup,
  shiftGroupFrame,
  type GroupCellRect,
  type NodeGroup,
} from '../../domain/graph/nodeGroups'
import { getRoomGrid } from '../../stores/graphUiStore'
import { generateId } from './graphBuilder'
import type { KnowledgeNode } from '../../types'
import { CANVAS_OPERATIONS } from '@/shared/observability/performanceContract'
import { startCanvasSpan } from './canvasPerformanceContext'

export interface GroupOperationsDeps {
  getActiveGraphSession: () => { kbPath: string; roomPath: string; roomName: string }
  saveLater: (dirPath: string) => Promise<void>
  storeApi: StoreApi<GraphState>
}

interface GroupMoveSession {
  groupId: string
  baselineNodes: Map<string, { x: number; y: number }>
  baselineGroups: Map<string, GroupCellRect>
  /**
   * 【2026-12-16】成员节点的格矩形：位移钳制必须把节点也算进去。
   * 归属是显式真源、与矩形互不派生，「成员一定在框内」不是硬不变量
   * （AI 直接写 groupId / 老档脏数据 / 跨房间迁移的中间态都可能打破它），
   * 只钳组框的话节点会被推到负坐标 —— 而 `computeScrollContentBounds` 把负坐标按 0
   * 处理，节点会被画布左上角裁掉且永远滚不到。
   */
  baselineNodeCells: GroupCellRect[]
  historyBaseline: ReturnType<typeof captureGraphHistorySnapshot>
}

export function buildGroupOperations({
  getActiveGraphSession,
  saveLater,
  storeApi,
}: GroupOperationsDeps) {
  const resolveRoomPath = () => {
    const session = getActiveGraphSession()
    return session.roomPath || session.kbPath || ''
  }

  const graphStoreApi = storeApi as GraphStoreApi

  const operationForScope = (scope: string) => {
    if (scope === 'create') return CANVAS_OPERATIONS.groupCreate
    if (scope === 'dissolve') return CANVAS_OPERATIONS.groupDissolve
    return CANVAS_OPERATIONS.groupAssign
  }

  /**
   * 组表 + 节点归属的一次事务（编组 / 解散 / 改名 / 改矩形 / 改样式 / 拖出拖入共用）。
   * nodeOwnerPatch 的 value 为 undefined 表示解除归属。
   */
  const commitOwnership = async (
    nextGroups: Record<string, NodeGroup>,
    nodeOwnerPatch: Map<string, string | undefined>,
    scope: string,
    affected: number,
  ) => {
    const roomPath = resolveRoomPath()
    const span = startCanvasSpan(storeApi, {
      operation: operationForScope(scope),
      roomPath,
      affectedCount: affected,
    })
    const baseline = captureGraphHistorySnapshot(storeApi.getState())
    const temporalState = graphStoreApi.temporal.getState()
    temporalState.pause()
    try {
      if (nodeOwnerPatch.size) {
        const store = storeApi.getState()
        const result = computeIncrementalNodes(store.nodes, nodeOwnerPatch, (node, owner) => {
          if (node.data.groupId === owner) return { changed: false, node }
          const data = { ...node.data }
          if (owner) data.groupId = owner
          else delete data.groupId
          return { changed: true, node: { ...node, data } }
        }, graphNodeIndexCache)
        if (result) store.setNodesPreservingSelection(result.nextNodes, result.changedIds)
      }
      storeApi.getState().setGroups(nextGroups)
    } finally {
      temporalState.resume()
    }
    commitGraphHistorySnapshot(graphStoreApi, baseline)
    span.end({ scope })
    if (roomPath) await saveLater(roomPath)
  }

  /** 新建组：矩形 = 选中节点格矩形的包围盒（零留白）；这些节点显式归属到新组。 */
  const createGroup = async (nodeIds: readonly string[], name?: string): Promise<string | null> => {
    const store = storeApi.getState()
    const grid = getRoomGrid(resolveRoomPath())
    const ids = [...new Set(nodeIds)].filter((id) => store.nodesMap.has(id))
    const rects = ids
      .map((id) => store.nodesMap.get(id))
      .filter((node): node is KnowledgeNode => Boolean(node))
      .map((node) => nodeCellRect(node, grid))
    const frame = planGroupFrameFromNodeRects(rects)
    if (!frame) return null
    // 同一批节点反复编组会生成完全重合的框，看起来像「解散没生效」。
    const duplicate = Object.values(store.groups).some((group) => (
      group.frame.col === frame.col
      && group.frame.row === frame.row
      && group.frame.columns === frame.columns
      && group.frame.rows === frame.rows
    ))
    if (duplicate) return null

    const groupId = generateId(NODE_GROUP_ID_PREFIX)
    const groupName = typeof name === 'string' && name.trim() ? name.trim() : DEFAULT_NODE_GROUP_NAME
    const nextGroups = {
      ...store.groups,
      // 不写 frameStyle：新组默认**跟随全局「编组样式」模板**（缺省即跟随）。
      [groupId]: { id: groupId, name: groupName, frame },
    }
    // 显式编组动作：把这些节点直接挂到新组；原属其它组的节点在此一次改归属。
    await commitOwnership(nextGroups, new Map(ids.map((id) => [id, groupId])), 'create', ids.length)
    return groupId
  }

  /** 解散组：删组表条目，清直接成员归属，直接子组提升为顶层组；节点原地不动。 */
  const dissolveGroup = async (groupId: string): Promise<boolean> => {
    const store = storeApi.getState()
    if (!store.groups[groupId]) return false
    const nextGroups = { ...store.groups }
    delete nextGroups[groupId]
    for (const group of Object.values(nextGroups)) {
      if (group.parentGroupId !== groupId) continue
      const promoted = { ...group }
      delete promoted.parentGroupId
      nextGroups[group.id] = promoted
    }
    const patch = new Map<string, undefined>()
    for (const node of store.nodes) {
      if (node.data.groupId === groupId) patch.set(node.id, undefined)
    }
    await commitOwnership(nextGroups, patch, 'dissolve', patch.size + 1)
    return true
  }

  const renameGroup = async (groupId: string, name: string): Promise<boolean> => {
    const store = storeApi.getState()
    const group = store.groups[groupId]
    if (!group) return false
    const nextName = typeof name === 'string' && name.trim() ? name.trim() : DEFAULT_NODE_GROUP_NAME
    if (nextName === group.name) return false
    await commitOwnership({ ...store.groups, [groupId]: { ...group, name: nextName } }, new Map(), 'rename', 1)
    return true
  }

  const updateGroupFrameStyle = async (groupId: string, frameStyle: string): Promise<boolean> => {
    const store = storeApi.getState()
    const group = store.groups[groupId]
    if (!group) return false
    const nextStyle = normalizeNodeGroupFrameStyle(frameStyle)
    if (group.frameStyle === nextStyle) return false
    await commitOwnership({ ...store.groups, [groupId]: { ...group, frameStyle: nextStyle } }, new Map(), 'frame-style', 1)
    return true
  }

  /**
   * 【2026-12-17】边框样式回到「跟随全局编组样式模板」：**删掉落盘字段**，
   * 与 setGroupHeaderVisible 重新常驻同一口径（不留噪声值）。
   */
  const clearGroupFrameStyle = async (groupId: string): Promise<boolean> => {
    const store = storeApi.getState()
    const group = store.groups[groupId]
    if (!group || group.frameStyle === undefined) return false
    const next: NodeGroup = { ...group }
    delete next.frameStyle
    await commitOwnership({ ...store.groups, [groupId]: next }, new Map(), 'frame-style', 1)
    return true
  }

  /** 全部组回到「跟随模板」：一次事务清掉所有显式 frameStyle（画布设置里的入口）。 */
  const resetAllGroupFrameStyles = async (): Promise<number> => {
    const store = storeApi.getState()
    const nextGroups: Record<string, NodeGroup> = {}
    let cleared = 0
    for (const [id, group] of Object.entries(store.groups)) {
      if (group.frameStyle === undefined) {
        nextGroups[id] = group
        continue
      }
      const next: NodeGroup = { ...group }
      delete next.frameStyle
      nextGroups[id] = next
      cleared += 1
    }
    if (cleared === 0) return 0
    await commitOwnership(nextGroups, new Map(), 'frame-style', cleared)
    return cleared
  }

  /**
   * 组 header 显隐（与节点「显示 / 隐藏标题栏」同语义）：缺省 = 常驻，显式 false 才隐藏。
   * 只写组表一个字段、零归属改动；重新常驻时**删掉字段**回到缺省，不留 `showHeader: true` 噪声。
   */
  const setGroupHeaderVisible = async (groupId: string, visible: boolean): Promise<boolean> => {
    const store = storeApi.getState()
    const group = store.groups[groupId]
    if (!group) return false
    const nextPinned = visible !== false
    if (isGroupHeaderPinned(group) === nextPinned) return false
    const next: NodeGroup = { ...group }
    if (nextPinned) delete next.showHeader
    else next.showHeader = false
    await commitOwnership({ ...store.groups, [groupId]: next }, new Map(), 'header-visible', 1)
    return true
  }

  /**
   * 改组矩形（拉框 resize）：**只读不写归属**，且钳到最小框 —— 直接成员节点 +
   * 直接子组矩形的包围盒（零留白）。继续缩小只会停住，成员绝不出框。
   */
  const updateGroupFrame = async (groupId: string, frame: GroupCellRect): Promise<boolean> => {
    const store = storeApi.getState()
    const group = store.groups[groupId]
    if (!group) return false
    const grid = getRoomGrid(resolveRoomPath())
    // 上边不得越过 header 的下限（只对本来就合规的组生效，历史组不强行下推）。
    const minRow = planGroupHeaderBandRows(grid)
    const rowFloor = group.frame.row >= minRow ? minRow : 0
    const candidate: GroupCellRect = {
      col: Math.max(0, Math.round(frame.col)),
      row: Math.max(rowFloor, Math.round(frame.row)),
      columns: Math.max(1, Math.round(frame.columns)),
      rows: Math.max(1, Math.round(frame.rows)),
    }
    const minimum = planMinimumGroupFrame(
      store.groups, toGroupNodes(store.nodes), grid, groupId,
    )
    const next = clampGroupFrameToMinimum(candidate, minimum)
    const current = group.frame
    if (current.col === next.col && current.row === next.row
      && current.columns === next.columns && current.rows === next.rows) return false
    await commitOwnership({ ...store.groups, [groupId]: { ...group, frame: next } }, new Map(), 'frame', 1)
    return true
  }

  // ===== 拖整组：一次事务，逐帧只改内存 =====

  let moveSession: GroupMoveSession | null = null

  const beginGroupMove = (groupId: string): boolean => {
    const store = storeApi.getState()
    if (!store.groups[groupId] || moveSession) return false
    // 搬运对象由**显式归属**递归展开，不再按当前矩形现场算 —— 拖组扫过别的节点
    // 绝不会把它顺手编进来。
    const { nodeIds, groupIds } = collectMoveTargets(store.groups, toGroupNodes(store.nodes), groupId)
    const grid = getRoomGrid(resolveRoomPath())
    const baselineNodes = new Map<string, { x: number; y: number }>()
    const baselineNodeCells: GroupCellRect[] = []
    for (const id of nodeIds) {
      const node = store.nodesMap.get(id)
      if (!node) continue
      baselineNodes.set(id, { x: node.position.x, y: node.position.y })
      baselineNodeCells.push(nodeCellRect({
        id,
        position: node.position,
        width: node.width ?? node.measured?.width ?? node.initialWidth,
        height: node.height ?? node.measured?.height ?? node.initialHeight,
      }, grid))
    }
    const baselineGroups = new Map<string, GroupCellRect>()
    for (const id of groupIds) {
      const group = store.groups[id]
      if (group) baselineGroups.set(id, group.frame)
    }
    if (baselineGroups.size === 0) return false
    graphStoreApi.temporal.getState().pause()
    moveSession = {
      groupId,
      baselineNodes,
      baselineGroups,
      baselineNodeCells,
      historyBaseline: captureGraphHistorySnapshot(store),
    }
    return true
  }

  /**
   * 逐帧位移：节点与组矩形同向同量。
   *
   * 【2026-12-16 改】越界从「整条不动」改成**逐轴钳制**：组停在边界上，另一轴照常跟手。
   * 旧口径下往上顶到头之后连左右都拖不动，看起来像组卡死了；钳制只改位置不改尺寸，
   * 队形不会被压扁。同时把「被拖的组不得低于 header 下限」交给 clampGroupShiftDelta，
   * 保证 header 永远画得进框外上方（不会盖住本组内容第一行）。
   */
  const applyGroupMove = (dCol: number, dRow: number): boolean => {
    const session = moveSession
    if (!session) return false
    const grid = getRoomGrid(resolveRoomPath())
    const clamped = clampGroupShiftDelta(
      [...session.baselineGroups.values(), ...session.baselineNodeCells],
      dCol,
      dRow,
      planGroupHeaderBandRows(grid),
      session.baselineGroups.get(session.groupId) ?? null,
    )
    const nextFrames = new Map<string, GroupCellRect>()
    for (const [id, frame] of session.baselineGroups) {
      const shifted = shiftGroupFrame(frame, clamped.dCol, clamped.dRow)
      if (!shifted) return false
      nextFrames.set(id, shifted)
    }
    const dx = clamped.dCol * grid.width
    const dy = clamped.dRow * grid.height
    const store = storeApi.getState()
    const changesById = new Map<string, { x: number; y: number }>()
    for (const [id, position] of session.baselineNodes) {
      changesById.set(id, { x: position.x + dx, y: position.y + dy })
    }
    const result = computeIncrementalNodes(store.nodes, changesById, (node, position) => {
      if (node.position.x === position.x && node.position.y === position.y) return { changed: false, node }
      return { changed: true, node: { ...node, position } }
    }, graphNodeIndexCache)
    if (result) store.setNodesPreservingSelection(result.nextNodes, result.changedIds)

    const nextGroups = { ...storeApi.getState().groups }
    for (const [id, frame] of nextFrames) {
      const group = nextGroups[id]
      if (group) nextGroups[id] = { ...group, frame }
    }
    storeApi.getState().setGroups(nextGroups)
    return true
  }

  /**
   * 松手：**归属改写与逐帧位移同在暂停的历史事务里完成** → 恢复历史 → 只提交
   * 一条 baseline → 落盘。一次拖组永远只产生一条撤销记录；归属若单独改写而
   * 净位移为零，也靠这条 baseline 进历史（不会被 equality 判成无变化）。
   * 组在归属语义上就是一个节点：被拖的这个组自身按最终矩形做一次归属校验
   * （拖入别的组 = 编入，拖出父组 = 解除，跨组一次改写），并挡住成环。
   * **只校验被拖的组本身**，绝不扫描矩形范围内其它对象去隐式编入。
   */
  const endGroupMove = async (): Promise<boolean> => {
    const session = moveSession
    if (!session) return false
    moveSession = null
    const temporalState = graphStoreApi.temporal.getState()
    const store = storeApi.getState()
    let assignSpan: ReturnType<typeof startCanvasSpan> | null = null
    try {
      const moved = store.groups[session.groupId]
      if (moved) {
        const excluded = new Set(collectGroupLineage(store.groups, session.groupId))
        const target = resolveDropTargetGroup(moved.frame, store.groups, excluded)
        if (target !== moved.parentGroupId && canAssignGroupParent(store.groups, session.groupId, target)) {
          const updated = { ...moved }
          if (target) updated.parentGroupId = target
          else delete updated.parentGroupId
          assignSpan = startCanvasSpan(storeApi, {
            operation: CANVAS_OPERATIONS.groupAssign,
            roomPath: resolveRoomPath(),
            affectedCount: 1,
          })
          // 仍在 pause 内：不再走 commitOwnership 的 pause/resume/commit，
          // 否则同一次拖组会被拆成两条撤销记录。
          store.setGroups({ ...store.groups, [session.groupId]: updated })
        }
      }
    } finally {
      temporalState.resume()
      // 归属改写即使抛错，也必须收口历史：不能把 temporal.pause() 悬挂在写回层。
      commitGraphHistorySnapshot(graphStoreApi, session.historyBaseline)
    }
    assignSpan?.end({ scope: 'assign' })
    const roomPath = resolveRoomPath()
    if (roomPath) await saveLater(roomPath)
    return true
  }

  /**
   * 取消拖动（Esc / 指针取消 / blur / 只读闸门 / 卸载兜底）：回到拖动开始前的位置，
   * 不产生历史，不改归属。**写回期间必须保持 pause**：zundo 在每次 set 时用「set 前快照」
   * 作 pastState，若先 resume 再写回，两次写（节点 / 组表）会各压一条历史，
   * Ctrl+Z 反而把刚取消的拖动复活。
   */
  const cancelGroupMove = (): boolean => {
    const session = moveSession
    if (!session) return false
    moveSession = null
    const temporalState = graphStoreApi.temporal.getState()
    try {
      const store = storeApi.getState()
      const changesById = new Map<string, { x: number; y: number }>(session.baselineNodes)
      const result = computeIncrementalNodes(store.nodes, changesById, (node, position) => {
        if (node.position.x === position.x && node.position.y === position.y) return { changed: false, node }
        return { changed: true, node: { ...node, position } }
      }, graphNodeIndexCache)
      if (result) store.setNodesPreservingSelection(result.nextNodes, result.changedIds)
      const nextGroups = { ...storeApi.getState().groups }
      for (const [id, frame] of session.baselineGroups) {
        const group = nextGroups[id]
        if (group) nextGroups[id] = { ...group, frame }
      }
      storeApi.getState().setGroups(nextGroups)
    } finally {
      temporalState.resume()
    }
    return true
  }

  return {
    createGroup,
    dissolveGroup,
    renameGroup,
    updateGroupFrame,
    updateGroupFrameStyle,
    clearGroupFrameStyle,
    resetAllGroupFrameStyles,
    setGroupHeaderVisible,
    beginGroupMove,
    applyGroupMove,
    endGroupMove,
    cancelGroupMove,
  }
}
