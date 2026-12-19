import { createContext, useContext, useMemo } from 'react'
import { createDbStorageBackend } from './db'
import { createStore, type Store as StoreType, type StorageBackend } from './service'

const StorageContext = createContext<StoreType | null>(null)

export interface StorageProviderProps {
  children: React.ReactNode
  backend?: StorageBackend
  /**
   * 当前工作目录读取器（由入口层注入，值在每次调用时读取）。
   *
   * 为什么由外部注入而不是在这里 import workspaceStore：`core` 是基础设施层，
   * 不允许反向依赖 `stores`。入口 `src/main.tsx` 是组合根，负责把两者接起来。
   */
  getWorkDir: () => string | null
}

export function StorageProvider({ children, backend, getWorkDir }: StorageProviderProps) {
  const store = useMemo(() => createStore(backend ?? createDbStorageBackend(getWorkDir)), [backend, getWorkDir])
  return <StorageContext.Provider value={store}>{children}</StorageContext.Provider>
}

export function useStorage() {
  const store = useContext(StorageContext)
  if (!store) throw new Error('useStorage must be used within StorageProvider')
  return store
}
