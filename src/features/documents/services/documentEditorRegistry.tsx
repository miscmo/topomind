import React, { Suspense, lazy } from 'react'
import { ErrorBoundary } from '@/features/layout/public'
import type { TopoDocumentType } from '../../../core/storage'
import type { TocItem } from '../types/workspaceTypes'
import { normalizeSmartDocumentContent } from '../SmartDocumentEditor/smartDocumentTypes'
import type { BlockNoteBlock, SmartDocumentContent } from '../SmartDocumentEditor/smartDocumentTypes'
import { blocksMayReferenceAttachments, canDeriveAttachmentRefFromUrl, getAttachmentFileNameFromRef, getAttachmentRefFromBlockProps, normalizeAttachmentRef } from '../SmartDocumentEditor/attachmentPath'
import { normalizeMindMapDocumentContent } from '../MindMapDocumentEditor/mindMapDocumentTypes'
import { useStorage } from '../../../core/storage'
import { logger } from '../../../core/logger'
import { useDocumentExternalRevision } from './documentExternalWriteBus'
import { topoDocumentIdFromPath } from '../types/documentTypes'
import { useAiSelectionStore } from '../../ai-agent/model/aiSelectionStore'
import type { SmartDocumentSelectionInfo } from '../SmartDocumentEditor/types'
import { notifyNodeSelectEditorMounted } from '../../../shared/observability/nodeSelectTrace'

const SmartDocumentEditor = lazy(() => import('../SmartDocumentEditor/SmartDocumentEditor').then(m => ({ default: m.SmartDocumentEditor })))
const MindMapDocumentEditor = lazy(() => import('../MindMapDocumentEditor/MindMapDocumentEditor').then(m => ({ default: m.MindMapDocumentEditor })))
const ExcalidrawDocumentEditor = lazy(() => import('../ExcalidrawDocument/ExcalidrawDocumentEditor').then(m => ({ default: m.ExcalidrawDocumentEditor })))
const HtmlDocumentViewer = lazy(() => import('../HtmlDocument/HtmlDocumentViewer').then(m => ({ default: m.HtmlDocumentViewer })))

// 对象存储返回的签名 URL 会过期，本地缓存默认给的是稳定的 local-file:// 地址。
// 对 http(s) 地址设软 TTL 并低频巡检，过期的缓存项删掉后会自动走 missingAttachmentRefs 重解析。
const SIGNED_URL_REFRESH_MS = 5 * 60 * 1000
const URL_REFRESH_CHECK_MS = 60 * 1000
/** 首轮附件 URL 解析的最长等待：IPC 失败 / 无响应时仍要放行编辑器，绝不卡住加载态。 */
const ATTACHMENT_BOOTSTRAP_TIMEOUT_MS = 1200

