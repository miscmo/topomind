import { useWorkspaceStore } from '../../stores/workspaceStore'
import { addRecentWorkspace } from '../../core/workspace-cache'
import { invokeIpc } from '../../core/ipc.ts'

export async function enterHome(workDir: string) {
  // 非 Electron 环境没有 preload API：保持旧语义（结果为 undefined → 下方抛进入失败）。
  const result = window.electronAPI ? await invokeIpc('app:enterWorkDir', workDir) : undefined
  if (!result?.ok) {
    throw new Error(result?.error || '进入工作目录失败')
  }
  useWorkspaceStore.getState().setCurrentWorkDir(workDir)
  addRecentWorkspace(workDir)
  useWorkspaceStore.getState().showWorkspace()
}
