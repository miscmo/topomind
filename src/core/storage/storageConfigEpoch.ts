/**
 * 存储配置变更 epoch：渲染侧唯一的 IPC 订阅点（方案 B）。
 *
 * 背景：主进程每次取门面都重读 `_config.json`，配置/凭证指纹一变就 `facade.reload()`
 * 重建适配器，所以**主进程侧保存即生效**。但渲染层有两类「失败一次就永久记住」的
 * 缓存：`useCardAssetUrl` 把解析失败记成 `null`，首页 `<img onError>` 直接隐藏节点；
 * 首页又常驻挂载，设置页回来不会重新执行加载。过去只能靠重启进程清 JS 上下文。
 *
 * 因此这里只做三件事：开一处 `storage:config-changed` 监听、失效回调先于状态更新执行、
 * 递增 epoch 让订阅方重跑 effect。不做整页 reload（会丢已打开的标签页与编辑态），
 * 也不让每个 hook 各开一个 IPC 监听。
 */
import { useSyncExternalStore } from 'react'
import { onIpc } from '../ipc.ts'
import type { StorageConfigChangedPayload } from '../../shared/ipc/contract.ts'

let epoch = 0
const listeners = new Set<() => void>()
const invalidators = new Set<() => void>()
let detachIpc: (() => void) | null = null

function onConfigChanged(payload: StorageConfigChangedPayload) {
  // 主进程载荷是 { workDir, epoch }：单窗口只有一个活动工作区，无需按 workDir 过滤；
  // 外部 epoch 只是分批标识，本模块自己递增版本号，不信任传进来的时间值。
  void payload
  // 先清缓存再通知订阅者：否则先触发的 effect 可能读到还没失效的旧 null 缓存。
  for (const invalidate of Array.from(invalidators)) {
    try {
      invalidate()
    } catch {
      // 单个失效入口失败不能阻断其余缓存清理与 epoch 推进。
    }
  }
  epoch += 1
  for (const listener of Array.from(listeners)) listener()
}

function attachIpc(): (() => void) | null {
  const api = typeof window === 'undefined' ? null : window.electronAPI
  if (!api || typeof api.on !== 'function' || typeof api.off !== 'function') return null
  return onIpc('storage:config-changed', onConfigChanged)
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0 && !detachIpc) detachIpc = attachIpc()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && detachIpc) {
      detachIpc()
      detachIpc = null
    }
  }
}

function getSnapshot(): number {
  return epoch
}

/** 订阅配置变更批次号；把它放进 effect 依赖即可触发重新解析 / 重新加载。 */
export function useAssetEpoch(): number {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * 注册「epoch 变化前必须清掉的渲染层缓存」。
 * 由 features 层模块在顶层注册，保持 core 不反向依赖 features 的分层方向。
 */
export function registerAssetEpochInvalidation(invalidate: () => void): () => void {
  invalidators.add(invalidate)
  return () => {
    invalidators.delete(invalidate)
  }
}