function pruneExpiredAttachmentUrls(cache: Map<string, string>, cachedAt: Map<string, number>): boolean {
  const now = Date.now()
  let pruned = false
  for (const [ref, url] of cache) {
    if (!/^https?:\/\//i.test(url)) continue
    const at = cachedAt.get(ref)
    if (at === undefined || now - at >= SIGNED_URL_REFRESH_MS) {
      cache.delete(ref)
      cachedAt.delete(ref)
      pruned = true
    }
  }
  return pruned
}

function parseJsonValue(value: unknown) {
  if (value && typeof value === 'object') return value
  if (!value) return null
  if (typeof value !== 'string') return null
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function mapBlocksRecursively(
  blocks: BlockNoteBlock[],
  mapper: (block: BlockNoteBlock) => BlockNoteBlock
): BlockNoteBlock[] {
  let hasChanges = false
  const nextBlocks = blocks.map((block) => {
    const nextBlock = mapper(block)
    if (nextBlock !== block) {
      hasChanges = true
    }
    if (!Array.isArray(nextBlock.children)) return nextBlock

    const nextChildren = mapBlocksRecursively(nextBlock.children as BlockNoteBlock[], mapper)
    if (nextChildren === nextBlock.children) return nextBlock

    hasChanges = true
    return {
      ...nextBlock,
      children: nextChildren,
    }
  })
  return hasChanges ? nextBlocks : blocks
}

function buildSmartDocumentRuntimeValue(
  value: SmartDocumentContent,
  attachmentUrlCache: Map<string, string>,
  knownAttachmentNames: Set<string>
): { runtimeValue: SmartDocumentContent; missingAttachmentRefs: string[] } {
  const missingAttachmentRefs = new Set<string>()
  const blocks = mapBlocksRecursively(value.blocks, (block) => {
    if (!isRecord(block.props)) return block
    const attachmentRef = getAttachmentRefFromBlockProps(block.props, knownAttachmentNames)
    if (!attachmentRef) return block
    const nextName = typeof block.props.name === 'string' ? block.props.name : getAttachmentFileNameFromRef(attachmentRef)
    const nextProps: Record<string, unknown> = {
      ...block.props,
      attachmentRef,
      name: nextName,
    }
    const attachmentRefChanged = block.props.attachmentRef !== attachmentRef
    const nameChanged = block.props.name !== nextName
    if (block.type === 'image') {
      const urlChanged = block.props.url !== attachmentRef
      if (!attachmentRefChanged && !nameChanged && !urlChanged) {
        return block
      }
      nextProps.url = attachmentRef
      return {
        ...block,
        props: nextProps,
      }
    }
    const cachedUrl = attachmentUrlCache.get(attachmentRef)
    if (cachedUrl) {
      nextProps.url = cachedUrl
    } else {
      missingAttachmentRefs.add(attachmentRef)
    }
    const urlChanged = Boolean(cachedUrl && block.props.url !== cachedUrl)
    if (!attachmentRefChanged && !nameChanged && !urlChanged) {
      return block
    }
    return {
      ...block,
      props: nextProps,
    }
  })
  return {
    runtimeValue: {
      ...value,
      blocks,
    },
    missingAttachmentRefs: Array.from(missingAttachmentRefs).sort(),
  }
}

function buildSmartDocumentPersistedValue(
  value: SmartDocumentContent,
  knownAttachmentNames: Set<string>
): SmartDocumentContent {
  const blocks = mapBlocksRecursively(value.blocks, (block) => {
    if (!isRecord(block.props)) return block
    const attachmentRef = getAttachmentRefFromBlockProps(block.props, knownAttachmentNames)
    if (!attachmentRef) return block
    const nextName = typeof block.props.name === 'string' ? block.props.name : getAttachmentFileNameFromRef(attachmentRef)
    const hasUrl = Object.prototype.hasOwnProperty.call(block.props, 'url')
    if (block.props.attachmentRef === attachmentRef && block.props.name === nextName && !hasUrl) {
      return block
    }
    const nextProps: Record<string, unknown> = {
      ...block.props,
      attachmentRef,
      name: nextName,
    }
    delete nextProps.url
    return {
      ...block,
      props: nextProps,
    }
  })
  if (blocks === value.blocks) return value
  return {
    ...value,
    blocks,
  }
}

function useStructuredDocumentValue<T>(
  value: unknown,
  title: string,
  normalize: (value: unknown, fallbackTitle: string) => T,
  onChange: (value: unknown) => void
) {
  // 上次由本编辑器上报的值：保留对象引用，避免父级回传同一对象时重新 normalize 破坏内部引用。
  const [cache, setCache] = React.useState<{ sourceValue: unknown; objectValue: T } | null>(null)

  const objectValue = React.useMemo(() => {
    if (cache && cache.sourceValue === value) {
      return cache.objectValue
    }
    return normalize(parseJsonValue(value), title)
  }, [cache, normalize, title, value])

  const handleChange = React.useCallback((nextValue: T) => {
    setCache({ sourceValue: nextValue, objectValue: nextValue })
    onChange(nextValue)
  }, [onChange])

  return { objectValue, handleChange }
}

export interface DocumentEditorAdapterProps {
  value: unknown
  title: string
  onChange: (value: unknown) => void
  attachmentCardPath: string | null
  attachmentInsertTargetKey: string
  /** node_select 分段归因：与详情会话等待方一致的文档 key，编辑器挂载后上报。 */
  nodeSelectDocumentKey?: string
  onTocChange: (items: TocItem[]) => void
  onTocItemClickReady: (handler: ((item: TocItem) => void) | null) => void
  onTocActiveChange?: (id: string | null) => void
  onWordCountChange: (stats: { characters: number; words: number; blocks: number } | null) => void
  // 当前选中块的「最后修改时间」(epoch 毫秒)，无选中块时为 null；由底部状态栏展示
  onBlockLastModifiedChange?: (timestamp: number | null) => void
  /** 智能文档正文里的 docLink chip 点击：按全库稳定 docId 在右栏打开目标文档。 */
  onOpenDocumentByDocId?: (docId: string) => void
  /** 当前文档的全库稳定 id / 标题 / 所属节点，供 AI 选中态通道使用。 */
  documentId?: string | null
  documentTitle?: string
  documentNodeId?: string | null
  /**
   * 右栏「引用临时预览」实例：与正常右栏共用同一套附件解析 / 运行时 URL 替换
   * 链路（否则文档里 `_attach/xxx.png` 这类相对引用无法解析成 local-file://，
   * 图片全部加载不出来），但必须关闭所有全局副作用：
   *   - 编辑器 readOnly、不注册模块级单例 handler；
   *   - 不上报 AI 选中态（同时挂载两个 adapter 会互相覆盖 activeDocument）。
   * 不传时行为与原来完全一致。
   */
  preview?: boolean
}

interface DocumentEditorTypeAdapter {
  type: TopoDocumentType
  render: (props: DocumentEditorAdapterProps) => React.ReactNode
  hasToc?: boolean
  hasStats?: boolean
}

function SmartDocumentAdapter({
  value,
  title,
  onChange,
  onTocChange,
  onTocItemClickReady,
  onTocActiveChange,
  attachmentCardPath,
  attachmentInsertTargetKey,
  nodeSelectDocumentKey,
  onWordCountChange,
  onBlockLastModifiedChange,
  onOpenDocumentByDocId,
  documentId,
  documentTitle,
  documentNodeId,
  preview = false,
}: DocumentEditorAdapterProps) {
  const store = useStorage()
  // 复用结构化文档值缓存：编辑器回传的同一对象直接返回，避免每次键入都
  // normalizeSmartDocumentContent 全树重建（5000 块约 3.6ms/次）。
  const { objectValue: persistedValue, handleChange: handlePersistedChange } = useStructuredDocumentValue(
    value,
    title,
    normalizeSmartDocumentContent,
    onChange
  )
  const documentInstanceKey = attachmentInsertTargetKey || title
  // AI 文档写入是「编辑器外部写盘」：BlockNote 的 initialContent 只在 mount 时读一次，
  // 必须把外部写入 revision 拼进 key 强制重挂载，否则编辑器仍持有旧的整篇 draft，
  // 下一次 1500ms autosave 会把 AI 写进去的内容覆盖回来。
  const externalDocId = topoDocumentIdFromPath(documentInstanceKey)
  const externalRevision = useDocumentExternalRevision(externalDocId)
  const editorInstanceKey = `${documentInstanceKey}#r${externalRevision}`
  const resolvedDocId = documentId || externalDocId
  // 文档是否可能出现本地附件引用：只有候选文档才等待 listAttachments / 解析附件 URL；
  // 绝大多数纯文本文档直接挂载编辑器，避免一次无意义 IPC 与加载态阻塞 node_select。
  const needsAttachmentBootstrap = React.useMemo(
    () => blocksMayReferenceAttachments(persistedValue.blocks),
    // 只在文档实例切换 / 外部写入 revision 变化时重算；用户键入不重复全树扫描。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editorInstanceKey]
  )
  const attachmentUrlCacheRef = React.useRef<Map<string, string>>(new Map())
  const attachmentUrlCachedAtRef = React.useRef<Map<string, number>>(new Map())
  const knownAttachmentNamesRef = React.useRef<Set<string>>(new Set())
  // 渲染用快照：ref 只作回调里的命令式真源；渲染期读 state，避免 render 阶段访问 ref。
  const [attachmentSnapshot, setAttachmentSnapshot] = React.useState<{
    urls: Map<string, string>
    names: Set<string>
  }>(() => ({ urls: new Map(), names: new Set() }))
  const publishAttachmentSnapshot = React.useCallback(() => {
    setAttachmentSnapshot({
      urls: new Map(attachmentUrlCacheRef.current),
      names: new Set(knownAttachmentNamesRef.current),
    })
  }, [])
  /**
   * 附件绝对地址是异步 IPC 解析的，而 SmartDocumentEditor 的 initialContent 只在
   * mount 时读一次、memo 也刻意跳过 value 引起的重渲染：解析完成后再改 runtimeValue，
   * 对已挂载编辑器无效（file / video / audio 块会一直拿不到 URL）。所以先做完首轮
   * 附件解析再挂载编辑器，让 initialContent 一次拿到完整地址；签名 URL 后续过期
   * 刷新仍由 BlockNote 的 resolveFileUrl + TTL 缓存负责，不再依赖 value 更新。
   * key 只含 editorInstanceKey，故 attachmentCardPath 中途变化不会把编辑器重新拆掉。
   */
  // 1.2s 兜底放行的目标 editorKey；首轮解析正常完成时无需写它，直接由派生条件放行。
  const [timedOutEditorKey, setTimedOutEditorKey] = React.useState<string | null>(null)
  const [attachmentLoadedKey, setAttachmentLoadedKey] = React.useState('')
  const attachmentBootstrapTimerRef = React.useRef<number | null>(null)
  // 切换附件目录时重建缓存快照：按 key 在渲染期调整 state，避免 effect 内同步 setState。
  const [cacheCardPath, setCacheCardPath] = React.useState(attachmentCardPath)
  if (cacheCardPath !== attachmentCardPath) {
    setCacheCardPath(attachmentCardPath)
    setAttachmentSnapshot({ urls: new Map(), names: new Set() })
  }
  const attachmentLoadKey = `${attachmentCardPath ?? ''}\u0000${editorInstanceKey}`
  const attachmentNamesLoaded = !needsAttachmentBootstrap || attachmentLoadedKey === attachmentLoadKey

  // 选中态通道：把「当前打开的文档」与「光标/选区所在块」上报给全局 store，
  // AI 发问时据此冻结 (docId, blockIds)，才能按 id 精确修改而不是靠内容猜。
  // 预览实例与主编辑器同时挂载，绝不能抢这条单例通道，否则 AI 会拿预览文档的
  // blockId 去改当前文档。
  React.useEffect(() => {
    if (preview) return undefined
    useAiSelectionStore.getState().setActiveDocument({
      documentId: resolvedDocId || null,
      title: documentTitle || title,
      nodeId: documentNodeId ?? null,
    })
    return () => useAiSelectionStore.getState().clearActiveDocument(resolvedDocId || null)
  }, [preview, resolvedDocId, documentTitle, documentNodeId, title])

  const publishSelection = React.useCallback((selection: SmartDocumentSelectionInfo) => {
    if (preview) return
    useAiSelectionStore.getState().setEditorSelection({
      blockIds: selection.blockIds,
      excerpt: selection.excerpt,
    })
  }, [preview])

  React.useEffect(() => {
    attachmentUrlCacheRef.current = new Map()
    attachmentUrlCachedAtRef.current = new Map()
    knownAttachmentNamesRef.current = new Set()

    if (!attachmentCardPath || !needsAttachmentBootstrap) return
    let cancelled = false
    const loadKey = attachmentLoadKey
    store.listAttachments(attachmentCardPath)
      .then((items) => {
        if (cancelled) return
        knownAttachmentNamesRef.current = new Set(items.map((item) => item.name))
        setAttachmentLoadedKey(loadKey)
        publishAttachmentSnapshot()
      })
      .catch((error) => {
        if (cancelled) return
        // 名单拉取失败也要放行：附件降级为相对引用，不能让编辑器卡在加载态。
        setAttachmentLoadedKey(loadKey)
        logger.warn('SmartDocumentEditor', 'Failed to preload attachment refs', error)
        publishAttachmentSnapshot()
      })
    return () => {
      cancelled = true
    }
  }, [attachmentCardPath, attachmentLoadKey, needsAttachmentBootstrap, store, publishAttachmentSnapshot])

  const expireStaleUrls = React.useCallback(() => {
    if (pruneExpiredAttachmentUrls(attachmentUrlCacheRef.current, attachmentUrlCachedAtRef.current)) {
      publishAttachmentSnapshot()
    }
  }, [publishAttachmentSnapshot])

  React.useEffect(() => {
    const timer = window.setInterval(expireStaleUrls, URL_REFRESH_CHECK_MS)
    return () => window.clearInterval(timer)
  }, [expireStaleUrls])

  React.useEffect(() => {
    expireStaleUrls()
  }, [attachmentSnapshot, persistedValue, expireStaleUrls])

  const hasAttachmentContext = needsAttachmentBootstrap
    || attachmentSnapshot.urls.size > 0
    || attachmentSnapshot.names.size > 0
  const { runtimeValue, missingAttachmentRefs } = React.useMemo(() => {
    // 无附件上下文时整树扫描没有任何语义效果（getAttachmentRefFromBlockProps 恒 null），
    // 直接返回原对象，避免纯文本文档每次键入都遍历全部块。
    if (!hasAttachmentContext) return { runtimeValue: persistedValue, missingAttachmentRefs: [] as string[] }
    return buildSmartDocumentRuntimeValue(
      persistedValue,
      attachmentSnapshot.urls,
      attachmentSnapshot.names
    )
  }, [attachmentSnapshot, hasAttachmentContext, persistedValue])

  const missingAttachmentRefsKey = React.useMemo(
    () => missingAttachmentRefs.join('|'),
    [missingAttachmentRefs]
  )

  // 引用临时预览实例不等待：AI 引用跳转有自己的超时，不能被附件解析拖住。
  // 首轮名单与附件 URL 就绪即放行；解析失败/无响应由下方 1.2s 兜底写入 timedOutEditorKey。
  const attachmentsReady = preview
    || !attachmentCardPath
    || timedOutEditorKey === editorInstanceKey
    || (attachmentNamesLoaded && !missingAttachmentRefsKey)

  React.useEffect(() => {
    const refsToResolve = missingAttachmentRefsKey ? missingAttachmentRefsKey.split('|') : []
    if (!attachmentCardPath || refsToResolve.length === 0) return
    let cancelled = false
    Promise.all(
      refsToResolve.map(async (attachmentRef) => {
        const url = await store.getAttachmentAbsoluteUrl(attachmentCardPath, attachmentRef)
        if (!url || cancelled) return false
        attachmentUrlCacheRef.current.set(attachmentRef, url)
        attachmentUrlCachedAtRef.current.set(attachmentRef, Date.now())
        knownAttachmentNamesRef.current.add(getAttachmentFileNameFromRef(attachmentRef))
        return true
      })
    ).then((results) => {
      if (cancelled || !results.some(Boolean)) return
      publishAttachmentSnapshot()
    }).catch((error) => {
      logger.warn('SmartDocumentEditor', 'Failed to resolve attachment URLs', error)
    })
    return () => {
      cancelled = true
    }
  }, [attachmentCardPath, missingAttachmentRefsKey, store, publishAttachmentSnapshot])

  // 兜底：解析失败 / 引用永远无法解析 / IPC 无响应时，最多等 1.2s 也要放行编辑器。
  React.useEffect(() => {
    if (!attachmentCardPath || preview) return undefined
    if (attachmentNamesLoaded && !missingAttachmentRefsKey) return undefined
    if (attachmentBootstrapTimerRef.current !== null) {
      window.clearTimeout(attachmentBootstrapTimerRef.current)
    }
    attachmentBootstrapTimerRef.current = window.setTimeout(() => {
      attachmentBootstrapTimerRef.current = null
      setTimedOutEditorKey(editorInstanceKey)
    }, ATTACHMENT_BOOTSTRAP_TIMEOUT_MS)
    return () => {
      if (attachmentBootstrapTimerRef.current !== null) {
        window.clearTimeout(attachmentBootstrapTimerRef.current)
        attachmentBootstrapTimerRef.current = null
      }
    }
  }, [attachmentCardPath, preview, editorInstanceKey, attachmentNamesLoaded, missingAttachmentRefsKey])

  const lastBlockCountRef = React.useRef(persistedValue.blocks.length)
  const handleChange = React.useCallback((nextValue: SmartDocumentContent) => {
    // Normal text edits do not change the block count and do not need to walk
    // the whole block tree just to normalize attachment persistence fields.
    // Re-run the normalization when blocks are inserted/removed (the usual
    // attachment insertion path), and the regular save boundary remains the
    // final safety net for legacy attachment shapes.
    const blockCountChanged = nextValue.blocks.length !== lastBlockCountRef.current
    lastBlockCountRef.current = nextValue.blocks.length
    handlePersistedChange(blockCountChanged
      ? buildSmartDocumentPersistedValue(nextValue, knownAttachmentNamesRef.current)
      : nextValue)
  }, [handlePersistedChange])

  const cacheAttachmentRef = React.useCallback(async (attachmentRef: string) => {
    if (!attachmentCardPath) {
      throw new Error('当前文档未绑定附件目录，无法保存附件')
    }
    const url = await store.getAttachmentAbsoluteUrl(attachmentCardPath, attachmentRef)
    if (!url) throw new Error('附件写入成功，但无法生成访问地址')
    const name = getAttachmentFileNameFromRef(attachmentRef)
    attachmentUrlCacheRef.current.set(attachmentRef, url)
    attachmentUrlCachedAtRef.current.set(attachmentRef, Date.now())
    knownAttachmentNamesRef.current.add(name)
    publishAttachmentSnapshot()
    return {
      props: {
        url: attachmentRef,
        attachmentRef,
        name,
      },
    }
  }, [attachmentCardPath, publishAttachmentSnapshot, store])

  const uploadFile = React.useCallback(async (file: File) => {
    if (!attachmentCardPath) {
      throw new Error('当前文档未绑定附件目录，无法上传文件')
    }
    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result as string)
        reader.onerror = reject
        reader.readAsDataURL(file)
      })
      const base64Data = base64.split(',')[1]
      const attachmentRef = await store.writeAttachmentBase64(attachmentCardPath, file.name, file.type, base64Data)
      return await cacheAttachmentRef(attachmentRef)
    } catch (e) {
      logger.warn('SmartDocumentEditor', 'Failed to upload file', e)
      throw e
    }
  }, [attachmentCardPath, cacheAttachmentRef, store])

  const importRemoteImage = React.useCallback(async (url: string) => {
    if (!attachmentCardPath) {
      throw new Error('当前文档未绑定附件目录，无法保存远程图片')
    }
    try {
      // The main-process downloader validates public HTTP(S), rejects redirects
      // and non-image MIME types, enforces the attachment size limit, then
      // writes into _attach/. This avoids renderer CSP/CORS exceptions.
      const attachmentRef = await store.downloadAttachment(attachmentCardPath, url)
      return await cacheAttachmentRef(attachmentRef)
    } catch (e) {
      logger.warn('SmartDocumentEditor', 'Failed to import remote image', e)
      throw e
    }
  }, [attachmentCardPath, cacheAttachmentRef, store])

  const resolveFileUrl = React.useCallback(async (url: string) => {
    if (!url) return url
    if (!attachmentCardPath) return url
    if (!canDeriveAttachmentRefFromUrl(url) && !/^_attach[\\/]/i.test(url)) return url

    const attachmentRef = normalizeAttachmentRef(url)
    pruneExpiredAttachmentUrls(attachmentUrlCacheRef.current, attachmentUrlCachedAtRef.current)
    const cachedUrl = attachmentUrlCacheRef.current.get(attachmentRef)
    if (cachedUrl) return cachedUrl

    const resolvedUrl = await store.getAttachmentAbsoluteUrl(attachmentCardPath, attachmentRef)
    if (!resolvedUrl) return url

    attachmentUrlCacheRef.current.set(attachmentRef, resolvedUrl)
    attachmentUrlCachedAtRef.current.set(attachmentRef, Date.now())
    knownAttachmentNamesRef.current.add(getAttachmentFileNameFromRef(attachmentRef))
    return resolvedUrl
  }, [attachmentCardPath, store])

  return (
    <Suspense fallback={<div className="flex h-full w-full items-center justify-center text-muted-foreground">加载编辑器...</div>}>
      {/* 编辑器是崩过的高风险组件：单独隔离；切文档或 AI 外部写入（key 带 revision）时自动恢复 */}
      <ErrorBoundary label="智能文档编辑器" resetKeys={[editorInstanceKey]}>
        {attachmentsReady ? (
          <SmartDocumentEditor
            key={editorInstanceKey}
            value={runtimeValue}
            onChange={handleChange}
            onTocChange={onTocChange}
            onTocItemClickReady={onTocItemClickReady}
            onTocActiveChange={onTocActiveChange}
            uploadFile={uploadFile}
            importRemoteImage={importRemoteImage}
            resolveFileUrl={resolveFileUrl}
            onWordCountChange={onWordCountChange}
            onBlockLastModifiedChange={onBlockLastModifiedChange}
            onSelectionChange={publishSelection}
            onOpenDocumentByDocId={onOpenDocumentByDocId}
            attachmentInsertTargetKey={attachmentInsertTargetKey}
            nodeSelectDocumentKey={preview ? undefined : nodeSelectDocumentKey}
            attachmentCardPath={attachmentCardPath}
            readOnly={preview}
            registerGlobalHandlers={!preview}
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center text-muted-foreground">正在加载文档附件...</div>
        )}
      </ErrorBoundary>
    </Suspense>
  )
}

