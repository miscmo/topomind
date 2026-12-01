/**
 * 画布节点「正文预览」的只读缓存。
 *
 * 这里不创建任何可写编辑器实例：store 只消费 SmartDocumentContent.blocks 这份
 * 普通 JSON；渲染层把 blocks 交给模块级 headless 序列化器（无 EditorView）生成
 * 编辑器同款 DOM，再由编辑器同一份 CSS 排版。全应用仍只有右栏一个可写实例。
 * 隔离的边界也在这里 —— 本模块从不写盘、不注册模块级单例 handler、不上报
 * aiSelectionStore，只做「读 + 缓存 + 跟随别人写盘刷新」。
 *
 * 刷新来源三条：
 *   - AI Patch / 引用块外部写盘：publishDocumentExternalWrite 递增 revision；
 *   - 懒创建主文档 / 手动重试：refreshNodeBodyPreview 递增 refreshEpoch；
 *   - 右栏自身 autosave：publishDocumentSaved 直接把已落盘正文推进缓存，
 *     不递增 revision，绝不打断右栏正在输入的编辑器。
 *
 * 硬性约束：任何「让缓存失效」的动作都必须同时让订阅方重读。曾经的做法是
 * 直接删缓存并 emit —— 删完 getSnapshot 回落 EMPTY_ENTRY(loading)，而 effect
 * 依赖没变就不会再发 IPC，节点被永久钉在「正在加载节点正文」。现在统一走
 * 「保留旧内容 + 递增代次触发重读」，并给 loading 加超时降级。
 */
import { useEffect, useSyncExternalStore } from 'react'
import { useStorage } from '../../../../../../core/storage'
import { subscribeDocumentSaves, useDocumentExternalRevision } from '../../../../../../features/documents/services/documentExternalWriteBus'
import type { BlockNoteBlock } from '../../../../../../features/documents/SmartDocumentEditor/smartDocumentTypes'

/** 节点 DOM 里最多投影的块数：大文档不能把画布拖垮。 */
const MAX_PREVIEW_BLOCKS = 40
const KEY_SEPARATOR = '\u0000'
/** 读盘超过这个时间仍无结果就降级为可重试的失败态，绝不永久 loading。 */
const LOAD_TIMEOUT_MS = 8000

export interface NodeBodyPreviewEntry {
  status: 'loading' | 'ready' | 'error'
  blocks: BlockNoteBlock[]
  title: string
}

const EMPTY_ENTRY: NodeBodyPreviewEntry = { status: 'loading', blocks: [], title: '' }
const ERROR_ENTRY: NodeBodyPreviewEntry = { status: 'error', blocks: [], title: '' }

const cache = new Map<string, NodeBodyPreviewEntry>()
const listeners = new Set<() => void>()
/** 每个 docId 的显式刷新代次：递增会让订阅该文档的所有预览重读一次。 */
const refreshEpochs = new Map<string, number>()
/** 每个缓存 key 最后一次发起读取时的 `${revision}:${refreshEpoch}` 标记。 */
const readMarks = new Map<string, string>()
/** 每个 key 的在途读盘序号：只认最后一次，避免旧结果覆盖新内容。 */
const inflightSeq = new Map<string, number>()

