/**
 * TopoMind React 根组件
 * Tab-based routing: home tab + multiple KB tabs
 * Monitor window via hash (#/monitor) renders independently
 */
import { memo, useEffect, lazy, Suspense, useState } from 'react'
import { ReactFlowProvider } from '@xyflow/react'
const SetupPage = lazy(() => import('./features/setup/SetupPage'))
const PromptModal = lazy(() => import('./shared/ui/PromptModal/PromptModal').then(m => ({ default: m.PromptModal })))
const ConfirmModal = lazy(() => import('./shared/ui/ConfirmModal/ConfirmModal').then(m => ({ default: m.ConfirmModal })))
const ShortcutsDialog = lazy(() => import('./features/settings/ShortcutsDialog').then(m => ({ default: m.ShortcutsDialog })))
// HTML 卡片源码面板：只读（看源码 / 看摘要 / 回滚），没有 target 时恒返回 null，
// 因此常驻挂载在根层即可；状态源是全局单例，不随知识库标签页隔离。
const HtmlCardSourcePanel = lazy(() => import('./features/documents/HtmlCardDocument/HtmlCardSourcePanel').then(m => ({ default: m.HtmlCardSourcePanel })))
const CustomTitleBar = lazy(() => import('./features/layout/CustomTitleBar/CustomTitleBar'))
import { useTabStore } from './stores/tabs/tabStore'
import { useWorkspaceStore } from './stores/workspaceStore'
import { GraphStoreProvider } from './stores/graphStore'
import { executeCommand } from './application/commands'
import './core/close-guard'
import { resetClientSession } from './core/session-reset'
import { PluginViewHost } from './plugins'
import { useConfigBootstrap } from './application/config'
import { LearningTrackerProvider } from './features/learning-tracker/LearningTrackerProvider'
import { ErrorBoundary } from './features/layout/ErrorBoundary'
import { Toaster } from './shared/ui/Toaster/Toaster'
import { installViewportScrollGuard } from './core/viewportScrollGuard'
import { LinkDocumentDialog } from './features/graph/components/LinkDocumentDialog'
import NavRail from './features/layout/NavRail/NavRail'
import DebugHudHost from './features/debug/DebugHudHost'
import { HOST_VIEW_IDS } from './features/layout/NavRail/navModel'
import { isHomeKBListReady, onHomeKBListReady } from './features/kb/model/homeKBListReady'

const HomePage = lazy(() => import('./features/kb/HomePage'))
const GraphPage = lazy(() => import('./features/graph/GraphPage'))
/**
 * 【首次开库加载预热 2026-12-12】与 GraphPage 同一个 lazy chunk，但在首屏
 * 空闲期就挂载：把画布 chunk 的解析求值和启动归位结算从「用户第一次点知识库」
 * 搬到启动后的空闲期。冷启动实测里这两笔成本与 room_load 撞在同一帧，
 * 让只有 22 个节点的房间被记成 1930ms（readMs 1925、applyMs 5）。
 */
const StartupGraphWarmup = lazy(() => import('./features/graph/GraphPage').then(m => ({ default: m.StartupGraphWarmup })))
const SettingsPage = lazy(() => import('./features/settings/SettingsPage'))
const ProfilePage = lazy(() => import('./features/settings/ProfilePage'))

type IdleCapableWindow = Window & {
  requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number
  cancelIdleCallback?: (handle: number) => void
}
/** 首页列表已就绪、但主线程一直没空闲时的兜底；后台标签页节流时也不会饿死预热。 */
const GRAPH_WARMUP_IDLE_TIMEOUT_MS = 1200

