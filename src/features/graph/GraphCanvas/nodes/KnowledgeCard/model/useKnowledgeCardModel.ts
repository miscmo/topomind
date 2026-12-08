import { useState, useCallback, useEffect, useRef, useMemo } from 'react'
import { useReactFlow } from '@xyflow/react'
import type { KnowledgeNode, KnowledgeNodeStyle } from '../../../../../../types'
import { resolveRoomChildRef } from '../../../../../../domain/graph/path-utils'
import { useGraphUiStore } from '../../../../../../stores/graphUiStore'
import { useActiveCanvasReadOnly } from '../../../../../../stores/canvasReadOnlyStore'
import { useGraphStore, useGraphStoreApi } from '../../../../../../stores/graphStore'
import { useGraphContext } from '../../../../../../contexts/GraphContext'
import { describeKnowledgeCardTitle } from './titleDecorations'
import { useActiveRoomGrid } from '../../../../../../hooks/useActiveRoomGrid'
import { gridCellsToDimensions } from '../../../../../../domain/graph/canvasGrid'
import { useConfirmStore } from '../../../../../../shared/ui/ConfirmModal/confirmStore'
import { rememberViewportJump } from '../../../model/viewportReturnStore'

const activeResizePointerListeners = new Set<() => void>()
let resizePointerEventsAttached = false

function dispatchResizePointerRelease() {
  for (const listener of activeResizePointerListeners) {
    listener()
  }
}

function subscribeToResizePointerRelease(listener: () => void) {
  activeResizePointerListeners.add(listener)
  if (!resizePointerEventsAttached && typeof window !== 'undefined') {
    window.addEventListener('pointerup', dispatchResizePointerRelease)
    window.addEventListener('pointercancel', dispatchResizePointerRelease)
    resizePointerEventsAttached = true
  }

  return () => {
    activeResizePointerListeners.delete(listener)
    if (activeResizePointerListeners.size === 0 && resizePointerEventsAttached && typeof window !== 'undefined') {
      window.removeEventListener('pointerup', dispatchResizePointerRelease)
      window.removeEventListener('pointercancel', dispatchResizePointerRelease)
      resizePointerEventsAttached = false
    }
  }
}