function MindMapDocumentAdapter({ value, title, onChange, onTocChange, onTocItemClickReady, onWordCountChange, attachmentInsertTargetKey, nodeSelectDocumentKey }: DocumentEditorAdapterProps) {
  const { objectValue, handleChange } = useStructuredDocumentValue(value, title, normalizeMindMapDocumentContent, onChange)
  const documentInstanceKey = attachmentInsertTargetKey || title

  // 非智能文档：以适配器子树提交作为编辑器挂载信号（懒加载子组件随后即挂载）。
  React.useEffect(() => {
    if (nodeSelectDocumentKey) notifyNodeSelectEditorMounted(nodeSelectDocumentKey)
  }, [nodeSelectDocumentKey])

  React.useEffect(() => {
    onTocChange([])
    onTocItemClickReady(null)
    onWordCountChange(null)
  }, [onTocChange, onTocItemClickReady, onWordCountChange])

  return (
    <Suspense fallback={<div className="flex h-full w-full items-center justify-center text-muted-foreground">加载编辑器...</div>}>
      <ErrorBoundary label="思维导图编辑器" resetKeys={[documentInstanceKey]}>
        <MindMapDocumentEditor key={documentInstanceKey} value={objectValue} onChange={handleChange} />
      </ErrorBoundary>
    </Suspense>
  )
}

