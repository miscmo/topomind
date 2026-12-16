/**
 * 覆盖层渲染域：右键菜单的独立状态源（每个知识库标签页一份）。
 *
 * 【为什么不放 GraphPage 的 useState】
 * 菜单开关若挂在 GraphPage 顶层 state 上，一次右键会让 GraphCanvas、三边栏、
 * AI 窗口一起参与 reconciliation；而菜单又需要在 commit 阶段同步量一次尺寸，
 * 于是「整页重新协调 + 首次强制同步布局」被压进同一个 contextmenu 事件里。
 * 冷态下 Blink 首次结算主布局树要几百毫秒到数秒，表现就是「重开软件后第一次
 * 右键特别慢，之后正常」。把状态移出 GraphPage 后，菜单开关只重渲染菜单自己，
 * 业务页面完全不参与；谁也不用在一次普通交互里替整个应用付启动期的账。
 *
 * 【为什么是 per-instance 而不是全局单例】
 * 所有知识库标签页常驻挂载。全局单例会让每个标签页的菜单同时订阅同一份状态，
 * 切换标签页时非活跃页也会渲染一份菜单 DOM。这里由 GraphPage 用 useRef 创建
 * 一份 store，显式传给 useGraphPageActions 与菜单组件，天然按标签页隔离。
 *
 * 本文件只描述状态与动作契约，不含 React 订阅逻辑（订阅在菜单组件里用 useStore）。
 */
import { createStore, type StoreApi } from 'zustand'
import type { ContextMenuType } from '../../../../types/uiStoreTypes'

/** 菜单渲染所需的视图状态：打开那一刻冻结的快照。 */
export interface ContextMenuViewState {
  visible: boolean
  x: number
  y: number
  type: ContextMenuType
  targetId: string | null
  selectedCount: number
  targetInSelection: boolean
  /** 右键落在 xyflow 的多选选区包围盒上：渲染多选专用菜单 */
  selectionMenu: boolean
}

/** 冻结快照里的批量操作集合，不进菜单 props，只由动作读取。 */
export interface PageContextMenuState extends ContextMenuViewState {
  selectedIds: string[]
  /**
   * 启动归位的静默结算标记：菜单真实挂载并走完测量/首帧，但不参与交互、
   * 不可见、也不暴露给自动化选择器。见 startupLayoutSettlement.ts。
   */
  settlement: boolean
}

export const CLOSED_MENU: PageContextMenuState = {
  visible: false,
  x: 0,
  y: 0,
  type: null,
  targetId: null,
  selectedIds: [],
  selectedCount: 0,
  targetInSelection: false,
  selectionMenu: false,
  settlement: false,
}

/**
 * 菜单可执行动作。由 useGraphPageActions 构造并注册一次；菜单组件只订阅，
 * 不通过 props 从 GraphPage 逐层透传，避免动作对象引用抖动穿透整棵业务树。
 */
