import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Plus, Workflow, LayoutTemplate, Image as ImageIcon, Palette, Trash2, Maximize2, SmilePlus, FolderInput, Link2, ListTree, FileText, X, Pencil, ArrowLeftRight, ClipboardPaste, FileMinus2 } from 'lucide-react'
import { Sparkles } from 'lucide-react'
import { useOptionalGraphStore } from '@/stores/graphStore'
import { useActiveCanvasReadOnly } from '@/stores/canvasReadOnlyStore'
import { MIRROR_MIN_SELECTED_NODES } from '@/domain/graph/mirrorSelection'
import { requestAiEdit, targetForNode, targetForNodes } from '@/features/ai-agent/model/aiSelectionActions'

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

interface GraphPageContextMenuProps {
  visible: boolean
  x: number
  y: number
  type: 'node' | 'edge' | 'pane' | null
  targetId: string | null
  onNewChild: (position?: { x: number; y: number }) => void
  onNewContainerChild: (position?: { x: number; y: number }) => void
  onNewCardSpecContainerChild: (position?: { x: number; y: number }) => void
  onNewImageContainerChild: (position?: { x: number; y: number }) => void
  /** 粘贴表格纯文本导入：记下右键屏幕坐标，弹窗确认后整块表格落在该点 */
  onPasteImport: (position: { x: number; y: number }) => void
  onEnterNode: (nodeId: string) => void
  onSelectSubtree: (nodeId: string) => void
  onDelete: (nodeId: string) => void
  /** 多选菜单的批量删除：确认与整批删除都由页面层承接 */
  onDeleteSelection: () => void | Promise<void>
  onEdgeDelete: (edgeId: string) => void
  onEdgeStyle: (edgeId: string) => void
  onAddEmoji: (nodeId: string, position: { x: number, y: number }) => void
  onMoveToRoom: (nodeId: string) => void
  /** 打开菜单时的选中快照，用于多选批量移动入口 */
  selectedCount: number
  targetInSelection: boolean
  /** 右键落在 xyflow 多选选区包围盒上：渲染批量操作菜单 */
  selectionMenu: boolean
  onMoveSelectionToRoom: () => void
  onClearSelection: () => void
  onOpenNodeDocument: (nodeId: string) => void
  /** 节点正文的常驻入口：无主文档时懒创建，已有则直接按 docId 打开右栏 */
  onEditNodeBody: (nodeId: string) => void
  /** 移除节点正文：只清主文档指针，文档保留，节点回退为只显示标题的普通节点 */
  onRemoveNodeBody: (nodeId: string) => void | Promise<void>
  onLinkDocument: (nodeId: string) => void
  /** 多选水平镜像：唯一入口是右键菜单（顶部浮动菜单已整体下线） */
  onFlipSelection: () => Promise<void>
  onClose: () => void
}

export default memo(function GraphPageContextMenu({
  visible,
  x,
  y,
  type,
  targetId,
  onNewChild,
  onNewContainerChild,
  onNewCardSpecContainerChild,
  onNewImageContainerChild,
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
  onFlipSelection,
  onClose,
}: GraphPageContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null)
  const [menuGeom, setMenuGeom] = useState({
    width: 200,
    height: 0,
    left: 0,
    top: 0,
    right: window.innerWidth,
    bottom: window.innerHeight,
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
    ...(targetHasEdges ? [subtreeItem] : []),
    // 多选后右键落在选区内某个节点上：同样给镜像入口，不必非得点在包围盒空白处。
    ...(canMirror && targetInSelection ? [separatorItem, mirrorItem] : []),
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

  // 钳制依赖真实尺寸与可用边界。每次渲染后同步测量：菜单可见期间右键切换类型
  // （空白菜单 → 节点菜单）visible 不变、DOM 复用，只靠 [visible] 或
  // ResizeObserver 都会拿到旧高度（RO 通知依赖渲染帧，节流窗口里不派发），
  // 底部菜单项会伸出窗口外点不到。等值守卫避免测量触发多余重渲染。
  const measureMenu = () => {
    const el = menuRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    // 可用边界是衬边内缘（.tm-window-content），不是裸窗口：钳到窗口边缘
    // 会被右/下 chrome 衬边盖住。衬边宽度变化时这里自动让位。
    const content = el.closest('.tm-window-content')?.getBoundingClientRect()
    const next = {
      width: rect.width,
      height: rect.height,
      left: content?.left ?? 0,
      top: content?.top ?? 0,
      right: content?.right ?? window.innerWidth,
      bottom: content?.bottom ?? window.innerHeight,
    }
    setMenuGeom((prev) =>
      prev.width === next.width && prev.height === next.height
      && prev.left === next.left && prev.top === next.top
      && prev.right === next.right && prev.bottom === next.bottom
        ? prev
        : next,
    )
  }

  useLayoutEffect(() => {
    if (visible) measureMenu()
  })

  // 兜底：非 React 渲染引起的尺寸变化（如字体异步加载完成）。
  useEffect(() => {
    const el = menuRef.current
    if (!el || !visible) return
    const observer = new ResizeObserver(measureMenu)
    observer.observe(el)
    return () => observer.disconnect()
  }, [visible])

  useEffect(() => {
    if (!visible) return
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
  }, [visible, onClose])

  useEffect(() => {
    if (!visible) return
    const handler = () => onClose()
    window.addEventListener('scroll', handler, true)
    window.addEventListener('resize', handler)
    return () => {
      window.removeEventListener('scroll', handler, true)
      window.removeEventListener('resize', handler)
    }
  }, [visible, onClose])

  useEffect(() => {
    if (!visible) return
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
  }, [visible, onClose, navigableItems, focusedIndex])

  const adjustedX = Math.max(menuGeom.left, Math.min(x, menuGeom.right - menuGeom.width))
  const adjustedY = Math.max(menuGeom.top, Math.min(y, menuGeom.bottom - menuGeom.height))

  if (!visible) return null

  let navigableIndex = -1

  return (
    <div
      ref={menuRef}
      className="fixed z-[50] min-w-[200px] bg-[var(--titlebar-menu-bg)] border border-[var(--color-border)] rounded-xl shadow-[var(--shadow-popover)] p-1.5 overflow-y-auto backdrop-blur-xl tm-popover-enter"
      style={{ left: adjustedX, top: adjustedY, maxHeight: Math.max(0, menuGeom.bottom - menuGeom.top - 8) }}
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
            data-context-menu-item="true"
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