/**
 * 独立「手绘流程图」文档（编辑器里新建、作为当前文档子项）的右栏编辑器。
 * 画布容器白板也是 excalidraw 类型，但不会被主动打开；万一旧链接指过来，
 * 这里照样能正常编辑，不再显示「已下线」占位。
 */
function ExcalidrawDocumentAdapter({
  value, title, onChange, onTocChange, onTocItemClickReady, onWordCountChange,
  attachmentInsertTargetKey, nodeSelectDocumentKey,
}: DocumentEditorAdapterProps) {
  const documentInstanceKey = attachmentInsertTargetKey || title
  const documentId = topoDocumentIdFromPath(documentInstanceKey)
  // 正文引用块改完图会发布外部写；按 revision 重挂载，右栏草稿才不会覆盖磁盘。
  const revision = useDocumentExternalRevision(documentId)

  React.useEffect(() => {
    if (nodeSelectDocumentKey) notifyNodeSelectEditorMounted(nodeSelectDocumentKey)
  }, [nodeSelectDocumentKey])

  React.useEffect(() => {
    onTocChange([])
    onTocItemClickReady(null)
    onWordCountChange(null)
  }, [onTocChange, onTocItemClickReady, onWordCountChange])

  return (
    <Suspense fallback={<div className="flex h-full w-full items-center justify-center text-muted-foreground">加载编辑器...</div>}>
      <ErrorBoundary label="手绘流程图编辑器" resetKeys={[documentInstanceKey, revision]}>
        <ExcalidrawDocumentEditor
          key={`${documentInstanceKey}#r${revision}`}
          value={value}
          title={title}
          onChange={onChange}
          documentId={documentId}
        />
      </ErrorBoundary>
    </Suspense>
  )
}

