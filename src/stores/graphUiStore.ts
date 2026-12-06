import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'
import type { DefaultEdgeStyle, DefaultNodeSize, DefaultNodeStyle, DefaultEditorStyle } from '../types/uiStoreTypes'
import { STYLE_CONFIG_DEFAULTS } from '../domain/style/styleDefaults'
import {
  DEFAULT_CANVAS_GRID_SIZE,
  normalizeCanvasGridSize,
  type CanvasGridSize,
} from '../domain/graph/canvasGrid.ts'
import type { EdgeStylePatch, KnowledgeNodeStyle } from '../types'
import { normalizeEdgeRelationDefinitions, type EdgeRelationDefinition } from '../domain/graph/edgeRelations'
import { normalizeRoomProfiles, type GraphProfileId } from '../domain/graph/graphProfiles'
import {
  DEFAULT_ZOOM_MODE,
  normalizeRoomZoomModes,
  normalizeZoomMode,
  type ZoomMode,
} from '../domain/graph/zoomModes'

interface GraphUiStore {
  showGrid: boolean
  selectedEdgeId: string | null
  connectingSourceId: string | null
  connectingTargetId: string | null
  formatPainterStyle: KnowledgeNodeStyle | null
  /** 连线格式刷：激活时点击连线即把这份样式应用过去（与节点格式刷互斥） */
  edgeFormatPainterStyle: EdgeStylePatch | null
  /**
   * 是否正在缩放（不含平移）。缩放期间大量节点进出视口（实测 2~3 秒可达 1600+ 次
   * mount/unmount），让每个节点都只按最低细节渲染，能把这笔挂载成本压到最小。
   * 只在"开始缩放/结束缩放"各翻转一次，不是每帧变化。
   */
  isViewportZooming: boolean
  defaultEdgeStyle: DefaultEdgeStyle
  defaultNodeStyle: DefaultNodeStyle
  /** 新建节点默认尺寸，语义是「格数」（columns/rows），不再是像素 */
  defaultNodeSize: DefaultNodeSize
  defaultEditorStyle: DefaultEditorStyle
  /** 房间级格子尺寸（roomPath → 格子像素），真源在各房间 _graph.json，这里只是运行时镜像 */
  roomGrids: Record<string, CanvasGridSize>
  nodeBadgeSize: number
  /** 全局连线关系定义（由 _config.json hydrate，不进 localStorage） */
  edgeRelations: EdgeRelationDefinition[]
  /** 是否在连线上显示关系名小标签 */
  showEdgeRelationLabels: boolean
  /** 是否开启节点连线手柄：关闭后节点不显示手柄、画布禁止拉线，缺省 true */
  nodeConnectHandlesEnabled: boolean
  /** 拖动节点时的智能参考线 / 对齐吸附（关闭后完全自由摆放） */
  smartGuidesEnabled: boolean
  /** 房间图型（roomPath → id），由 _config.json hydrate，不进 localStorage */
  roomProfiles: Record<string, GraphProfileId>
  /** 房间缩放模式（roomPath → far/normal），由 _config.json hydrate，不进 localStorage */
  roomZoomModes: Record<string, ZoomMode>
  /** 当前渲染中画布的模式；节点 / 连线这类拿不到 roomKey 的叶子组件只读这一份 */
  activeZoomMode: ZoomMode
  setSelectedEdgeId: (edgeId: string | null) => void
  setConnectingSourceId: (nodeId: string | null) => void
  setConnectingTargetId: (nodeId: string | null) => void
  setFormatPainterStyle: (style: KnowledgeNodeStyle | null) => void
  setEdgeFormatPainterStyle: (style: EdgeStylePatch | null) => void
  setViewportZooming: (isViewportZooming: boolean) => void
  setDefaultEdgeStyle: (style: Partial<DefaultEdgeStyle>) => void
  replaceDefaultEdgeStyle: (style: DefaultEdgeStyle) => void
  setDefaultNodeStyle: (style: Partial<DefaultNodeStyle>) => void
  replaceDefaultNodeStyle: (style: DefaultNodeStyle) => void
  setDefaultNodeSize: (size: Partial<DefaultNodeSize>) => void
  replaceDefaultNodeSize: (size: DefaultNodeSize) => void
  setDefaultEditorStyle: (style: Partial<DefaultEditorStyle>) => void
  replaceDefaultEditorStyle: (style: DefaultEditorStyle) => void
  setRoomGrid: (roomPath: string, grid: CanvasGridSize) => void
  setNodeBadgeSize: (size: number) => void
  setEdgeRelations: (relations: EdgeRelationDefinition[]) => void
  setShowEdgeRelationLabels: (visible: boolean) => void
  setNodeConnectHandlesEnabled: (enabled: boolean) => void
  setSmartGuidesEnabled: (enabled: boolean) => void
  setRoomProfiles: (profiles: Record<string, GraphProfileId>) => void
  setRoomZoomModes: (modes: Record<string, ZoomMode>) => void
  setActiveZoomMode: (mode: ZoomMode) => void
  resetGraphUi: () => void
}