export default memo(function App() {
  const initHomeTab = useTabStore((s) => s.initHomeTab)
  const tabs = useTabStore((s) => s.tabs)
  const activeTabId = useTabStore((s) => s.activeTabId)
  const view = useWorkspaceStore((s) => s.view)
  useConfigBootstrap()

  useEffect(() => { initHomeTab() }, [])

  // 窗口不应整体滚动；一旦根层被程序化滚动（scrollIntoView/focus/滚动锚定）立即复位
  useEffect(() => installViewportScrollGuard(), [])

  useEffect(() => {
    function onResetSession() { resetClientSession() }
    window.electronAPI?.on('app:reset-session', onResetSession)
    return () => {
      window.electronAPI?.off('app:reset-session', onResetSession)
    }
  }, [])

  useEffect(() => {
    function onMenuAction(...args: unknown[]) {
      const action = args[0]
      if (typeof action !== 'string') {
        return
      }

      void executeCommand(action).catch((error) => {
        console.error(`Failed to execute menu command: ${action}`, error)
      })
    }
    window.electronAPI?.on('app:menu-action', onMenuAction)
    return () => {
      window.electronAPI?.off('app:menu-action', onMenuAction)
    }
  }, [])

  const activeTab = tabs.find((t) => t.id === activeTabId)
  const isSetup = view === 'setup'
  const activeSecondaryViewId = activeTab?.type === 'secondary-view' ? activeTab.viewId : null

  // 首页知识库列表就绪 + 首屏空闲才发起预热：不能和列表加载 / 封面读取抢主线程。
  // 用户若在预热开始前就点开知识库，GraphPage 自己仍会完成结算（in-flight 复用），
  // 行为与改动前一致，只是拿不到这笔提前量。
  const [homeKBListReady, setHomeKBListReady] = useState(isHomeKBListReady)
  useEffect(() => onHomeKBListReady(() => setHomeKBListReady(true)), [])

  const [graphWarmupReady, setGraphWarmupReady] = useState(false)
  useEffect(() => {
    if (isSetup || !homeKBListReady) return
    const win = window as IdleCapableWindow
    if (typeof win.requestIdleCallback === 'function') {
      const handle = win.requestIdleCallback(
        () => setGraphWarmupReady(true),
        { timeout: GRAPH_WARMUP_IDLE_TIMEOUT_MS },
      )
      return () => { win.cancelIdleCallback?.(handle) }
    }
    const timer = window.setTimeout(() => setGraphWarmupReady(true), GRAPH_WARMUP_IDLE_TIMEOUT_MS)
    return () => window.clearTimeout(timer)
  }, [isSetup, homeKBListReady])

  return (
    // 最外层兜底：即使各区域都有自己的边界，这里仍能接住漏网的错误，避免白屏
    <ErrorBoundary label="应用">
      <LearningTrackerProvider>
        <div className="relative w-full h-full min-h-0 flex flex-col bg-[var(--color-bg-app)] overflow-hidden">
          <Suspense fallback={null}>
            <ConfirmModal />
            <PromptModal />
            <ShortcutsDialog />
            <LinkDocumentDialog />
            <HtmlCardSourcePanel />
            {!isSetup && graphWarmupReady && <StartupGraphWarmup />}
          </Suspense>
          <Toaster />
          {/* P6 Debug HUD：应用内最顶层浮窗，挂在根层避免被视图容器裁剪；未开启时不加载 chunk。 */}
          <DebugHudHost />
          <div aria-hidden="true" className="tm-window-lining tm-window-lining--right" />
          <div aria-hidden="true" className="tm-window-lining tm-window-lining--bottom" />
          {isSetup ? (
            <Suspense fallback={null}>
              <CustomTitleBar mode="setup" />
              <div className="relative flex-1 min-h-0 overflow-hidden">
                <div className="tm-window-content">
                  <SetupPage />
                </div>
              </div>
            </Suspense>
          ) : (
            <div className="relative w-full h-full min-h-0 flex flex-col bg-[var(--titlebar-bg)] overflow-hidden">
              <Suspense fallback={null}>
                <CustomTitleBar mode="workspace" />
              </Suspense>
              {/* overflow-clip（不是 hidden）：该容器只负责裁剪，必须**不可滚动**。
                  一旦它被滚动（scrollIntoView / 滚动锚定等程序化滚动都会带动
                  overflow:hidden 的容器），图谱 + 右栏 + 编辑器状态栏会作为整体
                  上移、底部露白，且无法用滚轮滚回。 */}
              <div className="relative w-full flex-1 min-h-0 overflow-clip bg-[var(--color-surface)]">
                {/* 衬边内缘就是内容区的新右/下边界：视图、右栏、导航层都挂在这层里，
                    改 --window-inner-lining 时所有贴边控件自动让位，不需要逐个补偏移。 */}
                <div className="tm-window-content">
                  <div
                    data-tm-app-view="home"
                    className="absolute inset-0 transition-opacity duration-120 ease-in-out"
                    inert={activeTab?.type === 'home' ? undefined : true}
                    style={{
                      visibility: activeTab?.type === 'home' ? 'visible' : 'hidden',
                      opacity: activeTab?.type === 'home' ? 1 : 0,
                      pointerEvents: activeTab?.type === 'home' ? 'auto' : 'none',
                      zIndex: activeTab?.type === 'home' ? 5 : -1,
                    }}
                  >
                    <Suspense fallback={<div className="w-full h-full flex items-center justify-center bg-[var(--color-surface)] text-[var(--color-text-muted)] text-[length:var(--font-size-md)]">加载首页中...</div>}>
                      <ErrorBoundary label="首页">
                        <HomePage />
                      </ErrorBoundary>
                    </Suspense>
                  </div>
                  <div
                    data-tm-app-view="secondary"
                    className="absolute inset-0 transition-opacity duration-120 ease-in-out"
                    inert={activeTab?.type === 'secondary-view' ? undefined : true}
                    style={{
                      visibility: activeTab?.type === 'secondary-view' ? 'visible' : 'hidden',
                      opacity: activeTab?.type === 'secondary-view' ? 1 : 0,
                      pointerEvents: activeTab?.type === 'secondary-view' ? 'auto' : 'none',
                      background:
                        activeSecondaryViewId === 'learning.statistics'
                          ? 'var(--color-bg-app)'
                          : 'var(--color-surface)',
                      zIndex: activeTab?.type === 'secondary-view' ? 10 : -1,
                    }}
                  >
                    {activeSecondaryViewId && (
                      <Suspense fallback={<div className="w-full h-full flex items-center justify-center bg-[var(--color-surface)] text-[var(--color-text-muted)] text-[length:var(--font-size-md)]">加载页面中...</div>}>
                        <ErrorBoundary label="二级视图页面" resetKeys={[activeSecondaryViewId]}>
                          {activeSecondaryViewId === HOST_VIEW_IDS.settings ? (
                            <SettingsPage />
                          ) : activeSecondaryViewId === HOST_VIEW_IDS.profile ? (
                            <ProfilePage />
                          ) : (
                            <PluginViewHost viewId={activeSecondaryViewId} />
                          )}
                        </ErrorBoundary>
                      </Suspense>
                    )}
                  </div>
                  {tabs.filter(t => t.type === 'kb').map(tab => (
                    <div
                      key={tab.id}
                      data-tm-app-view="kb"
                      className="absolute inset-0 transition-opacity duration-120 ease-in-out"
                      inert={activeTabId === tab.id ? undefined : true}
                      style={{
                        visibility: activeTabId === tab.id ? 'visible' : 'hidden',
                        opacity: activeTabId === tab.id ? 1 : 0,
                        pointerEvents: activeTabId === tab.id ? 'auto' : 'none',
                        // 【2026-12-16】这里刻意**不能**用 `content-visibility: hidden`。
                        // 它会连带跳过子树的 layout：xyflow 的 ResizeObserver 读到 0×0，
                        // `onlyRenderVisibleElements` 于是把整张画布的节点全部裁掉 →
                        // 节点组件（含 HTML 卡片的跨源 iframe）被 React 真实卸载。
                        // GUI 实测：切走 2ms 内 iframe 全部从 DOM 消失，切回要 125ms 才全部
                        // 重建，且是全新元素 —— 卡片内部状态全丢、srcdoc 重新解析、重新读盘。
                        // `visibility: hidden` 已足够让 Chromium 跳过绘制，同时保留 layout，
                        // 节点与 iframe 原地存活，切回零重建。
                        zIndex: activeTabId === tab.id ? 5 : -1,
                      }}
                    >
                      <Suspense fallback={<div className="w-full h-full flex items-center justify-center bg-[var(--color-surface)] text-[var(--color-text-muted)] text-[length:var(--font-size-md)]">加载知识库中...</div>}>
                        {/* 按标签页隔离：所有标签页是常驻挂载的，单个标签页崩溃不应带走整个应用 */}
                        <ErrorBoundary label={`知识库标签页「${tab.label || tab.kbPath || tab.id}」`} resetKeys={[tab.id, activeTabId === tab.id]}>
                          <ReactFlowProvider>
                            <GraphStoreProvider>
                              <GraphPage tabId={tab.id} isActive={activeTabId === tab.id} />
                            </GraphStoreProvider>
                          </ReactFlowProvider>
                        </ErrorBoundary>
                      </Suspense>
                    </div>
                  ))}
                  {/* 全局导航层：App 层单例，多知识库标签页常驻挂载也只渲染一次。
                      【2026-12-10】它不再覆盖内容：展开时所有视图容器（含画布标签页，
                      带 data-tm-app-view）统一让出一个 rail 宽度，内容区被挤压变窄。 */}
                  <NavRail />
                </div>
              </div>
              <div aria-hidden="true" className="tm-window-corner tm-window-corner--top-left" />
              <div aria-hidden="true" className="tm-window-corner tm-window-corner--bottom-right" />
            </div>
          )}
        </div>
      </LearningTrackerProvider>
    </ErrorBoundary>
  )
})
