import { useCallback, useRef } from 'react'
import type { Store } from '../../core/storage'
import { logger } from '../../core/logger'
import { logAction } from '../../core/log-backend'
import { recordStep } from '../../core/traceBuffer'
import { logPerformanceMetric, PERFORMANCE_METRICS } from '../../core/performance-log'
import { loadRoomGraph } from './roomLoader'
import { useGraphUiStore } from '../../stores/graphUiStore'
import type { GraphSession } from '../../stores/tabs/tabStore'
import { replaceGraphSession, type GraphState, type GraphStoreApi } from '../../stores/graphStore'
import type { StoreApi } from 'zustand'
import { applyCanvasMigrationOffset, computeCanvasMigrationOffset } from '../../domain/graph/canvasPan'
import { tightenGroupFramesToMembers } from '../../domain/graph/nodeGroups'
import { toGroupNodes } from '../../domain/graph/nodeGroupMembers'
import {
  normalizeNodeStyleTemplateLibrary,
  planLegacyAppearanceCleanup,
  planNodeStyleTemplateMigration,
} from '../../domain/style/nodeStyleTemplate'
import type { KnowledgeNodeStyle } from '../../types'
import { toast } from '../../shared/ui/Toaster/toastStore'

interface UseGraphRoomLoaderOptions {
  storage: Store
  getActiveGraphSession: () => GraphSession
  storeApi: StoreApi<GraphState>
  currentLoadedRoomPathRef: { current: string }
  /** 惰性对齐后走正规 debounced 保存链路的回调，由 useGraph 在 ops 建好后填入 */
  gridAlignedSaveRef: { current: ((dirPath: string) => void) | null }
}

/** loadRoomGraph 的结果类型：并发去重的 in-flight Map 用它避免 any。 */
type LoadedRoomGraph = Awaited<ReturnType<typeof loadRoomGraph>>

/** 同一房间并发加载的读盘 key；不同知识库即使同名房间也不共享。 */
function graphCacheKey(kbPath: string, dirPath: string): string {
  return `${kbPath}\u0000${dirPath}`
}

