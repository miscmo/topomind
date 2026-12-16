import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useStore } from 'zustand'
import {
  NOOP_CONTEXT_MENU_ACTIONS,
  type ContextMenuActions,
  type ContextMenuStoreApi,
  type ContextMenuViewState,
} from '../model/contextMenuStore'
import { useOverlayGeometry } from '@/shared/ui/overlayGeometry'
import { Plus, Workflow, LayoutTemplate, Image as ImageIcon, Palette, Trash2, Maximize2, SmilePlus, FolderInput, Link2, ListTree, FileText, X, Pencil, PenTool, ArrowLeftRight, ClipboardPaste, FileMinus2, Group, Code2, PanelTop } from 'lucide-react'
import { Sparkles } from 'lucide-react'
import { useOptionalGraphStore } from '@/stores/graphStore'
import { useActiveCanvasReadOnly } from '@/stores/canvasReadOnlyStore'
import { resolveContextMenuGroupScope } from '@/hooks/useGraph/contextMenuSelection'
import { MIRROR_MIN_SELECTED_NODES } from '@/domain/graph/mirrorSelection'
import { requestAiEdit, targetForNode, targetForNodes } from '@/features/ai-agent/model/aiSelectionActions'
import { HTMLCARD_CONTAINER_TYPE } from '@/features/documents/HtmlCardDocument/htmlCardDocumentTypes'

interface MenuItem {
  label: string
  action: () => void | Promise<void>
  icon?: React.ReactNode
  shortcut?: string
  danger?: boolean
  disabled?: boolean
  separator?: never
}

interface MenuSeparator {
  separator: true
  label?: never
  action?: never
  icon?: never
  shortcut?: never
  danger?: never
  disabled?: never
}

type MenuEntry = MenuItem | MenuSeparator

/**
 * 菜单本体的 props = 冻结视图状态 + 已注册动作。
 * 两者都由覆盖层状态源提供；这里只做纯渲染与定位，不再持有 React state。
 */
type GraphPageContextMenuProps = ContextMenuViewState & ContextMenuActions & {
  /** 启动归位的静默结算：完整挂载并测量，但不接事件、不暴露交互选择器。 */
  settlement?: boolean
}

/**
 * 菜单本体：实现保持纯函数式，作用域只到菜单自己。
 * 外层 ContextMenuHost 是唯一的订阅者，GraphPage 不订阅、不重渲染。
 */
