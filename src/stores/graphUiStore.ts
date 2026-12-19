import { create } from 'zustand'
import type { DefaultEdgeStyle, DefaultNodeSize, DefaultNodeStyle, DefaultEditorStyle } from '../types/uiStoreTypes'
import { STYLE_CONFIG_DEFAULTS } from '../domain/style/styleDefaults'
import {
  DEFAULT_CANVAS_GRID_SIZE,
  normalizeCanvasGridSize,
  type CanvasGridSize,
} from '../domain/graph/canvasGrid.ts'
import type { EdgeStylePatch } from '../types'
import {
  cloneDefaultTemplateLibrary,
  normalizeNodeStyleTemplateLibrary,
  type NodeStyleTemplateLibrary,
} from '../domain/style/nodeStyleTemplate.ts'
import {
  cloneDefaultGroupStyleTemplate,
  normalizeGroupStyleTemplate,
  type GroupStyleTemplate,
} from '../domain/style/groupStyleTemplate.ts'
import { normalizeEdgeRelationDefinitions, type EdgeRelationDefinition } from '../domain/graph/edgeRelations'
import { normalizeRoomProfiles, type GraphProfileId } from '../domain/graph/graphProfiles'
import { normalizeRoomCanvasRulers } from '../domain/graph/canvasRuler.ts'
import {
  normalizeRoomNewNodeSizes,
  resolveRoomNewNodeCells,
  type NewNodeCells,
} from '../domain/graph/roomNodeSize.ts'
import { normalizePasteImportNodeSize } from '../domain/graph/pasteImportNodeSize.ts'
import {
  DEFAULT_ZOOM_MODE,
  normalizeRoomZoomModes,
  normalizeZoomMode,
  type ZoomMode,
} from '../domain/graph/zoomModes'
import {
  normalizeCanvasDetailTier,
  type CanvasDetailTier,
} from '../domain/graph/canvasDetailBudget.ts'

interface GraphUiStore {
  showGrid: boolean
  selectedEdgeId: string | null
  connectingSourceId: string | null
  connectingTargetId: string | null
  /** 连线格式刷：激活时点击连线即把这份样式应用过去 */
  edgeFormatPainterStyle: EdgeStylePatch | null
  /**
   * 节点模板格式刷：激活时点击画布节点即套用该模板（只存 templateId 引用，
   * 模板库仍是唯一真源，改模板期间已刷过的节点实时跟随）。
   */
  nodeTemplatePainterId: string | null
  /**
   * 是否正在缩放（不含平移）。缩放期间大量节点进出视口（实测 2~3 秒可达 1600+ 次
   * mount/unmount），让每个节点都只按最低细节渲染，能把这笔挂载成本压到最小。
   * 只在"开始缩放/结束缩放"各翻转一次，不是每帧变化。
   */
  isViewportZooming: boolean
  /**
   * 画布细节预算档位（0 完整 / 1 低细节 / 2 远景），由镜头 zoom 跨档时写入，
   * 只在跨越滞回阈值时变化一次，不是每帧变化。L0 与历史逐像素一致；
   * 详情规则见 domain/graph/canvasDetailBudget.ts。
   */
  canvasDetailTier: CanvasDetailTier
  defaultEdgeStyle: DefaultEdgeStyle
  defaultNodeStyle: DefaultNodeStyle
  /** 新建节点默认尺寸，语义是「格数」（columns/rows），不再是像素 */
  defaultNodeSize: DefaultNodeSize
  defaultEditorStyle: DefaultEditorStyle
  /** 全局节点样式模板库（_config.json 真源）；节点只存 templateId 引用 */
  nodeStyleTemplates: NodeStyleTemplateLibrary
  /** 全局「编组样式」预设（单例，只能编辑）；所有编组默认跟随它 */
  groupStyleTemplate: GroupStyleTemplate
  /** 房间级格子尺寸（roomPath → 格子像素），真源在各房间 _graph.json，这里只是运行时镜像 */
  roomGrids: Record<string, CanvasGridSize>
  /** 全局连线关系定义（由 _config.json hydrate，不进 localStorage） */
  edgeRelations: EdgeRelationDefinition[]
  /** 是否在连线上显示关系名小标签 */
  showEdgeRelationLabels: boolean
  /** 是否开启节点连线手柄：关闭后节点不显示手柄、画布禁止拉线，缺省 true */
  nodeConnectHandlesEnabled: boolean
  /** 房间图型（roomPath → id），由 _config.json hydrate，不进 localStorage */
  roomProfiles: Record<string, GraphProfileId>
  /** 房间缩放模式（roomPath → far/normal），由 _config.json hydrate，不进 localStorage */
  roomZoomModes: Record<string, ZoomMode>
  /** 房间行列标头开关（roomPath → boolean），缺省开启 */
  roomCanvasRulers: Record<string, boolean>
  /** 房间级「新建节点默认占格」（roomKey → 格数），缺省回落全局 defaultNodeSize */
  roomNewNodeSizes: Record<string, NewNodeCells>
  /** 粘贴导入新建节点的全局默认占格；null = 未设置，UI 回落 4×2 */
  pasteImportNodeSize: NewNodeCells | null
  /** 当前渲染中画布的模式；节点 / 连线这类拿不到 roomKey 的叶子组件只读这一份 */
  activeZoomMode: ZoomMode
  setSelectedEdgeId: (edgeId: string | null) => void
  setConnectingSourceId: (nodeId: string | null) => void
  setConnectingTargetId: (nodeId: string | null) => void
  setEdgeFormatPainterStyle: (style: EdgeStylePatch | null) => void
  setNodeTemplatePainterId: (id: string | null) => void
  setViewportZooming: (isViewportZooming: boolean) => void
  setCanvasDetailTier: (tier: CanvasDetailTier) => void
  setDefaultEdgeStyle: (style: Partial<DefaultEdgeStyle>) => void
  replaceDefaultEdgeStyle: (style: DefaultEdgeStyle) => void
  setDefaultNodeStyle: (style: Partial<DefaultNodeStyle>) => void
  replaceDefaultNodeStyle: (style: DefaultNodeStyle) => void
  setDefaultNodeSize: (size: Partial<DefaultNodeSize>) => void
  replaceDefaultNodeSize: (size: DefaultNodeSize) => void
  setDefaultEditorStyle: (style: Partial<DefaultEditorStyle>) => void
  replaceDefaultEditorStyle: (style: DefaultEditorStyle) => void
  setNodeStyleTemplates: (library: NodeStyleTemplateLibrary) => void
  setGroupStyleTemplate: (template: GroupStyleTemplate) => void
  setRoomGrid: (roomPath: string, grid: CanvasGridSize) => void
  setEdgeRelations: (relations: EdgeRelationDefinition[]) => void
  setShowEdgeRelationLabels: (visible: boolean) => void
  setNodeConnectHandlesEnabled: (enabled: boolean) => void
  setRoomProfiles: (profiles: Record<string, GraphProfileId>) => void
  setRoomZoomModes: (modes: Record<string, ZoomMode>) => void
  setRoomCanvasRulers: (rulers: Record<string, boolean>) => void
  setRoomNewNodeSizes: (sizes: Record<string, NewNodeCells>) => void
  setPasteImportNodeSize: (cells: NewNodeCells | null) => void
  setActiveZoomMode: (mode: ZoomMode) => void
  resetGraphUi: () => void
}

