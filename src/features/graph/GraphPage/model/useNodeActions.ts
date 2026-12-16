/**
 * useNodeActions — Node/edge action handlers
 *
 * Handles context-menu node/edge operations.
 *
 * NOTE: Use nodesMapRef/edgesMapRef (O(1) lookup) instead of nodesRef/edgesRef
 * arrays because refs are recreated on every context re-creation (after setState),
 * causing stale closures. The Map objects are consistently updated by rebuildMaps().
 */
import { useCallback } from 'react'
import { useConfirmStore } from '../../../../shared/ui/ConfirmModal/confirmStore'
import { logAction } from '../../../../core/log-backend'
import { recordStep } from '../../../../core/traceBuffer'
import type { KnowledgeNode } from '../../../../types'
import type { GraphContextValue } from '../../../../contexts/GraphContext'
import { useEdgeActions } from './useEdgeActions'
import { useGraphStoreApi } from '../../../../stores/graphStore'
import { useStorage } from '../../../../core/storage'
import { tabStore } from '../../../../stores/tabs/tabStore'
import { isActiveCanvasReadOnly } from '../../../../stores/canvasReadOnlyStore'
import { resolveRoomChildRef } from '../../../../domain/graph/path-utils'
import { EXCALIDRAW_CONTAINER_TYPE } from '../../../documents/ExcalidrawDocument/excalidrawDocumentTypes'
import { CARDSPEC_CONTAINER_TYPE } from '../../../documents/CardSpecDocument/cardSpecTypes'
import { SKETCH_CONTAINER_TYPE } from '../../../documents/SketchDocument/sketchDocumentTypes'
import { HTMLCARD_CONTAINER_TYPE } from '../../../documents/HtmlCardDocument/htmlCardDocumentTypes'
import {
  IMAGE_CONTAINER_TYPE,
  createEmptyImageDocumentContent,
  isImageAssetSrc,
} from '../../../documents/ImageDocument/imageDocumentTypes'
import { useActiveContainerStore } from '../../GraphCanvas/containers/activeContainerStore'
import { useActiveRoomGrid } from '../../../../hooks/useActiveRoomGrid'
import { toast } from '../../../../shared/ui/Toaster/toastStore'
import {
  DEFAULT_CONTAINER_NODE_CELLS,
  gridCellsToDimensions,
} from '../../../../domain/graph/canvasGrid'

/** 容器创建参数：新增一种容器只加一个变体，创建链路不变。 */
type ContainerVariant = 'excalidraw' | 'cardspec' | 'image' | 'sketch' | 'htmlcard'
const CONTAINER_VARIANTS: Record<ContainerVariant, { name: string; documentType: 'excalidraw' | 'cardspec' | 'image' | 'sketch' | 'htmlcard'; containerType: string }> = {
  excalidraw: { name: '流程图容器', documentType: 'excalidraw', containerType: EXCALIDRAW_CONTAINER_TYPE },
  cardspec: { name: '知识卡片容器', documentType: 'cardspec', containerType: CARDSPEC_CONTAINER_TYPE },
  image: { name: '图片容器', documentType: 'image', containerType: IMAGE_CONTAINER_TYPE },
  sketch: { name: '画板容器', documentType: 'sketch', containerType: SKETCH_CONTAINER_TYPE },
  // HTML 卡片新建出来必然是空白占位：源码只能由模型整篇写入，用户不能手改。
  // 菜单入口仍然要给 —— 否则用户只能靠 AI 建节点，而「建一个空壳再让 AI 填」
  // 正是这个载体唯一的人机协作方式（与其它容器「建了就能自己画」不同）。
  htmlcard: { name: 'HTML 卡片容器', documentType: 'htmlcard', containerType: HTMLCARD_CONTAINER_TYPE },
}

export interface UseNodeActionsOptions {
  /** Called after an action to notify parent (e.g., for focus management) */
  onAction?: () => void
  graph: GraphContextValue
}

