/**
 * 设置页面（工作目录选择）
 * 对应原 WorkDirPage.vue
 */
import { memo, useState, useEffect } from 'react'
import { useStorage } from '../../core/storage'
import { usePlatform } from '../../hooks/usePlatform'
import { logAction } from '../../core/log-backend'
import { enterHome } from '../../application/workspace/appFlow'
import { getRecentWorkspaces, getLastWorkspace, RecentWorkspace } from '../../core/workspace-cache'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { History } from 'lucide-react'
import { EmptyState } from '../../shared/ui/EmptyState'

export default memo(function SetupPage() {
  const storage = useStorage()
  const platform = usePlatform()
  const skipAutoLoad = useWorkspaceStore((s) => s.skipAutoLoad)

  const [message, setMessage] = useState('')
  const [isError, setIsError] = useState(false)
  const [recentWorkspaces, setRecentWorkspaces] = useState<RecentWorkspace[]>([])
  const [isAutoLoading, setIsAutoLoading] = useState(!skipAutoLoad)

  useEffect(() => {
    async function autoLoad() {
      if (skipAutoLoad) {
        setRecentWorkspaces(getRecentWorkspaces())
        setIsAutoLoading(false)
        return
      }
      
      const lastWorkspace = getLastWorkspace()
      if (lastWorkspace) {
        try {
          const res = await storage.isValidVault(lastWorkspace)
          if (res?.valid) {
            await enterHome(lastWorkspace)
            return // Successfully entered, component will unmount
          }
          // 自动加载失败必须让用户看见原因；静默删掉最近记录会让「打开没反应」无从排查。
          setIsError(true)
          setMessage(res?.error || '上次打开的工作目录已失效，请重新选择')
        } catch (e) {
          setIsError(true)
          setMessage((e as { message?: string })?.message || '自动打开上次工作目录失败')
        }
        // 最近记录保留：让用户看到原路径、可手动重试或删除，不在这里偷偷改 localStorage。
      }
      setIsAutoLoading(false)
      setRecentWorkspaces(getRecentWorkspaces())
    }
    autoLoad()
  }, [storage, skipAutoLoad])

  async function openWorkspace(path: string) {
    setMessage('')
    setIsError(false)
    try {
      const res = await storage.isValidVault(path)
      if (!res?.valid) {
        setIsError(true)
        setMessage(res?.error || '不是有效的工作目录')
        return
      }
      await enterHome(path)
    } catch (e) {
      setIsError(true)
      setMessage((e as { message?: string })?.message || '打开工作目录失败')
    }
    // 与 autoLoad 同口径：失败一律只报错，不删最近记录。
    // 临时性异常（IPC 超时 / 磁盘瞬时不可用）也不该让用户丢掉一条有效路径。
  }

  async function pickExisting() {
    setMessage('')
    setIsError(false)
    try {
      const picked = await platform.selectDirectory()
      if (!picked?.valid) {
        logAction('workspace.select', 'SetupPage', {
          result: 'cancelled',
          reason: picked?.error || '用户取消',
        })
        return
      }
      logAction('workspace.select', 'SetupPage', { selectedPath: picked.nodePath })
      await openWorkspace(picked.nodePath!)
    } catch (e) {
      setIsError(true)
      setMessage((e as { message?: string })?.message || '打开工作目录失败')
      logAction('workspace.open_failed', 'SetupPage', { error: (e as Error)?.message || String(e) })
    }
  }

  async function createNew() {
    setMessage('')
    try {
      const picked = await platform.selectDirectory()
      if (!picked?.valid) {
        logAction('workspace.select', 'SetupPage', {
          result: 'cancelled',
          reason: picked?.error || '用户取消',
        })
        setIsError(true)
        setMessage(picked?.error || '请选择一个空目录作为新的工作目录')
        return
      }
      logAction('workspace.select', 'SetupPage', { selectedPath: picked.nodePath })
      const res = await storage.createWorkDir(picked.nodePath!)
      if (!res?.valid) {
        setIsError(true)
        setMessage(res?.error || '创建工作目录失败')
        logAction('workspace.create_failed', 'SetupPage', {
          nodePath: picked.nodePath,
          error: res?.error || '创建工作目录失败',
        })
        return
      }
      await enterHome(picked.nodePath!)
    } catch (e) {
      setIsError(true)
      setMessage((e as { message?: string })?.message || '创建工作目录失败')
      logAction('workspace.create_failed', 'SetupPage', { error: (e as Error)?.message || String(e) })
    }
  }

  if (isAutoLoading) {
    return (
      <div id="setup-page" className="absolute inset-0 w-full h-full min-h-0 bg-[var(--color-bg-app)] flex items-center justify-center overflow-hidden">
        <div className="text-[var(--color-text-muted)] text-[length:var(--font-size-md)]">正在加载工作区...</div>
      </div>
    )
  }

  return (
    <div id="setup-page" className="absolute inset-0 w-full h-full min-h-0 bg-[var(--color-bg-app)] flex items-center justify-center overflow-hidden">
      <div className="relative bg-[var(--color-surface)] border border-[var(--color-border-subtle)] rounded-2xl p-10 w-[640px] max-w-[90vw] shadow-[var(--shadow-lg)] flex flex-col gap-8 transition-all duration-300">
        
        {/* Header Section */}
        <div className="flex items-center gap-4">
          <div className="w-12 h-12 rounded-xl bg-[var(--color-primary)] flex items-center justify-center shadow-sm">
            <img src="./icon.svg" alt="Logo" className="w-7 h-7 filter brightness-0 invert drop-shadow-sm" />
          </div>
          <div>
            <h1 className="text-[var(--color-text-primary)] text-[26px] font-bold m-0 mb-1 tracking-tight">TopoMind</h1>
            <p className="text-[var(--color-text-muted)] text-[length:var(--font-size-lg)] m-0 font-medium">选择或创建一个工作空间，开启你的知识图谱</p>
          </div>
        </div>
        
        {/* Content Section */}
        <div className="flex gap-8 h-[220px]">
          {/* 左侧：操作区 */}
          <div className="flex-[0.8] flex flex-col gap-4">
            <h2 className="text-[length:var(--font-size-base)] font-bold text-[var(--color-text-muted)] uppercase tracking-wider m-0 mb-1">快速开始</h2>
            <button 
              className="h-12 px-5 border border-transparent rounded-xl bg-[var(--color-primary)] cursor-pointer text-[length:var(--font-size-lg)] text-[var(--color-text-inverse)] transition-all duration-200 font-medium hover:bg-[var(--color-primary-hover)] hover:shadow-md flex items-center gap-3 group" 
              onClick={pickExisting}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" className="opacity-80 group-hover:opacity-100 transition-opacity">
                <path d="M4 4H10L12 6H20C21.1 6 22 6.9 22 8V18C22 19.1 21.1 20 20 20H4C2.9 20 2 19.1 2 18V6C2 4.9 2.9 4 4 4Z" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
              打开现有空间
            </button>
            <button 
              className="h-12 px-5 border border-[var(--color-border)] rounded-xl bg-[var(--color-surface)] cursor-pointer text-[length:var(--font-size-lg)] text-[var(--color-text-secondary)] transition-all duration-200 font-medium hover:bg-[var(--color-hover-bg)] hover:text-[var(--color-primary)] hover:border-[var(--color-border-strong)] flex items-center gap-3 group" 
              onClick={createNew}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" className="text-[var(--color-text-muted)] group-hover:text-[var(--color-primary)] transition-colors">
                <path d="M12 5V19M5 12H19" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
              创建新空间
            </button>
          </div>

          {/* 分割线 */}
          <div className="w-px bg-gradient-to-b from-transparent via-[var(--color-border-subtle)] to-transparent h-full"></div>

          {/* 右侧：最近使用 */}
          <div className="flex-[1.2] flex flex-col gap-3 h-full min-w-0">
            <h2 className="text-[length:var(--font-size-base)] font-bold text-[var(--color-text-muted)] uppercase tracking-wider m-0 mb-1">最近打开</h2>
            {recentWorkspaces.length > 0 ? (
              <div className="flex flex-col gap-2 overflow-y-auto pr-2 pb-2 h-full custom-scrollbar">
                {recentWorkspaces.map(ws => {
                  const parts = ws.path.split(/[/\\]/);
                  const folderName = parts.pop() || ws.path;
                  const parentPath = parts.join('/');
                  
                  return (
                    <button 
                      key={ws.path}
                      className="flex flex-col items-start px-4 py-3 rounded-xl border border-[var(--color-border-light)] bg-[var(--color-surface)] cursor-pointer transition-all duration-200 hover:bg-[var(--color-hover-bg)] hover:border-[var(--color-border-strong)] hover:shadow-sm text-left group"
                      onClick={() => openWorkspace(ws.path)}
                      title={ws.path}
                    >
                      <div className="flex items-center gap-2.5 w-full">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" className="text-[var(--color-text-muted)] group-hover:text-[var(--color-primary)] transition-colors shrink-0">
                          <path d="M4 4H10L12 6H20C21.1 6 22 6.9 22 8V18C22 19.1 21.1 20 20 20H4C2.9 20 2 19.1 2 18V6C2 4.9 2.9 4 4 4Z" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                        </svg>
                        <span className="text-[length:var(--font-size-lg)] text-[var(--color-text-primary)] font-semibold truncate">
                          {folderName}
                        </span>
                      </div>
                      <span className="text-[length:var(--font-size-sm)] text-[var(--color-text-muted)] truncate mt-1 w-full pl-[26px] font-mono opacity-70">
                        {parentPath || '/'}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <EmptyState
                bordered
                size="sm"
                className="flex-1 justify-center"
                icon={<History className="h-4 w-4" />}
                title="暂无最近记录"
              />
            )}
          </div>
        </div>

        {message && (
          <div className={`absolute left-0 right-0 -bottom-8 text-[length:var(--font-size-md)] font-medium text-center transition-all duration-300 ${isError ? 'text-[var(--color-danger)]' : 'text-[var(--color-success)]'}`}>
            {message}
          </div>
        )}
      </div>
    </div>
  )
})