export const GRAPH_UI_INITIAL_STATE: Pick<GraphUiStore, 'showGrid' | 'selectedEdgeId' | 'connectingSourceId' | 'connectingTargetId' | 'edgeFormatPainterStyle' | 'nodeTemplatePainterId' | 'isViewportZooming' | 'canvasDetailTier' | 'defaultEdgeStyle' | 'defaultNodeStyle' | 'defaultNodeSize' | 'defaultEditorStyle' | 'nodeStyleTemplates' | 'groupStyleTemplate' | 'roomGrids' | 'edgeRelations' | 'showEdgeRelationLabels' | 'nodeConnectHandlesEnabled' | 'roomProfiles' | 'roomZoomModes' | 'roomCanvasRulers' | 'roomNewNodeSizes' | 'pasteImportNodeSize' | 'activeZoomMode'> = {
  showGrid: true,
  selectedEdgeId: null,
  connectingSourceId: null,
  connectingTargetId: null,
  edgeFormatPainterStyle: null,
  nodeTemplatePainterId: null,
  isViewportZooming: false,
  canvasDetailTier: 0,
  ...STYLE_CONFIG_DEFAULTS,
  nodeStyleTemplates: cloneDefaultTemplateLibrary(),
  groupStyleTemplate: cloneDefaultGroupStyleTemplate(),
  roomGrids: {},
  edgeRelations: normalizeEdgeRelationDefinitions(undefined),
  showEdgeRelationLabels: true,
  nodeConnectHandlesEnabled: true,
  roomProfiles: {},
  roomZoomModes: {},
  roomCanvasRulers: {},
  roomNewNodeSizes: {},
  pasteImportNodeSize: null,
  activeZoomMode: DEFAULT_ZOOM_MODE,
}

/**
 * 画布 UI 状态全是运行时镜像 / 由 _config.json hydrate 的工作区配置。
 * 画布 UI 状态全是运行时镜像 / 由 _config.json hydrate 的工作区配置，
 * 不再有任何需要写 localStorage 的用户偏好。
 */
