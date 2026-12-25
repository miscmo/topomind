/**
 * HTML 卡片容器节点内的沙箱预览。
 *
 * 卡片 = 跑在沙箱 iframe 里的函数：宿主提供契约（`htmlCardContract`），卡片内部实现
 * 完全自由。本组件是宿主这一侧的**全部**实现，因此也是全部宿主责任的唯一落点。
 *
 * 与其它容器预览的关键差别：
 *
 * 1. **自己读盘、按 documentId 定向订阅**（`useDocumentExternalRevision`），不吃
 *    ContainerCard 传下来的 `content`、也不订阅全局 `activeContainerStore.revision`
 *    —— 全局 revision 会让房间里所有容器节点为一次无关写盘一起重读 + 重新 normalize。
 *    ContainerCard 那次多余的读盘由 `ContainerTypeSpec.ownsDataRead` 关掉。
 *
 * 2. **只有内容版本变化才重挂 iframe**。`frameKey = docId : version : reloadNonce`：
 *    主题 / 数据 / 尺寸变化一律走 `postMessage`（不换文档 URL），卡片内部状态不丢。
 *    代价是 iframe 内存随节点数线性增长 —— 挂载预算与淘汰按设计文档排在 P3。
 *
 * 3. **内容区恒归卡片**：不再有「先选中才能交互」的蒙版。节点级操作（移动 / resize /
 *    右键 / 选中）全部交给 ContainerCard 的外框控制层；卡片只在两种情况下被盖住：
 *    画布只读，以及**宿主手势进行中**（`htmlCardHostGesture` 护盾 —— 指针落进跨源
 *    iframe 后宿主收不到 pointerup，不让出命中会把宿主拖拽永久卡死）。
 *
 *    action 闸门随之从「已选中」换成「非只读 &&（已选中 || 卡片持有键盘焦点）」：
 *    焦点是宿主侧可观测的信号（`document.activeElement === iframe`），卡片伪造不了，
 *    后台卡片自发导航用户的那条防线不能因为内容区恒可交互而失守。
 *
 * 安全边界不在本组件的校验里，而在 iframe 的 `sandbox="allow-scripts"`（opaque origin）
 * 与 CSP（`default-src 'none'` + `connect-src 'none'`）。本组件负责的是**收窄出参**：
 * 白名单 + 参数 schema + 频率上限 + 熔断降级。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useReactFlow, useStore } from '../../native/nativeFlow'
import type { ContainerPreviewProps } from '../containerRenderers'
import {
  htmlCardContentVersion,
  normalizeHtmlCardDocumentContent,
  type HtmlCardDocumentContent,
} from '@/features/documents/public'
import { useDocumentExternalRevision, subscribeDocumentExternalWrites, subscribeDocumentSaves } from '@/features/documents/public'
import { requestOpenDocumentLink } from '@/features/documents/public'
import { invokeIpc } from '../../../../../core/ipc.ts'
import { useStorage } from '../../../../../core/storage'
import { logAction } from '../../../../../core/log-backend'
import { recordPerformance } from '../../../../../core/performance-log'
import { PERFORMANCE_METRICS } from '../../../../../shared/observability/performanceContract'
import { useGraphContext } from '../../../../../contexts/GraphContext'
import { basenameRef } from '../../../../../domain/graph/path-utils'
import { useConfirmStore } from '../../../../../shared/ui/ConfirmModal/confirmStore'
import { toast } from '../../../../../shared/ui/Toaster/toastStore'
import { useGraphStore, useGraphStoreApi } from '../../../../../stores/graphStore'
import { useGraphUiStore } from '../../../../../stores/graphUiStore'
import { tabStore } from '../../../../../stores/tabs/tabStore'
import { isDarkTheme, useThemeStore } from '../../../../../stores/themeStore'
import {
  HTMLCARD_CONTRACT_LIMITS,
  HTMLCARD_HOST_MARK,
  allowCardAction,
  allowCardReload,
  allowCardResize,
  buildCardInput,
  cardInputKey,
  clearCardErrors,
  createCardAuditState,
  parseCardOutput,
  recordCardError,
  recordMissedPong,
  recordPong,
  type CardActionArgs,
  type CardActionId,
  type CardCreateDocType,
  type CardInput,
  type CardOutput,
} from './htmlCardContract'
import { HTMLCARD_SANDBOX, createHtmlCardDocumentUrl } from './htmlCardRuntime'
import { rememberCardDocumentId } from './htmlCardProcessWarmup'
import { isHostGestureActive, subscribeHostGesture } from './htmlCardHostGesture'
import {
  HTMLCARD_LOD_MIN_ZOOM,
  acquireFrameLease,
  activeFrameCount,
  evictedFrameCount,
  updateFramePriority,
} from './htmlCardFrameBudget'
import {
  releaseCardMount,
  requestCardMount,
  type CardMountOrder,
} from './htmlCardMountQueue'
import {
  readRoomDocCount,
  refreshRoomDocCount,
  subscribeRoomDocCount,
} from './htmlCardRoomDocCount'

/**
 * 卡片把 `tm.log` / 报错 / 被拒的 action 全往这里记。
 *
 * P2 起改用**已登记**的统一日志事件（P1 用的是内存 trace `recordStep`）：
 * 卡片是任意 JS，静态门禁管不到它会不会发疯，只能靠运行时观测；这些事件是
 * 排查「卡片把宿主怎么了」的唯一线索。
 *
 * 入参刻意收成字面量联合类型：新增事件必须先去 `LOG_ACTIONS` 登记，
 * 否则 `verify:logging` C9 与本文件的门禁断言都会失败。
 */