// 仍用 Partial：cardspec / image 等 container-only 载荷与已退场的 compat 类型
// 没有右栏 adapter，查找失败由 DocumentEditorHost 显示「已下线」占位，不再直接崩。
/**
 * 导入型 HTML 文档：只读阅读器。不接 value / onChange，不参与草稿与自动保存。
 * documentId + attachmentCardPath 交给主进程解析 local-file:// 载荷 URL。
 */
function HtmlDocumentAdapter({
  documentId,
  title,
  attachmentCardPath,
  attachmentInsertTargetKey,
  nodeSelectDocumentKey,
  onTocChange,
  onTocItemClickReady,
  onWordCountChange,
}: DocumentEditorAdapterProps) {
  React.useEffect(() => {
    if (nodeSelectDocumentKey) notifyNodeSelectEditorMounted(nodeSelectDocumentKey)
  }, [nodeSelectDocumentKey])

  React.useEffect(() => {
    onTocChange([])
    onTocItemClickReady(null)
    onWordCountChange(null)
  }, [onTocChange, onTocItemClickReady, onWordCountChange])

  return (
    <Suspense fallback={<div className="flex h-full w-full items-center justify-center text-muted-foreground">加载文档...</div>}>
      <ErrorBoundary label="HTML 文档阅读器" resetKeys={[documentId ?? attachmentInsertTargetKey]}>
        <HtmlDocumentViewer
          cardPath={attachmentCardPath}
          documentId={documentId ?? null}
          title={title}
        />
      </ErrorBoundary>
    </Suspense>
  )
}

export const DOCUMENT_EDITOR_REGISTRY: Partial<Record<TopoDocumentType, DocumentEditorTypeAdapter>> = {
  smart: {
    type: 'smart',
    render: (props) => <SmartDocumentAdapter {...props} />,
    hasToc: true,
    hasStats: true,
  },
  mindmap: {
    type: 'mindmap',
    render: (props) => <MindMapDocumentAdapter {...props} />,
  },
  excalidraw: {
    type: 'excalidraw',
    render: (props) => <ExcalidrawDocumentAdapter {...props} />,
  },
  html: {
    type: 'html',
    render: (props) => <HtmlDocumentAdapter {...props} />,
    hasToc: false,
    hasStats: false,
  },
}

export function getDocumentEditorAdapter(type: TopoDocumentType): DocumentEditorTypeAdapter | undefined {
  return DOCUMENT_EDITOR_REGISTRY[type]
}