export const useGraphUiStore = create<GraphUiStore>((set) => ({
  ...GRAPH_UI_INITIAL_STATE,
  setSelectedEdgeId: (selectedEdgeId) => set({ selectedEdgeId }),
  setConnectingSourceId: (connectingSourceId) => set({ connectingSourceId }),
  setConnectingTargetId: (connectingTargetId) => set({ connectingTargetId }),
  setEdgeFormatPainterStyle: (edgeFormatPainterStyle) => set({ edgeFormatPainterStyle }),
  setNodeTemplatePainterId: (nodeTemplatePainterId) => set({ nodeTemplatePainterId }),
  setViewportZooming: (isViewportZooming) => set({ isViewportZooming }),
  setCanvasDetailTier: (canvasDetailTier) => set({
    canvasDetailTier: normalizeCanvasDetailTier(canvasDetailTier),
  }),
  setDefaultEdgeStyle: (style) => set((state) => ({
    defaultEdgeStyle: { ...state.defaultEdgeStyle, ...style },
  })),
  replaceDefaultEdgeStyle: (defaultEdgeStyle) => set({ defaultEdgeStyle }),
  setDefaultNodeStyle: (style) => set((state) => ({
    defaultNodeStyle: { ...state.defaultNodeStyle, ...style },
  })),
  replaceDefaultNodeStyle: (defaultNodeStyle) => set({ defaultNodeStyle }),
  setDefaultNodeSize: (size) => set((state) => ({
    defaultNodeSize: { ...state.defaultNodeSize, ...size },
  })),
  replaceDefaultNodeSize: (defaultNodeSize) => set({ defaultNodeSize }),
  setDefaultEditorStyle: (style) => set((state) => ({
    defaultEditorStyle: { ...state.defaultEditorStyle, ...style },
  })),
  replaceDefaultEditorStyle: (defaultEditorStyle) => set({ defaultEditorStyle }),
  setNodeStyleTemplates: (library) => set({
    nodeStyleTemplates: normalizeNodeStyleTemplateLibrary(library),
  }),
  setGroupStyleTemplate: (template) => set({
    groupStyleTemplate: normalizeGroupStyleTemplate(template),
  }),
  setRoomGrid: (roomPath, grid) => set((state) => ({
    roomGrids: { ...state.roomGrids, [roomPath]: normalizeCanvasGridSize(grid) },
  })),
  setEdgeRelations: (edgeRelations) => set({ edgeRelations: normalizeEdgeRelationDefinitions(edgeRelations) }),
  setShowEdgeRelationLabels: (showEdgeRelationLabels) => set({ showEdgeRelationLabels }),
  setNodeConnectHandlesEnabled: (nodeConnectHandlesEnabled) => set({ nodeConnectHandlesEnabled }),
  setRoomProfiles: (roomProfiles) => set({ roomProfiles: normalizeRoomProfiles(roomProfiles) }),
  setRoomZoomModes: (roomZoomModes) => set({ roomZoomModes: normalizeRoomZoomModes(roomZoomModes) }),
  setRoomCanvasRulers: (roomCanvasRulers) => set({
    roomCanvasRulers: normalizeRoomCanvasRulers(roomCanvasRulers),
  }),
  setRoomNewNodeSizes: (roomNewNodeSizes) => set({
    roomNewNodeSizes: normalizeRoomNewNodeSizes(roomNewNodeSizes),
  }),
  setPasteImportNodeSize: (cells) => set({
    pasteImportNodeSize: normalizePasteImportNodeSize(cells),
  }),
  setActiveZoomMode: (activeZoomMode) => set({ activeZoomMode: normalizeZoomMode(activeZoomMode) }),
  resetGraphUi: () => set({ ...GRAPH_UI_INITIAL_STATE }),
}))

/**
 * 非 React 链路（保存 / 新建节点 / 格子 operation）读房间格子尺寸的唯一入口。
 * 房间没被打开过时退回缺省，加载房间后由 loadRoom 用磁盘值覆盖。
 */
export function getRoomGrid(roomPath: string): CanvasGridSize {
  if (!roomPath) return DEFAULT_CANVAS_GRID_SIZE
  return useGraphUiStore.getState().roomGrids[roomPath] ?? DEFAULT_CANVAS_GRID_SIZE
}

/**
 * 非 React 链路读「本房间新建节点占格」的唯一入口；房间没有独立设置时返回 null，
 * 调用方回落到全局 `defaultNodeSize`（老档行为零变化）。
 */
export function getRoomNewNodeCells(roomPath: string): NewNodeCells | null {
  return resolveRoomNewNodeCells(useGraphUiStore.getState().roomNewNodeSizes, roomPath)
}
