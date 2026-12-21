import { create } from 'zustand'
import type { Tab } from '../../../stores/tabs/tabStore'
import { useTabStore } from '../../../stores/tabs/tabStore'
import { useWorkspaceStore } from '../../../stores/workspaceStore'
import type { RightPanelTab } from '../../../types/uiStoreTypes'
import { topoDocumentIdFromPath } from '@/features/documents/public'
import { useDetailPanelStore } from '../../right-panel/model/detailPanelStore'
import { useRightPanelStore } from '@/stores/rightPanelStore'

export type LearningPageType =
  | 'home'
  | 'kb'
  | 'graph'
  | 'document'
  | 'monitor'
  | 'statistics'
  | 'secondary-view'
  | 'setup'

export interface LearningSessionContext {
  pageType: LearningPageType
  tabId?: string
  tabType?: Tab['type']
  kbPath?: string
  roomPath?: string
  documentId?: string
  /** 业务名称：随会话落盘，学习统计据此展示文档名而不是内部 documentId。 */
  documentTitle?: string
  selectedNodeId?: string
  rightPanelTab?: RightPanelTab
}

interface LearningTrackerContextState {
  selectedNodeIdByTabId: Record<string, string | null>
  setSelectedNodeIdForTab: (tabId: string, nodeId: string | null) => void
  clearTabContext: (tabId: string) => void
}

export const useLearningTrackerContextStore = create<LearningTrackerContextState>((set) => ({
  selectedNodeIdByTabId: {},
  setSelectedNodeIdForTab: (tabId, nodeId) => {
    if (!tabId) return
    set((state) => ({
      selectedNodeIdByTabId: {
        ...state.selectedNodeIdByTabId,
        [tabId]: nodeId,
      },
    }))
  },
  clearTabContext: (tabId) => {
    if (!tabId) return
    set((state) => {
      const { [tabId]: _removed, ...rest } = state.selectedNodeIdByTabId
      return { selectedNodeIdByTabId: rest }
    })
  },
}))

const resolveKbPageType = (
  roomPath: string,
  kbPath: string,
  selectedNodeId: string | null,
  rightPanelCollapsed: boolean,
  rightPanelTab: RightPanelTab,
  documentId: string | null,
): LearningPageType => {
  if (!rightPanelCollapsed && rightPanelTab === 'detail' && selectedNodeId && documentId) {
    return 'document'
  }
  if (roomPath === kbPath) {
    return 'kb'
  }
  return 'graph'
}

/**
 * 用右栏已缓存的文档清单把 documentId 解析成业务标题。
 * 找不到（旧工作区 / 缓存未加载 / 文档已删）时返回 undefined，展示层走「未命名文档」
 * 兜底，绝不把内部 id 显示给用户。
 */
const resolveDocumentTitle = (documentId: string | null): string | undefined => {
  if (!documentId) return undefined
  const lists = useDetailPanelStore.getState().documentListsByNodePath
  for (const documents of Object.values(lists)) {
    const hit = documents.find(item => item.id === documentId)
    if (hit?.title) return hit.title
  }
  return undefined
}

export const resolveLearningSessionContext = (): LearningSessionContext => {
  const { view } = useWorkspaceStore.getState()
  if (view === 'setup') {
    return { pageType: 'setup' }
  }

  const tabState = useTabStore.getState()
  const activeTab = tabState.getActiveTab()
  if (!activeTab) {
    return { pageType: 'home' }
  }

  if (activeTab.type === 'home') {
    return {
      pageType: 'home',
      tabId: activeTab.id,
      tabType: activeTab.type,
    }
  }

  if (activeTab.type === 'secondary-view') {
    const pageType =
      activeTab.viewId === 'monitor.logs'
        ? 'monitor'
        : activeTab.viewId === 'learning.statistics'
          ? 'statistics'
          : 'secondary-view'

    return {
      pageType,
      tabId: activeTab.id,
      tabType: activeTab.type,
    }
  }

  const graphSession = tabState.getGraphSession(activeTab.id)
  const selectedNodeId = useLearningTrackerContextStore.getState().selectedNodeIdByTabId[activeTab.id] ?? null
  const { rightPanelCollapsed, rightPanelTab } = useRightPanelStore.getState()
  const activeDocumentPath = selectedNodeId
    ? (useDetailPanelStore.getState().activeDocumentPathsByNodeId[selectedNodeId] ?? '')
    : ''
  const documentId = topoDocumentIdFromPath(activeDocumentPath)
  const kbPath = graphSession.kbPath || activeTab.kbPath
  const roomPath = graphSession.roomPath || activeTab.currentRoomPath || kbPath
  const documentTitle = resolveDocumentTitle(documentId)

  return {
    pageType: resolveKbPageType(roomPath, kbPath, selectedNodeId, rightPanelCollapsed, rightPanelTab, documentId),
    tabId: activeTab.id,
    tabType: activeTab.type,
    kbPath,
    roomPath,
    documentId: documentId || undefined,
    ...(documentTitle ? { documentTitle } : {}),
    selectedNodeId: selectedNodeId || undefined,
    rightPanelTab,
  }
}
