import React from 'react'
import { DocumentWorkspaceLayout } from './components/Layout/DocumentWorkspaceLayout'
import type { DetailSidebarTab, TocItem } from './types/workspaceTypes'
import type { TopoDocumentManifestItem, TopoDocumentType } from '../../core/storage'
import { isImportableDocumentType } from '../../core/topoDocumentTypes'
import { topoDocumentIdFromPath } from './types/documentTypes'
import { getTopoDocumentTypeDefinition, getPanelDocumentTypes } from './services/documentTypeRegistry'
import { getDocumentEditorAdapter } from './services/documentEditorRegistry'
import { DocumentStatusBar } from './components/Layout/DocumentStatusBar'
import { useGraphStoreApi } from '../../stores/graphStore'
import { joinRefs } from '../../domain/graph/path-utils'
import { skipNodeSelectEditorMount } from '../../shared/observability/nodeSelectTrace'
import { FilePlus } from 'lucide-react'
import { EmptyState } from '../../shared/ui/EmptyState'

/** 只读导入型文档不接任何写入回调；模块级常量保证引用稳定。 */
const NOOP = () => undefined

interface DocumentEditorHostProps {
  value: unknown
  isDirty: boolean
  isContentLoaded?: boolean
  onChange: (value: unknown) => void
  onSave: () => Promise<void> | void
  attachmentCardPath: string | null
  detailHeader: React.ReactNode
  documentsTabContent?: React.ReactNode
  activeDetailDocumentPath: string
  detailSidebarTab?: DetailSidebarTab
  onDetailSidebarTabChange?: (tab: DetailSidebarTab) => void
  detailSidebarCollapsed: boolean
  detailSidebarFloating?: boolean
  onDetailSidebarCollapsedChange: (collapsed: boolean) => void
  onSidebarHoverChange: (hovered: boolean) => void
  /** 正文 docLink chip 点击：按 docId 在右栏打开目标文档（可跨节点 / 跨房间）。 */
  onOpenDocumentByDocId: (docId: string) => void
  /** 「被引用」侧栏页内容；由右栏按需扫描反向链接后传入。 */
  backlinksTabContent?: React.ReactNode
  onCreateTopoDocument: (type: TopoDocumentType, name: string, parentId?: string | null) => void
  isDetailDocumentBusy?: boolean
  topoDocuments: TopoDocumentManifestItem[]
  nodeId?: string
}

