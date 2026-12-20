/**
 * P2：工具执行期的渲染层绑定（唯一允许碰 React / Provider / 全局 store 的地方）。
 *
 * 把既有只读能力注入 headless 的 ToolRuntime：
 *  - 图数据 → useWorkspaceApi().snapshot()（全量 store，不读 lod.visibleNodes）；
 *  - 文档 / 房间 / 双链 → useStorage() 的既有方法，不新开 IPC、不直接读盘；
 *  - 工作区上下文 → tabStore / graphStore / detailPanelStore 的 getState()。
 *
 * 工具 handler 本身不 import 本文件，保证门禁可以脱离 React 环境打包真跑。
 */

import { useMemo } from 'react'
import { useGraphStoreApi } from '@/stores/graphStore'
import { tabStore } from '@/stores/tabs/tabStore'
import { getRoomGrid } from '@/stores/graphUiStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { useDetailPanelStore } from '@/features/right-panel/model/detailPanelStore'
import { topoDocumentIdFromPath } from '@/features/documents/public'
import { useStorage, type GraphMeta } from '@/core/storage'
import { queryAiIndex } from '@/core/ai-backend'
import { buildMetaFromNodesEdges } from '@/hooks/useGraph/graphBuilder'
import type { KnowledgeEdge, KnowledgeNode } from '@/types/graph'
import { useWorkspaceApi } from '@/application/workspace/useWorkspaceApi'
import type {
  GraphEdgeLike,
  GraphNodeLike,
  WorkspaceApi,
  WorkspaceStorageLike,
} from '@/application/workspace/workspaceApi'
import type { ToolReadPort, ToolRuntime, ToolWorkspaceContext } from '../tools/toolTypes'
import { createDelegatePort } from './agentDelegation'
import { buildSelectionSnapshot } from './aiSelectionSnapshot'
import { summarizeDocument } from '../tools/summarizeDocument'

function toRecordList(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return []
  return value
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item))
    .slice(0, 100)
}

export interface AgentToolBinding {
  runtime: ToolRuntime
  /** 与 runtime.snapshot() 同源，供 commitAgentPatch 复用（digest 口径必须一致）。 */
  workspaceApi: WorkspaceApi
}