const ContextMenuBody = memo(function ContextMenuBody({
  visible,
  x,
  y,
  type,
  targetId,
  onNewChild,
  onNewContainerChild,
  onNewCardSpecContainerChild,
  onNewImageContainerChild,
  onNewSketchContainerChild,
  onNewHtmlCardContainerChild,
  onViewHtmlCardSource,
  onPasteImport,
  onEnterNode,
  onSelectSubtree,
  onDelete,
  onDeleteSelection,
  onEdgeDelete,
  onEdgeStyle,
  onAddEmoji,
  onMoveToRoom,
  selectedCount,
  targetInSelection,
  selectionMenu,
  onMoveSelectionToRoom,
  onClearSelection,
  onOpenNodeDocument,
  onEditNodeBody,
  onRemoveNodeBody,
  onLinkDocument,
  onSetNodeTitleVisible,
  onFlipSelection,
  onGroupSelection,
  onClose,
  settlement = false,
}: GraphPageContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null)
  // 尺寸与可用边界由统一几何服务在 rAF 合帧里订阅，交互路径不读 DOM 布局。
  // 首帧沿用原来的 200px 宽度估算，避免贴到右边缘；真实尺寸下一帧到位。
  const menuGeom = useOverlayGeometry(menuRef, {
    active: visible,
    boundarySelector: '.tm-window-content',
    fallback: { width: 200 },
  })
  const [focusedIndex, setFocusedIndex] = useState(-1)
  // 「让 AI 修改」需要把选中节点 id 原样交给 AI；标题只用于 chip 展示。
  // 用 optional store：画布未在 GraphStoreProvider 内时退化为空集合，不抛错。
  const selectedNodeIds = useOptionalGraphStore((state) => state.selectedNodeIds)
  const nodesMap = useOptionalGraphStore((state) => state.nodesMap)
  const edges = useOptionalGraphStore((state) => state.edges) ?? []
  const canvasReadOnly = useActiveCanvasReadOnly()
  // 「游离节点」= 没有任何连线（既非起点也非终点）。这种节点没有下级子树，
  // 「选中子树」点了也只选自己，菜单里不该留这个空操作。
  const targetHasEdges = !!targetId && edges.some(
    (edge) => edge.source === targetId || edge.target === targetId,
  )
  // 镜像是写操作：>=2 个节点且画布可写时才给唯一入口（顶部浮动菜单已下线）。
  const canMirror = selectedCount >= MIRROR_MIN_SELECTED_NODES && !canvasReadOnly
  const mirrorItem: MenuItem = {
    label: '水平镜像翻转',
    icon: <ArrowLeftRight className="w-4 h-4" />,
    action: async () => {
      // 先关菜单再执行：翻转链路里 await saveLater，若等写完才 onClose，
      // 菜单会在这段时间继续挂着，用户紧接着再右键想翻回去时，document 的
      // contextmenu 兜底会把它当成「点在菜单外」只关菜单，第二次翻转被吞掉。
      onClose()
      await onFlipSelection()
    },
  }
  const separatorItem: MenuSeparator = { separator: true }
  // 编组：矩形 = 选中节点包围盒 + 外扩一格。成员关系是派生的，
  // 之后节点拖进 / 拖出框自动加入 / 脱离，菜单里不需要「加入 / 移出」入口。
  const groupItem: MenuItem = {
    label: selectedCount > 1 ? `编组选中 ${selectedCount} 个节点` : '编组此节点',
    icon: <Group className="w-4 h-4" />,
    disabled: selectedCount === 0 || canvasReadOnly,
    action: async () => {
      // 先关菜单再 await：落盘期间菜单不能挂着，否则会吞掉下一次右键。
      onClose()
      await onGroupSelection()
    },
  }
  // 单选节点右键走的不是 selection 菜单：显式把 targetId 交给编组动作，
  // 否则「编组此节点」这个文案在单选路径下不可达（节点可能根本没进 selectedIds）。
  const nodeGroupItem: MenuItem = {
    ...groupItem,
    label: '编组此节点',
    disabled: !targetId || canvasReadOnly,
    action: async () => {
      onClose()
      await onGroupSelection(targetId ? [targetId] : undefined)
    },
  }
  // 【编组整批】右键落在多选集合内的某个节点上时，菜单文案是「编组选中 N 个节点」，
  // 动作就必须同样覆盖整批：用 groupItem（读冻结的 selectedIds），而不是只传 targetId。
  // 否则「Shift 多选 → 右键其中一个 → 编组」只会编到右键那一个节点。
  const nodeGroupEntry: MenuItem = resolveContextMenuGroupScope(selectedCount, targetInSelection) === 'selection'
    ? groupItem
    : nodeGroupItem
  // 「选中子树」只在非空 / 非游离节点上出现；右键明确指定了根，与顶部旧菜单不同。
  const subtreeItem: MenuItem = {
    label: '选中子树',
    icon: <ListTree className="w-4 h-4" />,
    action: () => {
      if (targetId) onSelectSubtree(targetId)
      onClose()
    },
  }
  const readNodeLabel = (id: string): string => {
    const label = nodesMap.get(id)?.data?.label
    return typeof label === 'string' && label.trim() ? label.trim() : id
  }

  const isEdge = type === 'edge'
  const isPane = type === 'pane'
  // 右键落在框选集合内时，明确提示这会移动整批节点，而不是只移动右键的那一个。
  const moveToRoomLabel = targetInSelection && selectedCount > 1
    ? `移动选中 ${selectedCount} 个节点到房间…`
    : '移动到房间…'
  // 卡片正文区只在主文档指针存在时渲染，且默认不展示卡片标题与编辑按钮；
  // 首次创建与再次编辑都只能靠右键这个常驻入口。
  const primaryDocumentId = nodesMap.get(targetId ?? '')?.data?.primaryDocumentId
  const hasNodeBody = typeof primaryDocumentId === 'string' && primaryDocumentId.length > 0
  const editNodeBodyLabel = hasNodeBody ? '编辑节点正文' : '添加节点正文并编辑'
  // HTML 卡片源码面板只在 htmlcard 容器上出现：其它容器要么有可视化编辑器，
  // 要么根本没有「源码」这回事。面板是只读的（看 + 回滚），没有任何编辑入口。
  const targetContainer = nodesMap.get(targetId ?? '')?.data?.container
  const isHtmlCardNode = targetContainer?.type === HTMLCARD_CONTAINER_TYPE
    && typeof targetContainer.documentId === 'string'
    && targetContainer.documentId.length > 0
  // 容器节点的 header 可隐藏：缺省 = 显示，只有显式 false 才隐藏（与普通节点共用字段）。
  const targetTitleVisible = nodesMap.get(targetId ?? '')?.data?.nodeStyle?.showNodeTitle !== false

  // 框选后右键画布空白处也能发起批量移动，不必再逐个右键选中节点。
  const paneItems: MenuEntry[] = [
    {
      label: '新建节点',
      icon: <Plus className="w-4 h-4" />,
      shortcut: 'Double Click',
      action: async () => {
        await onNewChild({ x, y })
        onClose()
      },
    },
    {
      label: '粘贴文本导入…',
      icon: <ClipboardPaste className="w-4 h-4" />,
      disabled: canvasReadOnly,
      action: () => {
        // 先关菜单再开弹窗：菜单挂着时 document 的 contextmenu 兜底会把下一次
        // 右键当成「点在外面」吞掉，和异步 action 同一条契约。
        onClose()
        onPasteImport({ x, y })
      },
    },
    {
      label: '新建流程图容器',
      icon: <Workflow className="w-4 h-4" />,
      action: async () => {
        await onNewContainerChild({ x, y })
        onClose()
      },
    },
    {
      label: '新建知识卡片容器',
      icon: <LayoutTemplate className="w-4 h-4" />,
      action: async () => {
        await onNewCardSpecContainerChild({ x, y })
        onClose()
      },
    },
    {
      label: '新建图片容器',
      icon: <ImageIcon className="w-4 h-4" />,
      action: async () => {
        await onNewImageContainerChild({ x, y })
        onClose()
      },
    },
    {
      label: '新建画板容器',
      icon: <PenTool className="w-4 h-4" />,
      action: async () => {
        await onNewSketchContainerChild({ x, y })
        onClose()
      },
    },
    {
      // 建出来是空白占位：卡片源码只能由模型整篇写入，用户不能手改。
      // 菜单文案刻意不写「新建并编辑」，免得用户以为下一步能自己填。
      label: '新建 HTML 卡片容器',
      icon: <Code2 className="w-4 h-4" />,
      disabled: canvasReadOnly,
      action: async () => {
        await onNewHtmlCardContainerChild({ x, y })
        onClose()
      },
    },
  ]
  if (selectedCount > 0) {
    paneItems.push({ separator: true })
    paneItems.push({
      label: `移动选中 ${selectedCount} 个节点到房间…`,
      icon: <FolderInput className="w-4 h-4" />,
      action: () => {
        onMoveSelectionToRoom()
        onClose()
      },
    })
    paneItems.push({ separator: true })
    paneItems.push(groupItem)
  }

  // 框选 / 选中子树 / Shift 点选后，xyflow 的选区包围盒覆盖在节点上方，
  // 右键只会走 onSelectionContextMenu。这里给整批节点一个明确的批量菜单，
  // 集合来自打开菜单时冻结的快照，不受菜单期间选中态变化影响。
  const selectionItems: MenuEntry[] = [
    {
      label: `让 AI 修改选中 ${selectedCount} 个节点`,
      icon: <Sparkles className="w-4 h-4" />,
      disabled: selectedNodeIds.length === 0,
      action: () => {
        if (selectedNodeIds.length > 0) {
          requestAiEdit(
            targetForNodes(selectedNodeIds, `选中 ${selectedNodeIds.length} 个节点`),
            `请针对选中的 ${selectedNodeIds.length} 个节点给出修改建议。`,
          )
        }
        onClose()
      },
    },
    {
      label: `移动选中 ${selectedCount} 个节点到房间…`,
      icon: <FolderInput className="w-4 h-4" />,
      disabled: selectedCount === 0,
      action: () => {
        onMoveSelectionToRoom()
        onClose()
      },
    },
    separatorItem,
    groupItem,
    ...(canMirror ? [separatorItem, mirrorItem] : []),
    {
      label: '取消选择',
      icon: <X className="w-4 h-4" />,
      action: () => {
        onClearSelection()
        onClose()
      },
    },
    separatorItem,
    {
      // 一次确认覆盖整批；集合来自打开菜单时冻结的快照，不回读 store。
      label: `删除选中 ${selectedCount} 个节点`,
      icon: <Trash2 className="w-4 h-4" />,
      disabled: selectedCount === 0 || canvasReadOnly,
      action: async () => {
        // 先关菜单再 await：确认弹窗与批量 IO 期间菜单不能挂着，
        // 否则 document 的 contextmenu 兜底会吞掉下一次右键。
        onClose()
        await onDeleteSelection()
      },
      danger: true,
    },
  ]

  const edgeItems: MenuEntry[] = [
    {
      label: '连线样式',
      icon: <Palette className="w-4 h-4" />,
      action: async () => {
        if (targetId) await onEdgeStyle(targetId)
        onClose()
      },
    },
    { separator: true },
    {
      label: '删除连线',
      icon: <Trash2 className="w-4 h-4" />,
      shortcut: 'Backspace',
      action: async () => {
        if (targetId) await onEdgeDelete(targetId)
        onClose()
      },
      danger: true,
    },
  ]

  const nodeItems: MenuEntry[] = [
    {
      label: '进入节点',
      icon: <Maximize2 className="w-4 h-4" />,
      shortcut: 'Enter',
      action: async () => {
        if (targetId) await onEnterNode(targetId)
        onClose()
      },
    },
    {
      // 卡片上的文档图标只在 hasDetail 时渲染：无文档节点没有任何入口打开右栏。
      // 这里对有 / 无文档的节点一视同仁，右栏空状态自带「新建文档」按钮。
      label: '打开节点文档',
      icon: <FileText className="w-4 h-4" />,
      action: () => {
        if (targetId) onOpenNodeDocument(targetId)
        onClose()
      },
    },
    {
      // 常驻入口：无论节点有没有主文档都可见。首次点击懒创建并写回 _graph.json，
      // 之后卡片上出现只读正文区（默认无标题、无编辑按钮），共用同一个 ensureNodeBodyForNode。
      label: editNodeBodyLabel,
      icon: <Pencil className="w-4 h-4" />,
      action: () => {
        if (targetId) onEditNodeBody(targetId)
        onClose()
      },
    },
    // 只在已有主文档指针时出现：清指针后卡片自然回退成常驻标题的普通节点，
    // 文档本身留在 _docs 里，再次添加正文时复用同一篇。
    ...(hasNodeBody ? [{
      label: '移除节点正文',
      icon: <FileMinus2 className="w-4 h-4" />,
      disabled: canvasReadOnly,
      action: async () => {
        // 先关菜单再 await：落盘期间菜单挂着会吞掉下一次右键。
        onClose()
        if (targetId) await onRemoveNodeBody(targetId)
      },
    }] : []),
    {
      label: '让 AI 修改此节点',
      icon: <Sparkles className="w-4 h-4" />,
      action: () => {
        if (targetId) {
          const label = readNodeLabel(targetId)
          requestAiEdit(targetForNode(targetId, label), `请针对节点「${label}」给出修改建议。`)
        }
        onClose()
      },
    },
    ...(targetContainer ? [{
      // 容器节点的 header 可以隐藏：隐藏后 hover / 选中时临时浮出，body 尺寸不变。
      // 普通节点只有 header，不提供这个开关。
      label: targetTitleVisible ? '隐藏标题栏' : '显示标题栏',
      icon: <PanelTop className="w-4 h-4" />,
      disabled: canvasReadOnly,
      action: async () => {
        // 先关菜单再 await：落盘期间菜单挂着会吞掉下一次右键。
        onClose()
        if (targetId) await onSetNodeTitleVisible(targetId, !targetTitleVisible)
      },
    }] : []),
    ...(isHtmlCardNode ? [{
      // 只读面板：看源码 / 看摘要 / 看历史快照 / 点回滚。卡片源码只能由模型整篇写入，
      // 因此文案刻意写「查看」而不是「编辑源码」，免得用户以为这里能改。
      label: '查看卡片源码…',
      icon: <Code2 className="w-4 h-4" />,
      action: () => {
        if (targetId) onViewHtmlCardSource(targetId)
        onClose()
      },
    }] : []),
    ...(targetHasEdges ? [subtreeItem] : []),
    // 多选后右键落在选区内某个节点上：同样给镜像入口，不必非得点在包围盒空白处。
    ...(canMirror && targetInSelection ? [separatorItem, mirrorItem] : []),
    separatorItem,
    nodeGroupEntry,
    {
      label: '添加表情',
      icon: <SmilePlus className="w-4 h-4" />,
      action: async () => {
        if (targetId) await onAddEmoji(targetId, { x, y })
        onClose()
      },
    },
    {
      label: '关联已有文档…',
      icon: <Link2 className="w-4 h-4" />,
      action: async () => {
        if (targetId) await onLinkDocument(targetId)
        onClose()
      },
    },
    {
      label: moveToRoomLabel,
      icon: <FolderInput className="w-4 h-4" />,
      action: async () => {
        if (targetId) await onMoveToRoom(targetId)
        onClose()
      },
    },
    { separator: true },
    // Shift 点选没有选区包围盒：右键落在选区内某个节点上时，同样给整批删除入口。
    // 「删除节点」仍是只删右键那一个，两个语义靠文案区分。
    ...(targetInSelection && selectedCount > 1 ? [{
      label: `删除选中 ${selectedCount} 个节点`,
      icon: <Trash2 className="w-4 h-4" />,
      disabled: canvasReadOnly,
      action: async () => {
        onClose()
        await onDeleteSelection()
      },
      danger: true,
    }] : []),
    {
      label: '删除节点',
      icon: <Trash2 className="w-4 h-4" />,
      shortcut: 'Backspace',
      action: async () => {
        if (targetId) await onDelete(targetId)
        onClose()
      },
      danger: true,
    },
  ]

  const items: MenuEntry[] = selectionMenu
    ? selectionItems
    : isPane
      ? paneItems
      : isEdge
        ? edgeItems
        : nodeItems

  const navigableItems = useMemo(
    () => items.filter((item): item is MenuItem => !('separator' in item)),
    [items]
  )

  useEffect(() => {
    if (!visible) return
    setFocusedIndex(-1)
  }, [visible, navigableItems.length])

  /**
   * 【启动归位专用】整个应用唯一允许在 React commit 阶段触发 forced layout 的地方。
   * 正常交互的尺寸与边界全部由 useOverlayGeometry 在 rAF 合帧里订阅，事件路径上
   * 不再有 getBoundingClientRect 栅栏；这里则刻意在结算时同步读一次布局，
   * 把渲染引擎的冷态一次性初始化钉在启动阶段（实测首次右键 4014ms → 15ms）。
   * 不要把这个分支删掉或复用到交互路径：那是「第一次右键特别慢」的原始成因。
   */
  useLayoutEffect(() => {
    if (!settlement) return
    const el = menuRef.current
    if (!el) return
    void el.getBoundingClientRect()
    void el.closest('.tm-window-content')?.getBoundingClientRect()
  }, [settlement])

  useEffect(() => {
    if (!visible || settlement) return
    const handler = (e: MouseEvent) => {
      // Don't close if clicking inside the unified emoji picker (portal-mounted)
      const target = e.target as Element
      if (target.closest('[data-tm-emoji-picker]:not([data-tm-exiting])')) return
      
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose()
      }
    }
    const blockMenu = (e: MouseEvent) => {
      if (menuRef.current?.contains(e.target as Node)) {
        e.preventDefault()
      } else {
        onClose()
      }
    }
    // Use capture phase to intercept clicks before they reach the window
    document.addEventListener('mousedown', handler, true)
    document.addEventListener('contextmenu', blockMenu)
    return () => {
      document.removeEventListener('mousedown', handler, true)
      document.removeEventListener('contextmenu', blockMenu)
    }
  }, [visible, settlement, onClose])

  useEffect(() => {
    if (!visible || settlement) return
    const handler = () => onClose()
    window.addEventListener('scroll', handler, true)
    window.addEventListener('resize', handler)
    return () => {
      window.removeEventListener('scroll', handler, true)
      window.removeEventListener('resize', handler)
    }
  }, [visible, settlement, onClose])

  useEffect(() => {
    if (!visible || settlement) return
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
        return
      }

      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setFocusedIndex((prev) => (prev < navigableItems.length - 1 ? prev + 1 : 0))
        return
      }

      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setFocusedIndex((prev) => (prev > 0 ? prev - 1 : navigableItems.length - 1))
        return
      }

      if (e.key === 'Enter' && focusedIndex >= 0 && focusedIndex < navigableItems.length) {
        e.preventDefault()
        const item = navigableItems[focusedIndex]
        if (item && !item.disabled) item.action()
      }
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [visible, settlement, onClose, navigableItems, focusedIndex])

  const adjustedX = Math.max(menuGeom.left, Math.min(x, menuGeom.right - menuGeom.width))
  const adjustedY = Math.max(menuGeom.top, Math.min(y, menuGeom.bottom - menuGeom.height))

  if (!visible) return null

  let navigableIndex = -1

  return (
    <div
      ref={menuRef}
      className="fixed z-[50] min-w-[200px] bg-[var(--titlebar-menu-bg)] border border-[var(--color-border)] rounded-xl shadow-[var(--shadow-popover)] p-1.5 overflow-y-auto backdrop-blur-xl tm-popover-enter"
      style={{
        // 结算态与真实菜单走完全相同的布局结构，只是不可见、不接事件。
        left: settlement ? -100000 : adjustedX,
        top: settlement ? -100000 : adjustedY,
        maxHeight: Math.max(0, menuGeom.bottom - menuGeom.top - 8),
        ...(settlement ? { opacity: 0, pointerEvents: 'none' as const } : {}),
      }}
      onMouseLeave={() => setFocusedIndex(-1)}
    >
      {items.map((item, i) => {
        if ('separator' in item) {
          return <div key={i} className="h-px bg-[var(--color-border-subtle)] mx-1 my-1" />
        }

        navigableIndex += 1
        const currentIndex = navigableIndex
        const isFocused = focusedIndex === currentIndex

        let textColor = 'text-[var(--color-text-primary)]'
        let iconColor = 'text-[var(--color-text-muted)]'
        let bgColor = isFocused ? 'bg-[var(--color-hover-bg)]' : 'bg-transparent'

        if (item.danger) {
          textColor = isFocused ? 'text-[var(--color-danger-hover)]' : 'text-[var(--color-danger)]'
          iconColor = isFocused ? 'text-[var(--color-danger-hover)]' : 'text-[var(--color-danger)]'
          bgColor = isFocused ? 'bg-[var(--color-danger-soft)]' : 'bg-transparent'
        }

        return (
          <button
            key={i}
            data-context-menu-item={settlement ? undefined : 'true'}
            data-tm-startup-settlement-item={settlement ? 'true' : undefined}
            data-tm-context-menu-label={item.label}
            className={`flex items-center gap-2.5 w-full h-8 px-2 border-none rounded-md cursor-pointer text-left text-[length:var(--font-size-md)] font-medium transition-colors outline-none disabled:opacity-40 disabled:cursor-not-allowed ${bgColor} ${textColor}`}
            onClick={async () => { await item.action() }}
            onMouseEnter={() => setFocusedIndex(currentIndex)}
            disabled={item.disabled}
          >
            {item.icon && (
              <span className={`flex items-center justify-center ${iconColor}`}>
                {item.icon}
              </span>
            )}
            <span className="flex-1">{item.label}</span>
            {item.shortcut && (
              <span className="ml-auto text-[length:var(--font-size-sm)] tracking-widest text-[var(--color-text-muted)] opacity-70 font-sans">
                {item.shortcut}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
})

/**
 * 覆盖层渲染域入口：整个应用里唯一订阅菜单状态源的组件。
 *
 * GraphPage 只持有 store 引用（useRef，永不变），所以打开 / 关闭菜单时
 * 重渲染范围止步于此：GraphCanvas、三边栏、AI 窗口都不参与 reconciliation。
 * 这是「一次右键不该让整页重新协调」的硬边界，不要把它改回 props 透传。
 */
export default memo(function GraphPageContextMenu({
  store,
  isActive = true,
}: {
  store: ContextMenuStoreApi
  isActive?: boolean
}) {
  const menu = useStore(store, (s) => s.menu)
  const actions = useStore(store, (s) => s.actions)
  // 非活跃标签页常驻挂载，但不能把它自己的菜单 DOM 留在文档里。
  if (!isActive) return null
  // 启动归位可能早于 useGraphPageActions 的 effect 注册：结算只需要真实 DOM 与测量，
  // 用不参与交互的占位动作兜底即可；真实交互若尚未注册好则不渲染菜单。
  if (!actions && !menu.settlement) return null
  return (
    <ContextMenuBody
      visible={menu.visible}
      x={menu.x}
      y={menu.y}
      type={menu.type}
      targetId={menu.targetId}
      selectedCount={menu.selectedCount}
      targetInSelection={menu.targetInSelection}
      selectionMenu={menu.selectionMenu}
      settlement={menu.settlement}
      {...(actions ?? NOOP_CONTEXT_MENU_ACTIONS)}
    />
  )
})
