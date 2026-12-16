/**
 * CardSpec 媒体资源 URL 解析。
 *
 * src（assets/ 相对引用）→ file:// URL，主进程侧完成路径校验（拒绝 .. / 绝对路径 /
 * 符号链接逃逸）。模块级缓存避免同一张卡片内重复 IPC；渲染层据此显示「资源缺失」占位，
 * 绝不影响卡片其余组件。
 *
 * 方案 B：解析失败不再被永久记住。存储配置变更经 `storageConfigEpoch` 单点广播 →
 * `invalidateCardAssetUrlCache()` 清缓存与在途请求 → 卡片 effect 按 epoch 重跑。
 * generation 用于挡住「旧请求晚到把配置变更前的结果写回新缓存」的竞态。
 */
import { useEffect, useState } from 'react'
import { useStorage } from '../../../../../core/storage'
import { registerAssetEpochInvalidation, useAssetEpoch } from '@/core/storage/storageConfigEpoch'

export type CardAssetState = 'loading' | 'ready' | 'missing'

const cache = new Map<string, string | null>()
const inflight = new Map<string, Promise<string | null>>()
let generation = 0

/** 清空解析结果缓存与在途合并表；下一次 resolve 一律重新走主进程。 */
export function invalidateCardAssetUrlCache(): void {
  cache.clear()
  inflight.clear()
  generation += 1
}

registerAssetEpochInvalidation(invalidateCardAssetUrlCache)

async function resolveAsset(storage: ReturnType<typeof useStorage>, cardPath: string, src: string): Promise<string | null> {
  const key = `${cardPath}:${src}`
  if (cache.has(key)) return cache.get(key) ?? null
  const pending = inflight.get(key)
  if (pending) return pending
  const requestedGeneration = generation
  const request = storage.resolveCardAssetUrl(cardPath, src)
    .then((url) => {
      if (requestedGeneration === generation) cache.set(key, url ?? null)
      return url ?? null
    })
    .catch(() => {
      if (requestedGeneration === generation) cache.set(key, null)
      return null
    })
    .finally(() => { if (inflight.get(key) === request) inflight.delete(key) })
  inflight.set(key, request)
  return request
}

export function useCardAssetUrl(
  cardPath: string,
  src: string | undefined,
  enabled: boolean,
): { url: string | null; state: CardAssetState } {
  const storage = useStorage()
  const epoch = useAssetEpoch()
  const key = `${cardPath}:${src ?? ''}`
  // epoch 进 stateKey：配置变更瞬间先回到 loading，不闪配置前留下的旧图 / 缺失占位。
  const stateKey = `${epoch}:${key}`
  const [state, setState] = useState<{ key: string; url: string | null; state: CardAssetState }>({
    key: stateKey,
    url: null,
    state: 'loading',
  })

  useEffect(() => {
    if (!enabled || !src) return
    let cancelled = false
    void resolveAsset(storage, cardPath, src).then((url) => {
      if (cancelled) return
      setState({ key: stateKey, url, state: url ? 'ready' : 'missing' })
    })
    return () => { cancelled = true }
  }, [storage, cardPath, src, enabled, key, stateKey, epoch])

  if (!enabled || !src) return { url: null, state: 'loading' }
  if (state.key !== stateKey) return { url: null, state: 'loading' }
  return { url: state.url, state: state.state }
}
