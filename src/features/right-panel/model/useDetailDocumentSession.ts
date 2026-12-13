import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useStorage } from '../../../core/storage'
import {
  getDocumentExternalRevision,
  getDocumentExternalWrite,
  markDocumentDirty,
  publishDocumentSaved,
  useDocumentExternalRevision,
} from '../../../features/documents/services/documentExternalWriteBus'
import { hasPendingFlush, registerTabSaver, startPendingFlush } from '../../../core/close-guard'
import { logger } from '../../../core/logger'
import { logAction } from '../../../core/log-backend'
import { logPerformanceMetric, PERFORMANCE_METRICS, takePerformanceMetricStart } from '../../../core/performance-log'
import { useCardContentStore } from './cardContentStore'
import { useDraftStore } from './draftStore'
import { useGraphStoreApi } from '../../../stores/graphStore'
import { toast } from '../../../shared/ui/Toaster/toastStore'
import { areDocumentContentsEqual, getDocumentContentLength, prepareStructuredDocumentContentForSave } from '../../../features/documents/model/documentContentSession'
import { isImportableDocumentType } from '../../../core/topoDocumentTypes'
import { useDetailPanelStore } from './detailPanelStore'

interface UseDetailDocumentSessionParams {
  tabId: string
  selectedNodeId: string | null
  nodePath: string | null
  currentDocumentKey: string
  activeDocumentPath: string
  activeTopoDocumentId: string | null
  isActive?: boolean
}

/** 陈旧草稿不可自动重试：重试会把用户旧内容覆盖回 AI 已写入的新正文。 */
class DocumentSaveStaleError extends Error {
  readonly tmRetryable = false

  constructor(message: string) {
    super(message)
    this.name = 'DocumentSaveStaleError'
  }
}

function isRetryableSaveError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return true
  return (error as { tmRetryable?: boolean }).tmRetryable !== false
}

/** cleanup 可能拿到上一次 commit 的闭包，保存时按 documentKey 回读最新草稿。 */
function readLatestDocumentDraft(key: string, fallback: unknown): unknown {
  const drafts = useDraftStore.getState().detailDrafts
  return Object.prototype.hasOwnProperty.call(drafts, key) ? drafts[key] : fallback
}