export interface ContextMenuActions {
  onNewChild: (position?: { x: number; y: number }) => void
  onNewContainerChild: (position?: { x: number; y: number }) => void
  onNewCardSpecContainerChild: (position?: { x: number; y: number }) => void
  onNewImageContainerChild: (position?: { x: number; y: number }) => void
  /** 新建画板容器（sketch）：载荷是 topomind.sketch-document JSON，节点内只读 canvas 预览 */
  onNewSketchContainerChild: (position?: { x: number; y: number }) => void
  /**
   * 新建 HTML 卡片容器（htmlcard）：建出来是空白占位，源码只能由模型整篇写入，
   * 用户不能手改 —— 因此这里只有「建」，没有任何编辑入口。
   */
  onNewHtmlCardContainerChild: (position?: { x: number; y: number }) => void
  /**
   * 打开 HTML 卡片的**只读**源码面板（看源码 / 看摘要 / 看历史快照 / 点回滚）。
   *
   * 只有「看」和「回滚」，没有任何编辑入口：卡片源码只能由模型整篇写入。
   */
  onViewHtmlCardSource: (nodeId: string) => void
  /** 粘贴表格纯文本导入：记下右键屏幕坐标，弹窗确认后整块表格落在该点 */
  onPasteImport: (position: { x: number; y: number }) => void
  onEnterNode: (nodeId: string) => void
  onSelectSubtree: (nodeId: string) => void
  onDelete: (nodeId: string) => void
  /** 多选菜单的批量删除：确认与整批删除都由页面层承接 */
  onDeleteSelection: () => void | Promise<void>
  onEdgeDelete: (edgeId: string) => void
  onEdgeStyle: (edgeId: string) => void
  onAddEmoji: (nodeId: string, position: { x: number; y: number }) => void
  onMoveToRoom: (nodeId: string) => void
  onMoveSelectionToRoom: () => void
  onClearSelection: () => void
  onOpenNodeDocument: (nodeId: string) => void
  /** 节点正文的常驻入口：无主文档时懒创建，已有则直接按 docId 打开右栏 */
  onEditNodeBody: (nodeId: string) => void
  /** 移除节点正文：只清主文档指针，文档保留，节点回退为只显示标题的普通节点 */
  onRemoveNodeBody: (nodeId: string) => void | Promise<void>
  onLinkDocument: (nodeId: string) => void
  /**
   * 节点标题栏（header）显隐：容器节点的 header 可以隐藏，隐藏后 hover / 选中时
   * 临时浮出。落盘字段与普通节点共用 `data.nodeStyle.showNodeTitle`。
   */
  onSetNodeTitleVisible: (nodeId: string, visible: boolean) => void | Promise<void>
  /** 多选水平镜像：唯一入口是右键菜单（顶部浮动菜单已整体下线） */
  onFlipSelection: () => Promise<void>
  /** 编组：默认用打开菜单时冻结的选中集合；单选节点菜单会显式传入该节点 id */
  onGroupSelection: (nodeIds?: readonly string[]) => Promise<void>
  onClose: () => void
}

/** 结算期间动作尚未注册时的占位：只用于让菜单 DOM 真实挂载并走完测量，不参与交互。 */
export const NOOP_CONTEXT_MENU_ACTIONS: ContextMenuActions = {
  onNewChild: () => {},
  onNewContainerChild: () => {},
  onNewCardSpecContainerChild: () => {},
  onNewImageContainerChild: () => {},
  onNewSketchContainerChild: () => {},
  onNewHtmlCardContainerChild: () => {},
  onViewHtmlCardSource: () => {},
  onPasteImport: () => {},
  onEnterNode: () => {},
  onSelectSubtree: () => {},
  onDelete: () => {},
  onDeleteSelection: () => {},
  onEdgeDelete: () => {},
  onEdgeStyle: () => {},
  onAddEmoji: () => {},
  onMoveToRoom: () => {},
  onMoveSelectionToRoom: () => {},
  onClearSelection: () => {},
  onOpenNodeDocument: () => {},
  onEditNodeBody: () => {},
  onRemoveNodeBody: () => {},
  onLinkDocument: () => {},
  onSetNodeTitleVisible: () => {},
  onFlipSelection: async () => {},
  onGroupSelection: async () => {},
  onClose: () => {},
}

export interface ContextMenuStoreState {
  menu: PageContextMenuState
  actions: ContextMenuActions | null
  /** 交互入口不必关心结算标记；只有 startupLayoutSettlement 会显式传 true。 */
  open: (menu: Omit<PageContextMenuState, 'settlement'> & { settlement?: boolean }) => void
  close: () => void
  setActions: (actions: ContextMenuActions) => void
}

export type ContextMenuStoreApi = StoreApi<ContextMenuStoreState>

export function createContextMenuStore(): ContextMenuStoreApi {
  return createStore<ContextMenuStoreState>()((set) => ({
    menu: CLOSED_MENU,
    actions: null,
    open: (menu) => set({ menu: { ...menu, settlement: menu.settlement ?? false } }),
    close: () => set((s) => (s.menu.visible ? { menu: { ...s.menu, visible: false } } : s)),
    // 动作对象引用相等时不通知订阅者，避免页面层每次渲染都让菜单重渲染。
    setActions: (actions) => set((s) => (s.actions === actions ? s : { actions })),
  }))
}