const AUDIT_PARAM_LIMIT = 200
type HtmlCardAuditAction =
  | 'htmlcard.action'
  | 'htmlcard.action_rejected'
  | 'htmlcard.action_failed'
  | 'htmlcard.error'
  | 'htmlcard.degraded'
  | 'htmlcard.reload'
  | 'htmlcard.resize_rejected'
  | 'htmlcard.output_rejected'
  | 'htmlcard.log'

/**
 * 本次会话累计 iframe 挂载次数；随样本上报，便于在监控页看出「重挂风暴」。
 *
 * 与画板的 `redrawTotal` 同构：模块级而不是 ref 级，因为「风暴」是**跨节点**现象
 * —— 单张卡片重挂 3 次很正常，30 张卡片各重挂 3 次才是事故。
 */
let mountTotal = 0

/**
 * gauge：存活 iframe 数 + 累计淘汰数。iframe 内存随节点数线性增长，是本方案唯一的性能风险。
 *
 * 两个数都来自挂载预算（`htmlCardFrameBudget`）而不是本文件的模块级计数器：
 * 淘汰是**跨实例**决策，只有预算表知道「现在到底活着几个」。
 * 存活数按 scope（本标签页）统计：画布常驻挂载后每个标签页各有一份预算，
 * 报全局合计会让单标签页的淘汰策略看起来永远「没满」。
 */
function reportActiveFrames(scope: object, documentId: string): void {
  recordPerformance(PERFORMANCE_METRICS.htmlcardActiveFrames, 0, {
    module: 'HtmlCardPreview',
    contextKey: documentId,
    params: { activeFrames: activeFrameCount(scope), evicted: evictedFrameCount() },
  })
}

function HtmlCardPlaceholder({ text }: { text: string }) {
  return (
    <div className="flex h-full w-full items-center justify-center px-3 text-center">
      <span className="rounded bg-[color:color-mix(in_srgb,var(--color-surface)_85%,transparent)] px-2 py-1 text-[length:var(--font-size-sm)] leading-4 text-[color:var(--color-text-muted)]">
        {text}
      </span>
    </div>
  )
}

/**
 * 挂载预算淘汰后的占位：只剩摘要 + 一个手动「重新加载」。
 *
 * 刻意**不自动**重试：自动重试会和正在挂载的卡片互相淘汰，房间一大就变成
 * 「谁都在挂、谁都被踢」的抖动。原始 html 仍在磁盘上，绝不丢。
 */
function HtmlCardEvicted({ summary, onRestore }: { summary: string; onRestore: () => void }) {
  return (
    <div
      className="flex h-full w-full flex-col items-start gap-1 overflow-hidden px-3 py-2"
      data-tm-htmlcard-evicted="true"
    >
      <span className="text-[length:var(--font-size-xs)] leading-4 text-[color:var(--color-text-muted)]">
        同时渲染的卡片过多，此卡片已暂停渲染（原始代码已保留）
      </span>
      <span className="line-clamp-4 text-[length:var(--font-size-sm)] leading-5 text-[color:var(--color-text)]">
        {summary || '（该卡片没有摘要）'}
      </span>
      <button
        type="button"
        className="mt-1 rounded border border-[var(--color-border)] px-2 py-0.5 text-[length:var(--font-size-xs)] leading-4 text-[color:var(--color-text-muted)] hover:bg-[var(--color-hover-bg)]"
        onClick={onRestore}
      >
        重新加载卡片
      </button>
    </div>
  )
}

/** 熔断后的降级视图：只剩摘要。原始 html 仍在磁盘上，绝不抹除。 */
function HtmlCardDegraded({ summary, reason }: { summary: string; reason: string }) {
  return (
    <div
      className="flex h-full w-full flex-col gap-1 overflow-hidden px-3 py-2"
      data-tm-htmlcard-degraded={reason}
    >
      <span className="text-[length:var(--font-size-xs)] leading-4 text-[color:var(--color-text-muted)]">
        卡片运行异常，已降级为摘要（原始代码已保留）
      </span>
      <span className="line-clamp-6 text-[length:var(--font-size-sm)] leading-5 text-[color:var(--color-text)]">
        {summary || '（该卡片没有摘要）'}
      </span>
    </div>
  )
}