export function useGraphRoomLoader(options: UseGraphRoomLoaderOptions) {
  const {
    storage,
    getActiveGraphSession,
    storeApi,
    currentLoadedRoomPathRef,
    gridAlignedSaveRef,
  } = options
  const loadRequestSeqRef = useRef(0)
  const latestAppliedLoadSeqRef = useRef(0)
  /**
   * 同房间的并发加载共享一次 loadRoomGraph：旧实现让每个请求都完整读盘 +
   * O(N+E) 构建，再在完成后按 requestSeq 丢弃，白白耗费数百毫秒。
   */
  const inflightGraphRef = useRef(new Map<string, Promise<LoadedRoomGraph>>())

  const loadRoom = useCallback(
    async (dirPath: string, preserveCurrentNodeLayout = false, preserveViewport = false) => {
      const startedAt = performance.now()
      const requestSeq = ++loadRequestSeqRef.current
      const store = storeApi.getState()
      /**
       * 原地刷新（跨房间移动撤销 / 前进）必须保留当前 pan/zoom：
       * 磁盘 meta 里的视口可能是上一次手势落盘前的旧值，直接套用会让相机跳一下。
       */
      const currentViewport = preserveViewport ? { ...store.viewport } : null
      const layoutStartedAt = performance.now()
      const currentNodeLayout = preserveCurrentNodeLayout
        ? new Map(store.nodes.map((node) => [node.id, {
            position: node.position,
            width: node.width,
            height: node.height,
          }]))
        : null
      const layoutMs = Math.round(performance.now() - layoutStartedAt)
      store.setLoading(true)

      try {
        const kbPath = getActiveGraphSession().kbPath
        const readStartedAt = performance.now()
        const key = graphCacheKey(kbPath, dirPath)
        let graphPromise = inflightGraphRef.current.get(key)
        const graphShared = graphPromise !== undefined
        if (!graphPromise) {
          graphPromise = loadRoomGraph(storage, dirPath, kbPath)
          inflightGraphRef.current.set(key, graphPromise)
          const tracked = graphPromise
          // 成功 / 失败都要清理；用 then(ok, fail) 而不是 finally，避免产生未处理的 rejection。
          void tracked.then(
            () => { if (inflightGraphRef.current.get(key) === tracked) inflightGraphRef.current.delete(key) },
            () => { if (inflightGraphRef.current.get(key) === tracked) inflightGraphRef.current.delete(key) },
          )
        }
        const loaded = await graphPromise
        const readMs = Math.round(performance.now() - readStartedAt)

        // P7：读取完成只是中间步骤，唯一落盘事实在应用完成处（含节点数/耗时）。
        recordStep({ name: 'room.load.read', outcome: 'read', params: { roomPath: dirPath, requestSeq, readMs } })

        if (requestSeq < loadRequestSeqRef.current) {
          // 被更新的请求取代 ≠ 失败。旧实现把它上报成 success:false 的性能样本，
          // 让房间加载的失败率虚高到 16.5%；这里只留普通日志用于排查时序。
          logAction('room.load_discard', 'useGraph', {
            roomPath: dirPath,
            kbPath,
            requestSeq,
            supersededBy: loadRequestSeqRef.current,
            waitMs: Math.round(performance.now() - startedAt),
          })
          return
        }

        const applyStartedAt = performance.now()
        latestAppliedLoadSeqRef.current = requestSeq
        // 房间级格子尺寸：磁盘真源 → 运行时镜像。画布 Background / snapGrid /
        // NodeResizer 下限 / 新建节点尺寸全部从这里读，绝不再用全局硬编码常量。
        useGraphUiStore.getState().setRoomGrid(dirPath, loaded.grid)
        const baseNodes = currentNodeLayout
          ? loaded.nodes.map((node) => {
              const current = currentNodeLayout.get(node.id)
              if (!current) return node
              return {
                ...node,
                position: current.position,
                width: current.width ?? node.width,
                height: current.height ?? node.height,
              }
            })
          : loaded.nodes

        // 【画布原点一次性迁移 2026-12-09】世界 (0,0) 是左上硬边界，老房间可能有
        // 负坐标节点。整房间共用一个偏移把它们平移到第一象限（相对位置 / 连线不变），
        // **写盘前必须先做文件级备份**；备份失败一律中止迁移、保持只读并提示。
        // 迁移后所有坐标 ≥ 0，下次加载 offset 归零，天然幂等，不需要标记字段。
        const migrationOffset = computeCanvasMigrationOffset(baseNodes.map((node) => node.position))
        const needsOriginMigration = migrationOffset.dx !== 0 || migrationOffset.dy !== 0
        let originMigrated = false
        if (needsOriginMigration) {
          try {
            const backupPath = await storage.backupRoomGraph(dirPath)
            originMigrated = true
            logAction('room.canvas_origin_migrate', 'useGraph', {
              roomPath: dirPath,
              kbPath,
              dx: migrationOffset.dx,
              dy: migrationOffset.dy,
              nodeCount: baseNodes.length,
              backupPath,
            })
            toast({
              level: 'info',
              title: '画布坐标已归位',
              message: `检测到负坐标节点，${baseNodes.length} 个节点已整体平移到第一象限；迁移前数据已备份到 ${backupPath}`,
              duration: 8000,
            })
          } catch (error) {
            logger.catch('useGraph', 'loadRoom:backupRoomGraph', error)
            logAction('room.canvas_origin_migrate_aborted', 'useGraph', {
              roomPath: dirPath,
              kbPath,
              nodeCount: baseNodes.length,
              error: error instanceof Error ? error.message : String(error),
            })
            toast({
              level: 'error',
              title: '画布坐标归位已中止',
              message: '迁移前备份失败，节点坐标未改动。请检查工作区磁盘权限后重试。',
              duration: 0,
            })
          }
        }
        const nextNodes = originMigrated
          ? baseNodes.map((node) => ({
              ...node,
              position: applyCanvasMigrationOffset(node.position, migrationOffset),
            }))
          : baseNodes

        const loadedViewport = {
          x: loaded.meta.viewport.pan.x,
          y: loaded.meta.viewport.pan.y,
          zoom: loaded.meta.viewport.zoom,
        }
        // 屏幕 = 世界坐标 * zoom + pan：节点整体 +dx/+dy 后，pan 反向减去
        // dx*zoom / dy*zoom，用户打开房间看到的画面才不会凭空跳一段。
        const migratedViewport = originMigrated
          ? {
              x: loadedViewport.x - migrationOffset.dx * loadedViewport.zoom,
              y: loadedViewport.y - migrationOffset.dy * loadedViewport.zoom,
              zoom: loadedViewport.zoom,
            }
          : loadedViewport
        /**
         * 【节点样式模板惰性迁移 2026-12-09】老档节点上的散装 nodeStyle 按 9 项外观组合
         * 去重生成迁移模板追加到全局库，节点改写为只引用 templateId。
         * - 先写 _config.json 模板库成功、再改写节点，绝不留指向不存在模板的引用；
         * - 迁移模板 id 由外观签名确定性派生，跨房间天然共用且天然幂等；
         * - 迁移本身只写 templateId；旧 nodeStyle 里的 9 项外观快照由下方
         *   P4 惰性清理在同一次加载里剥掉（此时渲染真源已是模板，不会跳变）。
         */
        let nodesNeedSave = false
        let finalNodes = nextNodes
        try {
          const workspaceConfig = await storage.readConfig()
          const templatePlan = planNodeStyleTemplateMigration(
            normalizeNodeStyleTemplateLibrary(workspaceConfig.nodeStyleTemplates),
            nextNodes.map((node) => ({
              id: node.id,
              templateId: node.data.templateId,
              nodeStyle: node.data.nodeStyle as Record<string, unknown> | undefined,
            })),
            useGraphUiStore.getState().defaultNodeStyle,
          )
          if (templatePlan.migratedNodeCount > 0) {
            await storage.writeConfig({ nodeStyleTemplates: templatePlan.library })
            useGraphUiStore.getState().setNodeStyleTemplates(templatePlan.library)
            logAction('room.node_template_migrate', 'useGraph', {
              roomPath: dirPath,
              kbPath,
              nodeCount: templatePlan.migratedNodeCount,
              addedTemplateCount: templatePlan.addedTemplateCount,
            })
            finalNodes = nextNodes.map((node) => {
              const assignment = templatePlan.assignments[node.id]
              if (!assignment) return node
              return { ...node, data: { ...node.data, templateId: assignment.templateId } }
            })
            nodesNeedSave = true
          }
        } catch (error) {
          logger.catch('useGraph', 'loadRoom:nodeTemplateMigration', error)
          logAction('room.node_template_migrate_aborted', 'useGraph', {
            roomPath: dirPath,
            kbPath,
            nodeCount: baseNodes.length,
            error: error instanceof Error ? error.message : String(error),
          })
          toast({
            level: 'error',
            title: '节点样式模板迁移已中止',
            message: '模板库写入失败，节点样式保持原样未改动。请检查工作区磁盘权限后重试。',
            duration: 0,
          })
        }

        /**
         * 【P4 旧外观快照惰性清理】渲染真源已切到模板（P3），节点上的 9 项散装
         * 外观成了纯冗余：只删它们，保留 showNodeTitle / titleLayout 两个节点级排版。
         * - 只处理已持有 templateId 的节点：没引用的老档仍靠 legacy 规则渲染，删了会跳变；
         * - 纯内存改写 + 复用同一条 debounced saveLater，不额外触碰磁盘配置；
         * - 清理后不再含外观键 → 下次加载命中不到，天然幂等；
         * - 与迁移的 try 分开：清理失败只记日志，不会误报「模板迁移中止」。
         */
        try {
          const cleanup = planLegacyAppearanceCleanup(finalNodes.map((node) => ({
            id: node.id,
            templateId: node.data.templateId,
            nodeStyle: node.data.nodeStyle as Record<string, unknown> | undefined,
          })))
          if (cleanup.cleanedNodeCount > 0) {
            finalNodes = finalNodes.map((node) => {
              if (!Object.prototype.hasOwnProperty.call(cleanup.assignments, node.id)) return node
              const stripped = cleanup.assignments[node.id]
              const nextData = { ...node.data }
              if (stripped) nextData.nodeStyle = stripped as KnowledgeNodeStyle
              else delete nextData.nodeStyle
              return { ...node, data: nextData }
            })
            nodesNeedSave = true
            logAction('room.node_template_migrate', 'useGraph', {
              roomPath: dirPath,
              kbPath,
              phase: 'appearance_cleanup',
              nodeCount: cleanup.cleanedNodeCount,
            })
          }
        } catch (error) {
          logger.catch('useGraph', 'loadRoom:legacyAppearanceCleanup', error)
        }

        /**
         * 【老档组框收紧 2026-12-11】旧口径给成员包围盒外扩了一格留白，会把邻近节点
         * 圈进框里。加载时按「直接成员 + 直接子组框」把每个框收紧到零留白包围盒：
         * 用 finalNodes（本次真正应用的节点布局，含保留视口 / 原点迁移后的结果），
         * 与 resize 下限 planMinimumGroupFrame 同源；收紧结果进 store 后走同一条
         * debounced saveLater 落盘，下次打开命中不到，天然幂等、不做全库迁移。
         */
        const tightened = tightenGroupFramesToMembers(loaded.groups, toGroupNodes(finalNodes), loaded.grid)
        const groupsTightened = tightened.changedIds.length > 0
        replaceGraphSession(storeApi as GraphStoreApi, finalNodes, loaded.edges, currentViewport ?? migratedViewport, tightened.groups)
        currentLoadedRoomPathRef.current = dirPath
        // 旧档惰性对齐 / 画布原点迁移 / 模板引用迁移 / 旧外观快照清理 / 组框收紧：
        // 都走正规 debounced 保存链路落盘，不做全库迁移。
        if (loaded.gridAligned || originMigrated || nodesNeedSave || groupsTightened) gridAlignedSaveRef.current?.(dirPath)
        store.setLoading(false)
        const applyMs = Math.round(performance.now() - applyStartedAt)

        logAction('room.load', 'useGraph', {
          roomPath: dirPath,
          kbPath,
          nodeCount: loaded.nodes.length,
          edgeCount: loaded.edges.length,
          requestSeq,
          layoutMs,
          readMs,
          applyMs,
          preserveViewport,
          groupsTightened,
        })
        void logPerformanceMetric(PERFORMANCE_METRICS.roomLoad, performance.now() - startedAt, {
          success: true,
          roomPath: dirPath,
          kbPath,
          nodeCount: loaded.nodes.length,
          edgeCount: loaded.edges.length,
          requestSeq,
          preserveCurrentNodeLayout,
          // 分阶段耗时：后续可据此判断慢在读盘 / 构建还是状态替换，不用猜。
          layoutMs,
          readMs,
          applyMs,
          graphShared,
        }, 'useGraph')
      } catch (e) {
        logger.catch('useGraph', 'loadRoom', e)
        void logPerformanceMetric(PERFORMANCE_METRICS.roomLoad, performance.now() - startedAt, {
          success: false,
          roomPath: dirPath,
          preserveCurrentNodeLayout,
          requestSeq,
          error: e instanceof Error ? e.message : String(e),
        }, 'useGraph')
        if (requestSeq === loadRequestSeqRef.current && requestSeq >= latestAppliedLoadSeqRef.current) {
          storeApi.getState().setLoading(false)
        }
      }
    },
    [currentLoadedRoomPathRef, gridAlignedSaveRef, storage, getActiveGraphSession, storeApi]
  )

  return { loadRoom }
}
