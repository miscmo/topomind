import {
  captureGraphHistorySnapshot,
  commitGraphHistorySnapshot,
  graphNodeIndexCache,
  type GraphHistorySnapshot,
  type GraphState,
  type GraphStoreApi,
} from '../../stores/graphStore'
import type { StoreApi } from 'zustand'
import { computeIncrementalNodes } from '../../domain/graph/incrementalNodes'
import { clampCanvasOriginPosition } from '../../domain/graph/canvasPan'
import { getRoomGrid } from '../../stores/graphUiStore'
import { nodeCellRect, planNodeOwnershipAfterDrag, resolveDropTargetGroup } from '../../domain/graph/nodeGroups'
import { toGroupNodes } from '../../domain/graph/nodeGroupMembers'
import { setGroupDropTargets } from '../../domain/graph/groupDropTargetRuntime'
import { CANVAS_OPERATIONS } from '@/shared/observability/performanceContract'
import {
  PERFORMANCE_METRICS,
  newPerformanceTraceId,
  recordPerformance,
  startPerformanceSpan,
} from '../../core/performance-log'
import { readCanvasScale, startCanvasSpan } from './canvasPerformanceContext'
import {
  createGestureFrameSampler,
  resolveGestureSampleTiming,
  startGestureFrameLoop,
  type GestureFrameSampler,
} from '@/shared/observability/gestureTiming'

export interface NodeChangeOperationsDeps {
  tabId: string
  getActiveGraphSession: () => { kbPath: string; roomPath: string; roomName: string }
  saveNow: (dirPath: string) => Promise<void>
  saveLater: (dirPath: string) => Promise<void>
  storeApi: StoreApi<GraphState>
}

// 节点增量更新的唯一实现在 domain/graph/incrementalNodes.ts：只给真正变化的节点
// 换引用，其余保持原引用；id→index 索引按数组引用缓存，连续帧不再每帧重建全图
// Map。换房间 / undo 产生的外部新数组没有缓存记录，自动重建，不会静默跳过变更。

