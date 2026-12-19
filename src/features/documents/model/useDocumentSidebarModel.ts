import { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo } from 'react'
import type { TopoDocumentManifestItem, TopoDocumentMetaPatch, TopoDocumentType } from '../../../core/storage'
import { topoDocumentIdFromPath, topoDocumentPath, buildDocumentTree } from '../types/documentTypes'
import { isImportableDocumentType, isPanelDocumentType, TOPO_PANEL_DOCUMENT_TYPES, type TopoImportableDocumentType } from '../../../core/topoDocumentTypes'
import { MARKDOWN_SMART_IMPORT_ACTION } from '../services/documentImportRegistry'
import { useGraphStore, useGraphStoreApi } from '../../../stores/graphStore'
import { scrollChildIntoView } from '../SmartDocumentEditor/smartDocumentUtils'
import { useConfirmStore } from '../../../shared/ui/ConfirmModal/confirmStore'
import { useDismissableOverlay } from '../../../shared/ui/useDismissableOverlay'
import type { DocumentMetaPickerState } from '../components/DocumentMetaPicker'
import {
  flattenVisibleDocumentTree,
  resolveStickyDocumentAncestorIds,
  type DocumentTreeRowLayout,
} from './documentStickyAncestors'
import {
  loadDocumentSidebarScrollTop,
  loadExpandedDocumentNodeIds,
  saveDocumentSidebarScrollTop,
  saveExpandedDocumentNodeIds,
} from './documentSidebarState'

export interface DocumentContextMenuState {
  x: number
  y: number
  targetId: string | null
}

export interface DocumentInlineEditState {
  mode: 'createTopoDocument' | 'rename'
  createType?: TopoDocumentType
  targetId: string | null
  parentId: string | null
  value: string
}

export interface UseDocumentSidebarModelProps {
  nodeId?: string
  topoDocuments: TopoDocumentManifestItem[]
  isBusy?: boolean
  onSelectDocument: (documentPath: string) => void
  onCreateTopoDocument: (type: TopoDocumentType, name: string, parentId?: string | null) => void
  /** 右键「导入」子菜单：parentId 为落位父文档，null 表示根部。 */
  onImportDocuments?: (type: TopoImportableDocumentType, parentId?: string | null) => void
  /** 「Markdown 转智能文档」是独立动作：产物是 smart 文档，不走只读导入链路。 */
  onImportMarkdownDocuments?: (parentId?: string | null) => void
  onExportTopoDocument: (documentPath: string) => void
  onRenameDocument: (documentPath: string, name: string) => void
  onDeleteDocument: (documentPath: string) => void
  onMoveDocument?: (documentId: string, newParentId: string | null, newSortOrder: number) => void
  onMoveDocumentToCard?: (documentId: string) => void
  onUpdateDocumentMeta?: (documentPath: string, patch: TopoDocumentMetaPatch) => void
}

/**
 * 单个文件夹一次最多渲染的子项数。
 *
 * 背景：DocumentNode 在展开时递归 children.map 渲染全部子文档，没有上限也没有虚拟化。
 * 一个含有数千子文档的文件夹被展开，会一次性创建数千个 DOM 节点，并且 useLayoutEffect
 * 里的逐行 getBoundingClientRect 也会遍历同样多的行 —— 展开瞬间主线程被占满。
 * 这里给「已渲染子项数」设上限，超出部分用「显示剩余 N 项」按需展开。
 * 普通大小的文件夹（<= 上限）行为完全不变。
 */
const SIDEBAR_CHILD_RENDER_CAP = 200