export function DocumentEditorHost({
  value,
  isDirty,
  isContentLoaded = true,
  onChange,
  onSave,
  attachmentCardPath,
  detailHeader,
  documentsTabContent,
  activeDetailDocumentPath,
  detailSidebarTab,
  onDetailSidebarTabChange,
  detailSidebarCollapsed,
  detailSidebarFloating,
  onDetailSidebarCollapsedChange,
  onSidebarHoverChange,
  onOpenDocumentByDocId,
  backlinksTabContent,
  onCreateTopoDocument,
  isDetailDocumentBusy,
  topoDocuments,
  nodeId,
}: DocumentEditorHostProps) {
  const graphStoreApi = useGraphStoreApi()
  const activeTopoDocumentId = topoDocumentIdFromPath(activeDetailDocumentPath)
  const activeTopoDocument = activeTopoDocumentId
    ? topoDocuments.find((item) => item.id === activeTopoDocumentId)
    : undefined
  const shouldRenderNoDocument = !activeTopoDocument
  // 导入型文档只读：隐藏保存状态 / 字数 / 目录等编辑器专属元素，也不参与自动保存。
  const isImportedDocument = activeTopoDocument
    ? isImportableDocumentType(activeTopoDocument.type)
    : false
  const [smartTocItems, setSmartTocItems] = React.useState<TocItem[]>([])
  const [smartTocItemClick, setSmartTocItemClick] = React.useState<((item: TocItem) => void) | null>(null)
  const [smartActiveTocId, setSmartActiveTocId] = React.useState<string | null>(null)
  const [documentStats, setDocumentStats] = React.useState<{ characters: number; words: number; blocks: number } | null>(null)
  // 当前选中块的「最后修改时间」(epoch 毫秒)，由智能文档编辑器上抛，状态栏展示
  const [blockLastModified, setBlockLastModified] = React.useState<number | null>(null)

  const handleSmartTocItemClickReady = React.useCallback((handler: ((item: TocItem) => void) | null) => {
    setSmartTocItemClick(() => handler)
  }, [])

  // node_select 分段归因：与 useDetailDocumentSession 的 currentDocumentKey 同源
  // （cardPath + 文档路径），编辑器挂载后由 adapter 上报 editorMount。
  const nodeSelectDocumentKey = attachmentCardPath && activeDetailDocumentPath
    ? joinRefs(attachmentCardPath, activeDetailDocumentPath)
    : ''
  // 无文档 / 已下线类型（无 adapter）永远不会挂载编辑器：提前结束等待，
  // 避免会话层把首屏等待耗到超时。
  React.useEffect(() => {
    if (!nodeSelectDocumentKey) return
    if (shouldRenderNoDocument || (activeTopoDocument && !getDocumentEditorAdapter(activeTopoDocument.type))) {
      skipNodeSelectEditorMount(nodeSelectDocumentKey)
    }
  }, [nodeSelectDocumentKey, shouldRenderNoDocument, activeTopoDocument])

  if (shouldRenderNoDocument) {
    return (
      <DocumentWorkspaceLayout
        isDirty={false}
        onChange={() => {}}
        onSave={() => {}}
        documentType="detail"
        detailSidebarCollapsed={detailSidebarCollapsed}
        detailSidebarFloating={detailSidebarFloating}
        onDetailSidebarCollapsedChange={onDetailSidebarCollapsedChange}
        onSidebarHoverChange={onSidebarHoverChange}
        detailHeader={detailHeader}
        documentsTabContent={documentsTabContent}
        activeDetailDocumentPath={activeDetailDocumentPath}
        detailSidebarTab={detailSidebarTab}
        onDetailSidebarTabChange={onDetailSidebarTabChange}
        editorContent={(
          <div className="h-full min-h-0 flex items-center justify-center bg-[var(--color-surface)] p-6">
            <EmptyState
              className="max-w-[380px]"
              icon={<FilePlus className="h-6 w-6" />}
              title="当前节点还没有文档"
              description="创建一个智能文档开始记录，也可以新建思维导图。"
              action={
                <>
                {getPanelDocumentTypes().map((type, index) => {
                  const definition = getTopoDocumentTypeDefinition(type)
                  return (
                    <button
                      key={type}
                      type="button"
                      className={index === 0
                        ? 'h-8 px-3 rounded-lg border border-[var(--color-accent)] bg-[var(--color-accent)] text-[color:var(--color-text-inverse)] text-[length:var(--font-size-base)] font-semibold cursor-pointer disabled:opacity-50'
                        : 'h-8 px-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] text-[color:var(--color-text-primary)] text-[length:var(--font-size-base)] font-semibold cursor-pointer disabled:opacity-50 hover:bg-[var(--color-hover-bg)]'}
                      onClick={() => {
                        let initialValue = definition.defaultTitle
                        if (topoDocuments.length === 0 && nodeId) {
                          const node = graphStoreApi.getState().nodesMap.get(nodeId)
                          if (node?.data?.label) {
                            initialValue = node.data.label
                          }
                        }
                        onCreateTopoDocument(type, initialValue)
                      }}
                      disabled={isDetailDocumentBusy}
                    >
                      {index === 0 ? `新建${definition.label}` : definition.label}
                    </button>
                  )
                })}
                </>
              }
            />
          </div>
        )}
      />
    )
  }

  // 旧档 / 旧链接仍可能指向已退场的 flowchart 或没有 adapter 的 container-only 载荷。
  // excalidraw 已有右栏编辑器（独立流程图文档 / 画布白板），其余必须显式给占位，
  // 不能让 render() 打到 undefined。
  const adapter = getDocumentEditorAdapter(activeTopoDocument.type)
  const loadingContent = (
    <div className="h-full min-h-0 flex items-center justify-center bg-[var(--color-surface)] p-6">
      <div className="text-[length:var(--font-size-md)] text-[color:var(--color-text-muted)]">正在加载文档内容...</div>
    </div>
  )
  const retiredContent = (
    <div className="h-full min-h-0 flex flex-col items-center justify-center gap-2 bg-[var(--color-surface)] p-6 text-center">
      <div className="text-[length:var(--font-size-lg)] font-semibold text-[color:var(--color-text-primary)]">该文档类型已下线或仅属于画布容器</div>
      <div className="max-w-[420px] text-[length:var(--font-size-base)] leading-5 text-[color:var(--color-text-muted)]">
        文件仍保留在节点目录中，未被删除或转换；右栏不再提供编辑与重建入口。
      </div>
    </div>
  )
  const editorContent = !adapter
    ? retiredContent
    : !isContentLoaded
      ? loadingContent
      : adapter.render({
          value,
          title: activeTopoDocument.title,
          onChange,
          attachmentCardPath,
          attachmentInsertTargetKey: activeDetailDocumentPath,
          nodeSelectDocumentKey,
          onTocChange: setSmartTocItems,
          onTocItemClickReady: handleSmartTocItemClickReady,
          onTocActiveChange: setSmartActiveTocId,
          onWordCountChange: setDocumentStats,
          onBlockLastModifiedChange: setBlockLastModified,
          onOpenDocumentByDocId,
          documentId: activeTopoDocument.id,
          documentTitle: activeTopoDocument.title,
          documentNodeId: nodeId ?? null,
        })

  return (
    <DocumentWorkspaceLayout
      isDirty={isImportedDocument ? false : isDirty}
      onChange={isImportedDocument ? NOOP : onChange}
      onSave={isImportedDocument ? NOOP : onSave}
      documentType="detail"
      detailSidebarCollapsed={detailSidebarCollapsed}
      detailSidebarFloating={detailSidebarFloating}
      onDetailSidebarCollapsedChange={onDetailSidebarCollapsedChange}
      onSidebarHoverChange={onSidebarHoverChange}
      detailHeader={detailHeader}
      documentsTabContent={documentsTabContent}
      backlinksTabContent={backlinksTabContent}
      activeDetailDocumentPath={activeDetailDocumentPath}
      detailSidebarTab={detailSidebarTab}
      onDetailSidebarTabChange={onDetailSidebarTabChange}
      tocItems={adapter?.hasToc ? smartTocItems : undefined}
      onTocItemClick={adapter?.hasToc ? smartTocItemClick ?? undefined : undefined}
      activeTocId={adapter?.hasToc ? smartActiveTocId : undefined}
      editorContent={editorContent}
      renderStatusBar={isImportedDocument ? undefined : ({ saveStatus, lastSavedAt, saveError }) => (
        <DocumentStatusBar
          stats={adapter?.hasStats ? documentStats : null}
          blockLastModified={adapter?.hasStats ? blockLastModified : null}
          saveStatus={saveStatus}
          saveError={saveError}
          lastSavedAt={lastSavedAt}
        />
      )}
    />
  )
}
