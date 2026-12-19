import { invokeIpc } from '../../../core/ipc.ts'

// 在 Electron 中通过主进程安全打开外部链接（shell.openExternal），
// 非 Electron（web）环境回退到 window.open，避免直接在当前页面内导航
export function openExternalLink(href: string) {
  if (typeof window !== 'undefined' && window.electronAPI) {
    void invokeIpc('app:openExternal', href)
  } else {
    window.open(href, '_blank', 'noopener,noreferrer')
  }
}