export function useDocumentSidebarModel({
  nodeId,
  topoDocuments,
  isBusy,
  onSelectDocument,
  onCreateTopoDocument,
  onImportDocuments,
  onImportMarkdownDocuments,
  onExportTopoDocument,
  onRenameDocument,
  onDeleteDocument,
  onMoveDocument,
  onMoveDocumentToCard,
  onUpdateDocumentMeta,
}: UseDocumentSidebarModelProps) {
  const graphStoreApi = useGraphStoreApi()
  // 节点正文指针在 graphStore（per-tab）里，订阅它才能在懒创建/置顶后立刻刷新列表。
  const primaryDocumentId = useGraphStore((state) => {
    const node = nodeId ? state.nodesMap.get(nodeId) : undefined
    return typeof node?.data.primaryDocumentId === 'string' && node.data.primaryDocumentId
      ? node.data.primaryDocumentId
      : null
  })
  const { rootItems, childrenMap } = useMemo(
    () => buildDocumentTree(topoDocuments, primaryDocumentId),
    [topoDocuments, primaryDocumentId],
  )
  // 列表数据与树结构的实时镜像：让下面的 actions 不必把 topoDocuments /
  // childrenMap / rootItems 放进依赖数组。否则一次样式局部更新产生的新数组
  // 会让整条 actions 链换引用，DocumentNode 的 memo 全部失效。
  const topoDocumentsRef = useRef(topoDocuments)
  const treeRef = useRef({ rootItems, childrenMap })
  useLayoutEffect(() => {
    topoDocumentsRef.current = topoDocuments
  }, [topoDocuments])
  useLayoutEffect(() => {
    treeRef.current = { rootItems, childrenMap }
  }, [rootItems, childrenMap])
  const [contextMenu, setContextMenu] = useState<DocumentContextMenuState | null>(null)
  const [activeSubmenu, setActiveSubmenu] = useState<string | null>(null)
  const [inlineEdit, setInlineEdit] = useState<DocumentInlineEditState | null>(null)
  const [metaPicker, setMetaPicker] = useState<DocumentMetaPickerState | null>(null)
  const [expandedNodes, setExpandedNodes] = useState<Set<string>>(() => (
    loadExpandedDocumentNodeIds(localStorage, nodeId)
  ))
  // 每个文件夹「已渲染子项数」的上限；未设置的文件夹走 SIDEBAR_CHILD_RENDER_CAP，
  // 用户点「显示剩余 N 项」后该文件夹解除上限。
  const [childRenderLimits, setChildRenderLimits] = useState<Record<string, number>>({})
  const visibleTreeRows = useMemo(
    () => flattenVisibleDocumentTree(rootItems, childrenMap, expandedNodes),
    [childrenMap, expandedNodes, rootItems],
  )
  const visibleTreeRowById = useMemo(
    () => new Map(visibleTreeRows.map((row) => [row.node.id, row])),
    [visibleTreeRows],
  )
  const [stickyAncestorIds, setStickyAncestorIds] = useState<string[]>([])
  const stickyAncestorRows = useMemo(
    () => stickyAncestorIds.flatMap((id) => {
      const row = visibleTreeRowById.get(id)
      return row ? [row] : []
    }),
    [stickyAncestorIds, visibleTreeRowById],
  )
  const [draggedId, setDraggedId] = useState<string | null>(null)
  const [dragState, setDragState] = useState<{ id: string, position: 'before' | 'inside' | 'after' } | null>(null)
  const inlineInputRef = useRef<HTMLInputElement>(null)
  const cancelInlineEditOnBlurRef = useRef(false)
  const menuRef = useRef<HTMLDivElement>(null)
  // 右键菜单自己负责外部点击 / Esc 关闭；这里不再维护第二套 mousedown / touchstart 监听。
  useDismissableOverlay({
    open: contextMenu !== null,
    rootRef: menuRef,
    onDismiss: () => setContextMenu(null),
  })
  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const rowElementsRef = useRef(new Map<string, HTMLDivElement>())
  const rowLayoutsRef = useRef<DocumentTreeRowLayout[]>([])
  const rowLayoutByIdRef = useRef(new Map<string, DocumentTreeRowLayout>())
  const stickySyncFrameRef = useRef<number | null>(null)
  const scrollPersistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastScrollTopRef = useRef(loadDocumentSidebarScrollTop(localStorage, nodeId))
  // 文档列表滚动进度条（自动显隐）：度量 + 显隐状态
  const [scrollMetrics, setScrollMetrics] = useState<{ trackHeight: number; thumbHeight: number; thumbTop: number } | null>(null)
  const [scrollbarActive, setScrollbarActive] = useState(false)
  const scrollbarHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const getChildRenderLimit = useCallback(
    (id: string) => childRenderLimits[id] ?? SIDEBAR_CHILD_RENDER_CAP,
    [childRenderLimits],
  )
  const showMoreChildren = useCallback((id: string) => {
    // 用户显式要求展开剩余项：解除该文件夹的上限（一次性渲染全部）。
    setChildRenderLimits(prev => ({ ...prev, [id]: Number.MAX_SAFE_INTEGER }))
  }, [])

  const registerDocumentRow = useCallback((id: string, element: HTMLDivElement | null) => {
    if (element) rowElementsRef.current.set(id, element)
    else rowElementsRef.current.delete(id)
  }, [])

  const syncStickyAncestors = useCallback(() => {
    const container = scrollContainerRef.current
    if (!container) return
    const nextIds = resolveStickyDocumentAncestorIds(
      rowLayoutsRef.current,
      container.scrollTop,
      rowLayoutByIdRef.current,
    )
    setStickyAncestorIds((previous) => (
      previous.length === nextIds.length && previous.every((id, index) => id === nextIds[index])
        ? previous
        : nextIds
    ))
  }, [])

  const scheduleStickyAncestorSync = useCallback(() => {
    if (stickySyncFrameRef.current !== null) return
    stickySyncFrameRef.current = requestAnimationFrame(() => {
      stickySyncFrameRef.current = null
      syncStickyAncestors()
    })
  }, [syncStickyAncestors])

  // 计算文档列表滚动进度条度量（thumb 高度/位置）；无溢出则清空
  const updateScrollMetrics = useCallback(() => {
    const container = scrollContainerRef.current
    if (!container) return
    const { scrollTop, clientHeight, scrollHeight } = container
    if (scrollHeight <= clientHeight) {
      setScrollMetrics(null)
      return
    }
    const trackHeight = clientHeight
    const thumbHeight = Math.max(24, (clientHeight * clientHeight) / scrollHeight)
    const maxScroll = scrollHeight - clientHeight
    const thumbTop = maxScroll > 0
      ? (scrollTop / maxScroll) * (trackHeight - thumbHeight)
      : 0
    // 纯样式变更也会走这里；值没变就沿用旧对象，避免每次都多触发一轮整树渲染。
    setScrollMetrics((previous) => (
      previous
      && previous.trackHeight === trackHeight
      && previous.thumbHeight === thumbHeight
      && previous.thumbTop === thumbTop
        ? previous
        : { trackHeight, thumbHeight, thumbTop }
    ))
  }, [])

  useLayoutEffect(() => {
    const container = scrollContainerRef.current
    if (!container) return
    const containerRect = container.getBoundingClientRect()
    const measuredLayouts = visibleTreeRows.flatMap((row) => {
      const element = rowElementsRef.current.get(row.node.id)
      if (!element) return []
      const rect = element.getBoundingClientRect()
      const top = container.scrollTop + rect.top - containerRect.top
      return [{
        row,
        top,
        bottom: top + rect.height,
      }]
    })
    const layouts = measuredLayouts.map((layout, index) => ({
      ...layout,
      stackHeight: Math.max(
        0,
        measuredLayouts[index + 1]?.top - layout.top || layout.bottom - layout.top,
      ),
    }))
    rowLayoutsRef.current = layouts
    rowLayoutByIdRef.current = new Map(layouts.map((layout) => [layout.row.node.id, layout]))
    syncStickyAncestors()
    updateScrollMetrics()
  }, [inlineEdit, syncStickyAncestors, updateScrollMetrics, visibleTreeRows])

  useEffect(() => () => {
    if (stickySyncFrameRef.current !== null) cancelAnimationFrame(stickySyncFrameRef.current)
    if (scrollPersistTimerRef.current !== null) clearTimeout(scrollPersistTimerRef.current)
    if (scrollbarHideTimerRef.current !== null) clearTimeout(scrollbarHideTimerRef.current)
  }, [])

  const inlineEditMode = inlineEdit?.mode
  const inlineEditTargetId = inlineEdit?.targetId
  const inlineEditParentId = inlineEdit?.parentId
  const hasInlineEdit = inlineEdit !== null
  useEffect(() => {
    let focusTimer: ReturnType<typeof setTimeout> | null = null
    if (hasInlineEdit) {
      focusTimer = setTimeout(() => {
        const input = inlineInputRef.current
        if (!input) return
        // 只把输入框滚进侧栏自己的滚动区：scrollIntoView 会连带滚动祖先链上的
        // 其它容器（html/body、图谱页等），造成整页漂移。focus 同理需 preventScroll。
        const container = scrollContainerRef.current
        if (container) scrollChildIntoView(container, input)
        input.focus({ preventScroll: true })
        input.select()
      }, 0)
    }
    return () => {
      if (focusTimer) clearTimeout(focusTimer)
    }
  }, [hasInlineEdit, inlineEditMode, inlineEditTargetId, inlineEditParentId])

  // 切换节点时重建展开态与吸顶状态：按 key 在渲染期调整 state，避免 effect 内同步 setState。
  const [expandedStateNodeId, setExpandedStateNodeId] = useState(nodeId)
  if (expandedStateNodeId !== nodeId) {
    setExpandedStateNodeId(nodeId)
    setExpandedNodes(loadExpandedDocumentNodeIds(localStorage, nodeId))
    setStickyAncestorIds([])
  }
  useEffect(() => {
    rowElementsRef.current.clear()
    rowLayoutsRef.current = []
    rowLayoutByIdRef.current.clear()
  }, [nodeId])

  const updateExpandedNodes = useCallback((updater: (previous: Set<string>) => Set<string>) => {
    setExpandedNodes((previous) => {
      const next = updater(previous)
      saveExpandedDocumentNodeIds(localStorage, nodeId, next)
      return next
    })
  }, [nodeId])

  useEffect(() => {
    if (!nodeId || rootItems.length === 0) return
    const savedScrollTop = loadDocumentSidebarScrollTop(localStorage, nodeId)
    lastScrollTopRef.current = savedScrollTop
    const frame = requestAnimationFrame(() => {
      const container = scrollContainerRef.current
      if (container) {
        container.scrollTop = savedScrollTop
        syncStickyAncestors()
        updateScrollMetrics()
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [nodeId, rootItems.length, syncStickyAncestors, updateScrollMetrics])

  const handleSidebarScroll = useCallback((event: React.UIEvent<HTMLDivElement>) => {
    const scrollTop = event.currentTarget.scrollTop
    lastScrollTopRef.current = scrollTop
    scheduleStickyAncestorSync()

    if (scrollPersistTimerRef.current !== null) clearTimeout(scrollPersistTimerRef.current)
    scrollPersistTimerRef.current = setTimeout(() => {
      scrollPersistTimerRef.current = null
      saveDocumentSidebarScrollTop(localStorage, nodeId, lastScrollTopRef.current)
    }, 180)

    // 进度条：有滚动即显示，停手后逐渐隐藏
    updateScrollMetrics()
    setScrollbarActive(true)
    if (scrollbarHideTimerRef.current !== null) clearTimeout(scrollbarHideTimerRef.current)
    scrollbarHideTimerRef.current = setTimeout(() => {
      scrollbarHideTimerRef.current = null
      setScrollbarActive(false)
    }, 900)
  }, [nodeId, scheduleStickyAncestorSync, updateScrollMetrics])

  useEffect(() => {
    const onResize = () => updateScrollMetrics()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [updateScrollMetrics])

  useEffect(() => () => {
    saveDocumentSidebarScrollTop(localStorage, nodeId, lastScrollTopRef.current)
  }, [nodeId])

  const toggleExpand = useCallback((id: string) => {
    setStickyAncestorIds([])
    updateExpandedNodes(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [updateExpandedNodes])

  const selectStickyAncestor = useCallback((documentPath: string) => {
    const id = topoDocumentIdFromPath(documentPath)
    onSelectDocument(documentPath)
    if (!id) return
    const container = scrollContainerRef.current
    const element = rowElementsRef.current.get(id)
    if (!container || !element) return
    container.scrollTo({ top: Math.max(0, element.offsetTop - 8), behavior: 'smooth' })
  }, [onSelectDocument])

  const openContextMenu = useCallback((e: React.MouseEvent, targetId: string | null) => {
    e.preventDefault()
    e.stopPropagation()
    setActiveSubmenu(null)
    setContextMenu({ x: e.clientX, y: e.clientY, targetId })
  }, [])

  const startRename = useCallback((targetId: string) => {
    if (isBusy) return
    const doc = topoDocumentsRef.current.find(d => d.id === targetId)
    if (!doc) return
    setContextMenu(null)
    setMetaPicker(null)
    setInlineEdit({ mode: 'rename', targetId, parentId: doc.parentId || null, value: doc.title })
  }, [isBusy])

  const handleContextMenuAction = useCallback((action: string) => {
    if (!contextMenu) return
    const targetId = contextMenu.targetId
    setContextMenu(null)

    if (action === 'rename' && targetId) {
      startRename(targetId)
    } else if ((action === 'change-icon' || action === 'change-color') && targetId) {
      const doc = topoDocumentsRef.current.find(d => d.id === targetId)
      if (doc) {
        setMetaPicker({
          mode: action === 'change-icon' ? 'icon' : 'color',
          x: contextMenu.x,
          y: contextMenu.y,
          targetId,
          currentIcon: doc.icon,
          currentColor: doc.color,
        })
      }
    } else if (action === 'delete' && targetId) {
      onDeleteDocument(topoDocumentPath(targetId))
    } else if (action === 'export' && targetId) {
      onExportTopoDocument(topoDocumentPath(targetId))
    } else if (action === 'move-to-node' && targetId) {
      if (onMoveDocumentToCard) onMoveDocumentToCard(targetId)
    } else if (action.startsWith('import:')) {
      const importType = action.slice('import:'.length)
      // Markdown 导入不是「导入型文档类型」：它会在右栏创建 smart 文档，
      // 因此不能经过 isImportableDocumentType / importLocalDocuments 那条只读链路。
      if (importType === MARKDOWN_SMART_IMPORT_ACTION) {
        if (!onImportMarkdownDocuments) return
        if (targetId) updateExpandedNodes(prev => new Set(prev).add(targetId))
        onImportMarkdownDocuments(targetId || null)
        return
      }
      if (!isImportableDocumentType(importType) || !onImportDocuments) return
      // 导入为子文档时先把父节点展开：导入是异步的，等列表刷新后新子项才可见。
      if (targetId) updateExpandedNodes(prev => new Set(prev).add(targetId))
      onImportDocuments(importType, targetId || null)
    } else if (action.startsWith('create:')) {
      const createType = action.slice('create:'.length) as TopoDocumentType
      if (!isPanelDocumentType(createType)) return
      
      let initialValue = ''
      if (topoDocumentsRef.current.length === 0 && nodeId) {
        const node = graphStoreApi.getState().nodesMap.get(nodeId)
        if (node?.data?.label) {
          initialValue = node.data.label
        }
      }

      setInlineEdit({ mode: 'createTopoDocument', createType, targetId: null, parentId: targetId || null, value: initialValue })
      if (targetId) {
        updateExpandedNodes(prev => new Set(prev).add(targetId))
      }
    }
  }, [contextMenu, onDeleteDocument, onExportTopoDocument, onMoveDocumentToCard, onImportDocuments, onImportMarkdownDocuments, nodeId, startRename, updateExpandedNodes, graphStoreApi])

  const openIconPicker = useCallback((targetId: string, x: number, y: number) => {
    if (isBusy || !onUpdateDocumentMeta) return
    const doc = topoDocumentsRef.current.find(d => d.id === targetId)
    if (!doc) return
    setContextMenu(null)
    setMetaPicker({
      mode: 'icon',
      x,
      y,
      targetId,
      currentIcon: doc.icon,
      currentColor: doc.color,
    })
  }, [isBusy, onUpdateDocumentMeta])

  const handleApplyMeta = useCallback((mode: 'icon' | 'color', targetId: string, value: string | null) => {
    if (!onUpdateDocumentMeta) return
    setMetaPicker(null)
    const doc = topoDocumentsRef.current.find(d => d.id === targetId)
    if (!doc) return
    onUpdateDocumentMeta(topoDocumentPath(targetId), mode === 'icon'
      ? { icon: value }
      : { color: value })
  }, [onUpdateDocumentMeta])

  // ===== 列表项 hover 快捷操作 =====
  // 「添加子文档」直接复用右键新建的内联输入流程：在树下插一行输入框，回车才真正创建，
  // 不额外弹模态；默认用面板文档类型的第一项，需要别的类型仍走右键「新建文档」。
  const handleQuickCreate = useCallback((targetId: string) => {
    if (isBusy) return
    setContextMenu(null)
    setMetaPicker(null)
    setInlineEdit({
      mode: 'createTopoDocument',
      createType: TOPO_PANEL_DOCUMENT_TYPES[0],
      targetId: null,
      parentId: targetId,
      value: '',
    })
    updateExpandedNodes((prev) => new Set(prev).add(targetId))
  }, [isBusy, updateExpandedNodes])

  const openStylePanel = useCallback((targetId: string, x: number, y: number) => {
    if (isBusy || !onUpdateDocumentMeta) return
    const doc = topoDocumentsRef.current.find((d) => d.id === targetId)
    if (!doc) return
    setContextMenu(null)
    setMetaPicker({
      mode: 'style',
      x,
      y,
      targetId,
      title: doc.title,
      currentIcon: doc.icon,
      currentColor: doc.color,
      currentFontSize: doc.fontSize,
      currentFontWeight: doc.fontWeight,
      currentFontStyle: doc.fontStyle,
    })
  }, [isBusy, onUpdateDocumentMeta])

  const handleQuickDelete = useCallback((targetId: string) => {
    if (isBusy) return
    setContextMenu(null)
    setMetaPicker(null)
    // handleDeleteDocument 自带确认弹窗，这里不重复确认
    onDeleteDocument(topoDocumentPath(targetId))
  }, [isBusy, onDeleteDocument])

  const handleApplyMetaPatch = useCallback((targetId: string, patch: TopoDocumentMetaPatch) => {
    if (!onUpdateDocumentMeta) return
    onUpdateDocumentMeta(topoDocumentPath(targetId), patch)
  }, [onUpdateDocumentMeta])

  const inlineEditRef = useRef(inlineEdit)
  useLayoutEffect(() => {
    inlineEditRef.current = inlineEdit
  }, [inlineEdit])

  const commitInlineEdit = useCallback(async () => {
    const currentInlineEdit = inlineEditRef.current
    if (!currentInlineEdit || isBusy) {
      cancelInlineEditOnBlurRef.current = false
      return
    }
    const nextName = currentInlineEdit.value.trim()
    if (!nextName) {
      cancelInlineEditOnBlurRef.current = false
      setInlineEdit(null)
      return
    }

    // Check for duplicates
    const hasDuplicate = topoDocumentsRef.current.some(d => d.id !== currentInlineEdit.targetId && d.title.trim() === nextName)
    if (hasDuplicate) {
      const confirm = useConfirmStore.getState().open
      const confirmed = await confirm({
        title: '同名节点确认',
        message: `当前目录下已存在名为「${nextName}」的节点，是否继续创建/重命名为该名称？`,
        confirmText: '继续创建/重命名',
        extraButtonText: '查看已存在节点',
        onExtraAction: () => {
          const duplicateDoc = topoDocumentsRef.current.find(d => d.id !== currentInlineEdit.targetId && d.title.trim() === nextName)
          if (duplicateDoc) {
            onSelectDocument(topoDocumentPath(duplicateDoc.id))
          }
        }
      })
      if (!confirmed) {
        cancelInlineEditOnBlurRef.current = false
        setInlineEdit(null)
        return
      }
    }

    if (currentInlineEdit.mode === 'rename' && currentInlineEdit.targetId) {
      onRenameDocument(topoDocumentPath(currentInlineEdit.targetId), nextName)
    } else if (currentInlineEdit.mode === 'createTopoDocument' && currentInlineEdit.createType) {
      onCreateTopoDocument(currentInlineEdit.createType, nextName, currentInlineEdit.parentId)
    }

    cancelInlineEditOnBlurRef.current = false
    setInlineEdit(null)
  }, [isBusy, onRenameDocument, onCreateTopoDocument, onSelectDocument])

  const handleInputKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      cancelInlineEditOnBlurRef.current = true
      void commitInlineEdit()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      cancelInlineEditOnBlurRef.current = true
      setInlineEdit(null)
    }
  }, [commitInlineEdit])

  const handleInputBlur = useCallback(() => {
    if (cancelInlineEditOnBlurRef.current) {
      cancelInlineEditOnBlurRef.current = false
      return
    }
    void commitInlineEdit()
  }, [commitInlineEdit])

  const handleDragStart = useCallback((e: React.DragEvent, id: string) => {
    e.stopPropagation()
    setDraggedId(id)
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', id)
  }, [])

  const handleDragOver = useCallback((e: React.DragEvent, id: string | null) => {
    e.preventDefault()
    e.stopPropagation()
    if (!draggedId || draggedId === id) return
    
    if (!id) {
      setDragState({ id: 'root', position: 'inside' })
      return
    }

    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const y = e.clientY - rect.top
    let position: 'before' | 'inside' | 'after' = 'inside'
    
    if (y < rect.height * 0.25) position = 'before'
    else if (y > rect.height * 0.75) position = 'after'
    
    let current: string | null = id
    while (current) {
      if (current === draggedId) return
      const currentDoc = topoDocumentsRef.current.find(d => d.id === current)
      current = currentDoc ? currentDoc.parentId : null
    }

    setDragState({ id, position })
  }, [draggedId])

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setDragState(null)
  }, [])

  const handleDrop = useCallback((e: React.DragEvent, _id: string | null) => {
    e.preventDefault()
    e.stopPropagation()
    if (!draggedId || !dragState) {
      setDragState(null)
      setDraggedId(null)
      return
    }

    const targetId = dragState.id === 'root' ? null : dragState.id
    const position = dragState.position

    if (onMoveDocument) {
      if (position === 'inside') {
        const targetChildren = targetId ? (treeRef.current.childrenMap[targetId] || []) : treeRef.current.rootItems
        const newSortOrder = targetChildren.length > 0 
          ? Math.max(...targetChildren.map(c => c.sortOrder)) + 1 
          : 0
        onMoveDocument(draggedId, targetId, newSortOrder)
        if (targetId) updateExpandedNodes(prev => new Set(prev).add(targetId))
      } else {
        const targetDoc = topoDocumentsRef.current.find(d => d.id === targetId)
        if (targetDoc) {
          const siblings = (targetDoc.parentId ? treeRef.current.childrenMap[targetDoc.parentId] : treeRef.current.rootItems) || []
          const targetIndex = siblings.findIndex(s => s.id === targetId)
          let newSortOrder: number
          if (position === 'before') {
            const prev = targetIndex > 0 ? siblings[targetIndex - 1].sortOrder : targetDoc.sortOrder - 1
            newSortOrder = (prev + targetDoc.sortOrder) / 2
          } else {
            const next = targetIndex < siblings.length - 1 ? siblings[targetIndex + 1].sortOrder : targetDoc.sortOrder + 1
            newSortOrder = (targetDoc.sortOrder + next) / 2
          }
          onMoveDocument(draggedId, targetDoc.parentId, newSortOrder)
        }
      }
    }
    
    setDragState(null)
    setDraggedId(null)
  }, [draggedId, dragState, onMoveDocument, updateExpandedNodes])

  return {
    state: {
      rootItems,
      childrenMap,
      primaryDocumentId,
      contextMenu,
      activeSubmenu,
      inlineEdit,
      metaPicker,
      expandedNodes,
      stickyAncestorRows,
      draggedId,
      dragState,
      scrollMetrics,
      scrollbarActive,
    },
    refs: {
      inlineInputRef,
      menuRef,
      scrollContainerRef,
    },
    actions: {
      setInlineEdit,
      setActiveSubmenu,
      setMetaPicker,
      toggleExpand,
      selectStickyAncestor,
      registerDocumentRow,
      getChildRenderLimit,
      showMoreChildren,
      startRename,
      openContextMenu,
      openIconPicker,
      handleContextMenuAction,
      handleApplyMeta,
      handleQuickCreate,
      openStylePanel,
      handleQuickDelete,
      handleApplyMetaPatch,
      handleInputKeyDown,
      handleInputBlur,
      handleDragStart,
      handleDragOver,
      handleDragLeave,
      handleDrop,
      handleSidebarScroll,
    }
  }
}