export function useAgentToolRuntime(): AgentToolBinding {
  const store = useStorage()
  const storeApi = useGraphStoreApi()
  const activeTabId = tabStore((state) => state.activeTabId)

  /**
   * P2 遗留补齐：把真实落盘依赖注入 headless WorkspaceApi。
   * 之前这里只传 tabId，api.flush() 因缺 storage / dirPath / buildMeta 直接 return，
   * 于是 edge.create / canvas.layout 提交后只改内存、_graph.json 不变（真机冒烟实测）。
   * dirPath 由 useWorkspaceApi 用当前会话 roomPath 自动补齐，房间切换会同步更新。
   */
  const saveDeps = useMemo(() => {
    const storage: WorkspaceStorageLike = {
      saveGraphDebounced: (target, build, onSaved) =>
        store.saveGraphDebounced(target, () => build() as GraphMeta, onSaved),
      flushGraphSave: (target, build, onSaved) =>
        store.flushGraphSave(target, () => build() as GraphMeta, onSaved),
    }
    const buildMeta = (nodes: GraphNodeLike[], edges: GraphEdgeLike[]) => {
      const viewport = storeApi.getState().viewport
      return buildMetaFromNodesEdges(
        nodes as unknown as KnowledgeNode[],
        edges as unknown as KnowledgeEdge[],
        { zoom: viewport?.zoom ?? 1, pan: { x: viewport?.x ?? 0, y: viewport?.y ?? 0 } },
        getRoomGrid(tabStore.getState().getGraphSession(activeTabId).roomPath),
      )
    }
    // activeTabId 参与 buildMeta 的房间格子读取：切 tab 后必须重建，否则 AI 写工具
    // 落盘时会拿旧房间的 getRoomGrid 算默认节点尺寸。
    return { storage, buildMeta }
  }, [store, storeApi, activeTabId])

  const api = useWorkspaceApi({ tabId: activeTabId, ...saveDeps })

  return useMemo(() => {
    const read: ToolReadPort = {
      searchDocuments: async (query) => toRecordList(await store.searchUnifiedDocuments(query, { limit: 60 })),
      listRooms: async () => toRecordList(await store.listRoomNodeTargets()),
      readDocument: async (docId) => {
        const resolution = await store.resolveDocumentById(docId) as unknown as Record<string, unknown>
        const cardPath = typeof resolution?.cardPath === 'string' ? String(resolution.cardPath) : ''
        if (!cardPath) return { docId, empty: true, reason: '文档未解析到所在卡片', ...summarizeDocument(null) }
        return { docId, ...summarizeDocument(await store.readTopoDocument(cardPath, docId)) }
      },
      listDocumentRelations: async (docId) => {
        const value = await store.listDocumentRelations(docId) as unknown
        return value && typeof value === 'object' && !Array.isArray(value)
          ? value as Record<string, unknown>
          : {}
      },
      listDocumentBacklinks: async (docId) => toRecordList(await store.listDocumentBacklinks(docId)),
    }

    const getContext = (): ToolWorkspaceContext => {
      const graph = storeApi.getState() as unknown as {
        selectedNodeIds?: string[]
        viewport?: { x: number; y: number; zoom: number }
      }
      const selectedNodeIds = Array.isArray(graph.selectedNodeIds) ? graph.selectedNodeIds : []
      const paths = useDetailPanelStore.getState().activeDocumentPathsByNodeId
      const firstPath = selectedNodeIds.length > 0 ? paths?.[selectedNodeIds[0]] : undefined
      const session = tabStore.getState().getGraphSession(activeTabId)
      const nodesMap = (storeApi.getState() as unknown as {
        nodesMap?: Map<string, { data?: { label?: unknown; container?: { type?: unknown; documentId?: unknown } } }>
      }).nodesMap
      const nodeLabels = selectedNodeIds.map((id) => {
        const label = nodesMap?.get(id)?.data?.label
        return typeof label === 'string' && label.trim() ? label.trim().slice(0, 60) : id
      })
      // 容器节点（HTML 卡片 / 画板 / 知识卡片）是 container-only：没有右栏文档，
      // 不把 container.documentId 一并冻结进快照，模型就只能走 create 新建。
      const containerDocs = selectedNodeIds.flatMap((id) => {
        const container = nodesMap?.get(id)?.data?.container
        const type = typeof container?.type === 'string' ? container.type : ''
        const documentId = typeof container?.documentId === 'string' ? container.documentId : ''
        return type && documentId ? [{ nodeId: id, containerType: type, documentId }] : []
      })
      // 选中快照在此冻结一次：文档 / 块 / 引用来自 aiSelectionStore，
      // 节点 id + 标题来自当前 tab 的 graphStore，AI 不用靠标题猜目标。
      const selection = buildSelectionSnapshot({ nodeIds: selectedNodeIds, nodeLabels, containerDocs })
      return {
        activeTabId,
        roomPath: session?.roomPath ?? api.snapshot().roomPath,
        workDir: useWorkspaceStore.getState().currentWorkDir ?? '',
        selectedNodeIds,
        // 优先用编辑器实际上报的当前文档；旧「按第一个选中节点推路径」只作兜底。
        activeDocumentId: selection.documentId || topoDocumentIdFromPath(firstPath ?? null) || null,
        selection,
        viewport: graph.viewport,
      }
    }

    const runtime: ToolRuntime = {
      snapshot: () => api.snapshot(),
      getContext,
      read,
      describeDocuments: (docIds) => api.describeDocuments(docIds),
      // P3：本地索引端口只走主进程 ai:index:query，不在渲染层读盘、不联网。
      index: { query: (request) => queryAiIndex(request) },
    }
    // S3：只有主会话的 runtime 注入 delegate 端口；子调用会在 agentDelegation 里
    // 复制一份去掉该端口的 runtime，递归委托没有代码路径。
    runtime.delegate = createDelegatePort(runtime)
    return { runtime, workspaceApi: api }
  }, [api, store, storeApi, activeTabId])
}
