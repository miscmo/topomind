import assert from 'node:assert/strict'
import {
  flushAllDirtyTabs,
  getDirtyState,
  hasPendingFlush,
  registerTabSaver,
  startPendingFlush,
} from '../src/core/close-guard.ts'

/**
 * 回归目标：切换文档时旧文档的 flush 是 fire-and-forget，失败不能被新文档的
 * dirty=false 掩盖；close-guard 必须保留失败任务并在关窗 / 下次 flush 时重试。
 */

{
  let attempts = 0
  await assert.rejects(
    startPendingFlush('doc-A', async () => {
      attempts += 1
      if (attempts === 1) throw new Error('write failed')
    }),
    /write failed/,
    '首次写盘失败必须上抛',
  )

  assert.equal(hasPendingFlush(), true, '失败的 pending flush 必须保留')
  assert.equal(getDirtyState().hasDirty, true, '仅有 pending flush 时 close-guard 也必须认为有脏数据')

  const result = await flushAllDirtyTabs()
  assert.equal(result.ok, true)
  assert.equal(attempts, 2, 'close-guard 必须重试旧文档')
  assert.equal(hasPendingFlush(), false, '重试成功后移除 pending')
  assert.equal(getDirtyState().hasDirty, false)
}

{
  let calls = 0
  const first = startPendingFlush('doc-B', async () => {
    calls += 1
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
  const second = startPendingFlush('doc-B', async () => {
    calls += 1
  })
  await Promise.all([first, second])
  assert.equal(calls, 1, '同一 documentKey 的并发 flush 必须去重')
  assert.equal(hasPendingFlush(), false)
}

{
  let attempts = 0
  let tabSaves = 0
  const unregister = registerTabSaver('tab-A', async () => {
    tabSaves += 1
  }, () => true)

  await assert.rejects(
    startPendingFlush('doc-C', async () => {
      attempts += 1
      if (attempts === 1) throw new Error('first write failed')
    }),
    /first write failed/,
  )

  const result = await flushAllDirtyTabs()
  assert.equal(result.ok, true)
  assert.equal(attempts, 2)
  assert.equal(tabSaves, 1, 'pending 重试成功后仍要 flush 脏 tab')
  assert.equal(hasPendingFlush(), false)
  unregister()
}

{
  class StaleError extends Error {
    readonly tmRetryable = false
  }

  await assert.rejects(
    startPendingFlush('doc-E', async () => {
      throw new StaleError('AI 外部写入已更新文档')
    }, {
      retryable: (error) => !error || typeof error !== 'object'
        || (error as { tmRetryable?: boolean }).tmRetryable !== false,
    }),
    /AI 外部写入已更新文档/,
  )
  assert.equal(hasPendingFlush(), false, '不可重试失败必须移除 pending，避免自动覆盖 AI 新内容')
  assert.equal(getDirtyState().hasDirty, false)
}

{
  const key = 'doc-D'
  await assert.rejects(
    startPendingFlush(key, async () => {
      throw new Error('still failed')
    }),
    /still failed/,
  )

  const result = await flushAllDirtyTabs()
  assert.equal(result.ok, false, '重试仍失败时必须阻止关窗')
  assert.equal(result.failedKey, key)
  assert.equal(hasPendingFlush(), true, '持续失败的任务不能被丢弃')
  assert.equal(getDirtyState().hasDirty, true)
}

console.log('Document session pending flush verified')
