import { useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'

import { getPluginManager } from '../bootstrap'
import type { PluginState } from './pluginTypes'

interface PluginViewHostProps {
  viewId: string
  fallbackRender?: () => ReactNode
}

interface PluginViewState {
  status: 'loading' | 'ready' | 'error'
  pluginId?: string
  pluginState?: PluginState
  errorMessage?: string
  lastErrorMessage?: string
  lastFailedAt?: string
  renderer?: (props: { viewId: string; pluginId: string }) => ReactNode
}

function formatFailedAt(value?: string): string | undefined {
  if (!value) {
    return undefined
  }

  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    return value
  }

  return date.toLocaleString('zh-CN', { hour12: false })
}

export function PluginViewHost({ viewId, fallbackRender }: PluginViewHostProps) {
  const manager = useMemo(() => getPluginManager(), [])
  const registry = manager.getRegistry()
  const [retryNonce, setRetryNonce] = useState(0)
  const attemptKey = `${viewId}|${retryNonce}`

  // 当前渲染期状态直接由注册表派生：已绑定渲染器 / 未知视图 / 有兜底渲染都不需要 effect 参与。
  const deriveState = (): PluginViewState => {
    const staticRecord = registry.getStaticView(viewId)
    const runtimeRenderer = registry.getViewRenderer(viewId)
    const diagnostics = staticRecord ? manager.getPluginDiagnostics(staticRecord.pluginId) : undefined

    if (runtimeRenderer && staticRecord) {
      return {
        status: 'ready',
        pluginId: staticRecord.pluginId,
        pluginState: diagnostics?.state,
        renderer: runtimeRenderer,
      }
    }

    if (!staticRecord && fallbackRender) {
      return {
        status: 'ready',
        pluginId: 'host.legacy',
      }
    }

    return {
      status: staticRecord ? 'loading' : 'error',
      pluginId: staticRecord?.pluginId,
      pluginState: diagnostics?.state,
      lastErrorMessage: diagnostics?.lastErrorMessage,
      lastFailedAt: diagnostics?.lastFailedAt,
      errorMessage: staticRecord ? undefined : `Unknown secondary view: ${viewId}`,
    }
  }

  // 异步激活结果按「viewId + retryNonce」归属：换视图 / 重试自动回落到当前注册表派生的状态。
  const [asyncState, setAsyncState] = useState<{ key: string; state: PluginViewState } | null>(null)
  const derivedState = deriveState()
  const state = asyncState && asyncState.key === attemptKey ? asyncState.state : derivedState

  const retryActivation = () => {
    setRetryNonce((value) => value + 1)
  }

  useEffect(() => {
    let disposed = false
    const staticRecord = registry.getStaticView(viewId)
    // 已存在渲染器或视图未注册时无需激活（状态已由 deriveState 给出）。
    if (!staticRecord || registry.getViewRenderer(viewId)) return undefined
    const key = attemptKey
    const pluginId = staticRecord.pluginId

    void manager
      .ensureActivated(pluginId, { type: 'view', viewId })
      .then(() => {
        if (disposed) {
          return
        }

        const boundRenderer = registry.getViewRenderer(viewId)
        const pluginDiagnostics = manager.getPluginDiagnostics(pluginId)
        if (!boundRenderer) {
          setAsyncState({
            key,
            state: {
              status: 'error',
              pluginId,
              pluginState: pluginDiagnostics?.state,
              lastErrorMessage: pluginDiagnostics?.lastErrorMessage,
              lastFailedAt: pluginDiagnostics?.lastFailedAt,
              errorMessage: 'Plugin activated but no runtime renderer was registered for this view.',
            },
          })
          return
        }

        setAsyncState({
          key,
          state: {
            status: 'ready',
            pluginId,
            pluginState: pluginDiagnostics?.state,
            renderer: boundRenderer,
          },
        })
      })
      .catch((error) => {
        if (disposed) {
          return
        }

        const pluginDiagnostics = manager.getPluginDiagnostics(pluginId)
        setAsyncState({
          key,
          state: {
            status: 'error',
            pluginId,
            pluginState: pluginDiagnostics?.state,
            lastErrorMessage: pluginDiagnostics?.lastErrorMessage,
            lastFailedAt: pluginDiagnostics?.lastFailedAt,
            errorMessage: error instanceof Error ? error.message : String(error),
          },
        })
      })

    return () => {
      disposed = true
    }
  }, [attemptKey, manager, registry, viewId])

  if (state.status === 'loading') {
    return (
      <div className="w-full h-full flex items-center justify-center bg-[var(--color-surface)] text-[color:var(--color-text-muted)] text-[length:var(--font-size-md)]">
        正在加载页面...
      </div>
    )
  }

  if (state.status === 'error') {
    const failedAtLabel = formatFailedAt(state.lastFailedAt)
    const canRetry = state.pluginId && state.pluginId !== 'host.legacy' && state.pluginState !== 'disabled'

    return (
      <div className="w-full h-full flex items-center justify-center bg-[var(--color-surface)] text-[color:var(--color-text-muted)] px-6">
        <div className="max-w-[520px] text-center space-y-2">
          <div className="text-[length:var(--font-size-body-lg)] font-medium text-[color:var(--color-text-primary)]">页面加载失败</div>
          <div className="text-[length:var(--font-size-md)]">viewId: {viewId}</div>
          {state.pluginId && <div className="text-[length:var(--font-size-md)]">pluginId: {state.pluginId}</div>}
          {state.pluginState && <div className="text-[length:var(--font-size-md)]">state: {state.pluginState}</div>}
          {state.errorMessage && <div className="text-[length:var(--font-size-md)]">{state.errorMessage}</div>}
          {state.lastErrorMessage &&
            state.lastErrorMessage !== state.errorMessage && (
              <div className="text-[length:var(--font-size-md)]">lastError: {state.lastErrorMessage}</div>
            )}
          {failedAtLabel && <div className="text-[length:var(--font-size-md)]">lastFailedAt: {failedAtLabel}</div>}
          {canRetry && (
            <div className="pt-2">
              <button
                type="button"
                className="h-9 px-4 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] text-[length:var(--font-size-md)] text-[color:var(--color-text-primary)] hover:bg-[var(--color-hover-bg)]"
                onClick={retryActivation}
              >
                重试激活插件
              </button>
            </div>
          )}
        </div>
      </div>
    )
  }

  if (!state.renderer) {
    return <>{fallbackRender?.() ?? null}</>
  }

  return <>{state.renderer({ viewId, pluginId: state.pluginId ?? 'unknown-plugin' })}</>
}
