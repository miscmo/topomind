/**
 * AI Agent 会话面板（阶段 2B：唯一引擎 pi-coding-agent）。
 *
 * 挂载点沿用 Left Dock 的 'agent' 页：NodeTreePanel / NavRail / store 零改动。
 * 所有模型请求都经 core/pi-backend → 主进程 pi 宿主；这里不 fetch、不持有
 * 明文 API Key。工具执行体在渲染层（piToolEndpoint 反向接收主进程请求），
 * 写操作一律经 PatchPreview 人工确认后才交给 commitAgentPatch —— 面板本身
 * 没有任何直接写业务数据的入口。
 *
 * 视觉值全部走 TM_UI / controls.css / 语义 token，避免新增设计系统违规。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertCircle, BookmarkPlus, History, Plus, RotateCcw, Settings2, Sparkles, ThumbsDown, ThumbsUp, Wrench, X } from 'lucide-react'
import { EmptyState } from '@/shared/ui/EmptyState'
import LeftDockCollapseButton from '@/features/layout/LeftDockCollapseButton'
import {
  requestOpenReference,
} from '@/features/documents/SmartDocumentEditor/docLinkBridge'
import { TM_UI, tmUI } from '@/shared/ui/controlStyles'
import { executeCommand } from '@/application/commands'
import {
  startPiRun, compactPiContext, inspectPiContext, steerPiRun, clearPiQueue,
  listPiForkPoints, forkPiSession,
} from '@/core/pi-backend'
import { toast } from '@/shared/ui/Toaster/toastStore'
import type { AiChatAgentPayload, AiChatImage } from '@/core/ai-types'
import AiMarkdown from './AiMarkdown'
import AgentComposer from './components/AgentComposer'
import AgentActivityLine from './components/AgentActivityLine'
import AgentContextMeter from './components/AgentContextMeter'
import AgentPlanCard from './components/AgentPlanCard'
import AgentTimelineView from './components/AgentTimelineView'
import AgentQuestionRail from './components/AgentQuestionRail'
import AgentSessionTabs from './components/AgentSessionTabs'
import AgentSelector from './components/AgentSelector'
import DelegationCard from './components/DelegationCard'
import PatchPreview from './components/PatchPreview'
import SessionHistory from './components/SessionHistory'
import type { ReasoningMode } from './config/agentTypes'
import { buildPromptValues } from './config/promptValues'
import { renderPrompt } from './config/renderPrompt'
import { withToolSearchHint } from './config/toolSearchHint'
import { withMemorySection } from './model/agentMemory'
import { useAgentMemoryStore } from './model/agentMemoryStore'
import { useAgentFeedbackStore } from './model/agentFeedbackStore'
import type { FeedbackRating } from './model/agentFeedback'
import { useAgentComposerStore } from './model/agentComposerStore'
import { getActiveAgent, useAgentDefinitionStore } from './model/agentDefinitionStore'
import { abortAllDelegations, resetDelegationBudget } from './model/agentDelegation'
import { useAgentPreferencesStore } from './model/agentPreferencesStore'
import { useAiModelStore } from './model/aiModelStore'
import { useAgentSessionListStore } from './model/agentSessionListStore'
import { useAgentSessionTabsStore } from './model/agentSessionTabsStore'
import { useAgentSettingsWindowStore } from './model/agentSettingsWindowStore'
import { useAgentSessionStore } from './model/agentSessionStore'
import { applyPendingPatch, rejectPendingPatch } from './model/patchActions'
import { useAgentToolRuntime } from './model/useAgentToolRuntime'
import { cancelRun } from './pi/engineRouter'
import { ensurePiEventBridge } from './pi/piEventAdapter'
import { ensurePiToolEndpoint, registerPiToolRuntime, setPiToolAllowlist } from './pi/piToolEndpoint'
import { exportToolSchemas } from './tools/toolRegistry'
import { EMPTY_SELECTION_SNAPSHOT, buildSelectionEnvelope } from './model/aiSelectionSnapshot'
import { buildSelectionContentEnvelope } from './model/selectionContent'
import { buildContextFingerprint, contextFingerprintKey, diffContextFingerprint, type ContextFingerprint } from './model/contextDrift'
import { useAiSelectionStore } from './model/aiSelectionStore'
import type { ImageAttachment } from './model/imageAttachments'
import { useGraphStoreApi } from '@/stores/graphStore'
import { tabStore } from '@/stores/tabs/tabStore'
import { useDetailPanelStore } from '@/features/right-panel/model/detailPanelStore'

const BUBBLE_BASE = 'rounded-lg border px-3 py-2'

/**
 * 「继续生成」的固定提示词。
 *
 * 输出被 max_tokens 截断时，模型并没有「答错」，只是没写完。直接让它接着写，
 * 并明确禁止重复已写内容与重新开头 —— 否则它会从头再讲一遍，用户看到的是重复。
 */
const CONTINUE_AFTER_TRUNCATION_PROMPT =
  '上一条回答因为达到最大输出长度被截断了。请从被截断的地方接着写完，不要重复已经写过的内容，也不要重新开头。'

// 流式事件 / 工具请求只注册一条全局管道，不随组件挂载/卸载反复订阅
// （否则 token 会被重复追加、工具会被重复执行）。
ensurePiEventBridge()
ensurePiToolEndpoint()