export const GRAPH_UI_INITIAL_STATE: Pick<GraphUiStore, 'showGrid' | 'selectedEdgeId' | 'connectingSourceId' | 'connectingTargetId' | 'formatPainterStyle' | 'edgeFormatPainterStyle' | 'isViewportZooming' | 'defaultEdgeStyle' | 'defaultNodeStyle' | 'defaultNodeSize' | 'defaultEditorStyle' | 'roomGrids' | 'nodeBadgeSize' | 'edgeRelations' | 'showEdgeRelationLabels' | 'nodeConnectHandlesEnabled' | 'smartGuidesEnabled' | 'roomProfiles' | 'roomZoomModes' | 'activeZoomMode'> = {
  showGrid: true,
  selectedEdgeId: null,
  connectingSourceId: null,
  connectingTargetId: null,
  formatPainterStyle: null,
  edgeFormatPainterStyle: null,
  isViewportZooming: false,
  ...STYLE_CONFIG_DEFAULTS,
  roomGrids: {},
  edgeRelations: normalizeEdgeRelationDefinitions(undefined),
  showEdgeRelationLabels: true,
  nodeConnectHandlesEnabled: true,
  smartGuidesEnabled: true,
  roomProfiles: {},
  roomZoomModes: {},
  activeZoomMode: DEFAULT_ZOOM_MODE,
}

export const useGraphUiStore = create<GraphUiStore>()(
  persist(
    (set) => ({
      ...GRAPH_UI_INITIAL_STATE,
      setSelectedEdgeId: (selectedEdgeId) => set({ selectedEdgeId }),
      setConnectingSourceId: (connectingSourceId) => set({ connectingSourceId }),
      setConnectingTargetId: (connectingTargetId) => set({ connectingTargetId }),
      setFormatPainterStyle: (formatPainterStyle) => set({ formatPainterStyle }),
      setEdgeFormatPainterStyle: (edgeFormatPainterStyle) => set({ edgeFormatPainterStyle }),
      setViewportZooming: (isViewportZooming) => set({ isViewportZooming }),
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
      setRoomGrid: (roomPath, grid) => set((state) => ({
        roomGrids: { ...state.roomGrids, [roomPath]: normalizeCanvasGridSize(grid) },
      })),
      setNodeBadgeSize: (nodeBadgeSize) => set({ nodeBadgeSize }),
      setEdgeRelations: (edgeRelations) => set({ edgeRelations: normalizeEdgeRelationDefinitions(edgeRelations) }),
      setShowEdgeRelationLabels: (showEdgeRelationLabels) => set({ showEdgeRelationLabels }),
      setNodeConnectHandlesEnabled: (nodeConnectHandlesEnabled) => set({ nodeConnectHandlesEnabled }),
      setSmartGuidesEnabled: (smartGuidesEnabled) => set({ smartGuidesEnabled }),
      setRoomProfiles: (roomProfiles) => set({ roomProfiles: normalizeRoomProfiles(roomProfiles) }),
      setRoomZoomModes: (roomZoomModes) => set({ roomZoomModes: normalizeRoomZoomModes(roomZoomModes) }),
      setActiveZoomMode: (activeZoomMode) => set({ activeZoomMode: normalizeZoomMode(activeZoomMode) }),
      resetGraphUi: () => set({ ...GRAPH_UI_INITIAL_STATE }),
    }),
    {
      name: 'topomind-graph-ui-storage',
      storage: createJSONStorage(() => localStorage),
      // 缩略图显隐 / 尺寸偏好已随组件下线；这里只持久化仍存在的用户设置。
      partialize: (state) => ({
        smartGuidesEnabled: state.smartGuidesEnabled,
      }),
    }
  )
)

/**
 * 非 React 链路（保存 / 新建节点 / 格子 operation）读房间格子尺寸的唯一入口。
 * 房间没被打开过时退回缺省，加载房间后由 loadRoom 用磁盘值覆盖。
 */
export function getRoomGrid(roomPath: string): CanvasGridSize {
  if (!roomPath) return DEFAULT_CANVAS_GRID_SIZE
  return useGraphUiStore.getState().roomGrids[roomPath] ?? DEFAULT_CANVAS_GRID_SIZE
}
