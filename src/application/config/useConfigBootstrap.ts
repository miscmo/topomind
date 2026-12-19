import { useEffect, useRef, useState } from 'react'
import { useStorage } from '../../core/storage'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { hydrateGraphUiConfig } from './configService'

export function useConfigBootstrap() {
  const storage = useStorage()
  const currentWorkDir = useWorkspaceStore((s) => s.currentWorkDir)
  const view = useWorkspaceStore((s) => s.view)
  const requestSeqRef = useRef(0)
  const [configErrorState, setConfigErrorState] = useState<{ key: string; message: string } | null>(null)
  // 错误按「工作目录 + 视图」归属：切走再切回来，旧目录的错误自然失效，无需在 effect 里同步清空。
  const activeKey = currentWorkDir && view === 'workspace' ? `${currentWorkDir}\u0000${view}` : ''
  const configError = configErrorState && configErrorState.key === activeKey ? configErrorState.message : ''

  useEffect(() => {
    if (!currentWorkDir || view !== 'workspace') return
    const key = `${currentWorkDir}\u0000${view}`
    const requestSeq = ++requestSeqRef.current
    storage.readConfig().then((config) => {
      if (requestSeqRef.current !== requestSeq) return
      hydrateGraphUiConfig(config)
      setConfigErrorState(null)
    }).catch((e) => {
      if (requestSeqRef.current !== requestSeq) return
      setConfigErrorState({ key, message: e instanceof Error ? e.message : String(e) })
    })
    return () => {
      if (requestSeqRef.current === requestSeq) requestSeqRef.current += 1
    }
  }, [currentWorkDir, storage, view])

  return { configError }
}