export function useKnowledgeCardModel(id: string, data: KnowledgeNode['data'], selected: boolean, width?: number, height?: number) {
  const storeApi = useGraphStoreApi()
  const graph = useGraphContext()
  const reactFlow = useReactFlow()
  // 【画布只读】远景下所有节点内编辑入口（标题 / 格式刷 / 快捷工具栏 / emoji）统一关掉；
  // 只订阅布尔，缩放过程中 hiddenNodeCount 变化不会让所有卡片重渲染。
  const canvasReadOnly = useActiveCanvasReadOnly()
  const showQuickToolbarForNode = useGraphStore((state) => (
    state.selectedNodeCount === 1 && state.selectedNodeId === id
  ))
  // 是否处于多选。只订阅布尔而不是 selectedNodeCount 数值本身：
  // 框选时 count 每帧都在变，订阅数值会让**所有**节点跟着重渲染；
  // 布尔只在跨过阈值（>1）时翻转一次，代价恒定。
  const isMultiSelected = useGraphStore((state) => state.selectedNodeCount > 1)
  // 缩放期间降级的开关（详见 KnowledgeCard 的 detailLevel）。
  // 两个订阅都是布尔：isViewportZooming 只在"开始/结束缩放"翻转，
  // isLargeRoom 只在节点增删时翻转，都不会每帧变化。
  const isViewportZooming = useGraphUiStore((s) => s.isViewportZooming)
  // 门槛刻意压得比较低：实测「视口里 280 个节点」就已经明显掉帧，而很多中等房间的
  // 节点总数恰好在 300 以下（此时整张图基本全在视口内），门槛设 300 会让它们完全
  // 享受不到降级。缩放是瞬态（松手即恢复），120 个节点以上开始降级是划算的取舍。
  const isLargeRoom = useGraphStore((state) => state.nodes.length > 120)
  const zoomDegradedDuringZoom = isViewportZooming && isLargeRoom
  
  const [titleEditing, setTitleEditing] = useState(false)
  const [resizePreviewSize, setResizePreviewSize] = useState<{ width: number; height: number } | null>(null)
  const titleInputRef = useRef<HTMLInputElement>(null)
  const titleDraftRef = useRef(data.label)
  const titleSavingRef = useRef(false)
  const resizeHideTimerRef = useRef<number | null>(null)
  // 松手后到隐藏之间的闸门：挡住迟到的 onResize 把 tooltip 又「复活」。
  const resizeEndedRef = useRef(false)
  
  const defaultNodeStyle = useGraphUiStore((state) => state.defaultNodeStyle)
  const defaultNodeSize = useGraphUiStore((state) => state.defaultNodeSize)
  const nodeBadgeSize = useGraphUiStore((state) => state.nodeBadgeSize)
  const grid = useActiveRoomGrid()
  const isConnecting = useGraphUiStore((state) => state.connectingSourceId !== null)
  
  const isConnectTarget = useGraphUiStore((state) => !!state.connectingSourceId && state.connectingTargetId === id)
  const isConnectSource = useGraphUiStore((state) => state.connectingSourceId === id)
  
  // 尺寸真源是节点自己的 width/height（像素，落盘值）。只有节点尚未被 xyflow 测量
  // 时才回落到「默认列数/行数 × 当前房间格子尺寸」，绝不按标题文字重新计算。
  const fallbackSize = useMemo(
    () => gridCellsToDimensions(defaultNodeSize, grid),
    [defaultNodeSize, grid],
  )
  const nodeWidth = width ?? fallbackSize.width
  const nodeHeight = height ?? fallbackSize.height
  const resizeDisplaySize = resizePreviewSize ?? { width: nodeWidth, height: nodeHeight }
  // tooltip 按「占几列 × 几行」显示，与样式面板 / 格子坐标尺同一套单位；
  // 拖动中还没吸附到整格，用四舍五入给出松手后的落点格数。
  const resizeCells = {
    columns: Math.max(1, Math.round(resizeDisplaySize.width / grid.width)),
    rows: Math.max(1, Math.round(resizeDisplaySize.height / grid.height)),
  }
  // 显示只认本地预览状态：NodeProps 的 resizing 未必可靠（松手后可能卡在 true），
  // 把它并进显示条件正是「调完 tooltip 不消失」的老根因。
  const showResizeLabel = resizePreviewSize !== null
  const resizeLabel = `${resizeCells.columns} × ${resizeCells.rows} 格`
  
  const visuallySelected = selected
  // 【交互契约】hover 完全不参与节点外观：鼠标悬停时描边、控件、层级一律不变，
  // 只有点击选中（selected）/ 连线态才显示高亮框 + 快捷工具条 + 四角 resize。
  // 旧版 hover 一瞬间的抬层 / 换色 / 控件挂载会让卡片看起来「动一下」，已整体下线。
  // data.hovered 历史上预留给「外部高亮」，全代码库无写入者，已移除。
  const showSelectionControls = !isConnecting && (visuallySelected || isConnectTarget || isConnectSource)
  // 双击标题的入口：只读时置 false，已打开的 input 也会被下方 effect 立刻收起。
  const contentInteractionsEnabled = selected && !canvasReadOnly
  const nodeStyle = useMemo(
    () => ({ ...defaultNodeStyle, ...(data.nodeStyle ?? {}) }),
    [data.nodeStyle, defaultNodeStyle],
  )
  // 标题栏装饰的唯一事实来源：这一步很廉价（只读几个字段 + 拼字符串），所以放心
  // 依赖整个 data；任何装饰写入（含 linkedDocuments）都会重建描述，不会像旧实现
  // 那样因为「漏列依赖」而命中旧缓存。
  const decorations = useMemo(
    () => describeKnowledgeCardTitle(data, nodeStyle, nodeBadgeSize),
    [data, nodeStyle, nodeBadgeSize],
  )
  const hasNodeBody = typeof data.primaryDocumentId === 'string' && data.primaryDocumentId.length > 0
  // 普通节点常驻标题；带节点正文的文档节点默认只展示文档内容（像流程图一样），
  // 标题由选中后的浮动工具条按节点显式开启，配置随 nodeStyle 一起落盘。
  const showNodeTitle = !hasNodeBody || data.nodeStyle?.showNodeTitle === true
  // 标题栏三段的主轴：历史数据无此字段，一律按横版渲染（外观逐像素不变）。
  // 不做任何按宽高比 / 可用宽度的自动判定，方向只由用户在浮动工具条显式指定。
  const titleLayout: 'horizontal' | 'vertical' = data.nodeStyle?.titleLayout === 'vertical' ? 'vertical' : 'horizontal'
  
  const cardPath = useMemo(() => {
    const parent = typeof data.parent === 'string' ? data.parent : ''
    const cardRef = typeof data.cardRef === 'string' ? data.cardRef : id
    return resolveRoomChildRef(parent, cardRef)
  }, [data.parent, data.cardRef, id])

  useEffect(() => {
    if (!titleEditing) titleDraftRef.current = data.label
  }, [data.label, titleEditing])

  useEffect(() => {
    if (!data.titleEditRequested) return
    titleDraftRef.current = data.label
    setTitleEditing(true)
    storeApi.getState().updateNode(id, (node) => ({
      ...node,
      data: {
        ...node.data,
        titleEditRequested: false,
      },
    }))
  }, [data.label, data.titleEditRequested, id, storeApi])

  useEffect(() => {
    if (!titleEditing) return
    titleInputRef.current?.focus()
    titleInputRef.current?.select()
  }, [titleEditing])

  useEffect(() => {
    return () => {
      if (resizeHideTimerRef.current !== null) {
        window.clearTimeout(resizeHideTimerRef.current)
      }
    }
  }, [])

  const clearResizeHideTimer = useCallback(() => {
    if (resizeHideTimerRef.current === null) return
    window.clearTimeout(resizeHideTimerRef.current)
    resizeHideTimerRef.current = null
  }, [])

  const scheduleHideResizePreview = useCallback(() => {
    clearResizeHideTimer()
    resizeHideTimerRef.current = window.setTimeout(() => {
      resizeHideTimerRef.current = null
      setResizePreviewSize(null)
    }, 500)
  }, [clearResizeHideTimer])

  const updateResizePreview = useCallback((params: { width: number; height: number }) => {
    if (resizeEndedRef.current) return
    clearResizeHideTimer()
    setResizePreviewSize({ width: params.width, height: params.height })
  }, [clearResizeHideTimer])

  const startResizePreview = useCallback((params: { width: number; height: number }) => {
    resizeEndedRef.current = false
    updateResizePreview(params)
  }, [updateResizePreview])

  const hideResizePreviewSoon = useCallback((params: { width: number; height: number }) => {
    // onResizeEnd 一定写最终尺寸；即使 pointerup 先到也照写并重新计时。
    // 迟到的 onResize 被 resizeEndedRef 挡住，不会让 tooltip 复活。
    resizeEndedRef.current = true
    clearResizeHideTimer()
    setResizePreviewSize({ width: params.width, height: params.height })
    scheduleHideResizePreview()
  }, [clearResizeHideTimer, scheduleHideResizePreview])

  // 松手兜底：指针在画布外释放 / 手柄被卸载时 onResizeEnd 可能不触发。
  // 旧实现只在 resizing === true 时订阅，而该 prop 未必由 NodeProps 可靠传入，
  // 于是 tooltip 会永久停在最后一次 onResize 的尺寸。改为「预览在显示就订阅」。
  const hasResizePreview = resizePreviewSize !== null
  useEffect(() => {
    if (!hasResizePreview) return
    return subscribeToResizePointerRelease(() => {
      resizeEndedRef.current = true
      scheduleHideResizePreview()
    })
  }, [hasResizePreview, scheduleHideResizePreview])

  const handleDrillDown = useCallback((e: React.MouseEvent | React.PointerEvent) => {
    e.preventDefault()
    e.stopPropagation()
    graph.navigateToChildRoom?.(cardPath, data.label)
  }, [cardPath, data.label, data.parent, data.cardRef, id, graph])

  const confirmTitleEdit = useCallback(async (options?: { restoreFocus?: boolean }) => {
    // 用户可能先双击进入编辑、再缩小镜头；input 的 onBlur / Enter 仍会走到这里，
    // 必须在写库前丢弃草稿（底层 renameNode 闸门也会拦，但要先把界面收回非编辑态）。
    if (canvasReadOnly) {
      titleDraftRef.current = data.label
      setTitleEditing(false)
      return
    }
    if (titleSavingRef.current) return
    titleSavingRef.current = true
    const nextTitle = (titleInputRef.current?.value ?? titleDraftRef.current).trim()
    
    const canvas = titleInputRef.current?.closest('[data-shortcut-scope="canvas"]') as HTMLElement | null

    setTitleEditing(false)

    if (!nextTitle || nextTitle === data.label) {
      titleDraftRef.current = data.label
      titleSavingRef.current = false
      if (canvas && options?.restoreFocus !== false) {
        requestAnimationFrame(() => canvas.focus())
      }
      return
    }

    const nodes = storeApi.getState().nodes
    const hasDuplicate = nodes.some(n => n.id !== id && n.data?.label?.trim() === nextTitle)

    if (hasDuplicate) {
      const confirm = useConfirmStore.getState().open
      
      try {
        const confirmed = await confirm({
          title: '同名节点确认',
          message: `当前画布中已存在名为「${nextTitle}」的节点，是否继续创建/重命名为该名称？`,
          confirmText: '继续创建/重命名',
          extraButtonText: '查看已存在节点',
          onExtraAction: () => {
            const duplicateNode = nodes.find(n => n.id !== id && n.data?.label?.trim() === nextTitle)
            if (duplicateNode) {
              graph.selectNode(duplicateNode.id)
              setTimeout(() => {
                const nodeRect = {
                  x: duplicateNode.position.x,
                  y: duplicateNode.position.y,
                  width: duplicateNode.width ?? 120,
                  height: duplicateNode.height ?? 52
                }
                const zoom = reactFlow.getZoom()
                // 「查看已存在节点」会把镜头跳到同名节点，先记下当前视野好一键返回。
                rememberViewportJump(reactFlow, nextTitle)
                reactFlow.setCenter(nodeRect.x + nodeRect.width / 2, nodeRect.y + nodeRect.height / 2, { zoom, duration: 300 })
              }, 50)
            }
          }
        })
        if (!confirmed) {
          titleDraftRef.current = data.label
          titleSavingRef.current = false
          if (canvas && options?.restoreFocus !== false) {
            requestAnimationFrame(() => canvas.focus())
          }
          return
        }
      } catch (err) {
        console.error('Confirm error:', err)
        titleDraftRef.current = data.label
        titleSavingRef.current = false
        if (canvas && options?.restoreFocus !== false) {
          requestAnimationFrame(() => canvas.focus())
        }
        return
      }
    }

    const renamed = await graph.renameNode(id, nextTitle)
    if (!renamed) titleDraftRef.current = data.label
    titleSavingRef.current = false
    
    if (canvas && options?.restoreFocus !== false) {
      requestAnimationFrame(() => canvas.focus())
    }
  }, [data.label, graph, id, storeApi, canvasReadOnly])

  const cancelTitleEdit = useCallback((options?: { restoreFocus?: boolean }) => {
    const canvas = titleInputRef.current?.closest('[data-shortcut-scope="canvas"]') as HTMLElement | null

    titleDraftRef.current = data.label
    setTitleEditing(false)

    if (canvas && options?.restoreFocus !== false) {
      requestAnimationFrame(() => canvas.focus())
    }
  }, [data.label])

  const startTitleEdit = useCallback((event: React.MouseEvent) => {
    if (!contentInteractionsEnabled || canvasReadOnly) return
    event.preventDefault()
    event.stopPropagation()
    titleDraftRef.current = data.label
    setTitleEditing(true)
  }, [contentInteractionsEnabled, canvasReadOnly, data.label])

  useEffect(() => {
    if (contentInteractionsEnabled) return
    setTitleEditing(false)
  }, [contentInteractionsEnabled])

  const toggleNodeTitle = useCallback(async () => {
    // 复用正规样式 operation（内部 saveLater 落盘），不裸改 graphStore。
    await graph.updateNodeStyle(id, { showNodeTitle: !showNodeTitle })
  }, [graph, id, showNodeTitle])

  const toggleTitleLayout = useCallback(async () => {
    // 同一条写链路：updateNodeStyle → 白名单 → applyNodeStylePatch → saveLater。
    await graph.updateNodeStyle(id, { titleLayout: titleLayout === 'vertical' ? 'horizontal' : 'vertical' })
  }, [graph, id, titleLayout])

  const updateHeaderBackgroundColor = useCallback(async (value: string) => {
    await graph.updateNodeStyle(id, { headerBackgroundColor: value })
  }, [graph, id])

  const updateHeaderColor = useCallback(async (value: string) => {
    await graph.updateNodeStyle(id, { headerColor: value })
  }, [graph, id])

  // null = 清除自定义字体颜色、恢复主题默认（不是写死默认 hex，暗色主题仍跟随）。
  const resetHeaderColor = useCallback(async () => {
    await graph.updateNodeStyle(id, { headerColor: null })
  }, [graph, id])

  const updateHeaderFontSize = useCallback(async (value: number) => {
    await graph.updateNodeStyle(id, { headerFontSize: value })
  }, [graph, id])

  const toggleBold = useCallback(async () => {
    await graph.updateNodeStyle(id, { headerFontWeight: nodeStyle.headerFontWeight === 'bold' ? 'normal' : 'bold' })
  }, [graph, id, nodeStyle.headerFontWeight])

  const toggleItalic = useCallback(async () => {
    await graph.updateNodeStyle(id, { headerFontStyle: nodeStyle.headerFontStyle === 'italic' ? 'normal' : 'italic' })
  }, [graph, id, nodeStyle.headerFontStyle])

  const isFormatPainterActive = useGraphUiStore((state) => state.formatPainterStyle !== null)
  
  const toggleFormatPainter = useCallback(() => {
    // 只读期不允许启动「点击即写样式」的模式；已在激活态时允许点一次关掉。
    if (canvasReadOnly && useGraphUiStore.getState().formatPainterStyle === null) return
    const uiStore = useGraphUiStore.getState()
    if (uiStore.formatPainterStyle !== null) {
      uiStore.setFormatPainterStyle(null)
    } else {
      // 与连线格式刷互斥：启用节点格式刷时先关掉连线格式刷
      uiStore.setEdgeFormatPainterStyle(null)
      uiStore.setFormatPainterStyle(nodeStyle)
    }
  }, [nodeStyle, canvasReadOnly])

  return {
    state: {
      titleEditing,
      showSelectionControls,
      showResizeLabel,
      resizeLabel,
      resizeCells,
      visuallySelected,
      isConnectTarget,
      isConnectSource,
      contentInteractionsEnabled,
      isMultiSelected,
      zoomDegradedDuringZoom,
      nodeStyle,
      nodeWidth,
      nodeHeight,
      grid,
      hasNodeBody,
      showNodeTitle,
      titleLayout,
      nodeBadgeSize,
      cardPath,
      showQuickToolbar: showQuickToolbarForNode && !titleEditing && !isFormatPainterActive && !isConnecting && !canvasReadOnly,
      decorations,
      isFormatPainterActive,
    },
    actions: {
      startResizePreview,
      updateResizePreview,
      hideResizePreviewSoon,
      handleDrillDown,
      confirmTitleEdit,
      cancelTitleEdit,
      startTitleEdit,
      toggleNodeTitle,
      toggleTitleLayout,
      updateHeaderBackgroundColor,
      updateHeaderColor,
      resetHeaderColor,
      updateHeaderFontSize,
      toggleBold,
      toggleItalic,
      toggleFormatPainter,
      selectNode: (e: React.PointerEvent) => {
        const uiStore = useGraphUiStore.getState()
        // 只读期格式刷不生效，也不吞掉点击：用户仍能选中节点看右栏信息。
        if (uiStore.formatPainterStyle !== null && !canvasReadOnly) {
          e.preventDefault()
          e.stopPropagation()
          
          // apply format painter style
          const { headerBackgroundColor, headerFontSize, headerFontWeight, headerFontStyle, headerColor, borderColor, borderWidth, borderRadius, titleLayout: painterTitleLayout } = uiStore.formatPainterStyle
          const patch: KnowledgeNodeStyle = {}
          if (headerBackgroundColor !== undefined) patch.headerBackgroundColor = headerBackgroundColor
          if (headerFontSize !== undefined) patch.headerFontSize = headerFontSize
          if (headerFontWeight !== undefined) patch.headerFontWeight = headerFontWeight
          if (headerFontStyle !== undefined) patch.headerFontStyle = headerFontStyle
          if (headerColor !== undefined) patch.headerColor = headerColor
          if (borderColor !== undefined) patch.borderColor = borderColor
          if (borderWidth !== undefined) patch.borderWidth = borderWidth
          if (borderRadius !== undefined) patch.borderRadius = borderRadius
          // 排布方向随其它标题样式一起被格式刷复制（写入白名单已放行）。
          if (painterTitleLayout !== undefined) patch.titleLayout = painterTitleLayout

          if (Object.keys(patch).length > 0) {
            void graph.updateNodeStyle(id, patch)
          }
          return
        }

        if (!selected) graph.selectNode(id, e.shiftKey)
      }
    },
    refs: {
      titleInputRef,
      titleDraftRef,
    }
  }
}
