/**
 * 会话树窗口的开关与视图状态（纯 UI 瞬态，不落盘）。
 *
 * 与 AI 设置共用同一块画布覆盖层，因此两者互斥：打开会话树时先关掉 AI 设置；
 * 反向由 AgentSettingsWindow 挂载时的 effect 负责（组件层 import 两个 store，
 * 避免 store 之间形成循环依赖）。重启后窗口不自动弹出，会话 id 也不存这里 ——
 * 唯一真源是 agentSessionListStore.activeSessionId。
 *
 * 折叠语义（2026-12-02 用户定调）：**折叠只属于分叉点，且只收纳旁路**。
 * 主线链表永远不折叠、不缩进。forkExpanded 只记录用户显式点过的分叉点，
 * 缺省时投影层按「顶层展开到只露旁路头 / 链内折叠」处理；branchPage 的 key
 * 是 `${forkId}:${headId}`，缺省 1 条，每次「查看更多」+10。
 */
import { create } from 'zustand'
import { useAgentSettingsWindowStore } from './agentSettingsWindowStore'
import {
  SESSION_TREE_INITIAL_VISIBLE, SESSION_TREE_PAGE_SIZE,
  type SessionTreeFilterId, type SessionTreeViewId,
} from '../sessionTree/model/sessionTreeProjection'
import type { LaneMode } from '../sessionTree/model/laneLayout'

interface SessionTreeWindowState {
  open: boolean
  activeView: SessionTreeViewId
  filter: SessionTreeFilterId
  query: string
  forkExpanded: Record<string, boolean>
  branchPage: Record<string, number>
  selectedId: string | null
  showRawJson: boolean
  /** lane 视图：混合（当前路径完整高度）/ 轨道（全部压成细条）。 */
  laneMode: LaneMode
  /** lane 视图的视觉 checkout：只改 headPath 与列分配，绝不写盘、绝不改真实会话。 */
  previewHeadId: string | null
  openWindow: () => void
  closeWindow: () => void
  toggleWindow: () => void
  setActiveView: (view: SessionTreeViewId) => void
  setFilter: (filter: SessionTreeFilterId) => void
  setQuery: (query: string) => void
  toggleFork: (key: string, expanded: boolean) => void
  showMore: (key: string) => void
  setSelectedId: (id: string | null) => void
  setShowRawJson: (value: boolean) => void
  setLaneMode: (mode: LaneMode) => void
  setPreviewHeadId: (id: string | null) => void
  resetTreeUi: () => void
}

export const useSessionTreeWindowStore = create<SessionTreeWindowState>((set, get) => ({
  open: false,
  activeView: 'tree',
  filter: 'all',
  query: '',
  forkExpanded: {},
  branchPage: {},
  selectedId: null,
  showRawJson: false,
  laneMode: 'hybrid',
  previewHeadId: null,

  openWindow: () => {
    useAgentSettingsWindowStore.getState().closeWindow()
    set({ open: true })
  },
  closeWindow: () => set({ open: false }),
  toggleWindow: () => {
    if (get().open) {
      set({ open: false })
      return
    }
    useAgentSettingsWindowStore.getState().closeWindow()
    set({ open: true })
  },
  // 预览态只属于 lane 视图：切到别的 tab 立即回到真实 head，避免误以为会话被改过。
  setActiveView: (activeView) => set(
    activeView === 'lane' ? { activeView } : { activeView, previewHeadId: null },
  ),
  setFilter: (filter) => set({ filter }),
  setQuery: (query) => set({ query }),
  toggleFork: (key, expanded) => set((state) => ({
    forkExpanded: { ...state.forkExpanded, [key]: !expanded },
  })),
  showMore: (key) => set((state) => ({
    branchPage: {
      ...state.branchPage,
      [key]: (state.branchPage[key] ?? SESSION_TREE_INITIAL_VISIBLE) + SESSION_TREE_PAGE_SIZE,
    },
  })),
  setSelectedId: (selectedId) => set({ selectedId, showRawJson: false }),
  setShowRawJson: (showRawJson) => set({ showRawJson }),
  setLaneMode: (laneMode) => set({ laneMode }),
  setPreviewHeadId: (previewHeadId) => set({ previewHeadId }),
  resetTreeUi: () => set({
    forkExpanded: {}, branchPage: {}, selectedId: null, showRawJson: false, previewHeadId: null,
  }),
}))
