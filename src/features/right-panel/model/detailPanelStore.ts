import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import type { FSBTrashTopoDocumentItem } from '../../../core/fs-backend'
import type { TopoDocumentManifestItem } from '../../../core/storage'
import type { DetailSidebarTab } from '../../documents/types/workspaceTypes'

/** 右栏当前展示的是本节点文档还是关联文档；按节点记忆上次选择。 */
export type DetailView = 'own' | 'linked'

interface DetailPanelStore {
  activeDocumentPathsByNodeId: Record<string, string>
  detailSidebarTabsByNodeId: Record<string, DetailSidebarTab>
  detailViewsByNodeId: Record<string, DetailView>
  setDetailViewForNode: (nodeId: string, view: DetailView) => void
  documentListsByNodePath: Record<string, TopoDocumentManifestItem[]>
  trashDocumentListsByNodePath: Record<string, FSBTrashTopoDocumentItem[]>
  setActiveDocumentPathForNode: (nodeId: string, path: string) => void
  setDetailSidebarTabForNode: (nodeId: string, tab: DetailSidebarTab) => void
  setDocumentListForNodePath: (nodePath: string, documents: TopoDocumentManifestItem[]) => void
  setTrashDocumentListForNodePath: (nodePath: string, documents: FSBTrashTopoDocumentItem[]) => void
  clearNodeDocumentCache: (nodePath: string) => void
}

export const useDetailPanelStore = create<DetailPanelStore>()(
  persist(
    (set) => ({
      activeDocumentPathsByNodeId: {},
      detailSidebarTabsByNodeId: {},
      detailViewsByNodeId: {},
      setDetailViewForNode: (nodeId, view) => {
        if (!nodeId) return
        set((state) => ({
          detailViewsByNodeId: { ...state.detailViewsByNodeId, [nodeId]: view },
        }))
      },
      documentListsByNodePath: {},
      trashDocumentListsByNodePath: {},
      setActiveDocumentPathForNode: (nodeId, path) => {
        if (!nodeId) return
        set((state) => ({
          activeDocumentPathsByNodeId: {
            ...state.activeDocumentPathsByNodeId,
            [nodeId]: path,
          },
        }))
      },
      setDetailSidebarTabForNode: (nodeId, tab) => {
        if (!nodeId) return
        set((state) => ({
          detailSidebarTabsByNodeId: {
            ...state.detailSidebarTabsByNodeId,
            [nodeId]: tab,
          },
        }))
      },
      setDocumentListForNodePath: (nodePath, documents) => {
        if (!nodePath) return
        set((state) => ({
          documentListsByNodePath: {
            ...state.documentListsByNodePath,
            [nodePath]: documents,
          },
        }))
      },
      setTrashDocumentListForNodePath: (nodePath, documents) => {
        if (!nodePath) return
        set((state) => ({
          trashDocumentListsByNodePath: {
            ...state.trashDocumentListsByNodePath,
            [nodePath]: documents,
          },
        }))
      },
      clearNodeDocumentCache: (nodePath) => {
        if (!nodePath) return
        set((state) => {
          const { [nodePath]: _documents, ...restDocuments } = state.documentListsByNodePath
          const { [nodePath]: _trashDocuments, ...restTrashDocuments } = state.trashDocumentListsByNodePath
          return {
            documentListsByNodePath: restDocuments,
            trashDocumentListsByNodePath: restTrashDocuments,
          }
        })
      },
    }),
    {
      name: 'topomind-detail-panel-storage',
      storage: createJSONStorage(() => localStorage),
      version: 1,
      // 旧版本把节点侧栏标签持久化为 'toc'（目录）或 'attachments'（附件列表）。
      // 这两个 tab 都已移除，升级时统一归一成 'documents'，避免侧栏显示空白。
      migrate: (persisted: unknown) => {
        type PersistedShape = {
          state: {
            activeDocumentPathsByNodeId: Record<string, string>
            detailSidebarTabsByNodeId: Record<string, string>
          }
          version: number
        }
        if (!persisted || typeof persisted !== 'object') {
          return persisted as PersistedShape
        }
        const data = persisted as { state?: { detailSidebarTabsByNodeId?: Record<string, string> } }
        const tabs = data.state?.detailSidebarTabsByNodeId
        if (tabs && typeof tabs === 'object') {
          const nextTabs: Record<string, string> = { ...tabs }
          for (const key of Object.keys(nextTabs)) {
            if (nextTabs[key] === 'toc' || nextTabs[key] === 'attachments') nextTabs[key] = 'documents'
          }
          data.state = { ...data.state, detailSidebarTabsByNodeId: nextTabs }
        }
        return persisted as PersistedShape
      },
      partialize: (state) => ({
        activeDocumentPathsByNodeId: state.activeDocumentPathsByNodeId,
        detailSidebarTabsByNodeId: state.detailSidebarTabsByNodeId,
        detailViewsByNodeId: state.detailViewsByNodeId,
      }),
    }
  )
)