function emit(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function getSnapshot(key: string): NodeBodyPreviewEntry {
  return cache.get(key) ?? EMPTY_ENTRY
}

function setEntry(key: string, entry: NodeBodyPreviewEntry): void {
  const previous = cache.get(key)
  if (previous
    && previous.status === entry.status
    && previous.blocks === entry.blocks
    && previous.title === entry.title) return
  cache.set(key, entry)
  emit()
}

function previewKey(cardPath: string, documentId: string): string {
  return `${cardPath}${KEY_SEPARATOR}${documentId}`
}

export function toNodeBodyPreview(content: unknown): NodeBodyPreviewEntry {
  const value = content as { blocks?: unknown; title?: unknown } | null
  const blocks = value && Array.isArray(value.blocks)
    ? (value.blocks as BlockNoteBlock[]).slice(0, MAX_PREVIEW_BLOCKS)
    : []
  return {
    status: 'ready',
    blocks,
    title: value && typeof value.title === 'string' ? value.title : '',
  }
}

/** 订阅刷新代次；返回 number，未变化时不产生额外重渲染。 */
export function useNodeBodyRefreshEpoch(documentId: string | null): number {
  return useSyncExternalStore(
    subscribe,
    () => (documentId ? (refreshEpochs.get(documentId) ?? 0) : 0),
    () => 0,
  )
}

/**
 * 让某篇文档的所有只读预览重读一次。保留旧内容直到新结果到达，避免闪回 loading。
 * 懒创建主文档、读取失败后手动重试都走这里；不要直接删缓存。
 */
export function refreshNodeBodyPreview(documentId: string): void {
  if (!documentId) return
  refreshEpochs.set(documentId, (refreshEpochs.get(documentId) ?? 0) + 1)
  emit()
}

/**
 * 每个有主文档的节点各挂一个 hook，但读盘结果按 (cardPath, docId) 全局共享：
 * 节点滚出视口被 React Flow 卸载后重新挂载不会重复发 IPC。
 */
export function useNodeBodyPreview(cardPath: string, documentId: string | null): NodeBodyPreviewEntry {
  const storage = useStorage()
  const revision = useDocumentExternalRevision(documentId)
  const refreshEpoch = useNodeBodyRefreshEpoch(documentId)
  const key = documentId ? previewKey(cardPath, documentId) : ''
  const entry = useSyncExternalStore(subscribe, () => getSnapshot(key), () => EMPTY_ENTRY)

  useEffect(() => {
    if (!documentId || !cardPath) return
    const targetKey = previewKey(cardPath, documentId)
    const mark = `${revision}:${refreshEpoch}`
    // 缓存存在且读取来源未变就复用；缓存被删、revision 或 refreshEpoch 变化都一定重读。
    if (cache.has(targetKey) && readMarks.get(targetKey) === mark) return
    readMarks.set(targetKey, mark)

    const seq = (inflightSeq.get(targetKey) ?? 0) + 1
    inflightSeq.set(targetKey, seq)
    let settled = false
    const timeout = setTimeout(() => {
      if (settled || inflightSeq.get(targetKey) !== seq) return
      settled = true
      if (!cache.has(targetKey)) setEntry(targetKey, ERROR_ENTRY)
    }, LOAD_TIMEOUT_MS)
    const finish = (next: NodeBodyPreviewEntry) => {
      // 结果按 key 共享，不用 alive 标志丢弃：发起请求的节点可能已被 React Flow
      // 卸载/重挂载，丢掉结果正是「节点一直加载」的历史成因之一。
      if (settled || inflightSeq.get(targetKey) !== seq) return
      settled = true
      clearTimeout(timeout)
      setEntry(targetKey, next)
    }
    void storage.readTopoDocument(cardPath, documentId)
      .then((content) => finish(toNodeBodyPreview(content)))
      .catch(() => finish(ERROR_ENTRY))
    return () => { clearTimeout(timeout) }
  }, [cardPath, documentId, key, refreshEpoch, revision, storage])

  useEffect(() => {
    if (!documentId) return undefined
    // 右栏保存：同一文档可能被多个节点引用，按 docId 后缀刷掉所有相关缓存。
    return subscribeDocumentSaves((event) => {
      if (event.documentId !== documentId) return
      const next = toNodeBodyPreview(event.content)
      const suffix = `${KEY_SEPARATOR}${documentId}`
      let matched = false
      for (const cachedKey of Array.from(cache.keys())) {
        if (cachedKey.endsWith(suffix)) {
          setEntry(cachedKey, next)
          matched = true
        }
      }
      // 节点刚懒创建、首次读盘尚未回来时缓存里还没有 key。若此时只遍历已有项，
      // 右栏的第一次保存会被整个丢掉，节点会一直停在「暂无正文」。
      if (!matched && key) setEntry(key, next)
    })
  }, [documentId, key])

  return entry
}