export function useDetailDocumentSession({
  tabId,
  selectedNodeId,
  nodePath,
  currentDocumentKey,
  activeDocumentPath,
  activeTopoDocumentId,
  isActive = true,
}: UseDetailDocumentSessionParams) {
  const storage = useStorage()
  const storeApi = useGraphStoreApi()
  // 导入型文档（HTML / 未来的 PDF）是只读的：由清单项的 type 判定，
  // 不读正文、不建草稿、不注册自动保存，也绝不把内容回写引用 JSON。
  // 从 store 直接订阅，避免 session 与 useDetailDocuments 形成循环依赖。
  const isReadOnlyDocument = useDetailPanelStore((state) => {
    if (!nodePath || !activeTopoDocumentId) return false
    const list = state.documentListsByNodePath[nodePath]
    const item = list?.find((doc) => doc.id === activeTopoDocumentId)
    return item ? isImportableDocumentType(item.type) : false
  })
  const hasDraft = useDraftStore((s) => Boolean(
    currentDocumentKey && Object.prototype.hasOwnProperty.call(s.detailDrafts, currentDocumentKey)
  ))
  const draftContent = useDraftStore((s) => currentDocumentKey ? (s.detailDrafts[currentDocumentKey] ?? '') : '')
  const setDraftContent = useDraftStore((s) => s.setDetailDraft)
  const detailEntry = useCardContentStore((s) => currentDocumentKey ? s.detailEntries[currentDocumentKey] : undefined)
  const setDetailContent = useCardContentStore((s) => s.setDetailContent)
  const [savedContentState, setSavedContentState] = useState<{ key: string; content: unknown }>(() => ({
    key: currentDocumentKey,
    content: detailEntry?.content ?? ''
  }))
  const savedContent = savedContentState.key === currentDocumentKey ? savedContentState.content : ''
  const [loadedDocumentKey, setLoadedDocumentKey] = useState(() => (detailEntry ? currentDocumentKey : ''))
  const [isDocumentDirty, setIsDocumentDirty] = useState(false)
  /** 只读文档恒为干净：即使残留旧草稿，也不显示脏状态、不触发 close-guard。 */
  const effectiveDirty = isReadOnlyDocument ? false : isDocumentDirty
  const contentRequestSeqRef = useRef(0)
  const saveRequestSeqRef = useRef(0)
  const draftVersionRef = useRef(0)
  const savedDraftVersionRef = useRef(0)
  const selectionPerfRef = useRef<{ nodeId: string; startedAt: number; logged: boolean } | null>(null)
  const externalRevision = useDocumentExternalRevision(activeTopoDocumentId)
  const adoptedExternalRevisionRef = useRef<{ docId: string | null; revision: number }>({
    docId: null, revision: -1,
  })

  const handleSave = useCallback(async () => {
    if (isReadOnlyDocument) return
    if (!selectedNodeId || !nodePath || !currentDocumentKey) return
    const saveKey = currentDocumentKey
    const saveSeq = ++saveRequestSeqRef.current
    const saveVersion = draftVersionRef.current
    const contentSnapshot = readLatestDocumentDraft(saveKey, draftContent)
    // AI 外部写入：本次保存启动时记下 revision，写盘前再比一次。若期间 AI 已写盘，
    // 这份 draft 就是陈旧的整篇内容，绝对不能覆盖回去（1500ms autosave 的最大风险）。
    const externalRevisionAtStart = activeTopoDocumentId
      ? getDocumentExternalRevision(activeTopoDocumentId)
      : 0
    const node = storeApi.getState().nodesMap.get(selectedNodeId)
    const label = node?.data.label
    const saveStartedAt = performance.now()
    let savedContentLength: number

    try {
      if (activeTopoDocumentId) {
        let contentToWrite: unknown
        try {
          contentToWrite = prepareStructuredDocumentContentForSave(contentSnapshot)
        } catch (parseError) {
          throw new Error(`文档内容解析失败，为防止覆盖，已终止保存: ${(parseError as Error).message}`, { cause: parseError })
        }

        if (contentToWrite === null) contentToWrite = {}
        if (activeTopoDocumentId
          && getDocumentExternalRevision(activeTopoDocumentId) !== externalRevisionAtStart) {
          // 外部写入的认领 effect 已把新内容设为干净基线，但这份 draft 尚未落盘。
          // 必须按失败上抛，否则 flush 会误以为保存成功，切文档后草稿静默丢失。
          throw new DocumentSaveStaleError('AI 外部写入已更新文档，当前草稿未保存，请重新编辑后再保存')
        }
        await storage.writeTopoDocument(nodePath, activeTopoDocumentId, contentToWrite)
        // 画布节点正文预览是只读镜像：右栏写盘成功后把新正文直接推给它。
        // 走 publishDocumentSaved 而不是 publishDocumentExternalWrite，避免 revision
        // 变化把右栏自己正在输入的编辑器重挂载。
        publishDocumentSaved({ documentId: activeTopoDocumentId, cardPath: nodePath, content: contentToWrite })

        if (saveRequestSeqRef.current !== saveSeq || draftVersionRef.current !== saveVersion || currentDocumentKey !== saveKey) {
          return
        }
        setDetailContent(saveKey, contentToWrite)
        setDraftContent(saveKey, contentToWrite)
        setSavedContentState({ key: saveKey, content: contentToWrite })
        savedDraftVersionRef.current = draftVersionRef.current
        setIsDocumentDirty(false)
        savedContentLength = getDocumentContentLength(contentToWrite)
      } else {
        if (saveRequestSeqRef.current !== saveSeq || draftVersionRef.current !== saveVersion || currentDocumentKey !== saveKey) {
          return
        }
        setDetailContent(saveKey, contentSnapshot)
        setSavedContentState({ key: saveKey, content: contentSnapshot })
        savedDraftVersionRef.current = draftVersionRef.current
        setIsDocumentDirty(false)
        savedContentLength = getDocumentContentLength(contentSnapshot)
      }

      logAction('document.save', 'DetailPanel', { nodePath, documentPath: activeDocumentPath, label })
      void logPerformanceMetric(PERFORMANCE_METRICS.detailSave, performance.now() - saveStartedAt, {
        success: true,
        nodeId: selectedNodeId,
        nodePath,
        documentPath: activeDocumentPath,
        contentLength: savedContentLength,
      }, 'DetailPanel')
    } catch (e) {
      void logPerformanceMetric(PERFORMANCE_METRICS.detailSave, performance.now() - saveStartedAt, {
        success: false,
        nodeId: selectedNodeId,
        nodePath,
        documentPath: activeDocumentPath,
        contentLength: getDocumentContentLength(contentSnapshot),
        error: e instanceof Error ? e.message : String(e),
      }, 'DetailPanel')
      logger.catch('DetailPanel', 'handleSave', e)
      throw e
    }
  }, [isReadOnlyDocument, activeDocumentPath, activeTopoDocumentId, selectedNodeId, nodePath, currentDocumentKey, storeApi, storage, draftContent, setDetailContent, setDraftContent])

  const flushDocumentSave = useCallback(async () => {
    if (isReadOnlyDocument) return
    if (!selectedNodeId || !nodePath || !currentDocumentKey) return
    if (draftVersionRef.current === savedDraftVersionRef.current) {
      setIsDocumentDirty(false)
      return
    }
    const latestDraft = readLatestDocumentDraft(currentDocumentKey, draftContent)
    if (areDocumentContentsEqual(latestDraft, savedContent)) {
      setIsDocumentDirty(false)
      savedDraftVersionRef.current = draftVersionRef.current
      return
    }
    try {
      await handleSave()
    } catch (e) {
      // 显式告警，但必须把失败上抛：useDetailDocuments / DetailPanel 的
      // `await flushDocumentSave()` 依赖异常取消导航，cleanup 与 close-guard
      // 则由调用方 / pending 队列负责接住并重试。
      const message = e instanceof Error ? e.message : String(e)
      toast({ level: 'error', title: '文档保存失败', message })
      throw e
    }
  }, [isReadOnlyDocument, selectedNodeId, nodePath, currentDocumentKey, draftContent, savedContent, handleSave])

  // cleanup 必须拿到「旧文档最后一次渲染」的 flush，而不是切换后新文档的 flush。
  // 用 effect 更新 ref（不能在 render 阶段赋值），保证 React 先跑 cleanup 时
  // ref 仍指向旧文档的最新闭包。
  const latestFlushRef = useRef(flushDocumentSave)
  useEffect(() => {
    latestFlushRef.current = flushDocumentSave
  }, [flushDocumentSave])

  const isContentLoaded = useMemo(() => {
    if (!currentDocumentKey) return false
    return loadedDocumentKey === currentDocumentKey || detailEntry !== undefined
  }, [currentDocumentKey, detailEntry, loadedDocumentKey])

  useEffect(() => {
    saveRequestSeqRef.current += 1
    draftVersionRef.current = 0
    savedDraftVersionRef.current = 0
    setSavedContentState({ key: currentDocumentKey, content: '' })
    setIsDocumentDirty(false)
  }, [selectedNodeId, nodePath, currentDocumentKey])

  useEffect(() => {
    if (!selectedNodeId) {
      selectionPerfRef.current = null
      return
    }
    const startedAt = takePerformanceMetricStart(PERFORMANCE_METRICS.nodeSelect, selectedNodeId) ?? performance.now()
    selectionPerfRef.current = {
      nodeId: selectedNodeId,
      startedAt,
      logged: false,
    }
  }, [selectedNodeId])

  useEffect(() => {
    const requestSeq = ++contentRequestSeqRef.current
    setLoadedDocumentKey('')
    if (isReadOnlyDocument) {
      // 导入型文档连 readTopoDocument 都不调：正文只由 iframe 从 local-file://
      // 按字节加载，这里只标记「内容已就绪」，避免草稿 / 保存 / AI 上下文碰它。
      setIsDocumentDirty(false)
      setLoadedDocumentKey(currentDocumentKey)
      return
    }
    if (!isActive || !selectedNodeId || !nodePath || !currentDocumentKey) return
    const readStartedAt = performance.now()

    const cachedContent = useCardContentStore.getState().detailEntries[currentDocumentKey]?.content
    if (cachedContent !== undefined) {
      setSavedContentState({ key: currentDocumentKey, content: cachedContent })
      setLoadedDocumentKey(currentDocumentKey)
      const cachedDrafts = useDraftStore.getState().detailDrafts
      const cachedDraft = cachedDrafts[currentDocumentKey]
      const cachedHasDraft = Object.prototype.hasOwnProperty.call(cachedDrafts, currentDocumentKey)
      if (!cachedHasDraft) {
        setDraftContent(currentDocumentKey, cachedContent)
        savedDraftVersionRef.current = draftVersionRef.current
        setIsDocumentDirty(false)
      } else {
        setIsDocumentDirty(!areDocumentContentsEqual(cachedDraft, cachedContent))
      }
      const selectionPerf = selectionPerfRef.current
      if (selectionPerf && selectionPerf.nodeId === selectedNodeId && !selectionPerf.logged) {
        selectionPerf.logged = true
        void logPerformanceMetric(PERFORMANCE_METRICS.nodeSelect, performance.now() - selectionPerf.startedAt, {
          success: true,
          nodeId: selectedNodeId,
          nodePath,
          documentPath: activeDocumentPath,
          cacheHit: true,
        }, 'DetailPanel')
      }
    }

    const readPromise = activeTopoDocumentId
      ? storage.readTopoDocument(nodePath, activeTopoDocumentId)
      : Promise.resolve('')

    readPromise.then((content: unknown) => {
      if (contentRequestSeqRef.current !== requestSeq) return
      const contentLength = getDocumentContentLength(content)
      void logPerformanceMetric(PERFORMANCE_METRICS.detailRead, performance.now() - readStartedAt, {
        success: true,
        nodeId: selectedNodeId,
        nodePath,
        documentPath: activeDocumentPath,
        contentLength,
      }, 'DetailPanel')
      setDetailContent(currentDocumentKey, content)
      setSavedContentState({ key: currentDocumentKey, content })
      setLoadedDocumentKey(currentDocumentKey)

      const currentDraft = useDraftStore.getState().detailDrafts[currentDocumentKey]
      const hasCurrentDraft = Object.prototype.hasOwnProperty.call(useDraftStore.getState().detailDrafts, currentDocumentKey)
      const draftChangedDuringRead = draftVersionRef.current > 0
      if (!hasCurrentDraft || (!draftChangedDuringRead && areDocumentContentsEqual(currentDraft, cachedContent))) {
        setDraftContent(currentDocumentKey, content)
        savedDraftVersionRef.current = draftVersionRef.current
        setIsDocumentDirty(false)
      } else {
        setIsDocumentDirty(!areDocumentContentsEqual(currentDraft, content))
      }
      const selectionPerf = selectionPerfRef.current
      if (selectionPerf && selectionPerf.nodeId === selectedNodeId && !selectionPerf.logged) {
        selectionPerf.logged = true
        void logPerformanceMetric(PERFORMANCE_METRICS.nodeSelect, performance.now() - selectionPerf.startedAt, {
          success: true,
          nodeId: selectedNodeId,
          nodePath,
          documentPath: activeDocumentPath,
          cacheHit: false,
          contentLength,
        }, 'DetailPanel')
      }
    }).catch(() => {
      if (contentRequestSeqRef.current !== requestSeq) return
      void logPerformanceMetric(PERFORMANCE_METRICS.detailRead, performance.now() - readStartedAt, {
        success: false,
        nodeId: selectedNodeId,
        nodePath,
        documentPath: activeDocumentPath,
      }, 'DetailPanel')
      setLoadedDocumentKey(currentDocumentKey)

      // Keep a local draft visible and dirty when the remote read fails. Clearing the
      // saved baseline here would make a failed read look like a successful empty load.
      if (!hasDraft) {
        setIsDocumentDirty(false)
      }

      const selectionPerf = selectionPerfRef.current
      if (selectionPerf && selectionPerf.nodeId === selectedNodeId && !selectionPerf.logged) {
        selectionPerf.logged = true
        void logPerformanceMetric(PERFORMANCE_METRICS.nodeSelect, performance.now() - selectionPerf.startedAt, {
          success: false,
          nodeId: selectedNodeId,
          nodePath,
          documentPath: activeDocumentPath,
        }, 'DetailPanel')
      }
    })
  }, [isReadOnlyDocument, isActive, selectedNodeId, nodePath, activeDocumentPath, currentDocumentKey, activeTopoDocumentId, storage, setDraftContent, setDetailContent])

  useEffect(() => {
    if (currentDocumentKey && detailEntry) {
      setSavedContentState({ key: currentDocumentKey, content: detailEntry.content })
    }
  }, [detailEntry, currentDocumentKey])

  // The previous session's cleanup closes over its own document key and draft
  // snapshot. Register it as a pending flush so a failure is not masked by the
  // new document's dirty=false and close-guard can retry the old document.
  useEffect(() => {
    const documentKey = currentDocumentKey
    return () => {
      const flush = latestFlushRef.current
      if (!documentKey) return
      void startPendingFlush(documentKey, flush, {
        retryable: isRetryableSaveError,
      }).catch(() => {})
    }
  }, [currentDocumentKey])

  const flushDocumentSaveRef = useRef(flushDocumentSave)
  flushDocumentSaveRef.current = flushDocumentSave
  const isDocumentDirtyRef = useRef(effectiveDirty)
  isDocumentDirtyRef.current = effectiveDirty

  useEffect(() => {
    return registerTabSaver(tabId, async () => {
      await flushDocumentSaveRef.current()
    }, () => isDocumentDirtyRef.current || hasPendingFlush())
  }, [tabId])

  const handleDraftChange = useCallback((value: unknown) => {
    if (isReadOnlyDocument || !currentDocumentKey) return
    draftVersionRef.current += 1
    setDraftContent(currentDocumentKey, value)
    setIsDocumentDirty(true)
  }, [isReadOnlyDocument, currentDocumentKey, setDraftContent])

  // AI 写入闸：把「当前文档是否正有未保存草稿」按会话实例（tabId）登记到外部写入总线。
  // 脏草稿存在时 AgentPatch 的预览阶段就会阻断，绝不靠静默合并去赌。
  // 登记与卸载清理拆成两个 effect：若把清理挂在同一个 effect 上，每次 dirty 变化
  // 都会先删再添 owner，中间那一瞬 isDocumentDirty 会误报「干净」。
  useEffect(() => {
    markDocumentDirty(activeTopoDocumentId, effectiveDirty, tabId)
  }, [activeTopoDocumentId, effectiveDirty, tabId])

  useEffect(() => () => {
    markDocumentDirty(activeTopoDocumentId, false, tabId)
  }, [activeTopoDocumentId, tabId])

  // AI 写盘成功后认领全新基线：draft / saved / detail cache 同步换成新内容，
  // 编辑器宿主按同一 revision 重挂载，于是下一次 autosave 拿到的已是新正文。
  useEffect(() => {
    if (isReadOnlyDocument) return
    if (!activeTopoDocumentId) {
      adoptedExternalRevisionRef.current = { docId: null, revision: -1 }
      return
    }
    if (adoptedExternalRevisionRef.current.docId !== activeTopoDocumentId) {
      // 首次见到这份文档只记基线；历史内容由正常的读盘链路负责加载。
      adoptedExternalRevisionRef.current = { docId: activeTopoDocumentId, revision: externalRevision }
      return
    }
    if (externalRevision <= adoptedExternalRevisionRef.current.revision) return
    adoptedExternalRevisionRef.current.revision = externalRevision
    const event = getDocumentExternalWrite(activeTopoDocumentId)
    if (!event || !currentDocumentKey) return
    setDetailContent(currentDocumentKey, event.content)
    setDraftContent(currentDocumentKey, event.content)
    setSavedContentState({ key: currentDocumentKey, content: event.content })
    setIsDocumentDirty(false)
    savedDraftVersionRef.current = draftVersionRef.current
  }, [isReadOnlyDocument, externalRevision, activeTopoDocumentId, currentDocumentKey, setDetailContent, setDraftContent])

  return {
    draftContent,
    isDocumentDirty: effectiveDirty,
    isContentLoaded,
    loadedDocumentKey,
    handleDraftChange,
    handleSave,
    flushDocumentSave,
  }
}