export function useNodeActions(options: UseNodeActionsOptions) {
  const storeApi = useGraphStoreApi()
  const { onAction, graph } = options
  const confirm = useConfirmStore((s) => s.open)
  const storage = useStorage()
  const grid = useActiveRoomGrid()
  const { handleEdgeDelete, handleEdgeStyle } = useEdgeActions({ graph, onAction })

  // Use nodesMapRef/edgesMapRef (Map) for O(1) lookup instead of nodesRef/edgesRef arrays.
  // Maps are consistently updated by rebuildMaps() on every state change.
  // Arrays via refs are recreated on every context re-creation, causing stale closures.
  const findNodeById = useCallback((nodeId: string): KnowledgeNode | undefined => {
    return storeApi.getState().nodesMap.get(nodeId)
  }, [storeApi])

  const handleNewChild = useCallback(async (position?: { x: number; y: number }) => {
    logAction('node.create', 'useNodeActions', { 
      nodeName: '新节点',
      source: 'pane-context-menu',
      position 
    })
    await graph.createChildNode('新节点', undefined, position, { editTitle: true })
    onAction?.()
  }, [graph, onAction])

  /**
   * 图片容器创建后的「立即选图」：只写载荷文档，不碰 _graph.json。
   * 刻意 fire-and-forget —— 原生文件对话框可能停留很久，不能把右键菜单的关闭
   * 和后续画布交互一起挂住。取消 / 失败都保留空态，双击全屏仍可再选。
   */
  const pickImageForContainer = useCallback(async (nodePath: string, documentId: string, title: string) => {
    try {
      const result = await storage.importImageAsset(nodePath)
      if (!result) return
      if (!isImageAssetSrc(result.src)) {
        recordStep({ name: 'container.image.pick', outcome: 'invalid-src', params: { nodePath } })
        return
      }
      await storage.writeTopoDocument(nodePath, documentId, {
        ...createEmptyImageDocumentContent(title),
        src: result.src,
        alt: result.src.slice('assets/'.length),
      })
      // 节点是只读预览，必须靠 revision 信号重读磁盘，否则选完图仍停在空态。
      useActiveContainerStore.getState().bumpRevision()
    } catch (e) {
      recordStep({
        name: 'container.image.pick',
        outcome: 'failed',
        params: { nodePath, error: (e as Error)?.message || String(e) },
      })
    }
  }, [storage])

  /**
   * 创建容器节点的唯一路径：先建普通节点（乐观插入）→ 在其 _docs 下建载荷文档
   * → 只更新这一个节点的 kind/container 指针 → flush + 原地刷新。
   * 载荷创建失败时保留普通知识节点，绝不留下指向空文档的容器。
   * variant 决定载荷类型（excalidraw 白板 / cardspec 知识卡片 / image 图片）。
   */
  const createContainerChild = useCallback(async (position: { x: number; y: number } | undefined, variant: ContainerVariant) => {
    if (isActiveCanvasReadOnly()) return
    const config = CONTAINER_VARIANTS[variant]
    const tabs = tabStore.getState()
    const session = tabs.getGraphSession(tabs.activeTabId)
    const roomPath = session.roomPath || session.kbPath
    if (!roomPath) return
    const name = config.name
    logAction('container.create', 'useNodeActions', { name, roomPath, position, variant })
    const cardId = await graph.createChildNode(name, undefined, position)
    if (!cardId) return
    const nodePath = resolveRoomChildRef(roomPath, cardId)
    try {
      const doc = await storage.createTopoDocument(nodePath, {
        type: config.documentType,
        title: name,
      })
      const documentId = String(doc?.id || '')
      if (!documentId) throw new Error('载荷文档未返回 id')
      // 容器缺省尺寸按房间格子换算（12 列 × 10 行），不能写死 360×240 像素：
      // 格子尺寸是房间级可调的，写死像素会让容器落在两条格线之间。
      const containerSize = gridCellsToDimensions(DEFAULT_CONTAINER_NODE_CELLS, grid)
      storeApi.getState().updateNode(cardId, (node) => ({
        ...node,
        type: 'containerCard',
        width: containerSize.width,
        height: containerSize.height,
        data: {
          ...node.data,
          kind: 'container',
          container: { type: config.containerType, documentId },
        },
      }))
      await graph.flushCurrentRoomSave()
      await graph.refreshCurrentRoom()
      if (variant === 'image') {
        // 菜单 action 不等这个 Promise：对话框独立弹出，画布立即可继续操作。
        void pickImageForContainer(nodePath, documentId, name)
      }
    } catch (e) {
      logAction('container.create_failed', 'useNodeActions', {
        nodeId: cardId, variant, error: (e as Error)?.message || String(e),
      })
    }
    onAction?.()
  }, [graph, grid, onAction, pickImageForContainer, storage, storeApi])

  const handleNewContainerChild = useCallback(async (position?: { x: number; y: number }) => {
    await createContainerChild(position, 'excalidraw')
  }, [createContainerChild])

  const handleNewCardSpecContainerChild = useCallback(async (position?: { x: number; y: number }) => {
    await createContainerChild(position, 'cardspec')
  }, [createContainerChild])

  const handleNewImageContainerChild = useCallback(async (position?: { x: number; y: number }) => {
    await createContainerChild(position, 'image')
  }, [createContainerChild])

  const handleNewSketchContainerChild = useCallback(async (position?: { x: number; y: number }) => {
    await createContainerChild(position, 'sketch')
  }, [createContainerChild])

  const handleNewHtmlCardContainerChild = useCallback(async (position?: { x: number; y: number }) => {
    await createContainerChild(position, 'htmlcard')
  }, [createContainerChild])

  const confirmAndDeleteNode = useCallback(async (nodeId: string) => {
    const node = findNodeById(nodeId)
    if (!node) return false
    const confirmed = await confirm({ title: '删除节点', message: `将删除节点「${node.data.label}」。若该节点已有文档或子房间，其目录会移入全局回收站。` })
    if (!confirmed) return false
    // P7：右键确认只是入口，真正的事实由执行层 IO 成功后写 1 条。
    // 这里降级为内存步骤，避免同一次删除写 2 条 node.delete。
    recordStep({ name: 'node.delete.confirm', outcome: 'confirmed', params: { nodeId, source: 'context-menu' } })
    await graph.deleteChildNode(nodeId)
    return true
  }, [confirm, findNodeById, graph])

  const handleEnterNode = useCallback(async (nodeId: string) => {
    const node = findNodeById(nodeId)
    if (!node) return
    const cardRef = typeof node.data.cardRef === 'string' ? node.data.cardRef : node.id
    const absoluteChildPath = resolveRoomChildRef(typeof node.data.parent === 'string' ? node.data.parent : '', cardRef)
    logAction('node.enter', 'useNodeActions', { nodeId, label: node.data.label, source: 'context-menu' })
    await graph.navigateToChildRoom(absoluteChildPath, node.data.label)
    onAction?.()
  }, [findNodeById, graph, onAction])

  const handleDelete = useCallback(async (nodeId: string) => {
    const deleted = await confirmAndDeleteNode(nodeId)
    if (deleted) onAction?.()
  }, [confirmAndDeleteNode, onAction])

  /**
   * 多选菜单的批量删除：一次确认覆盖整批，集合来自打开菜单时冻结的选中快照。
   * 只读期直接返回，免得弹出一个必定删不掉的确认框。
   */
  const handleDeleteSelection = useCallback(async (nodeIds: readonly string[]) => {
    if (isActiveCanvasReadOnly()) return
    const { nodesMap } = storeApi.getState()
    const ids = [...new Set(nodeIds)].filter((id) => nodesMap.has(id))
    if (ids.length === 0) return
    const confirmed = await confirm({
      title: '删除选中节点',
      message: `将删除选中的 ${ids.length} 个节点。若这些节点已有文档或子房间，其目录会移入全局回收站。`,
      confirmText: `删除 ${ids.length} 个节点`,
    })
    if (!confirmed) return
    recordStep({
      name: 'node.delete.confirm', outcome: 'confirmed',
      params: { count: ids.length, source: 'context-menu-batch' },
    })
    const deleted = await graph.deleteChildNodes(ids)
    if (deleted.length === 0) {
      toast({ level: 'error', title: '删除失败', message: '节点目录未能移入回收站，画布保持原状' })
      return
    }
    if (deleted.length < ids.length) {
      toast({ level: 'warn', title: '部分删除成功',
        message: `已删除 ${deleted.length} 个节点，另有 ${ids.length - deleted.length} 个删除失败` })
    } else {
      toast({ level: 'info', title: '删除完成',
        message: `已删除 ${deleted.length} 个节点，可从回收站恢复` })
    }
    onAction?.()
  }, [confirm, graph, onAction, storeApi])

  return {
    handleNewChild,
    handleNewContainerChild,
    handleNewCardSpecContainerChild,
    handleNewImageContainerChild,
    handleNewSketchContainerChild,
    handleNewHtmlCardContainerChild,
    handleEnterNode,
    handleDelete,
    handleDeleteSelection,
    handleEdgeDelete,
    handleEdgeStyle,
  }
}
