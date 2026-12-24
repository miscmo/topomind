/**
 * 首页：知识库列表
 */
import { useState } from 'react'
import { Plus, Book, Trash2 } from 'lucide-react'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { useHomeKnowledgeBases, type KBItem } from './model/useHomeKnowledgeBases'
import { useHomeCreateKB } from './model/useHomeCreateKB'
import { CreateKBDialog } from './components/CreateKBDialog'
import { KBSettingsDialog } from './components/KBSettingsDialog'
import { KnowledgeBaseGrid } from './components/KnowledgeBaseGrid'
import { TrashDialog } from './components/TrashDialog'
import { EmptyState } from '../../shared/ui/EmptyState'
import { TM_UI } from '../../shared/ui/controlStyles'

export default function HomePage() {
  const currentWorkDir = useWorkspaceStore((s) => s.currentWorkDir)
  const [message, setMessage] = useState('')
  const [messageError, setMessageError] = useState(false)
  const {
    loading,
    kbs,
    openKB,
    refreshKBList,
    reorderKBs,
  } = useHomeKnowledgeBases({
    currentWorkDir,
    setMessage,
    setMessageError,
  })
  const {
    showCreateSheet,
    createName,
    createLoading,
    createError,
    setCreateName,
    setCreateError,
    openCreateSheet,
    closeCreateSheet,
    handleCreateKB,
  } = useHomeCreateKB({ refreshKBList })
  const [settingsKB, setSettingsKB] = useState<KBItem | null>(null)
  const [showTrashDialog, setShowTrashDialog] = useState(false)

  return (
    <div id="home-modal" className="flex h-full w-full flex-col overflow-hidden bg-background">
      {/* 知识库列表 */}
      <div className="flex-1 overflow-y-auto bg-background p-8 md:p-12 relative">
        <div className="mx-auto w-full max-w-7xl">
          {loading && (
            <div className="tm-fade-enter absolute inset-0 z-50 flex items-center justify-center bg-[color-mix(in_srgb,var(--color-bg-app)_50%,transparent)]">
              <div className="h-6 w-6 animate-spin rounded-full border-2 border-primary border-t-transparent"></div>
              <span className="ml-3 text-sm font-medium text-muted-foreground">加载中...</span>
            </div>
          )}

          <div className="mb-8 flex items-center justify-between">
            <h1 className="text-[length:var(--font-size-hero)] font-bold tracking-tight text-foreground">我的知识库</h1>
            
            <div className="flex items-center gap-3">
              <button
                onClick={() => setShowTrashDialog(true)}
                className={TM_UI.buttonXl}
              >
                <Trash2 className="h-4 w-4" />
                回收站
              </button>
              <button
                onClick={openCreateSheet}
                className={TM_UI.buttonPrimaryXl}
              >
                <Plus className="h-4 w-4" />
                新建
              </button>
            </div>
          </div>
          
          {message && (
            <div className={`mb-6 rounded-lg px-4 py-3 text-sm ${messageError ? 'bg-[var(--color-danger-soft)] text-[color:var(--color-danger)]' : 'bg-[var(--color-success-soft)] text-[color:var(--color-success)]'}`}>
              {message}
            </div>
          )}
          
          {!loading && kbs.length === 0 ? (
            <EmptyState
              size="lg"
              className="min-h-[360px]"
              icon={<Book className="h-10 w-10" strokeWidth={1.5} />}
              title="暂无知识库"
              description="创建第一个知识库，开始梳理你的知识关系。"
              action={
                <button
                  onClick={openCreateSheet}
                  className={TM_UI.buttonPrimary2xl}
                >
                  <Plus className="h-4 w-4" />
                  新建知识库
                </button>
              }
            />
          ) : (
            <KnowledgeBaseGrid
              kbs={kbs}
              onOpenKB={openKB}
              onOpenSettings={setSettingsKB}
              onReorder={reorderKBs}
            />
          )}
        </div>
      </div>

      <CreateKBDialog
        visible={showCreateSheet}
        name={createName}
        loading={createLoading}
        error={createError}
        onNameChange={setCreateName}
        onErrorClear={() => setCreateError('')}
        onClose={closeCreateSheet}
        onSubmit={handleCreateKB}
      />

      <KBSettingsDialog
        visible={!!settingsKB}
        kb={settingsKB}
        onClose={() => setSettingsKB(null)}
        refreshKBList={refreshKBList}
      />

      <TrashDialog
        visible={showTrashDialog}
        onClose={() => setShowTrashDialog(false)}
        refreshKBList={refreshKBList}
      />
    </div>
  )
}