export const HtmlCardPreview = memo(function HtmlCardPreview({
  nodeId, documentId, cardPath, title, visible, nodeData, selected, readOnly,
}: ContainerPreviewProps) {
  const storage = useStorage()
  const graph = useGraphContext()
  const storeApi = useGraphStoreApi()
  const reactFlow = useReactFlow()
  /**
   * 远景 LOD：缩放低于阈值就不挂 iframe，只给摘要。
   *
   * 订阅的是**布尔值**而不是 zoom 数值：selector 每次 store 变化都会跑（一次比较，
   * 极便宜），但组件只在跨越阈值时才重渲染 —— 拖动画布时不会有 N 张卡片逐帧重渲染。
   */
  const lodDegradedRawZoom = useStore((state) => state.transform[2] < HTMLCARD_LOD_MIN_ZOOM)
  const canvasDetailTier = useGraphUiStore((state) => state.canvasDetailTier)
  const lodDegraded = lodDegradedRawZoom || canvasDetailTier >= 2
  const confirm = useConfirmStore((state) => state.open)
  const theme = useThemeStore((state) => state.theme)
  const isDark = isDarkTheme(theme)
  // 房间节点数：只订阅这个标量，不订阅 nodes 数组（否则每张卡片都要在每次写盘时
  // 跑一遍 O(N) 查找，万级房间里就是 N²）。
  const roomNodeCount = useGraphStore((state) => state.nodes.length)
  const revision = useDocumentExternalRevision(documentId)

  const holderRef = useRef<HTMLDivElement>(null)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  /**
   * 记住本卡片文档 id，供**下次启动**预热渲染进程用（`main.tsx` 启动期读它）。
   *
   * 刻意**不**在这里预热：实测预热必须发生在应用启动时，等卡片组件挂载再预热，第一张卡片
   * 已经付完冷创建的钱（6 张卡排队仍要 2s）。这里只负责把 docId 记下来。
   */
  useEffect(() => { rememberCardDocumentId(documentId) }, [documentId])
  const auditRef = useRef(createCardAuditState())
  const inputRef = useRef<CardInput | null>(null)
  /**
   * 启动状态按 frameKey 记账，而不是靠「frameKey 变了就 setState(false)」。
   *
   * iframe 重挂（内容版本变化 / 心跳重载）后，上一帧的 `booted` 必须立刻失效，
   * 否则心跳会在新 iframe 还没起来时就开始数丢失的 pong。用 state 表达这件事
   * 就得在 effect 里同步 setState，React 会警告级联渲染；改成「记住 booted 的
   * 是哪个 frameKey」，`booted = bootedFrameKey === frameKey` 天然为假。
   */
  const bootRef = useRef<{ frameKey: string; booted: boolean; lastInputKey: string }>({
    frameKey: '',
    booted: false,
    lastInputKey: '',
  })
  const handleOutputRef = useRef<(output: CardOutput) => void>(() => {})

  const [loaded, setLoaded] = useState<{ key: string; value: HtmlCardDocumentContent } | null>(null)
  const [loadError, setLoadError] = useState(false)
  const [cssSize, setCssSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 })
  const [bootedFrameKey, setBootedFrameKey] = useState<string | null>(null)
  /**
   * iframe 的 `load` 已经触发过的是哪个 frameKey。
   *
   * 【为什么需要】摘要占位原本在 iframe 元素挂上那一刻就被撤掉，而协议文档从挂载到
   * load 之间是**纯空白**（实测启动期单张可达 2s：协议请求要排主进程主线程的队）。
   * 用户看到的就是「说明文字 → 文字消失 → 空白 → 内容才出来」。占位必须一直盖到
   * 文档真的加载完，否则这段时间里卡片区什么都没有。
   *
   * 刻意用 `load` 而不是 `boot`：boot 只在 runtime 跑起来后才有，卡片脚本抛错 /
   * 文档 404 时永远等不到，占位会永久卡住；`load` 对错误页也会触发，绝不会卡死。
   */
  const [loadedFrameKey, setLoadedFrameKey] = useState<string | null>(null)
  const [degradedReason, setDegradedReason] = useState<string | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)
  /** 卡片是否持有键盘焦点：iframe 元素在宿主文档里会真的拿到 focus，卡片伪造不了。 */
  const [focused, setFocused] = useState(false)  /** 宿主手势进行中：所有卡片临时让出命中，否则宿主拖拽会收不到松手而卡死。 */
  const hostGesture = useSyncExternalStore(subscribeHostGesture, isHostGestureActive, () => false)
  /** 被挂载预算淘汰：卸载 iframe 只留摘要，等用户手动恢复。 */
  const [evictedByBudget, setEvictedByBudget] = useState(false)
  /**
   * 串行挂载队列是否已放行本卡片（见 `htmlCardMountQueue`）。
   *
   * 「一张一张来」：同一标签页同一时刻只有一张卡片在启动，顺序 = 选中/焦点 → 视口内 →
   * 从上到下 → 从左到右。放行是**粘性**的：启动完成后不再占名额，之后的版本变化 /
   * 心跳重载原地重挂，不重新排队。
   */
  const [mountGranted, setMountGranted] = useState(false)
  const docKey = `${cardPath}:${documentId}`
  const content = loaded?.key === docKey ? loaded.value : undefined
  const version = useMemo(() => (content ? htmlCardContentVersion(content) : -1), [content])
  const html = content?.html ?? ''
  const hasHtml = html !== ''
  // 只有内容版本变化或心跳重载才重建 iframe；主题 / 数据 / 尺寸一律走 postMessage。
  const frameKey = `${documentId}:${version}:${reloadNonce}`
  const booted = bootedFrameKey === frameKey
  // 内容区恒归卡片：不再要求「先选中才能交互」。
  const cardLive = readOnly !== true
  // action 闸门：非只读 +（已选中 || 卡片持有键盘焦点）。焦点是宿主侧可观测信号，
  // 后台卡片自发把用户导航走的那条防线不能因为内容区恒可交互而失守。
  const interactive = cardLive && (selected === true || focused)
  // 蒙版只在两种情况下盖上：画布只读、宿主手势进行中（护盾）。
  const showMask = !cardLive || hostGesture
  // 焦点判定走宿主 document 级监听：实测跨源 iframe 拿到焦点时，React 挂在 iframe
  // 元素上的 onFocus 并不触发（focus 不冒泡、focusin 也不经过 React 根），但宿主
  // `document.activeElement` 确实会变成这个 iframe —— 这是宿主侧可观测、卡片伪造不了
  // 的信号，所以用它做 action 闸门的「持有焦点」判定。
  useEffect(() => {
    if (!cardLive) return
    let disposed = false
    const sync = () => {
      if (disposed) return
      setFocused(document.activeElement === iframeRef.current)
    }
    // focusout 时 activeElement 还没落到新目标上，下一拍再读。
    const onFocusOut = () => { setTimeout(sync, 0) }
    document.addEventListener('focusin', sync, true)
    document.addEventListener('focusout', onFocusOut, true)
    return () => {
      disposed = true
      document.removeEventListener('focusin', sync, true)
      document.removeEventListener('focusout', onFocusOut, true)
    }
  }, [cardLive])
  // 「想不想挂」：下面几个早退分支（读盘失败 / 未加载 / 熔断 / 预算淘汰 / 空白卡片 /
  // 远景 LOD）都不该挂 iframe。
  const wantFrame = !loadError && content !== undefined && !degradedReason && !evictedByBudget && !lodDegraded && hasHtml
  // iframe 是否**真的**挂上了：还要等串行队列放行 + 文档 URL 就绪。埋点与租约必须与
  // 「真的挂了」一致，否则 activeFrames 会虚高、淘汰策略无从验证。
  /**
   * 当前 iframe 的文档 URL；null = 还没轮到。
   *
   * 走 `local-file://tm-card/<documentId>`（主进程真实响应）：srcdoc / blob: / data:
   * 这类本地 scheme 会**继承宿主 CSP**，宿主 `script-src` 没有 `'unsafe-inline'`，
   * 卡片里的内联脚本（runtime + 模型脚本）会被整片拦掉 —— 详见 `htmlCardRuntime.ts`。
   *
   * 刻意用 useMemo 而不是「effect 里 setState」：后者会让卡片多渲染一轮，
   * 而且 eslint 的 set-state-in-effect 规则会一直报警。
   * 声明位置必须在 wantFrame 之后（渲染期求值，踩 const 的 TDZ）。
   */
  const frameSrc = useMemo(
    () => (wantFrame && mountGranted ? createHtmlCardDocumentUrl(documentId, version) : null),
    [documentId, mountGranted, version, wantFrame],
  )
  const frameRendered = wantFrame && mountGranted && frameSrc !== null
  /**
   * 摘要占位是否还要盖着：排队中（还没轮到）与文档加载中（iframe 空白）都算。
   *
   * 覆盖层必须同时满足三件事，否则会破坏既有门禁与交互：
   *   1. `pointer-events-none` —— `elementFromPoint` 才会继续命中底下的 iframe
   *      （手势门禁断言 `hit.inFrame === true`）；
   *   2. 不透明背景 —— 否则底下的空白文档会透出来，等于没盖；
   *   3. z 序低于蒙版（mask 是 z-10）—— 只读 / 手势护盾仍然优先接管命中。
   *      刻意用标准 `z-0` 而不是 `z-[5]`：设计系统门禁禁止新增任意 z 值，
   *      而定位元素带 z-index:0 本来就画在未定位的 iframe 之上，够用。
   */
  const showPending = !frameRendered || loadedFrameKey !== frameKey

  const tabs = tabStore.getState()
  const session = tabs.getGraphSession(tabs.activeTabId)
  const roomPath = session.roomPath || session.kbPath || ''

  // 房间文档数：跨实例共享缓存 + 事件驱动失效（见 htmlCardRoomDocCount）。
  // 朴素做法是每张卡片各自列目录，N 张卡片就是 N 次全量 IO，且一次写盘唤醒 N 次。
  // 声明位置必须在 roomPath 之后（渲染期求值，踩 const 的 TDZ）。
  const roomDocCount = useSyncExternalStore(
    subscribeRoomDocCount,
    () => readRoomDocCount(roomPath),
    () => 0,
  )
  const reloadRoomDocCount = useCallback(() => {
    if (!roomPath) return
    void refreshRoomDocCount(roomPath, async () => {
      const docs = await storage.listTopoDocuments(roomPath)
      return Array.isArray(docs) ? docs.length : 0
    })
  }, [roomPath, storage])

  const audit = useCallback((action: HtmlCardAuditAction, detail: string) => {
    // detail 可能含卡片可控的任意文本：截断后再进日志，绝不让卡片用超长字符串刷爆日志文件。
    void logAction(action, 'HtmlCardPreview', {
      nodeId,
      documentId,
      detail: detail.slice(0, AUDIT_PARAM_LIMIT),
    })
  }, [documentId, nodeId])

  // ── 读盘：按 documentId 定向订阅，别的文档写盘不会唤醒本组件 ──────────────
  useEffect(() => {
    if (!visible || !documentId) return undefined
    let cancelled = false
    void storage.readTopoDocument(cardPath, documentId).then((raw) => {
      if (cancelled) return
      try {
        setLoaded({ key: docKey, value: normalizeHtmlCardDocumentContent(raw, title) })
        setLoadError(false)
      } catch {
        // 未知 version：显示「版本不受支持」，绝不回写覆盖原始数据。
        setLoadError(true)
      }
    }).catch(() => { if (!cancelled) setLoadError(true) })
    return () => { cancelled = true }
  }, [cardPath, documentId, docKey, revision, storage, title, visible])

  // 房间文档数（P3 起实时）：进房间列一次，之后任何文档写盘 / 保存都去抖重列。
  // 数值本身走共享缓存，N 张卡片共用一次列目录；这里只负责「什么时候该失效」。
  useEffect(() => {
    if (!visible || !roomPath) return undefined
    reloadRoomDocCount()
    return undefined
  }, [reloadRoomDocCount, roomPath, visible])

  useEffect(() => {
    if (!visible || !roomPath) return undefined
    let timer: number | null = null
    const schedule = () => {
      if (timer !== null) window.clearTimeout(timer)
      // 1s 去抖：一次批量导入 / AI 连写不该让房间目录被反复列。
      timer = window.setTimeout(() => {
        timer = null
        reloadRoomDocCount()
      }, 1000)
    }
    const offWrites = subscribeDocumentExternalWrites(schedule)
    const offSaves = subscribeDocumentSaves(schedule)
    return () => {
      if (timer !== null) window.clearTimeout(timer)
      offWrites()
      offSaves()
    }
  }, [reloadRoomDocCount, roomPath, visible])

  // ── 尺寸：节点 resize 只改 CSS 尺寸，走 postMessage，绝不重挂 iframe ────────
  useEffect(() => {
    const holder = holderRef.current
    if (!holder) return undefined
    const sync = () => {
      const width = holder.clientWidth
      const height = holder.clientHeight
      setCssSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }))
    }
    const observer = new ResizeObserver(sync)
    observer.observe(holder)
    sync()
    return () => observer.disconnect()
  }, [visible, loadError, hasHtml, degradedReason])

  // ── 入参 ────────────────────────────────────────────────────────────────
  const input = useMemo(() => buildCardInput({
    theme: isDark ? 'dark' : 'light',
    size: cssSize,
    locale: 'zh-CN',
    node: {
      id: nodeId,
      title,
      path: cardPath,
      childCount: nodeData?.childCount,
      docCount: (nodeData?.primaryDocumentId ? 1 : 0) + (nodeData?.linkedDocuments?.length ?? 0),
      hasDoc: Boolean(
        nodeData?.hasContent
        || nodeData?.primaryDocumentId
        || (nodeData?.linkedDocuments?.length ?? 0) > 0,
      ),
      // 宿主没有「节点最后修改时间」这个字段；给 0 而不是编一个，卡片可据此判断不可用。
      updatedAt: 0,
      tags: [],
    },
    room: { path: roomPath, nodeCount: roomNodeCount, docCount: roomDocCount },
  }), [
    isDark, cssSize, nodeId, title, cardPath, nodeData, roomPath, roomNodeCount, roomDocCount,
  ])

  const pushInput = useCallback((currentFrameKey: string) => {
    const frame = iframeRef.current?.contentWindow
    const current = inputRef.current
    const boot = bootRef.current
    if (!frame || !current) return
    // 上一帧的启动状态不能套用到重挂后的新 iframe 上。
    if (boot.frameKey !== currentFrameKey || !boot.booted) return
    const key = cardInputKey(current)
    // 入参没变就不推：postMessage 是跨源结构化克隆，大 payload 每次都推是白烧 CPU。
    if (key === boot.lastInputKey) return
    boot.lastInputKey = key
    // targetOrigin 只能是 '*'：iframe 是 opaque origin，origin 恒为 "null"。
    frame.postMessage({ [HTMLCARD_HOST_MARK]: 1, type: 'input', input: current }, '*')
  }, [])

  useEffect(() => {
    inputRef.current = input
    pushInput(frameKey)
  }, [input, frameKey, pushInput])

  // ── action 分发（出参唯一的收窄处）──────────────────────────────────────
  // 【2026-12-17 尺寸恒由用户手动管理】卡片请求高度的能力（tm.requestResize）在宿主侧
  // **一律拒绝**：节点尺寸只有两个合法来源 —— 用户拖四角 resize（NodeResizer）与
  // 画布格子。卡片内容变化就改节点尺寸，会把用户刚调好的大小顶掉；更糟的是它发生在
  // 每次重新进房间 / 卡片重挂之后，用户看到的就是「手动调的大小离开房间就丢了」。
  // 契约层仍保留 resize 出参与限频（存量卡片还在发，不能因此把它们判成非法消息），
  // 这里只负责**绝不写节点尺寸**，并记审计便于观测模型是否还在请求。
  const dispatchAction = useCallback(async (action: CardActionId, args: CardActionArgs) => {
    switch (action) {
      case 'openDocument': {
        const target = (args as { target: string }).target
        const docId = target === 'self'
          ? (typeof nodeData?.primaryDocumentId === 'string' ? nodeData.primaryDocumentId : '')
          : target
        if (!docId) {
          audit('htmlcard.action_rejected', 'openDocument: 目标节点没有正文文档')
          toast({ level: 'warn', title: '无法打开文档', message: '该节点还没有正文文档。' })
          return
        }
        if (!requestOpenDocumentLink({ docId, title })) {
          audit('htmlcard.action_rejected', 'openDocument: 当前没有文档链接处理器')
          toast({ level: 'warn', title: '无法打开文档', message: '文档面板尚未就绪，请稍后重试。' })
        }
        return
      }
      case 'openRoom': {
        // roomPath 是**相对当前房间**的路径（典型值 = 子节点 id），与
        // GraphContext.navigateToChildRoom 的入参语义一致：由它负责先落盘当前房间、
        // 再切房间。直接调 tabStore 会跳过保存，把当前房间的改动丢掉。
        const { roomPath: target } = args as { roomPath: string }
        await graph.navigateToChildRoom(target, basenameRef(target))
        return
      }
      case 'focusNode': {
        graph.selectNode((args as { nodeId: string }).nodeId)
        return
      }
      case 'openUrl': {
        const { url } = args as { url: string }
        const confirmed = await confirm({
          title: '打开外部链接',
          message: `卡片请求打开外部链接：\n${url}`,
          confirmText: '打开',
          confirmVariant: 'default',
        })
        if (!confirmed) return
        // 与智能文档的外链同一条路：Electron 下走主进程 shell.openExternal
        // （主进程还会再做一次 sanitizeExternalUrl），web 环境才回退 window.open。
        // 绝不在当前窗口内导航 —— 卡片一个外链就能把整个应用带走。
        if (typeof window !== 'undefined' && window.electronAPI) void invokeIpc('app:openExternal', url)
        else window.open(url, '_blank', 'noopener,noreferrer')
        return
      }
      case 'createDocument': {
        const { docType } = args as { docType: CardCreateDocType }
        const confirmed = await confirm({
          title: '新建文档',
          message: `卡片请求在节点「${title}」下新建一篇文档。`,
          confirmText: '新建',
          confirmVariant: 'default',
        })
        if (!confirmed) return
        await storage.createTopoDocument(cardPath, { type: docType, title: `${title} 文档` })
        // 自己建的文档不走写盘总线，必须主动失效一次房间文档数，
        // 否则卡片会一直显示「房间 0 篇文档」。
        reloadRoomDocCount()
        return
      }
      default:
        // 白名单与实现不同步：宁可什么都不做，也绝不放行未实现的 action。
        audit('htmlcard.action_rejected', `未实现的 action: ${String(action)}`)
    }
  }, [audit, cardPath, confirm, graph, nodeData, reloadRoomDocCount, storage, title])

  const handleOutput = useCallback((output: CardOutput) => {
    const state = auditRef.current
    switch (output.type) {
      case 'boot':
        // 重挂后必须重新推一次全量入参：lastInputKey 里留着上一帧的键。
        bootRef.current = { frameKey, booted: true, lastInputKey: '' }
        setBootedFrameKey(frameKey)
        pushInput(frameKey)
        // 启动完成：把串行队列的名额让给下一张（幂等，重复 release 无害）。
        releaseCardMount(storeApi, documentId)
        return
      case 'ready':
        clearCardErrors(state)
        return
      case 'pong':
        recordPong(state)
        return
      case 'escape':
        // 交互态下键盘焦点在 iframe 里，宿主收不到 keydown；由 runtime 转发过来。
        graph.deselectNode()
        return
      case 'error': {
        audit('htmlcard.error', output.message)
        if (recordCardError(state)) {
          audit('htmlcard.degraded', `连续 error 达到 ${HTMLCARD_CONTRACT_LIMITS.maxConsecutiveErrors} 次`)
          setDegradedReason('error')
        }
        return
      }
      case 'log':
        // level 不单独占一个 action id（只有 info / warn 两档，且都不该升级为 WARN 事件），
        // 拼进 detail 里，排查时仍能看出卡片自己觉得这条有多严重。
        audit('htmlcard.log', `[${output.level}] ${output.message}`)
        return
      case 'resize': {
        if (readOnly) { audit('htmlcard.resize_rejected', '画布只读'); return }
        if (!allowCardResize(state, Date.now())) {
          audit('htmlcard.resize_rejected', `频率超限（每分钟 ${HTMLCARD_CONTRACT_LIMITS.maxResizesPerMinute} 次）`)
          return
        }
        // 尺寸恒由用户手动管理：限频照走（防止卡片刷屏），但**绝不**写节点尺寸。
        audit('htmlcard.resize_rejected', '节点尺寸由用户手动管理，卡片请求一律忽略')
        return
      }
      case 'action': {
        if (readOnly) { audit('htmlcard.action_rejected', `${output.action}: 画布只读`); return }
        // 未选中时卡片仍可能在跑自己的定时器，不能只看「用户点不到」就放行：
        // 一张后台卡片自发把用户导航走，是比越权更常见的事故。
        if (!interactive) { audit('htmlcard.action_rejected', `${output.action}: 非交互态`); return }
        if (!allowCardAction(state, Date.now())) {
          audit('htmlcard.action_rejected', `${output.action}: 频率或会话上限超限`)
          return
        }
        audit('htmlcard.action', output.action)
        void dispatchAction(output.action, output.args).catch((error: unknown) => {
          audit('htmlcard.action_failed', error instanceof Error ? error.message : String(error))
          toast({ level: 'error', title: '卡片操作失败', message: '请稍后重试。' })
        })
        return
      }
      default:
        return
    }
  }, [audit, dispatchAction, documentId, frameKey, graph, interactive, pushInput, readOnly, storeApi])

  // handleOutput 依赖一堆会变的值；监听器只订阅一次，靠 ref 拿最新实现，
  // 否则每次状态变化都重新 add/removeEventListener，卸载时还容易漏掉。
  useEffect(() => { handleOutputRef.current = handleOutput })

  // ── 出参监听 ────────────────────────────────────────────────────────────
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const frame = iframeRef.current
      // 来源只认 contentWindow：iframe 是 opaque origin，event.origin 恒为 "null"，
      // 拿它鉴权等于没鉴。旧 iframe（重挂前）的残留消息也会在这里被自然拒掉。
      if (!frame || event.source !== frame.contentWindow) return
      const parsed = parseCardOutput(event.data)
      if (!parsed.ok) {
        audit('htmlcard.output_rejected', parsed.reason)
        return
      }
      handleOutputRef.current(parsed.output)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [audit, frameKey])

  // ── 心跳：卡片卡死（死循环 / 抛到顶层）时 iframe 不会自己报错，必须主动探测 ──
  useEffect(() => {
    if (!booted || degradedReason) return undefined
    const timer = window.setInterval(() => {
      const frame = iframeRef.current?.contentWindow
      if (!frame) return
      frame.postMessage({ [HTMLCARD_HOST_MARK]: 1, type: 'ping', at: Date.now() }, '*')
      if (!recordMissedPong(auditRef.current)) return
      if (allowCardReload(auditRef.current)) {
        audit('htmlcard.reload', '心跳超时')
        setReloadNonce((nonce) => nonce + 1)
      } else {
        audit('htmlcard.degraded', '心跳连续超时且重载预算用尽')
        setDegradedReason('heartbeat')
      }
    }, HTMLCARD_CONTRACT_LIMITS.heartbeatIntervalMs)
    return () => window.clearInterval(timer)
  }, [audit, booted, degradedReason])

  // ── 埋点：iframe 挂载 / 卸载 ─────────────────────────────────────────────
  //
  // 依赖只有 frameKey 的三个组成部分 + frameRendered：主题 / 入参 / 尺寸变化都不会
  // 让这个 effect 重跑（它们走 postMessage，不重挂 iframe），因此这里的次数就是
  // 「iframe 真的被重建了几次」。
  const lastMountRef = useRef<{ documentId: string; version: number; reloadNonce: number } | null>(null)
  /**
   * 淘汰优先级 = 节点到视口中心的距离（flow 坐标）；选中 / 交互中的卡片恒为 0，
   * 永远不会被预算淘汰。
   *
   * 视口中心用窗口尺寸近似（卡片画在窗口内的画布上），只用于**排序**，不要求精确。
   * 刻意只在挂载与选中态变化时算一次，不订阅 viewport：万级房间里每张卡片订阅一次
   * 视口变换，等于每次拖动画布都让 N 个组件重渲染。
   */
  const computePriority = useCallback((): number => {
    if (selected === true || focused) return 0
    const position = storeApi.getState().nodesMap.get(nodeId)?.position
    if (!position) return Number.MAX_SAFE_INTEGER
    const viewport = reactFlow.getViewport()
    const zoom = viewport.zoom > 0 ? viewport.zoom : 1
    const centerX = (window.innerWidth / 2 - viewport.x) / zoom
    const centerY = (window.innerHeight / 2 - viewport.y) / zoom
    return Math.hypot(position.x - centerX, position.y - centerY)
  }, [nodeId, reactFlow, selected, focused, storeApi])
  // 挂载 effect 的依赖里刻意**不含** computePriority：选中态变化只更新优先级，
  // 绝不能被记成一次「重挂」。这里单独一个 effect 承担这件事。
  const computePriorityRef = useRef(computePriority)
  useEffect(() => {
    computePriorityRef.current = computePriority
    updateFramePriority(storeApi, documentId, computePriority())
  }, [computePriority, documentId, storeApi])

  // ── 串行挂载队列：一张一张来，视口优先，从上到下、从左到右 ─────────────────
  //
  // 排序只用 flow 坐标 + 当前 viewport 算一次，**不订阅 viewport**（万级房间里每张卡片
  // 订阅一次视口变换 = 每次拖动画布都让 N 个组件重渲染）。节点滚出视口时 xyflow 的
  // `onlyRenderVisibleElements` 会直接卸载它，队列里的 cancel 会把名额还回去。
  const computeMountOrder = useCallback((): CardMountOrder => {
    const node = storeApi.getState().nodesMap.get(nodeId)
    const position = node?.position
    const viewport = reactFlow.getViewport()
    const zoom = viewport.zoom > 0 ? viewport.zoom : 1
    const viewX = -viewport.x / zoom
    const viewY = -viewport.y / zoom
    const viewW = window.innerWidth / zoom
    const viewH = window.innerHeight / zoom
    const width = node?.width ?? node?.measured?.width ?? 0
    const height = node?.height ?? node?.measured?.height ?? 0
    const inView = Boolean(
      position
      && position.x < viewX + viewW && position.x + width > viewX
      && position.y < viewY + viewH && position.y + height > viewY,
    )
    return {
      urgent: selected === true || focused,
      inView,
      y: position?.y ?? Number.MAX_SAFE_INTEGER,
      x: position?.x ?? Number.MAX_SAFE_INTEGER,
    }
  }, [focused, nodeId, reactFlow, selected, storeApi])
  useEffect(() => {
    if (!wantFrame || mountGranted) return undefined
    // granted 标志必须是本次 effect 的局部量：mountGranted 翻转会让本 effect 重跑并触发
    // cleanup，此时队列里这张卡正占着「正在启动」名额，cancel 会把名额提前放掉，
    // 「一张一张来」就退化成并发。
    let granted = false
    const cancel = requestCardMount(storeApi, documentId, computeMountOrder(), () => {
      granted = true
      setMountGranted(true)
    })
    return () => { if (!granted) cancel() }
  }, [computeMountOrder, documentId, mountGranted, storeApi, wantFrame])
  // 组件卸载（节点滚出视口 / 被删）时必须归还名额，否则整条队列会被这张卡堵到超时。
  useEffect(() => () => { releaseCardMount(storeApi, documentId) }, [documentId, storeApi])

  // ── 文档 URL 由主进程响应，不需要任何回收 ─────────────────────────────────
  // （旧实现是 blob URL：必须延后 revoke，否则会和 iframe 加载收尾竞争。现在没有本地对象了。）
  useEffect(() => {
    if (!frameRendered) return undefined
    const previous = lastMountRef.current
    const reason: 'mount' | 'version' | 'reload' = !previous || previous.documentId !== documentId
      ? 'mount'
      : previous.reloadNonce !== reloadNonce
        ? 'reload'
        : previous.version !== version
          ? 'version'
          // 版本与重载计数都没变却重新挂上：只能是降级 / 读盘失败 / 预算淘汰恢复后的重新渲染。
          : 'mount'
    lastMountRef.current = { documentId, version, reloadNonce }
    mountTotal += 1
    recordPerformance(PERFORMANCE_METRICS.htmlcardMount, 0, {
      module: 'HtmlCardPreview',
      contextKey: documentId,
      params: { total: mountTotal, reason },
    })
    // 先拿租约再上报：预算表才是「现在活着几个」的唯一真源。
    // scope = 本标签页的 graph store 实例：淘汰只在本标签页内发生，
    // 后台标签页的卡片不会把用户正在看的卡片挤掉（画布常驻挂载后尤其重要）。
    const release = acquireFrameLease(storeApi, documentId, computePriorityRef.current(), () => {
      setEvictedByBudget(true)
    })
    reportActiveFrames(storeApi, documentId)
    return () => {
      release()
      reportActiveFrames(storeApi, documentId)
    }
  }, [documentId, frameRendered, reloadNonce, storeApi, version])

  // ── 渲染 ────────────────────────────────────────────────────────────────
  if (loadError) {
    return <HtmlCardPlaceholder text="载荷读取失败或版本不受支持，原始数据已保留" />
  }
  if (!content) {
    return <HtmlCardPlaceholder text="正在加载卡片内容…" />
  }
  if (degradedReason) {
    return <HtmlCardDegraded summary={content.summary} reason={degradedReason} />
  }
  if (evictedByBudget) {
    return (
      <HtmlCardEvicted
        summary={content.summary}
        onRestore={() => setEvictedByBudget(false)}
      />
    )
  }
  if (lodDegraded) {
    // 远景：卡片只有几十个像素，摘要比缩到看不清的 iframe 更可读，也不占 JS 上下文。
    return (
      <div
        className="flex h-full w-full flex-col justify-center gap-1 overflow-hidden px-3 py-2"
        data-tm-htmlcard-lod="true"
      >
        <span className="line-clamp-6 text-[length:var(--font-size-sm)] leading-5 text-[color:var(--color-text)]">
          {content.summary || '（该卡片没有摘要）'}
        </span>
      </div>
    )
  }
  if (!hasHtml) {
    return <HtmlCardPlaceholder text="空白卡片 · 内容由 AI 编写" />
  }

  return (
    <div
      ref={holderRef}
      className="absolute inset-0 overflow-hidden"
      data-tm-htmlcard-preview={documentId}
      data-tm-htmlcard-version={version}
      data-tm-htmlcard-interactive={interactive ? 'true' : 'false'}
      aria-label={`${title} 卡片`}
    >
      {frameSrc !== null && (
        <iframe
          // key 变化 = 内容版本变化或心跳重载：只有这两种情况才重建 iframe。
          key={frameKey}
          ref={iframeRef}
          title={`${title} 卡片内容`}
          sandbox={HTMLCARD_SANDBOX}
          // 主进程真实响应（local-file://tm-card/…）：只有这样卡片文档才**不继承**宿主 CSP，
          // 内联 runtime 与模型脚本才跑得起来。边界仍来自 sandbox 的 opaque origin + 卡片自己的 CSP。
          src={frameSrc}
          className="block h-full w-full border-0"
          data-tm-htmlcard-frame="true"
          // load 是 boot 消息之外的第二道兜底：卡片脚本抛错 / 根本没跑到 runtime 时，
          // 仍然要把串行队列的名额还回去，否则后面的人会被堵到超时。
          // 同时它也是撤掉摘要占位的信号：文档已经解析完、画出来了。
          onLoad={() => {
            setLoadedFrameKey(frameKey)
            releaseCardMount(storeApi, documentId)
          }}
          // 焦点判定统一走宿主 document 级 focusin / focusout（见上方 effect）：
          // 跨源 iframe 拿到焦点时这里的 onFocus 实测不触发，留着只会误导。
        />
      )}
      {showPending && (
        // 摘要占位：排队中（一张一张来）**与**文档加载中（iframe 还是空白）都盖着。
        // 旧实现只在排队时显示，iframe 一挂上就撤掉 —— 协议文档要等主进程响应，
        // 启动期实测单张可达 2s，用户看到的就是「文字消失 → 空白 → 内容才出来」。
        <div
          className="pointer-events-none absolute inset-0 z-0 flex flex-col justify-center gap-1 overflow-hidden bg-[var(--color-surface)] px-3 py-2"
          data-tm-htmlcard-pending="true"
        >
          <span className="line-clamp-6 text-[length:var(--font-size-sm)] leading-5 text-[color:var(--color-text)]">
            {content.summary || '（该卡片没有摘要）'}
          </span>
        </div>
      )}
      {showMask && (
        // 透明蒙版：只在「画布只读」与「宿主手势进行中」时盖上，让出命中给宿主，
        // 否则指针落进跨源 iframe 后宿主收不到 pointerup，拖拽会永久卡死。
        // 刻意不设背景与 pointer-events —— 透明 + 可命中就是它全部的作用。
        <div data-tm-htmlcard-mask="true" className="absolute inset-0 z-10" />
      )}
    </div>
  )
})