export default function AgentPanel() {
  const [draft, setDraft] = useState('')
  const [applying, setApplying] = useState(false)
  const [compacting, setCompacting] = useState(false)
  const [showHistory, setShowHistory] = useState(false)
  /** 提问轨道点刻度后短时高亮的目标消息；只是渲染层瞬时状态，不落盘。 */
  const [targetMessageId, setTargetMessageId] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const historyTriggerRef = useRef<HTMLButtonElement | null>(null)
  const flashTimerRef = useRef<number | null>(null)
  const messages = useAgentSessionStore((state) => state.messages)
  const status = useAgentSessionStore((state) => state.status)
  const error = useAgentSessionStore((state) => state.error)
  /** 最近一次「输出被 max_tokens 截断」的诊断；有值时面板给出提示与「继续生成」。 */
  const truncation = useAgentSessionStore((state) => state.truncation)
  /** 进行中的任务时间线（思考 / 工具 / 回答，按到达顺序）。 */
  const timeline = useAgentSessionStore((state) => state.timeline)
  const timelineMessageId = useAgentSessionStore((state) => state.timelineMessageId)
  /** 已收敛任务的时间线归档：任务结束后详情仍可展开复盘。 */
  const timelines = useAgentSessionStore((state) => state.timelines)
  const delegations = useAgentSessionStore((state) => state.delegations)
  const references = useAgentSessionStore((state) => state.references)
  const pendingPlan = useAgentSessionStore((state) => state.pendingPlan)
  /** 运行中待发的插话 / 排队消息（pi 官方 queue_update 同步）。 */
  const queue = useAgentSessionStore((state) => state.queue)
  /** 本轮发问瞬间冻结的工作区上下文指纹。 */
  const sentContext = useAgentSessionStore((state) => state.sentContext)
  /** 本轮任务计划（模型通过 plan.update 提交）。 */
  const taskPlan = useAgentSessionStore((state) => state.taskPlan)
  /** 实时上下文指纹；只在内容真的变了时才换对象，避免无谓重渲染。 */
  const [liveContext, setLiveContext] = useState<ContextFingerprint | null>(null)
  const graphStoreApi = useGraphStoreApi()
  const selectedOpIds = useAgentSessionStore((state) => state.selectedOpIds)
  const fontSize = useAgentPreferencesStore((state) => state.fontSize)
  const settingsOpen = useAgentSettingsWindowStore((state) => state.open)
  const summaries = useAgentSessionListStore((state) => state.summaries)
  const activeSessionId = useAgentSessionListStore((state) => state.activeSessionId)
  const openSessionIds = useAgentSessionTabsStore((state) => state.openSessionIds)
  const { runtime, workspaceApi } = useAgentToolRuntime()
  const pendingDraft = useAgentComposerStore((state) => state.pendingDraft)
  /** P2-1：已评价的回答（messageId → 评分），用于把按钮点亮成「已评价」。 */
  const feedbackRecords = useAgentFeedbackStore((state) => state.records)
  const ratings = useMemo(() => {
    const map = new Map<string, FeedbackRating>()
    for (const record of feedbackRecords) map.set(record.messageId, record.rating)
    return map
  }, [feedbackRecords])
  useEffect(() => { void useAgentFeedbackStore.getState().ensureLoaded() }, [])
  // pi 工具端点需要绑定 store 的 runtime；只在 runtime 变化时重注册，不随每次渲染订阅 IPC。
  useEffect(() => {
    registerPiToolRuntime(runtime)
  }, [runtime])

  /**
   * 订阅工作区变化，实时重算上下文指纹。
   *
   * 只订阅「会进信封 / 提示词变量」的那几个 store：节点选中（graphStore）、
   * 文档与块选中（aiSelectionStore）、当前标签页（tabStore）、右栏打开的文档
   * （detailPanelStore）。指纹内容没变就沿用旧对象，不触发额外渲染。
   */
  useEffect(() => {
    const sync = () => {
      const next = buildContextFingerprint(runtime.getContext())
      setLiveContext((prev) => (prev && contextFingerprintKey(prev) === contextFingerprintKey(next) ? prev : next))
    }
    sync()
    const offs = [
      graphStoreApi.subscribe(sync),
      useAiSelectionStore.subscribe(sync),
      tabStore.subscribe(sync),
      useDetailPanelStore.subscribe(sync),
    ]
    return () => { for (const off of offs) off() }
  }, [graphStoreApi, runtime])

  /** 发问后工作区是否已经漂移（换了选中 / 房间 / 标签页）。 */
  const contextDrift = useMemo(
    () => diffContextFingerprint(sentContext, liveContext),
    [sentContext, liveContext],
  )

  // 「让 AI 修改」入口的一次性预填：只写输入框，不自动发送。
  // 这是跨模块的一次性交接信号（外部 store → 本地 draft），必须在本轮
  // effect 内同步消费掉，否则下一次同值信号会被误当成已处理。
  useEffect(() => {
    if (!pendingDraft) return
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDraft(pendingDraft)
    useAgentComposerStore.getState().setPendingDraft(null)
  }, [pendingDraft])
  const isStreaming = status === 'streaming'
  const chatFontClass = fontSize === 'small'
    ? TM_UI.aiFontSmall
    : fontSize === 'large' ? TM_UI.aiFontLarge : TM_UI.aiFontMedium

  // P4-T：tab 栏只显示仍存在于当前工作区的会话；激活会话永远兜底占一个 tab，
  // 避免 listStore 与 tabsStore 订阅时序差一帧时出现「没有激活 tab」的空栏。
  const tabIds = useMemo(() => {
    const valid = openSessionIds.filter((id) => summaries.some((item) => item.id === id))
    if (!activeSessionId) return valid
    return valid.includes(activeSessionId) ? valid : [activeSessionId, ...valid]
  }, [openSessionIds, summaries, activeSessionId])

  const closeHistory = useCallback(() => setShowHistory(false), [])

  // P4-S：进入工作目录后恢复历史会话列表与上次打开的会话（幂等，多次挂载无副作用）。
  // 末尾补一次 ensureTab：tabsStore 的订阅可能比 ensureLoaded 晚建立，兜住首次进入。
  useEffect(() => {
    void useAgentSessionListStore.getState().ensureLoaded().then(() => {
      const id = useAgentSessionListStore.getState().activeSessionId
      if (id) useAgentSessionTabsStore.getState().ensureTab(id)
    })
  }, [])

  useEffect(() => {
    const node = scrollRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [messages, pendingPlan, timeline, delegations])

  useEffect(() => () => {
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current)
  }, [])

  /** 提问轨道：把对应消息气泡平滑滚到可视区顶部，并短时描边提示落点。 */
  const jumpToQuestion = useCallback((id: string) => {
    const container = scrollRef.current
    if (!container) return
    const row = [...container.querySelectorAll<HTMLElement>('[data-tm-ai-message-id]')]
      .find((item) => item.getAttribute('data-tm-ai-message-id') === id)
    if (!row) return
    const delta = row.getBoundingClientRect().top - container.getBoundingClientRect().top
    container.scrollTo({ top: Math.max(0, container.scrollTop + delta - 12), behavior: 'smooth' })
    setTargetMessageId(id)
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current)
    flashTimerRef.current = window.setTimeout(() => {
      setTargetMessageId((current) => (current === id ? null : current))
      flashTimerRef.current = null
    }, 1400)
  }, [])

  /** 实际发送一条文本。输入框清空由 AgentComposer 负责，快捷回复可复用本函数。 */
  const sendText = useCallback(async (raw: string, images?: ImageAttachment[]) => {
    const text = raw.trim()
    // 允许「只发图不打字」：有附件时文本可以为空。
    if (!text && !images?.length) return
    // 之前这里是静默 return：一旦上一个任务卡住，用户点发送完全没反应，只能猜是
    // 「模型慢」还是「挂了」。现在明确告诉他有任务在跑、可以点停止。
    if (useAgentSessionStore.getState().status === 'streaming') {
      toast({ level: 'warn', title: '上一个任务还在进行', message: '请等它完成，或点「停止」后再发送。' })
      return
    }
    if (pendingPlan) {
      toast({ level: 'warn', title: '有未处理的变更建议', message: '请先应用或放弃当前的变更建议，再发起新任务。' })
      return
    }
    // P4-S：首次发送前确保会话列表已载入，否则本次对话不会被挂到历史会话下。
    await useAgentSessionListStore.getState().ensureLoaded()
    const store = useAgentSessionStore.getState()
    if (store.status === 'streaming' || store.pendingPlan) return
    const prefs = useAgentPreferencesStore.getState()
    const initialAgent = getActiveAgent()
    const effectiveMode: ReasoningMode = prefs.reasoningMode ?? initialAgent?.model.reasoning.mode ?? 'auto'
    // 发问瞬间冻结选中快照：模型这一轮看到的 docId / nodeIds / blockIds 不会
    // 随用户中途点击漂移。信封只加在本轮外发的 user message 上，不写进会话正文，
    // 因此用户气泡里仍是自己敲的原文，历史也不会残留过期目标。
    const workspaceContext = runtime.getContext()
    const selection = workspaceContext.selection ?? EMPTY_SELECTION_SNAPSHOT
    const envelope = buildSelectionEnvelope(selection)
    // 冻结本轮上下文指纹：之后用户换选中 / 切房间时，面板据此提示「模型还不知道」。
    store.setSentContext(buildContextFingerprint(workspaceContext))
    // pi 会话真源由主进程 JSONL 管理，渲染层不再自行组装 wire messages；
    // 历史里偶发的「我先读取…：」由 patchActions.looksLikeUnfinishedPreamble
    // 保持纯判定，但不参与请求拼装。
    const chatImages: AiChatImage[] | undefined = images?.length
      ? images.map((item) => ({ name: item.name, mimeType: item.mimeType, dataUrl: item.dataUrl }))
      : undefined
    store.addUserMessage(text, { agentId: initialAgent?.id, reasoningMode: effectiveMode, ...(chatImages ? { images: chatImages } : {}) })
    // 输入历史只记「用户发出过什么」，与会话正文落盘互不耦合；无 Key 降级时也成立。
    useAgentComposerStore.getState().pushInput(text)
    const baseTaskId = `ai-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    try {
      // P5：按「对话临时选择 > Agent 绑定 > 全局默认」解析本轮唯一生效模型，
      // 只检查该模型自己的 Key（多模型下别的模型没配 Key 不应阻塞当前对话）。
      await useAiModelStore.getState().ensureLoaded()
      const activeModel = useAiModelStore.getState().resolveActive(initialAgent?.modelId ?? null)
      if (!activeModel?.hasKey) {
        useAgentSessionStore.getState().fail(
          'no_key',
          `尚未配置 API Key：模型「${activeModel?.name ?? '默认'}」还没有密钥，请到「AI 设置 → AI 助手」填写后再试`,
        )
        return
      }
      // S2：取当前 Agent → 渲染最终 prompt → 合并会话级深度思考覆盖，
      // 只把最终字符串与已钳制参数交给主进程，不传模板、不传密钥。
      await useAgentDefinitionStore.getState().ensureLoaded()
      // P1-5：跨会话记忆必须在渲染 systemPrompt 之前读到位，否则这一轮会漏掉用户维护的事实。
      await useAgentMemoryStore.getState().ensureLoaded()
      const active = getActiveAgent()
      const chatAgent: AiChatAgentPayload | undefined = active ? {
        agentId: active.id,
        // 模型 id 随本轮快照下发；主进程按 id 取服务地址与密钥，不含任何敏感信息。
        modelId: activeModel.id,
        systemPrompt: withMemorySection(withToolSearchHint(renderPrompt(
          active.systemPrompt,
          buildPromptValues(active.toolIds, {
            selection,
            activeTabId: workspaceContext.activeTabId,
            roomPath: workspaceContext.roomPath,
          }),
          active.promptVars,
        ).prompt, useAgentPreferencesStore.getState().deferHeavyTools),
        useAgentMemoryStore.getState().entries,
        useAgentPreferencesStore.getState().memoryEnabled),
        model: active.model,
        reasoning: {
          mode: prefs.reasoningMode ?? active.model.reasoning.mode,
          protocol: prefs.reasoningProtocol ?? active.model.reasoning.protocol,
          effort: active.model.reasoning.effort,
        },
      } : undefined
      // 选中目标的当前内容随本轮一起外发：模型无需先调 document.read 就能作答，
      // 也不会因为网关没回传 tool_calls 而卡在一句「我先读取…：」上。
      // 读文档走与 document.read 同源的 runtime 端口，失败静默降级为空串。
      const contentEnvelope = envelope
        ? await buildSelectionContentEnvelope({
          selection,
          readDocument: (docId) => runtime.read.readDocument(docId),
        })
        : ''
      const outboundText = [text, envelope, contentEnvelope]
        .filter((part): part is string => Boolean(part))
        .join('\n\n')
      // P2：tools 快照由当前 Agent 的 toolIds 固定，一轮会话内不再变化。
      // 附加引用是一次性意图，已经冻结进本轮信封与 systemPrompt，发完即清。
      useAiSelectionStore.getState().clearPinned()
      // 阶段 2B（唯一引擎 pi）：把本轮快照交给主进程 AgentSession，工具由
      // pi:tool:request 反向打回渲染层复用同一个 ToolRuntime；会话真源是 pi JSONL。
      const sessionId = useAgentSessionListStore.getState().activeSessionId ?? ''
      if (!sessionId) {
        useAgentSessionStore.getState().fail('bad_response', '当前没有可用的会话，请新建会话后重试')
        return
      }
      const piToolIds = active?.toolIds ?? []
      setPiToolAllowlist(piToolIds)
      // 每次新任务重置委托预算、清掉上一任务残留的子会话（原 startToolRun 职责）。
      abortAllDelegations()
      resetDelegationBudget()
      useAgentSessionStore.getState().startAssistant(baseTaskId)
      const result = await startPiRun({
        taskId: baseTaskId,
        sessionId,
        text,
        outboundText,
        agentSnapshot: chatAgent,
        modelId: activeModel.id,
        toolDefinitions: exportToolSchemas(piToolIds),
        allowedToolIds: piToolIds,
        maxToolRounds: useAgentPreferencesStore.getState().maxToolRounds,
        // 自动压缩开关随本轮下发；主进程只把它透传给 pi 的 setAutoCompactionEnabled。
        autoCompact: useAgentPreferencesStore.getState().autoCompact,
        cacheWarming: useAgentPreferencesStore.getState().cacheWarming,
        deferHeavyTools: useAgentPreferencesStore.getState().deferHeavyTools,
        ...(chatImages ? { images: chatImages.map((item) => ({ dataUrl: item.dataUrl, mimeType: item.mimeType, name: item.name })) } : {}),
      })
      if (!result.ok) {
        useAgentSessionStore.getState().fail('bad_response', result.message ?? '无法启动 AI 引擎')
      }
    } catch {
      abortAllDelegations()
      useAgentSessionStore.getState().fail('network', '无法连接 AI 引擎，请稍后重试')
    }
  }, [pendingPlan, runtime])

  /**
   * 截断后「继续生成」：作为一条普通追问发出，模型从断点接着写。
   *
   * 走 sendText 而不是 steer：任务已经收尾，steer 没有在途任务可插。
   * 提示词明确禁止重复与重新开头，避免用户看到同一段内容被重讲一遍。
   */
  const continueTruncated = useCallback(async () => {
    useAgentSessionStore.getState().clearTruncation()
    await sendText(CONTINUE_AFTER_TRUNCATION_PROMPT)
  }, [sendText])

  /**
   * 截断提示文案：区分「预算被思考吃光 / 配太小」与「输入把窗口挤没了」两种成因，
   * 否则用户只会去调大 max_tokens，而后者调多大都没用。
   */
  const truncationHint = useMemo(() => {
    if (!truncation) return ''
    if (truncation.outputStarved) {
      const headroom = truncation.outputHeadroom === null ? '未知' : `${Math.max(0, truncation.outputHeadroom)}`
      return `回答被截断：本轮输入几乎占满上下文窗口，剩余可用输出只有 ${headroom} tokens。先压缩上下文再继续，否则调大最大输出也没用。`
    }
    const budget = truncation.outputBudget > 0 ? `${truncation.outputBudget} tokens` : '上限'
    const used = truncation.outputTokens > 0 ? `（本轮已输出 ${truncation.outputTokens} tokens，含深度思考）` : ''
    return `回答在达到最大输出长度 ${budget} 时被截断${used}。可点「继续生成」补完，或到「AI 设置 → AI 助手」调大最大输出；开着深度思考时预算会自动翻倍。`
  }, [truncation])

  /**
   * 运行中插话：任务还在跑时，用户补一句纠偏（「别动那个文档」「先给大纲」）。
   *
   * 旧实现只能「停止 → 重来」，用户敲的字和模型的进度一起丢掉。现在走 pi 官方的
   * `AgentSession.steer()`：当前轮工具跑完、下一次 LLM 调用之前送达，不打断在途工具。
   * 待发队列由 pi 的 `queue_update` 事件实时回推，用户随时可以撤回。
   */
  const steerText = useCallback(async (raw: string, images?: ImageAttachment[]) => {
    const text = raw.trim()
    if (!text && !images?.length) return
    const store = useAgentSessionStore.getState()
    const taskId = store.taskId
    if (store.status !== 'streaming' || !taskId) {
      await sendText(text, images)
      return
    }
    store.addSteerMessage(text, images?.map((item) => ({ name: item.name, mimeType: item.mimeType, dataUrl: item.dataUrl })))
    useAgentComposerStore.getState().pushInput(text)
    try {
      const result = await steerPiRun({
        taskId,
        text: text || '（见附图）',
        mode: 'steer',
        ...(images?.length ? { images: images.map((item) => ({ dataUrl: item.dataUrl, mimeType: item.mimeType, name: item.name })) } : {}),
      })
      if (!result.ok) {
        toast({ level: 'warn', title: '插话未送达', message: result.message ?? '请稍后重试，或点「停止」后重新发送。' })
      }
    } catch {
      toast({ level: 'warn', title: '插话未送达', message: '无法连接 AI 引擎。' })
    }
  }, [sendText])

  /**
   * 把最新选中同步给模型。
   *
   * 运行中：走 pi 官方 steer 插话，把新的选中信封与目标内容送到下一次 LLM 调用之前，
   * 不打断在途工具；空闲：下一条消息本来就会重新冻结一份，直接确认即可。
   */
  const syncContext = useCallback(async () => {
    const context = runtime.getContext()
    const selection = context.selection ?? EMPTY_SELECTION_SNAPSHOT
    const envelope = buildSelectionEnvelope(selection)
    const store = useAgentSessionStore.getState()
    if (store.status !== 'streaming' || !store.taskId) {
      store.setSentContext(buildContextFingerprint(context))
      toast({ level: 'info', title: '已确认', message: '下一条消息会带上当前选中的目标。' })
      return
    }
    if (!envelope) {
      toast({ level: 'warn', title: '没有可同步的选中', message: '当前没有选中任何文档、节点或内容块。' })
      return
    }
    try {
      const content = await buildSelectionContentEnvelope({
        selection,
        readDocument: (docId) => runtime.read.readDocument(docId),
      })
      const payload = [envelope, content].filter(Boolean).join('\n\n')
      store.setSentContext(buildContextFingerprint(context))
      store.addSteerMessage('（已同步最新选中目标）')
      const result = await steerPiRun({ taskId: store.taskId, text: payload, mode: 'steer' })
      if (!result.ok) {
        toast({ level: 'warn', title: '同步未送达', message: result.message ?? '请稍后重试。' })
      }
    } catch {
      toast({ level: 'warn', title: '同步未送达', message: '无法读取选中内容或连接 AI 引擎。' })
    }
  }, [runtime])

  /** 撤回全部待发消息，原文回填输入框（pi 官方 clearQueue）。 */
  const withdrawQueue = useCallback(async () => {
    const taskId = useAgentSessionStore.getState().taskId
    if (!taskId) return
    try {
      const result = await clearPiQueue(taskId)
      const restored = [...result.steering, ...result.followUp].join('\n')
      if (restored) setDraft(restored)
      useAgentSessionStore.getState().setQueue([], [])
    } catch {
      // 撤回失败只影响输入框回填，不阻断任务。
    }
  }, [])

  /**
   * 组装「只读检视 / 手动压缩」所需的会话快照。
   * 与发问同一套模型解析与提示词渲染口径 —— 否则主进程装配出来的 session
   * 会带着另一份 systemPrompt / 工具集，占用估算与压缩切点都会失真。
   */
  const buildContextPayload = useCallback(async () => {
    const sessionId = useAgentSessionListStore.getState().activeSessionId ?? ''
    if (!sessionId) return null
    await useAiModelStore.getState().ensureLoaded()
    const activeModel = useAiModelStore.getState().resolveActive(getActiveAgent()?.modelId ?? null)
    if (!activeModel?.hasKey) return null
    await useAgentDefinitionStore.getState().ensureLoaded()
    await useAgentMemoryStore.getState().ensureLoaded()
    const active = getActiveAgent()
    const prefs = useAgentPreferencesStore.getState()
    const workspaceContext = runtime.getContext()
    const toolIds = active?.toolIds ?? []
    return {
      sessionId,
      modelId: activeModel.id,
      agentSnapshot: active ? {
        agentId: active.id,
        modelId: activeModel.id,
        systemPrompt: withMemorySection(withToolSearchHint(renderPrompt(
          active.systemPrompt,
          buildPromptValues(toolIds, {
            selection: workspaceContext.selection ?? EMPTY_SELECTION_SNAPSHOT,
            activeTabId: workspaceContext.activeTabId,
            roomPath: workspaceContext.roomPath,
          }),
          active.promptVars,
        ).prompt, prefs.deferHeavyTools),
        useAgentMemoryStore.getState().entries,
        prefs.memoryEnabled),
        model: active.model,
        reasoning: {
          mode: prefs.reasoningMode ?? active.model.reasoning.mode,
          protocol: prefs.reasoningProtocol ?? active.model.reasoning.protocol,
          effort: active.model.reasoning.effort,
        },
      } : undefined,
      toolDefinitions: exportToolSchemas(toolIds),
      allowedToolIds: toolIds,
      cacheWarming: prefs.cacheWarming,
      deferHeavyTools: prefs.deferHeavyTools,
    }
  }, [runtime])

  /**
   * 回到某条提问重新问（pi 官方 navigateTree）。
   *
   * 不删历史：pi 只把叶子指针移回该提问的父节点，被放弃的分支仍留在会话树里。
   * 渲染层同步把消息截断到该提问，原文回填输入框，用户可以改写后再发。
   */
  const reaskFrom = useCallback(async (messageId: string, text: string) => {
    if (useAgentSessionStore.getState().status === 'streaming') {
      toast({ level: 'warn', title: '任务还在进行', message: '请等它结束或点「停止」后再回溯。' })
      return
    }
    const payload = await buildContextPayload()
    if (!payload) {
      toast({ level: 'warn', title: '无法回溯', message: '当前没有可用会话，或尚未配置 API Key。' })
      return
    }
    const listed = await listPiForkPoints(payload)
    if (!listed.ok || !listed.points?.length) {
      toast({ level: 'warn', title: '无法回溯', message: listed.message ?? '这条会话里还没有可回溯的提问。' })
      return
    }
    // 按原文精确匹配；同名多条时取当前分支上最新的一条，避免回到另一条分支。
    const matches = listed.points.filter((point) => point.text === text)
    const target = matches.length > 0 ? matches[matches.length - 1] : null
    if (!target) {
      toast({ level: 'warn', title: '无法回溯', message: '未在会话记录中找到这条提问，可能已被压缩成摘要。' })
      return
    }
    const result = await forkPiSession({ ...payload, entryId: target.entryId })
    if (!result.ok) {
      toast({ level: 'warn', title: '回溯失败', message: result.message ?? '请稍后重试。' })
      return
    }
    const all = useAgentSessionStore.getState().messages
    const index = all.findIndex((item) => item.id === messageId)
    if (index >= 0) useAgentSessionStore.getState().hydrate(all.slice(0, index + 1))
    setDraft(result.editorText || text)
    toast({
      level: 'info',
      title: '已回到该提问',
      message: '可以直接改写后重新发送；原来的回答仍保留在会话树里。',
    })
  }, [buildContextPayload])

  /**
   * P1-5：把一条回答记成跨会话事实。
   * 记忆只由用户显式触发 —— AI 不自动写，避免错误结论跨会话污染每一次回答。
   */
  const remember = useCallback(async (text: string) => {
    if (!text.trim()) return
    const added = await useAgentMemoryStore.getState().addEntry(text)
    toast(added
      ? { level: 'info', title: '已记住', message: '可在「设置 → AI 助手 → 跨会话记忆」里查看或删除。' }
      : { level: 'warn', title: '没有记住', message: '内容为空、已经存在，或记忆条数已达上限。' })
  }, [])

  /**
   * P2-1：给一条回答打分。只记「问题 + 评分 + 工具轨迹」，绝不存回答正文；
   * 差评样本可以在设置页导出成评测集（JSONL）用于回放。
   */
  const submitFeedback = useCallback(async (messageId: string, rating: FeedbackRating) => {
    const all = useAgentSessionStore.getState().messages
    const index = all.findIndex((item) => item.id === messageId)
    if (index < 0) return
    const question = [...all.slice(0, index)].reverse().find((item) => item.role === 'user')?.content ?? ''
    const entries = useAgentSessionStore.getState().timelines[messageId] ?? []
    const toolIds = [...new Set(entries.flatMap((entry) => (entry.kind === 'tool' ? [entry.toolId] : [])))]
    const modelId = useAiModelStore.getState().resolveActive(all[index].agentId ?? null)?.id ?? ''
    const ok = await useAgentFeedbackStore.getState().rate({
      messageId,
      rating,
      question,
      ...(all[index].agentId ? { agentId: all[index].agentId as string } : {}),
      modelId,
      toolIds,
    })
    toast(ok
      ? { level: 'info', title: rating === 'up' ? '已记为有用' : '已记为待改进', message: '可在「设置 → AI 助手 → 回答反馈」里查看统计并导出评测集。' }
      : { level: 'warn', title: '反馈未保存', message: '请稍后重试。' })
  }, [])

  /** 向主进程要一次当前会话的上下文占用快照（只读，不 prompt、不写盘）。 */
  const refreshContextUsage = useCallback(() => {
    void (async () => {
      const payload = await buildContextPayload()
      if (!payload) return
      const result = await inspectPiContext(payload)
      if (result.ok && result.usage) useAgentSessionStore.getState().setContextUsage(result.usage)
    })().catch(() => {
      // 检视失败只影响用量条，不打断对话。
    })
  }, [buildContextPayload])

  /** 手动压缩：完全交给 pi 官方的 AgentSession.compact()。 */
  const compactContext = useCallback(() => {
    void (async () => {
      const payload = await buildContextPayload()
      if (!payload) {
        toast({ level: 'warn', title: '无法压缩', message: '当前没有可用会话，或尚未配置 API Key。' })
        return
      }
      if (useAgentSessionStore.getState().status === 'streaming') {
        toast({ level: 'warn', title: '上一个任务还在进行', message: '请等它完成，或点「停止」后再压缩。' })
        return
      }
      setCompacting(true)
      try {
        const result = await compactPiContext(payload)
        if (!result.ok) {
          toast({ level: 'warn', title: '压缩未完成', message: result.message ?? '请稍后重试。' })
          return
        }
        if (result.usage) useAgentSessionStore.getState().setContextUsage(result.usage)
        const before = Math.round((result.tokensBefore ?? 0) / 1000)
        const after = Math.round((result.tokensAfter ?? 0) / 1000)
        toast({
          level: 'info',
          title: '上下文已压缩',
          message: before || after ? `约 ${before}k → ${after}k tokens，历史已总结为摘要。` : '历史已总结为摘要。',
        })
      } finally {
        setCompacting(false)
      }
    })().catch(() => {
      setCompacting(false)
      toast({ level: 'warn', title: '压缩未完成', message: '无法连接 AI 引擎，请稍后重试。' })
    })
  }, [buildContextPayload])

  // 切换会话后重新检视一次：新会话的上下文占用与上一个会话无关。
  useEffect(() => {
    if (!activeSessionId) return
    refreshContextUsage()
  }, [activeSessionId, refreshContextUsage])

  const stop = useCallback(() => {
    const taskId = useAgentSessionStore.getState().taskId
    abortAllDelegations()
    if (taskId) {
      void cancelRun(taskId).then((result) => {
        // 中止时还没送达的插话原文必须还给用户，不能凭空消失。
        const restored = [...(result?.restored?.steering ?? []), ...(result?.restored?.followUp ?? [])].join('\n')
        if (restored) setDraft(restored)
      }).catch(() => { /* 已结束 */ })
    }
    if (taskId) useAgentSessionStore.getState().finish(taskId, true)
  }, [])

  /**
   * 渲染层兜底看门狗：主进程 90s 看门狗在 run 泄漏 / 事件通道断掉时不会触发，
   * 这里保证会话一定能收敛 —— 否则 status 永远停在 streaming，之后每次发送都被吞掉。
   */
  const handleActivityTimeout = useCallback((taskId: string) => {
    abortAllDelegations()
    void cancelRun(taskId)
    useAgentSessionStore.getState().fail(
      'timeout',
      '模型已 2 分钟没有任何响应，任务已自动中止。请检查服务地址、密钥与网络后重试。',
      taskId,
    )
  }, [])

  // P4-S：新建会话由 listStore 统一编排（flush 当前会话 → abort 在途任务 →
  // 落一条新空会话）。面板只清输入框，绝不直接 clearSession，否则会把尚未
  // 写盘的历史正文当成「空会话」回写覆盖。
  const newSession = useCallback(() => {
    setDraft('')
    void useAgentSessionListStore.getState().newSession()
  }, [])

  /** 点 tab = 换入该会话正文；activeSessionId 变化时 tabsStore 自动补位 / 高亮。 */
  const selectTab = useCallback((id: string) => {
    if (id === useAgentSessionListStore.getState().activeSessionId) return
    void useAgentSessionListStore.getState().switchSession(id)
  }, [])

  /** 关闭 tab：只摘掉入口，不删磁盘会话；关掉激活项时先切到相邻会话再摘。 */
  const closeTab = useCallback((id: string) => {
    const tabs = useAgentSessionTabsStore.getState()
    if (tabs.openSessionIds.length <= 1) return
    const active = useAgentSessionListStore.getState().activeSessionId
    if (id !== active) {
      tabs.removeTab(id)
      return
    }
    const next = tabs.openSessionIds.find((item) => item !== id)
    if (!next) return
    void useAgentSessionListStore.getState().switchSession(next).finally(() => {
      useAgentSessionTabsStore.getState().removeTab(id)
    })
  }, [])

  const applyPatch = useCallback(async () => {
    setApplying(true)
    try {
      await applyPendingPatch(workspaceApi)
    } finally {
      setApplying(false)
    }
  }, [workspaceApi])

  /** 设置按钮开的是画布页覆盖式 AI 设置窗口，不再跳到全局设置页（可边调边聊）。 */
  const toggleSettings = useCallback(() => {
    setShowHistory(false)
    useAgentSettingsWindowStore.getState().toggleWindow()
  }, [])

  /**
   * P3 / P5-r：点击回答里的 [ref:i]。引用编号只在渲染层内存映射到 docId。
   * 先把右栏切到「详情」，再走常驻的引用预览桥：只在右栏临时、只读地展示
   * 目标文档，**不**切换画布房间 / 知识库、**不**改动选中节点。这里绝不走
   * 编辑器内的双链桥 —— 那条链路属于「打开并定位到目标」，会联动整张画布。
   * 预览桥未能打开（文档已删 / 在回收站 / 右栏暂不可用）才给出明确提示。
   */
  const openRef = useCallback(async (ref: number) => {
    const hit = useAgentSessionStore.getState().references.find((item) => item.ref === ref)
    if (!hit) return
    try {
      await executeCommand('rightPanel.reveal', { tab: 'detail' })
    } catch {
      // reveal 失败不阻断引用桥：右栏可能本来就展开着。
    }
    const opened = await requestOpenReference({
      docId: hit.docId,
      title: hit.title,
      ref: hit.ref,
      breadcrumb: hit.breadcrumb,
      nodeName: hit.nodeName,
      blockLabel: hit.blockLabel,
      snippet: hit.snippet,
    })
    if (!opened) {
      useAgentSessionStore.getState().appendAssistantNote(
        `引用 [ref:${ref}] 未能预览「${hit.title}」：文档可能已删除、移入回收站，或右栏暂不可用。`,
      )
    }
  }, [])

  return (
    <div className={tmUI('flex min-h-0 flex-1 flex-col', chatFontClass)} data-tm-ai-agent-panel="">
      {/* P4-T：单行标题栏 = 历史入口（最左固定）+ 可横向滚动的会话 tab 栏（中段）
          + 新建 / 设置 / 折叠（最右固定）。历史列表改为挂在本行下方的浮窗，
          不再占用第二条文档流窄栏；240px 窄栏里中段 min-w-0 且自带横向滚动，
          右侧操作组永远不会被挤走。 */}
      <div
        className="relative flex h-9 shrink-0 items-center gap-1 border-b border-[var(--color-border-light)] px-1.5"
        data-tm-ai-session-header=""
      >
        <button
          ref={historyTriggerRef}
          type="button"
          title="历史会话记录"
          aria-label="历史会话记录"
          aria-pressed={showHistory}
          onClick={() => setShowHistory((value) => !value)}
          className={tmUI(TM_UI.iconButton, 'relative')}
          data-tm-ai-session-toggle=""
        >
          <History className="h-4 w-4" />
          <span className={TM_UI.aiSessionCount} data-tm-ai-session-count="">{summaries.length}</span>
        </button>

        <AgentSessionTabs
          tabIds={tabIds}
          activeId={activeSessionId}
          summaries={summaries}
          onSelect={selectTab}
          onClose={closeTab}
        />

        <div className="flex shrink-0 items-center gap-0.5">
          <button type="button" title="新建会话" aria-label="新建会话" onClick={newSession} className={TM_UI.iconButton}>
            <Plus className="h-4 w-4" />
          </button>
          <button
            type="button"
            title={settingsOpen ? '关闭 AI 设置' : '打开 AI 设置'}
            aria-label="打开 AI 设置"
            aria-pressed={settingsOpen}
            onClick={toggleSettings}
            className={TM_UI.iconButton}
            data-tm-ai-settings-toggle=""
          >
            <Settings2 className="h-4 w-4" />
          </button>
          {/* 删掉外壳冗余标题行后，本行就是左栏的新标题栏：折叠入口固定在最右边。 */}
          <LeftDockCollapseButton />
        </div>

        {showHistory && <SessionHistory triggerRef={historyTriggerRef} onClose={closeHistory} />}
      </div>

      <AgentSelector />

      {/* 消息区宿主：滚动容器负责正文，提问轨道是它的兄弟覆盖层，不随正文滚动。
          左侧内边距取 --ai-question-rail-gutter，给细刻度让出 gutter 又不挤压气泡。 */}
      <div className="relative flex min-h-0 flex-1 flex-col" data-tm-ai-messages-host="">
        <div
          ref={scrollRef}
          className="tm-scroll min-h-0 flex-1 overflow-y-auto py-3 pr-3"
          style={{ paddingLeft: 'var(--ai-question-rail-gutter)' }}
          data-tm-ai-messages=""
        >
          {messages.length === 0 ? (
            <EmptyState
              size="md"
              icon={<Sparkles className="h-6 w-6" strokeWidth={1.8} />}
              title="开始对话"
              description="AI 可调用只读工具检索工作区；写操作只会生成变更建议，需你预览确认后才会写入。"
              action={
                <span className={TM_UI.badgeAccent}>
                  <Wrench className="mr-1 inline h-3 w-3" />工具 · 需确认
                </span>
              }
            />
          ) : messages.map((message) => {
            const isUser = message.role === 'user'
            // 有时间线的助手气泡按「思考 → 工具 → 回答」的真实时序渲染；
            // 历史会话（hydrate）没有时间线，回退为直接渲染正文。
            const entries = isUser
              ? null
              : message.id === timelineMessageId ? timeline : timelines[message.id]
            // 成熟 Agent 的对话排版：用户气泡右对齐且限宽，AI 回复左对齐占满阅读宽度。
            // 角色由位置与配色区分，不再在气泡里重复写「你 / AI 助手」。
            return (
              <div
                key={message.id}
                className={tmUI('mb-3 flex', isUser ? 'justify-end' : 'justify-start')}
                data-tm-ai-message-row={isUser ? 'user' : 'assistant'}
                data-tm-ai-message-id={message.id}
                data-tm-ai-message-target={targetMessageId === message.id ? 'true' : undefined}
              >
                <div
                  className={tmUI(
                    BUBBLE_BASE,
                    'min-w-0',
                    isUser ? 'max-w-[85%]' : 'group w-full',
                    isUser
                      ? 'border-[var(--color-accent)] bg-[var(--color-accent-soft)]'
                      : 'border-[var(--color-border-light)] bg-[var(--color-surface)]',
                  )}
                >
                  {isUser ? (
                    <div className="group flex items-start gap-1">
                      <div className="min-w-0 flex-1">
                        {message.content ? (
                          <div className="whitespace-pre-wrap break-words">{message.content}</div>
                        ) : null}
                        {message.images?.length ? (
                          <div className="mt-1 flex flex-wrap gap-1" data-tm-ai-message-images="">
                            {message.images.map((image, index) => (
                              <img
                                key={`${message.id}-${index}`}
                                src={image.dataUrl}
                                alt={image.name}
                                title={image.name}
                                className="max-h-32 max-w-full rounded border border-[var(--color-border-light)] object-contain"
                              />
                            ))}
                          </div>
                        ) : null}
                      </div>
                      <button
                        type="button"
                        title="回到这条提问，改写后重新问（原回答仍保留在会话树里）"
                        aria-label="回到这条提问重新问"
                        onClick={() => { void reaskFrom(message.id, message.content) }}
                        className={tmUI(TM_UI.iconButton, 'shrink-0 opacity-0 focus:opacity-100 group-hover:opacity-100')}
                        data-tm-ai-reask={message.id}
                      >
                        <RotateCcw className="h-3 w-3" />
                      </button>
                    </div>
                  ) : entries && entries.length > 0 ? (
                    <AgentTimelineView
                      entries={entries}
                      references={references}
                      onOpenRef={(nextRef) => { void openRef(nextRef) }}
                      streaming={message.streaming === true}
                    />
                  ) : (
                    <AiMarkdown
                      content={message.content}
                      placeholder={message.streaming ? '正在生成…' : undefined}
                      references={references}
                      onOpenRef={(nextRef) => { void openRef(nextRef) }}
                    />
                  )}
                  {/* P1-5：记忆只由用户显式触发；流式期间不给按钮，避免记住半截内容。 */}
                  {!isUser && message.streaming !== true && message.content.trim() ? (
                    <div className="mt-1 flex justify-end gap-1 opacity-0 focus-within:opacity-100 group-hover:opacity-100">
                      <button
                        type="button"
                        title="把这条回答记成跨会话记忆（可在「设置 → AI 助手」里查看或删除）"
                        aria-label="记住这条回答"
                        onClick={() => { void remember(message.content) }}
                        className={tmUI(TM_UI.iconButton, 'shrink-0')}
                        data-tm-ai-remember={message.id}
                      >
                        <BookmarkPlus className="h-3 w-3" />
                      </button>
                      {/* P2-1：反馈只记问题与评分，不存回答正文。 */}
                      <button
                        type="button"
                        title="这条回答有用"
                        aria-label="这条回答有用"
                        aria-pressed={ratings.get(message.id) === 'up'}
                        onClick={() => { void submitFeedback(message.id, 'up') }}
                        className={tmUI(TM_UI.iconButton, 'shrink-0', ratings.get(message.id) === 'up' && 'text-[color:var(--color-success)]')}
                        data-tm-ai-feedback="up"
                        data-tm-ai-feedback-message={message.id}
                      >
                        <ThumbsUp className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        title="这条回答需要改进（会进入可导出的评测集）"
                        aria-label="这条回答需要改进"
                        aria-pressed={ratings.get(message.id) === 'down'}
                        onClick={() => { void submitFeedback(message.id, 'down') }}
                        className={tmUI(TM_UI.iconButton, 'shrink-0', ratings.get(message.id) === 'down' && 'text-[color:var(--color-warning)]')}
                        data-tm-ai-feedback="down"
                        data-tm-ai-feedback-message={message.id}
                      >
                        <ThumbsDown className="h-3 w-3" />
                      </button>
                    </div>
                  ) : null}
                </div>
              </div>
            )
          })}

          {/* 实时阶段 + 已用时 + 静默时长；streaming 期间常驻，任务结束自动消失。 */}
          <AgentActivityLine onTimeout={handleActivityTimeout} />

          {delegations.map((record) => (
            <DelegationCard key={record.id} record={record} />
          ))}
          {pendingPlan && (
            <div
              className={`${TM_UI.scroll} max-h-64 shrink-0 overflow-y-auto rounded-lg border border-[var(--color-border-light)]`}
              data-tm-ai-patch-host=""
            >
              <PatchPreview
                plan={pendingPlan}
                selectedOpIds={selectedOpIds}
                onToggle={(opId) => useAgentSessionStore.getState().toggleOp(opId)}
                onApply={() => void applyPatch()}
                onReject={rejectPendingPatch}
                busy={applying}
              />
            </div>
          )}
        </div>

        <AgentQuestionRail messages={messages} scrollRef={scrollRef} onJump={jumpToQuestion} />
      </div>

      {error && (
        <div className="flex shrink-0 items-start gap-2 border-t border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-2">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--color-danger)]" />
          <span className="tm-hint flex-1 break-words">{error.message}</span>
          <button type="button" title="关闭提示" aria-label="关闭提示" onClick={() => useAgentSessionStore.getState().clearError()} className={TM_UI.iconButton}>
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {/* 输出被 max_tokens 截断：必须可见。旧实现有正文时静默收尾，用户只看到「回答一半没了」。 */}
      {truncation ? (
        <div
          className="flex shrink-0 items-start gap-2 border-t border-[var(--color-warning)] bg-[var(--color-warning-soft)] px-3 py-2"
          data-tm-ai-truncation=""
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--color-warning)]" />
          <span className="tm-hint min-w-0 flex-1 break-words">{truncationHint}</span>
          <button
            type="button"
            disabled={isStreaming}
            onClick={() => { void continueTruncated() }}
            className={tmUI(TM_UI.button, 'shrink-0 disabled:opacity-50')}
            data-tm-ai-truncation-continue=""
          >
            继续生成
          </button>
          <button
            type="button"
            title="关闭提示"
            aria-label="关闭截断提示"
            onClick={() => useAgentSessionStore.getState().clearTruncation()}
            className={TM_UI.iconButton}
            data-tm-ai-truncation-dismiss=""
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      ) : null}

      <AgentContextMeter
        onRefresh={refreshContextUsage}
        onCompact={compactContext}
        compacting={compacting}
        disabled={!activeSessionId}
      />

      <AgentPlanCard steps={taskPlan} />

      {/* 上下文漂移：发问后用户换了选中 / 房间 / 标签页，模型这一轮仍按冻结的快照工作。 */}
      {contextDrift.changed ? (
        <div
          className="flex shrink-0 items-start gap-2 border-t border-[var(--color-border-light)] px-3 py-1.5"
          data-tm-ai-context-drift=""
        >
          <span className="tm-hint min-w-0 flex-1 break-words">
            本轮按提问时的选中工作：{contextDrift.reasons.join('、')}
          </span>
          <button
            type="button"
            onClick={() => { void syncContext() }}
            className={TM_UI.button}
            data-tm-ai-context-sync=""
          >
            同步最新选中
          </button>
        </div>
      ) : null}

      {/* 待发队列：插话已进 pi 队列、还没送达时显示，随时可撤回（原文回填输入框）。 */}
      {queue.steering.length + queue.followUp.length > 0 ? (
        <div
          className="flex shrink-0 items-start gap-2 border-t border-[var(--color-border-light)] px-3 py-1.5"
          data-tm-ai-queue=""
        >
          <span className="tm-hint shrink-0">待发 {queue.steering.length + queue.followUp.length}</span>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            {queue.steering.map((item, index) => (
              <span key={`steer-${index}`} className="tm-hint truncate" title={item}>
                插话 · {item}
              </span>
            ))}
            {queue.followUp.map((item, index) => (
              <span key={`follow-${index}`} className="tm-hint truncate" title={item}>
                排队 · {item}
              </span>
            ))}
          </div>
          <button
            type="button"
            onClick={() => void withdrawQueue()}
            className={TM_UI.button}
            data-tm-ai-queue-withdraw=""
          >
            撤回
          </button>
        </div>
      ) : null}

      <AgentComposer
        value={draft}
        onChange={setDraft}
        onSend={(text, images) => void (isStreaming ? steerText(text, images) : sendText(text, images))}
        onStop={stop}
        streaming={isStreaming}
        blocked={Boolean(pendingPlan)}
        fontClass={chatFontClass}
      />
    </div>
  )
}