export function buildNodeChangeOperations(deps: NodeChangeOperationsDeps) {
  const {
    getActiveGraphSession,
    saveLater,
    storeApi,
  } = deps

  const graphStoreApi = storeApi as GraphStoreApi
  let dragHistoryBaseline: GraphHistorySnapshot | null = null
  let resizeHistoryBaseline: GraphHistorySnapshot | null = null
  /** 拖动手势开始时的归属快照：用于区分「从组外拖入」与「组内挪动 / 拖出解除」。 */
  let dragStartOwners: Map<string, string | undefined> | null = null

  // 手势按「一次会话」上报一条样本：逐帧只累加计数，帧内不写日志、不 await。
  // movedCount 同时区分单个移动与多选批量移动，无需拆成两个指标。
  // maxFrameMs 以 rAF 实采帧间隔为准（见 gestureTiming.ts），事件间隔只作 rAF 缺席时兜底。
  type GestureKind = 'drag' | 'resize'
  interface GestureSession {
    operation: GestureKind
    traceId: string
    roomPath: string
    startedAt: number
    lastFrameAt: number
    frameCount: number
    maxFrameMs: number
    movedCount: number
    sampler: GestureFrameSampler
    stopFrames: () => void
  }
  const gestureSessions: Partial<Record<GestureKind, GestureSession>> = {}

  const beginGesture = (kind: GestureKind, roomPath: string) => {
    if (gestureSessions[kind]) return
    const now = performance.now()
    const sampler = createGestureFrameSampler(now)
    gestureSessions[kind] = {
      operation: kind,
      traceId: newPerformanceTraceId('gesture'),
      roomPath,
      startedAt: now,
      lastFrameAt: now,
      frameCount: 0,
      maxFrameMs: 0,
      movedCount: 1,
      sampler,
      stopFrames: startGestureFrameLoop(sampler),
    }
  }

  const trackGesture = (kind: GestureKind, affectedCount: number) => {
    const session = gestureSessions[kind]
    if (!session) return
    const now = performance.now()
    session.sampler.event(now)
    session.frameCount += 1
    session.maxFrameMs = Math.max(session.maxFrameMs, now - session.lastFrameAt)
    session.lastFrameAt = now
    session.movedCount = Math.max(session.movedCount, affectedCount)
  }

  const endGesture = (kind: GestureKind) => {
    const session = gestureSessions[kind]
    if (!session) return
    delete gestureSessions[kind]
    const frameStats = session.sampler.stats()
    session.stopFrames()
    const operation = kind === 'drag' ? CANVAS_OPERATIONS.drag : CANVAS_OPERATIONS.resize
    // durationMs 只取最慢一帧；总时长（含按住不动）另存 elapsedMs，见 gestureTiming.ts。
    // rAF 样本优先（按住不动不产生慢帧）；一帧都没采到时回退事件间隔。
    const maxFrameMs = frameStats.frameCount > 0 ? frameStats.maxFrameMs : session.maxFrameMs
    const timing = resolveGestureSampleTiming({
      frameCount: session.frameCount,
      maxFrameMs,
      elapsedMs: performance.now() - session.startedAt,
      dropSingleFrame: kind === 'resize',
    })
    if (!timing) return
    recordPerformance(PERFORMANCE_METRICS.canvasGesture, timing.durationMs, {
      module: 'graphOperations',
      traceId: session.traceId,
      contextKey: session.roomPath,
      params: {
        frameCount: session.frameCount,
        maxFrameMs: timing.maxFrameMs,
        elapsedMs: timing.elapsedMs,
        rafFrames: frameStats.frameCount,
        idleGapMs: frameStats.idleGapMs,
        activeMs: frameStats.activeMs,
        ...readCanvasScale(storeApi, {
          operation,
          roomPath: session.roomPath,
          affectedCount: session.movedCount,
        }),
      },
    })
  }

  const beginInteractionHistory = (kind: 'drag' | 'resize') => {
    const baseline = kind === 'drag' ? dragHistoryBaseline : resizeHistoryBaseline
    if (baseline) return
    const nextBaseline = captureGraphHistorySnapshot(storeApi.getState())
    if (kind === 'drag') dragHistoryBaseline = nextBaseline
    else resizeHistoryBaseline = nextBaseline
    graphStoreApi.temporal.getState().pause()
  }

  const finishInteractionHistory = (kind: 'drag' | 'resize') => {
    const baseline = kind === 'drag' ? dragHistoryBaseline : resizeHistoryBaseline
    if (!baseline) return
    if (kind === 'drag') dragHistoryBaseline = null
    else resizeHistoryBaseline = null
    const otherInteractionActive = kind === 'drag' ? resizeHistoryBaseline !== null : dragHistoryBaseline !== null
    if (!otherInteractionActive) graphStoreApi.temporal.getState().resume()
    commitGraphHistorySnapshot(graphStoreApi, baseline)
  }

  const applyNodePositionChanges = async (changes: Array<{ id: string; position?: { x: number; y: number }; dragging?: boolean }>) => {
    const store = storeApi.getState()
    const graphSession = getActiveGraphSession()
    const currentRoomPath = graphSession.roomPath || graphSession.kbPath || ''
    const grid = getRoomGrid(currentRoomPath)
    const groups = store.groups
    const changedIds = changes.map((change) => change.id)
    const isDragging = changes.some((change) => change.dragging === true)
    const isDragEnd = changes.some((change) => change.dragging === false)

    // 手势起点归属只冻结一次；后续逐帧不再改，拖出 / 拖入判定才有稳定基线。
    if (isDragging && !dragStartOwners) {
      dragStartOwners = new Map(changedIds.map((id) => {
        const owner = store.nodesMap.get(id)?.data.groupId
        return [id, typeof owner === 'string' ? owner : undefined]
      }))
    }

    // 拖动中高亮：只遍历**被拖的这几个节点**（O(拖拽数)），用与落盘完全相同的
    // resolveDropTargetGroup 判定；runtime 只在目标组集合变化时通知订阅者。
    if (isDragging) {
      const targets = new Set<string>()
      for (const change of changes) {
        const node = store.nodesMap.get(change.id)
        if (!node || !change.position) continue
        const rect = nodeCellRect({
          id: change.id,
          position: change.position,
          width: node.width ?? node.initialWidth ?? node.measured?.width,
          height: node.height ?? node.initialHeight ?? node.measured?.height,
        }, grid)
        const target = resolveDropTargetGroup(rect, groups)
        if (target) targets.add(target)
      }
      setGroupDropTargets([...targets])
    }
    if (isDragEnd) setGroupDropTargets([])

    // 手势结束：按最终位置规划归属改写（拖入 / 拖出 / 跨组一次成型）。
    // 只对被拖节点判定，绝不扫描组矩形范围内的其它节点。
    let ownerPatch = new Map<string, string | undefined>()
    if (isDragEnd) {
      const finalNodes = toGroupNodes(store.nodes)
      const indexById = new Map(finalNodes.map((node, index) => [node.id, index]))
      for (const change of changes) {
        if (!change.position) continue
        const index = indexById.get(change.id)
        if (index === undefined) continue
        finalNodes[index] = { ...finalNodes[index], position: clampCanvasOriginPosition(change.position) }
      }
      ownerPatch = planNodeOwnershipAfterDrag(finalNodes, changedIds, groups, grid, dragStartOwners ?? new Map())
      dragStartOwners = null
    }

    // 位置与归属在**同一次增量更新**里写完：跨组不会被拆成两条历史。
    const changesById = new Map(changes.map((change) => [
      change.id,
      ownerPatch.has(change.id) ? { ...change, ownerGroupId: ownerPatch.get(change.id) } : change,
    ]))
    const result = computeIncrementalNodes(store.nodes, changesById, (node, change) => {
      let next = node
      const cp = (change as { position?: { x: number; y: number } }).position
      if (cp) {
        // 落盘层最后一道闸：整组钳制已在 applyCanvasGridSnap 做过，这里把
        // 任何绕过手势链路的程序化 position change 也收敛到第一象限。
        const nextPosition = clampCanvasOriginPosition(cp)
        if (node.position.x !== nextPosition.x || node.position.y !== nextPosition.y) {
          next = { ...next, position: nextPosition }
        }
      }
      if ('ownerGroupId' in change) {
        const owner = (change as { ownerGroupId?: string }).ownerGroupId
        if (node.data.groupId !== owner) {
          const data = { ...node.data }
          if (owner) data.groupId = owner
          else delete data.groupId
          next = { ...next, data }
        }
      }
      return { changed: next !== node, node: next }
    }, graphNodeIndexCache)

    // 单一真源顺序：先把位置与归属一起写回 store，再做历史收口 / 手势收口 / 落盘。
    // saveLater 在调用瞬间捕获 store 状态引用（序列化延后到写盘前），
    // 若把写回排在 await 之后，落盘的永远是上一帧（上一手势）的旧状态：
    // 表现为「拖入没落盘、下一次手势才落下上次的归属」。
    if (result) {
      store.setNodesPreservingSelection(result.nextNodes, result.changedIds)
    }

    if (isDragging || isDragEnd) {
      beginGesture('drag', currentRoomPath)
      trackGesture('drag', result?.changedIds.length ?? changes.length)
    }

    if (isDragging) beginInteractionHistory('drag')
    if (isDragEnd) {
      finishInteractionHistory('drag')
      // 在 await saveLater 之前收口：debounce 的 300ms 不属于用户手势时长。
      endGesture('drag')
    }

    const shouldSaveNow = changes.some((change) => change.dragging === false)
    if (currentRoomPath && shouldSaveNow) {
      await saveLater(currentRoomPath)
    }
  }

  const applyNodeRemoveChanges = async (changeIds: string[]) => {
    const store = storeApi.getState()
    const graphSession = getActiveGraphSession()
    const currentRoomPath = graphSession.roomPath || graphSession.kbPath || ''
    const span = startPerformanceSpan(PERFORMANCE_METRICS.canvasEdit, {
      module: 'graphOperations',
      traceId: newPerformanceTraceId('graph'),
      contextKey: currentRoomPath,
      params: {
        // React Flow remove change 只改内存并触发全量落盘，不进回收站；如实记录便于追溯。
        trashed: false,
        ...readCanvasScale(storeApi, {
          operation: CANVAS_OPERATIONS.deleteBatch,
          roomPath: currentRoomPath,
          affectedCount: changeIds.length,
        }),
      },
    })
    try {
      store.removeNodes(changeIds)
      store.removeEdgesByNodeIds(changeIds)
      if (currentRoomPath) await saveLater(currentRoomPath)
      span.end()
    } catch (error) {
      span.fail(error)
      throw error
    }
  }

  const applyNodeDimensionChanges = async (changes: Array<{ id: string; dimensions: { width: number; height: number } | null | undefined; resizing?: boolean; origin?: 'auto-size' | 'manual' }>) => {
    let shouldSave = false
    const store = storeApi.getState()
    const resizeRoomPath = (() => {
      const session = getActiveGraphSession()
      return session.roomPath || session.kbPath || ''
    })()
    const changesById = new Map(changes.map((change) => [change.id, change]))
    const result = computeIncrementalNodes(store.nodes, changesById, (node, change) => {
      const dims = change.dimensions
      const nextWidth = dims?.width ?? node.width ?? node.initialWidth ?? node.measured?.width ?? 120
      const nextHeight = dims?.height ?? node.height ?? node.initialHeight ?? node.measured?.height ?? 52
      const nextMeasured = dims === undefined ? node.measured : (dims || undefined)
      if (node.width === nextWidth && node.height === nextHeight && node.measured === nextMeasured) {
        return { changed: false, node }
      }
      if (dims && !change.resizing) {
        shouldSave = true
      }

      // 尺寸只有一份：节点没有展开 / 折叠两套状态，resize 写的就是唯一尺寸。
      const isAutoSizeChange = change.origin === 'auto-size'
      const prevWidth = node.width ?? node.initialWidth ?? node.measured?.width ?? 120
      const prevHeight = node.height ?? node.initialHeight ?? node.measured?.height ?? 52
      const widthChanged = Math.abs(prevWidth - nextWidth) > 0.5
      const heightChanged = Math.abs(prevHeight - nextHeight) > 0.5
      const shouldSwitchToManual = !isAutoSizeChange && (widthChanged || heightChanged)
      return {
        changed: true,
        node: {
          ...node,
          width: nextWidth,
          height: nextHeight,
          measured: nextMeasured,
          data: {
            ...node.data,
            ...(shouldSwitchToManual ? { widthMode: 'manual' as const, heightMode: 'manual' as const } : {}),
          },
        },
      }
    }, graphNodeIndexCache)

    const isResizing = changes.some((change) => change.resizing === true)
    const isResizeEnd = changes.some((change) => change.resizing === false)
    if (isResizing || isResizeEnd) {
      beginGesture('resize', resizeRoomPath)
      trackGesture('resize', result?.changedIds.length ?? changes.length)
    }
    if (isResizing) beginInteractionHistory('resize')

    if (result) store.setNodesPreservingSelection(result.nextNodes, result.changedIds)
    if (isResizeEnd) {
      finishInteractionHistory('resize')
      endGesture('resize')
    }

    if (shouldSave && resizeRoomPath) await saveLater(resizeRoomPath)
  }

  const applyNodeSelectionChanges = (changes: Array<{ id: string; selected: boolean }>) => {
    const store = storeApi.getState()
    const graphSession = getActiveGraphSession()
    const currentRoomPath = graphSession.roomPath || graphSession.kbPath || ''
    // React Flow 的 Shift 拖框每帧都会派发一次 select change（见 commitUserSelectionRect）。
    // 一帧一条样本，配合 operation=box_select 才能量出「多选过程中」的真实帧耗时；
    // 之前多选链路零埋点，看板上完全看不到这次卡顿。
    const operation = changes.length > 1
      ? CANVAS_OPERATIONS.boxSelect
      : CANVAS_OPERATIONS.select
    const span = startCanvasSpan(storeApi, {
      operation,
      roomPath: currentRoomPath,
      module: 'graphOperations',
      params: {
        changedCount: changes.length,
        selectedBefore: typeof store.selectedNodeCount === 'number' ? store.selectedNodeCount : 0,
        selectionMode: changes.length > 1 ? 'box' : 'single',
      },
    })
    try {
      const changesById = new Map(changes.map((change) => [change.id, change]))
      const result = computeIncrementalNodes(store.nodes, changesById, (node, change) => {
        if (node.selected === change.selected) return { changed: false, node }
        return { changed: true, node: { ...node, selected: change.selected } }
      }, graphNodeIndexCache)

      if (result) {
        // 选中态专用通道：只刷新被改的 K 个 nodesMap 条目，并跳过 zundo 的
        // O(N) 快照比较（selected 是运行时字段，本来就不该进历史）。
        store.applySelectionChanges(result.nextNodes, result.changedNodes)
      }
      span.end({
        appliedCount: result?.changedIds.length ?? 0,
        skipped: !result,
      })
    } catch (error) {
      span.fail(error)
      throw error
    }
  }

  /**
   * 卸载 / 房间切换 / 窗口失焦导致手势被中断时，必须收掉 rAF 采样循环与未完成的
   * 历史事务，否则旧 session 不释放会让后续同类手势永远被 `beginGesture` 短路。
   */
  const cancelActiveGestures = () => {
    for (const kind of ['drag', 'resize'] as const) {
      const session = gestureSessions[kind]
      if (!session) continue
      delete gestureSessions[kind]
      session.stopFrames()
    }
    dragStartOwners = null
    setGroupDropTargets([])
    if (dragHistoryBaseline !== null || resizeHistoryBaseline !== null) {
      dragHistoryBaseline = null
      resizeHistoryBaseline = null
      graphStoreApi.temporal.getState().resume()
    }
  }

  return {
    applyNodePositionChanges,
    applyNodeRemoveChanges,
    applyNodeDimensionChanges,
    applyNodeSelectionChanges,
    cancelActiveGestures,
  }
}
