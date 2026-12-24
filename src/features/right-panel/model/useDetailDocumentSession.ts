import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useStorage } from '../../../core/storage'
import {
  getDocumentExternalRevision,
  getDocumentExternalWrite,
  markDocumentDirty,
  publishDocumentSaved,
  subscribeDocumentExternalWrites,
} from '../../../features/documents/services/documentExternalWriteBus'
import { hasPendingFlush, registerTabSaver, startPendingFlush } from '../../../core/close-guard'
import { logger } from '../../../core/logger'
import { logAction } from '../../../core/log-backend'
import { logPerformanceMetric, PERFORMANCE_METRICS, takePerformanceMetricStart } from '../../../core/performance-log'
import { ensureIpcHandlerTimingSubscribed, waitIpcHandlerTiming } from '../../../core/ipcHandlerTiming'
import { takeNodeSelectClick, waitForNodeSelectEditorMount } from '../../../shared/observability/nodeSelectTrace'
import { useCardContentStore } from './cardContentStore'
import { useDraftStore } from './draftStore'
import { useGraphStoreApi } from '../../../stores/graphStore'
import { toast } from '../../../shared/ui/Toaster/toastStore'
import { areDocumentContentsEqual, getDocumentContentLength, prepareStructuredDocumentContentForSave } from '../../../features/documents/model/documentContentSession'
import { ensureStableBlockIds, type BlockNoteBlock } from '../../../features/documents/public'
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

/** node_select 等待编辑器挂载的上限：异常慢时也要保留真实耗时，不提前截断样本。 */
const NODE_SELECT_EDITOR_MOUNT_TIMEOUT_MS = 15000
/** 等待主进程自报 computeMs 的上限（正常在 invoke 回复前后几毫秒内到达）。 */
const NODE_SELECT_HANDLER_TIMING_WAIT_MS = 60

interface NodeSelectSelectionPerf {
  nodeId: string
  startedAt: number
  clickAt: number | null
  clickToSelectCommit: number | null
  detailEffectStart: number | null
  logged: boolean
  cancelEditorWait: (() => void) | null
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
  // 磁盘基线直接派生自 detailEntries 缓存（读盘 / 保存 / AI 认领都会写入它），
  // 不再维护第二份本地 state，避免切文档后两份基线短暂不一致。
  const savedContent = detailEntry?.content ?? ''
  // 缓存命中时若草稿尚未落到 store（例如只清了 draft 或别的会话刚写入缓存），
  // 必须先等草稿就绪再挂载编辑器：SmartDocumentEditor 的 initialContent 只在
  // mount 时读一次，先挂空编辑器会把空白内容当成编辑起点。
  const [loadedDocumentKey, setLoadedDocumentKey] = useState(() => (
    detailEntry && (hasDraft || isReadOnlyDocument) ? currentDocumentKey : ''
  ))
  // dirty 状态绑定它所属的 documentKey：切文档后旧 key 的 dirty 不会污染新文档，
  // 旧文档迟到的保存完成回调也只会改回它自己 key 的状态。切到新 key 后、读盘
  // 结果回来之前，直接按「缓存草稿 vs 缓存基线」派生，避免在 effect 里同步写 state。
  const [dirtyState, setDirtyState] = useState<{ key: string; dirty: boolean }>(() => ({
    key: '',
    dirty: false,
  }))
  const isDocumentDirty = dirtyState.key === currentDocumentKey
    ? dirtyState.dirty
    : (hasDraft && detailEntry !== undefined
      ? !areDocumentContentsEqual(draftContent, detailEntry.content)
      : false)
  /** 只读文档恒为干净：即使残留旧草稿，也不显示脏状态、不触发 close-guard。 */
  const effectiveDirty = isReadOnlyDocument ? false : isDocumentDirty
  const contentRequestSeqRef = useRef(0)
  const saveRequestSeqRef = useRef(0)
  const draftVersionRef = useRef(0)
  const savedDraftVersionRef = useRef(0)
  const selectionPerfRef = useRef<NodeSelectSelectionPerf | null>(null)
  const adoptedExternalRevisionRef = useRef<{ docId: string | null; revision: number }>({
    docId: null, revision: -1,
  })
  // 异步写盘完成 / 外部写入事件到来时，用它确认会话是否仍停留在同一文档：
  // 旧文档迟到的保存结果绝不能改写新文档的 dirty / 版本基线（写盘很快，但切
  // 节点后立刻在新文档输入时旧保存可能恰好回来）。
  const currentDocumentKeyRef = useRef(currentDocumentKey)
  const activeTopoDocumentIdRef = useRef(activeTopoDocumentId)
  const isReadOnlyDocumentRef = useRef(isReadOnlyDocument)
  useLayoutEffect(() => {
    currentDocumentKeyRef.current = currentDocumentKey
    activeTopoDocumentIdRef.current = activeTopoDocumentId
    isReadOnlyDocumentRef.current = isReadOnlyDocument
  }, [currentDocumentKey, activeTopoDocumentId, isReadOnlyDocument])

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
        let contentToWrite: Record<string, unknown> | null
        try {
          contentToWrite = prepareStructuredDocumentContentForSave(contentSnapshot)
        } catch (parseError) {
          throw new Error(`文档内容解析失败，为防止覆盖，已终止保存: ${(parseError as Error).message}`, { cause: parseError })
        }

