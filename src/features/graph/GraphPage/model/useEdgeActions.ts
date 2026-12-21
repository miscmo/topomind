import { useCallback } from 'react'
import { logAction } from '../../../../core/log-backend'
import type { KnowledgeEdge } from '../../../../types'
import type { GraphContextValue } from '../../../../contexts/GraphContext'
import { useGraphStoreApi } from '../../../../stores/graphStore'
import { isActiveCanvasReadOnly } from '../../../../stores/canvasReadOnlyStore'
import { useRightPanelStore } from '@/stores/rightPanelStore'
import { useTabStore } from '@/stores/tabs/tabStore'
import { HOST_VIEW_IDS } from '@/features/layout/public'

export interface UseEdgeActionsOptions {
  onAction?: () => void
  graph: GraphContextValue
}

export function useEdgeActions(options: UseEdgeActionsOptions) {
  const storeApi = useGraphStoreApi()
  const { onAction, graph } = options

  const findEdgeById = useCallback((edgeId: string): KnowledgeEdge | undefined => {
    return storeApi.getState().edgesMap.get(edgeId)
  }, [storeApi])

  const handleEdgeDelete = useCallback(async (edgeId: string) => {
    // 连线真源在 graphStore（GraphCanvas 只把 NO_FLOW_EDGES 交给 React Flow，
    // 连线由自定义 CanvasEdgesLayer / FloatingEdge 渲染），所以 React Flow 的
    // deleteElements 在内部 edges 表里找不到这条边 —— 用它删除必然静默失效。
    // 这里必须走 graph.deleteEdge（store 过滤 + saveLater 落盘 + 撤销记录），
    // 与 FloatingEdge 的删除按钮同一条链路。写闸门已含只读判定，这里再挡一道。
    if (isActiveCanvasReadOnly()) return
    const edge = findEdgeById(edgeId)
    if (!edge) return
    logAction('edge.delete', 'useNodeActions', { edgeId, edgeSource: edge.source, edgeTarget: edge.target, trigger: 'context-menu' })
    await graph.deleteEdge(edgeId)
    onAction?.()
  }, [findEdgeById, graph, onAction])

  // 右键菜单「连线样式」：样式设置已迁入全局设置页。共用 stylePanelTab，
  // 打开设置页时自动落在「连线样式」子分区；选中该连线便于后续回画布查看。
  const handleEdgeStyle = useCallback((edgeId: string) => {
    const edge = findEdgeById(edgeId)
    if (!edge) return
    logAction('edge.update', 'useEdgeActions', { edgeId, edgeSource: edge.source, edgeTarget: edge.target, trigger: 'context-menu' })
    useRightPanelStore.getState().setStylePanelTab('edges')
    graph.selectEdge(edgeId)
    useTabStore.getState().openSecondaryViewTab({ viewId: HOST_VIEW_IDS.settings, label: '设置' })
    onAction?.()
  }, [findEdgeById, graph, onAction])

  return {
    handleEdgeDelete,
    handleEdgeStyle,
  }
}