        if (contentToWrite === null) contentToWrite = {}
        // 智能文档保存边界兜底：输入过程不再逐键遍历全树补 id（见 withSmartDocumentUpdatedAt），
        // 落盘前统一次补齐兼容性 id；已有 id 的块会原样返回原数组引用，不产生额外拷贝。
        if (typeof contentToWrite.schema === 'string'
          && contentToWrite.schema === 'topomind.smart-document'
          && Array.isArray(contentToWrite.blocks)) {
          const blocks = contentToWrite.blocks as BlockNoteBlock[]
          const ensured = ensureStableBlockIds(blocks)
          if (ensured !== blocks) contentToWrite = { ...contentToWrite, blocks: ensured }
        }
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

        // 会话可能已切到别的文档：key 切换 effect 会递增 saveRequestSeqRef，
        // 这里再用 currentDocumentKeyRef 兜底确认「当前仍是 saveKey」。
        // 旧文档迟到的保存结果绝不能改写新文档的 dirty / 版本基线。
        if (saveRequestSeqRef.current !== saveSeq
          || currentDocumentKeyRef.current !== saveKey
          || draftVersionRef.current !== saveVersion) {
          return
        }
        setDetailContent(saveKey, contentToWrite)
        setDraftContent(saveKey, contentToWrite)
        savedDraftVersionRef.current = draftVersionRef.current
        setDirtyState({ key: saveKey, dirty: false })
        savedContentLength = getDocumentContentLength(contentToWrite)
      } else {
        if (saveRequestSeqRef.current !== saveSeq
          || currentDocumentKeyRef.current !== saveKey
          || draftVersionRef.current !== saveVersion) {
          return
        }
        setDetailContent(saveKey, contentSnapshot)
        savedDraftVersionRef.current = draftVersionRef.current
        setDirtyState({ key: saveKey, dirty: false })
        savedContentLength = getDocumentContentLength(contentSnapshot)
      }

      logAction('document.save', 'DetailPanel', { nodePath, documentPath: activeDocumentPath, label })
      void logPerformanceMetric(PERFORMANCE_METRICS.detailSave, performance.now() - saveStartedAt, {
        success: true,
        nodeId: selectedNodeId,
        nodePath,
        documentPath: activeDocumentPath,
        contentLength: savedContentLength,
        contextKey: activeDocumentPath || nodePath,
      }, 'DetailPanel')
    } catch (e) {
      void logPerformanceMetric(PERFORMANCE_METRICS.detailSave, performance.now() - saveStartedAt, {
        success: false,
        nodeId: selectedNodeId,
        nodePath,
        documentPath: activeDocumentPath,
        contentLength: getDocumentContentLength(contentSnapshot),
        contextKey: activeDocumentPath || nodePath,
        error: e instanceof Error ? e.message : String(e),
      }, 'DetailPanel')
      logger.catch('DetailPanel', 'handleSave', e)
      throw e
    }
  }, [isReadOnlyDocument, activeDocumentPath, activeTopoDocumentId, selectedNodeId, nodePath, currentDocumentKey, storeApi, storage, draftContent, setDetailContent, setDraftContent])

  const flushDocumentSave = useCallback(async () => {
    if (isReadOnlyDocument) return
    if (!selectedNodeId || !nodePath || !currentDocumentKey) return
    // 这个闭包可能是旧文档的（cleanup 时调用）：只有会话仍停留在同一文档时
    // 才允许改动共享的版本基线 / dirty 状态，否则只做写盘。
    const isCurrentDocument = currentDocumentKeyRef.current === currentDocumentKey
    const markClean = () => {
      if (!isCurrentDocument) return
      setDirtyState((prev) => (
        prev.key === currentDocumentKey && prev.dirty
          ? { key: currentDocumentKey, dirty: false }
          : prev
      ))
    }
    if (draftVersionRef.current === savedDraftVersionRef.current) {
      markClean()
      return
    }
    const latestDraft = readLatestDocumentDraft(currentDocumentKey, draftContent)
    if (areDocumentContentsEqual(latestDraft, savedContent)) {
      markClean()
      if (isCurrentDocument) savedDraftVersionRef.current = draftVersionRef.current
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
    // 导入型文档不读正文、不挂草稿，标记 loaded 反而要多一次渲染：直接视为就绪。
    if (isReadOnlyDocument) return true
    if (loadedDocumentKey === currentDocumentKey) return true
    // 缓存命中时还必须等草稿就位：否则 SmartDocumentEditor 会先以空 value 挂载，
    // 而它的 initialContent 只在 mount 时读一次，之后写入 store 的草稿无法回填。
    return detailEntry !== undefined && hasDraft
  }, [currentDocumentKey, detailEntry, hasDraft, isReadOnlyDocument, loadedDocumentKey])

  // key 变化只重置版本基线（ref，不触发渲染）；dirty / savedContent 都按
  // documentKey 派生，旧文档的状态天然不会泄漏到新文档。
  useEffect(() => {
    saveRequestSeqRef.current += 1
    draftVersionRef.current = 0
    savedDraftVersionRef.current = 0
  }, [selectedNodeId, nodePath, currentDocumentKey])

  useEffect(() => {
    if (!selectedNodeId) {
      selectionPerfRef.current?.cancelEditorWait?.()
      selectionPerfRef.current = null
      return
    }
    ensureIpcHandlerTimingSubscribed()
    const startedAt = takePerformanceMetricStart(PERFORMANCE_METRICS.nodeSelect, selectedNodeId) ?? performance.now()
    // 点击入口登记过 clickAt / selectCommitMs 时一并带入，用于拆分 0 号样本。
    const click = takeNodeSelectClick(selectedNodeId, startedAt)
    selectionPerfRef.current = {
      nodeId: selectedNodeId,
      startedAt,
      clickAt: click ? click.clickAt : null,
      clickToSelectCommit: click?.selectCommitMs ?? null,
      detailEffectStart: null,
      logged: false,
      cancelEditorWait: null,
    }
    return () => {
      // 选中切走 / 卸载时取消未完成的编辑器挂载等待，旧样本随 selectionPerfRef 替换被丢弃。
      const pending = selectionPerfRef.current
      if (pending && pending.nodeId === selectedNodeId) pending.cancelEditorWait?.()
    }
  }, [selectedNodeId])

  useEffect(() => {
    const requestSeq = ++contentRequestSeqRef.current
    if (isReadOnlyDocument) {
      // 导入型文档连 readTopoDocument 都不调：正文只由 iframe 从 local-file://
      // 按字节加载，isContentLoaded 对只读文档恒为 true，避免草稿 / 保存 /
      // AI 上下文碰它。
      return
    }
    if (!isActive || !selectedNodeId || !nodePath || !currentDocumentKey) return
    const readStartedAt = performance.now()

    const selectionPerfAtRead = selectionPerfRef.current
    if (selectionPerfAtRead && selectionPerfAtRead.nodeId === selectedNodeId) {
      // 第二段：点击 → 读 effect 真正开始（React 调度 / useDeferredValue / 详情树渲染都算在这里）。
      const baseAt = selectionPerfAtRead.clickAt ?? selectionPerfAtRead.startedAt
      selectionPerfAtRead.detailEffectStart = Math.max(0, readStartedAt - baseAt)
    }

    /**
     * P1-1 分段归因：正文就绪后等编辑器真实挂载（或明确跳过 / 超时）再一次性上报
     * node_select，durationMs 才是用户感知的「点击 → 首屏内容可用」；五段值分别记录
     * clickToSelectCommit / detailEffectStart / readIpcQueue / readIpcHandler / editorMount。
     * 读取失败没有编辑器可等，立即上报并保留既有 success:false 语义。
     */
    const reportNodeSelect = (
      selectionPerf: NodeSelectSelectionPerf,
      requestSeq: number,
      params: Record<string, unknown>,
      success: boolean,
      contentReadyAt: number,
      ipcRttMs: number | null,
    ) => {
      if (selectionPerf.logged) return
      selectionPerf.logged = true
      const baseParams = {
        ...params,
        clickToSelectCommit: selectionPerf.clickToSelectCommit,
        detailEffectStart: selectionPerf.detailEffectStart,
      }
      const emit = (segments: Record<string, unknown>) => {
        if (contentRequestSeqRef.current !== requestSeq || selectionPerfRef.current !== selectionPerf) return
        void logPerformanceMetric(PERFORMANCE_METRICS.nodeSelect, performance.now() - selectionPerf.startedAt, {
          ...baseParams,
          ...segments,
        }, 'DetailPanel')
      }
      if (!success || !currentDocumentKey) {
        emit({
          readIpcQueue: null,
          readIpcHandler: null,
          editorMount: null,
          editorMountTimedOut: false,
          editorMountSkipped: true,
        })
        return
      }
      const wait = waitForNodeSelectEditorMount(
        currentDocumentKey,
        selectionPerf.clickAt ?? selectionPerf.startedAt,
        NODE_SELECT_EDITOR_MOUNT_TIMEOUT_MS,
      )
      selectionPerf.cancelEditorWait = wait.cancel
      // 只有真正走了读盘 IPC 的路径才去领 handler 自报耗时（缓存命中没有读盘 RTT）。
      const handlerTimingPromise = ipcRttMs !== null && activeTopoDocumentId
        ? waitIpcHandlerTiming('db:readTopoDocument', nodePath, activeTopoDocumentId, NODE_SELECT_HANDLER_TIMING_WAIT_MS)
        : Promise.resolve(null)
      void Promise.all([wait.promise, handlerTimingPromise]).then(([mountResult, handlerMs]) => {
        if (selectionPerf.cancelEditorWait === wait.cancel) selectionPerf.cancelEditorWait = null
        const readIpcHandler = handlerMs
        const readIpcQueue = ipcRttMs !== null && handlerMs !== null
          ? Math.max(0, ipcRttMs - handlerMs)
          : null
        const editorMount = mountResult.mountedAt !== null
          ? Math.max(0, mountResult.mountedAt - contentReadyAt)
          : null
        emit({
          readIpcQueue,
          readIpcHandler,
          editorMount,
          editorMountTimedOut: mountResult.timedOut,
          editorMountSkipped: mountResult.skipped,
        })
      })
    }

    const cachedContent = useCardContentStore.getState().detailEntries[currentDocumentKey]?.content
    if (cachedContent !== undefined) {
      const cachedDrafts = useDraftStore.getState().detailDrafts
      const cachedDraft = cachedDrafts[currentDocumentKey]
      const cachedHasDraft = Object.prototype.hasOwnProperty.call(cachedDrafts, currentDocumentKey)
      if (!cachedHasDraft) {
        setDraftContent(currentDocumentKey, cachedContent)
        savedDraftVersionRef.current = draftVersionRef.current
      } else {
        const dirty = !areDocumentContentsEqual(cachedDraft, cachedContent)
        // 现存草稿与基线有差异时，必须让版本号不再相等：否则 flush 的
        // `draftVersion === savedDraftVersion` 快路径会把它误判为干净并清掉 dirty，
        // 草稿永远不会落盘。dirty 本身由 isDocumentDirty 按缓存派生。
        if (dirty && draftVersionRef.current === savedDraftVersionRef.current) {
          draftVersionRef.current += 1
        }
      }
      const selectionPerf = selectionPerfRef.current
      if (selectionPerf && selectionPerf.nodeId === selectedNodeId && !selectionPerf.logged) {
        reportNodeSelect(selectionPerf, requestSeq, {
          success: true,
          nodeId: selectedNodeId,
          nodePath,
          documentPath: activeDocumentPath,
          cacheHit: true,
        }, true, readStartedAt, null)
      }
    }

    const ipcStartedAt = performance.now()
    const readPromise = activeTopoDocumentId
      ? storage.readTopoDocument(nodePath, activeTopoDocumentId)
      : Promise.resolve('')

    readPromise.then((content: unknown) => {
      if (contentRequestSeqRef.current !== requestSeq) return
      const contentReadyAt = performance.now()
      const contentLength = getDocumentContentLength(content)
      void logPerformanceMetric(PERFORMANCE_METRICS.detailRead, performance.now() - readStartedAt, {
        success: true,
        nodeId: selectedNodeId,
        nodePath,
        documentPath: activeDocumentPath,
        contentLength,
        contextKey: activeDocumentPath || nodePath,
      }, 'DetailPanel')
      setDetailContent(currentDocumentKey, content)
      setLoadedDocumentKey(currentDocumentKey)

      const currentDraft = useDraftStore.getState().detailDrafts[currentDocumentKey]
      const hasCurrentDraft = Object.prototype.hasOwnProperty.call(useDraftStore.getState().detailDrafts, currentDocumentKey)
      const draftChangedDuringRead = draftVersionRef.current > 0
      if (!hasCurrentDraft || (!draftChangedDuringRead && areDocumentContentsEqual(currentDraft, cachedContent))) {
        setDraftContent(currentDocumentKey, content)
        savedDraftVersionRef.current = draftVersionRef.current
        setDirtyState({ key: currentDocumentKey, dirty: false })
      } else {
        const dirty = !areDocumentContentsEqual(currentDraft, content)
        if (dirty && draftVersionRef.current === savedDraftVersionRef.current) {
          draftVersionRef.current += 1
        }
        setDirtyState({ key: currentDocumentKey, dirty })
      }
      const selectionPerf = selectionPerfRef.current
      if (selectionPerf && selectionPerf.nodeId === selectedNodeId && !selectionPerf.logged) {
        reportNodeSelect(selectionPerf, requestSeq, {
          success: true,
          nodeId: selectedNodeId,
          nodePath,
          documentPath: activeDocumentPath,
          cacheHit: false,
          contentLength,
        }, true, contentReadyAt, activeTopoDocumentId ? Math.max(0, contentReadyAt - ipcStartedAt) : null)
      }
    }).catch(() => {
      if (contentRequestSeqRef.current !== requestSeq) return
      void logPerformanceMetric(PERFORMANCE_METRICS.detailRead, performance.now() - readStartedAt, {
        success: false,
        nodeId: selectedNodeId,
        nodePath,
        documentPath: activeDocumentPath,
        contextKey: activeDocumentPath || nodePath,
      }, 'DetailPanel')
      setLoadedDocumentKey(currentDocumentKey)

      // Keep a local draft visible and dirty when the remote read fails. Clearing the
      // saved baseline here would make a failed read look like a successful empty load.
      // 用 store 实时状态判断（不能依赖 effect 闭包里的 hasDraft：读盘期间草稿
      // 可能刚写入，旧闭包会把带草稿的文档误标为干净）。
      const hasStoredDraft = Object.prototype.hasOwnProperty.call(
        useDraftStore.getState().detailDrafts,
        currentDocumentKey,
      )
      if (!hasStoredDraft) {
        setDirtyState({ key: currentDocumentKey, dirty: false })
      }

      const selectionPerf = selectionPerfRef.current
      if (selectionPerf && selectionPerf.nodeId === selectedNodeId && !selectionPerf.logged) {
        reportNodeSelect(selectionPerf, requestSeq, {
          success: false,
          nodeId: selectedNodeId,
          nodePath,
          documentPath: activeDocumentPath,
        }, false, performance.now(), null)
      }
    })
  }, [isReadOnlyDocument, isActive, selectedNodeId, nodePath, activeDocumentPath, currentDocumentKey, activeTopoDocumentId, storage, setDraftContent, setDetailContent])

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

  const isDocumentDirtyRef = useRef(effectiveDirty)
  useLayoutEffect(() => {
    isDocumentDirtyRef.current = effectiveDirty
  }, [effectiveDirty])

  useEffect(() => {
    return registerTabSaver(tabId, async () => {
      await latestFlushRef.current()
    }, () => isDocumentDirtyRef.current || hasPendingFlush())
  }, [tabId])

  const handleDraftChange = useCallback((value: unknown) => {
    if (isReadOnlyDocument || !currentDocumentKey) return
    draftVersionRef.current += 1
    setDraftContent(currentDocumentKey, value)
    setDirtyState({ key: currentDocumentKey, dirty: true })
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
  // 基线 effect 只写 ref（不触发渲染）：切到某文档时记下当时的 revision，
  // 之后只有更大的 revision 才需要认领。
  useEffect(() => {
    if (isReadOnlyDocument) return
    if (!activeTopoDocumentId) {
      adoptedExternalRevisionRef.current = { docId: null, revision: -1 }
      return
    }
    if (adoptedExternalRevisionRef.current.docId !== activeTopoDocumentId) {
      // 首次见到这份文档只记基线；历史内容由正常的读盘链路负责加载。
      adoptedExternalRevisionRef.current = {
        docId: activeTopoDocumentId,
        revision: getDocumentExternalRevision(activeTopoDocumentId),
      }
    }
  }, [isReadOnlyDocument, activeTopoDocumentId])

  // 外部写入是事件而不是渲染派生：直接订阅总线，在回调里认领新基线，
  // 避免在 effect 函数体里同步 setState。
  useEffect(() => {
    return subscribeDocumentExternalWrites(() => {
      if (isReadOnlyDocumentRef.current) return
      const docId = activeTopoDocumentIdRef.current
      const key = currentDocumentKeyRef.current
      if (!docId || !key) return
      const revision = getDocumentExternalRevision(docId)
      const adopted = adoptedExternalRevisionRef.current
      if (adopted.docId !== docId) {
        adoptedExternalRevisionRef.current = { docId, revision }
        return
      }
      if (revision <= adopted.revision) return
      adopted.revision = revision
      const event = getDocumentExternalWrite(docId)
      if (!event) return
      setDetailContent(key, event.content)
      setDraftContent(key, event.content)
      savedDraftVersionRef.current = draftVersionRef.current
      setDirtyState({ key, dirty: false })
    })
  }, [setDetailContent, setDraftContent])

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
