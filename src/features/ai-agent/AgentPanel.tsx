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
import { AlertCircle, X } from 'lucide-react'
import { requestOpenReference } from '@/features/documents/public'
import { TM_UI, tmUI } from '@/shared/ui/controlStyles'
import { executeCommand } from '@/application/commands'
import AgentComposer from './components/AgentComposer'
import AgentActivityLine from './components/AgentActivityLine'
import AgentContextMeter from './components/AgentContextMeter'
import AgentPlanCard from './components/AgentPlanCard'
import AgentQuestionRail from './components/AgentQuestionRail'
import AgentSelector from './components/AgentSelector'
import DelegationCard from './components/DelegationCard'
import PatchPreview from './components/PatchPreview'
import { useAgentFeedbackStore } from './model/agentFeedbackStore'
import type { FeedbackRating } from './model/agentFeedback'
import { useAgentComposerStore } from './model/agentComposerStore'
import { useAgentPreferencesStore } from './model/agentPreferencesStore'
import { useAgentSessionListStore } from './model/agentSessionListStore'
import { useAgentSessionTabsStore } from './model/agentSessionTabsStore'
import { useAgentSettingsWindowStore } from './model/agentSettingsWindowStore'
import { useAgentSessionStore } from './model/agentSessionStore'
import { failureClassLabel } from './model/failureClass'
import { rejectPendingPatch } from './model/patchActions'
import { useAgentToolRuntime } from './model/useAgentToolRuntime'
import { ensurePiEventBridge } from './pi/piEventAdapter'
import { ensurePiToolEndpoint, registerPiToolRuntime } from './pi/piToolEndpoint'
import { buildContextFingerprint, contextFingerprintKey, diffContextFingerprint, type ContextFingerprint } from './model/contextDrift'
import { useAiSelectionStore } from './model/aiSelectionStore'
import type { DisplayLabelLookup } from './model/displayLabels'
import { humanizeDisplayText } from './model/displayLabels'
import { useGraphStoreApi } from '@/stores/graphStore'
import { tabStore } from '@/stores/tabs/tabStore'
import { useDetailPanelStore } from '@/features/right-panel/model/detailPanelStore'
import AgentPanelHeader from './AgentPanel.parts/AgentPanelHeader'
import AgentMessageList from './AgentPanel.parts/AgentMessageList'
import { useAgentPanelActions } from './AgentPanel.parts/useAgentPanelActions'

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
  /** Phase 2：策略判定 auto 且未被草稿闸门暂停时隐藏预览，避免自动提交前闪烁。 */
  const pendingPatchMeta = useAgentSessionStore((state) => state.pendingPatchMeta)
  const autoApplying = Boolean(pendingPatchMeta?.auto && !pendingPatchMeta.autoPaused)
  /** Phase 2：变更预览里的「记住这些工具的授权」勾选状态（仅当前提案有效）。 */
  const rememberApproval = useAgentSessionStore((state) => state.rememberApproval)
  /** 运行中待发的插话 / 排队消息（pi 官方 queue_update 同步）。 */
  const queue = useAgentSessionStore((state) => state.queue)
  /** 本轮发问瞬间冻结的工作区上下文指纹。 */
  const sentContext = useAgentSessionStore((state) => state.sentContext)
  /** Phase 3：最近一轮的上下文装配清单（漂移条 / 占用条直接读它，不再只靠事后估算）。 */
  const contextManifest = useAgentSessionStore((state) => state.contextManifest)
  const recovery = useAgentSessionStore((state) => state.recovery)
  /** 本轮任务计划（模型通过 plan.update 提交）。 */
  const taskPlan = useAgentSessionStore((state) => state.taskPlan)
  /** 实时上下文指纹；只在内容真的变了时才换对象，避免无谓重渲染。 */
  const [liveContext, setLiveContext] = useState<ContextFingerprint | null>(null)
  const graphStoreApi = useGraphStoreApi()
  /**
   * 工具详情展示用：把 docId / nodeId 换成当前工作区的业务名称。
   * 只在渲染时按 id 现查（不订阅、不落盘），查不到由展示层给类别名兜底。
   */
  const displayLabelOf: DisplayLabelLookup = useCallback((id: string) => {
    const nodeLabel = graphStoreApi.getState().nodesMap.get(id)?.data?.label?.trim()
    if (nodeLabel) return nodeLabel
    for (const documents of Object.values(useDetailPanelStore.getState().documentListsByNodePath)) {
      const hit = documents.find(item => item.id === id)
      if (hit?.title?.trim()) return hit.title.trim()
    }
    return undefined
  }, [graphStoreApi])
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

  const {
    sendText, continueTruncated, steerText, syncContext, withdrawQueue, reaskFrom,
    remember, submitFeedback, refreshContextUsage, compactContext, stop,
    handleActivityTimeout, applyPatch,
  } = useAgentPanelActions({ runtime, workspaceApi, pendingPlan, setDraft, setCompacting, setApplying })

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

  // 切换会话后重新检视一次：新会话的上下文占用与上一个会话无关。
  useEffect(() => {
    if (!activeSessionId) return
    refreshContextUsage()
  }, [activeSessionId, refreshContextUsage])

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
      <AgentPanelHeader
        showHistory={showHistory}
        onToggleHistory={() => setShowHistory((value) => !value)}
        historyTriggerRef={historyTriggerRef}
        summaries={summaries}
        tabIds={tabIds}
        activeSessionId={activeSessionId}
        onSelectTab={selectTab}
        onCloseTab={closeTab}
        onNewSession={newSession}
        settingsOpen={settingsOpen}
        onToggleSettings={toggleSettings}
        onCloseHistory={closeHistory}
      />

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
          <AgentMessageList
            messages={messages}
            timeline={timeline}
            timelines={timelines}
            timelineMessageId={timelineMessageId}
            targetMessageId={targetMessageId}
            references={references}
            ratings={ratings}
            labelOf={displayLabelOf}
            onReask={(messageId, text) => { void reaskFrom(messageId, text) }}
            onOpenRef={(nextRef) => { void openRef(nextRef) }}
            onRemember={(text) => { void remember(text) }}
            onFeedback={(messageId, rating) => { void submitFeedback(messageId, rating) }}
          />

          {/* 实时阶段 + 已用时 + 静默时长；streaming 期间常驻，任务结束自动消失。 */}
          <AgentActivityLine onTimeout={handleActivityTimeout} />

          {delegations.map((record) => (
            <DelegationCard key={record.id} record={record} />
          ))}
          {pendingPlan && autoApplying && (
            <div
              className="flex shrink-0 items-center gap-2 rounded-lg border border-[var(--color-border-light)] px-3 py-2"
              data-tm-ai-patch-auto=""
              title={pendingPatchMeta?.autoReason ?? undefined}
            >
              <span className="tm-hint">正在按写入权限策略自动应用变更…</span>
            </div>
          )}
          {pendingPlan && !autoApplying && (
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
                rememberKeys={pendingPatchMeta?.approvalKeys}
                remember={rememberApproval}
                onToggleRemember={() => useAgentSessionStore.getState().setRememberApproval(!rememberApproval)}
                labelOf={displayLabelOf}
              />
            </div>
          )}
        </div>

        <AgentQuestionRail messages={messages} scrollRef={scrollRef} onJump={jumpToQuestion} />
      </div>

      {error && (
        <div
          className="flex shrink-0 items-start gap-2 border-t border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-3 py-2"
          data-tm-ai-error=""
          data-tm-ai-error-class={error.failureClass ?? ''}
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[color:var(--color-danger)]" />
          <span className="tm-hint flex-1 break-words" data-tm-ai-error-message="">
            {error.failureClass ? `${failureClassLabel(error.failureClass)}：` : ''}
            {humanizeDisplayText(error.message, displayLabelOf)}
          </span>
          <button type="button" title="关闭提示" aria-label="关闭提示" onClick={() => useAgentSessionStore.getState().clearError()} className={TM_UI.iconButton}>
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {/* Phase 4（§5.8）：上次运行中断 / 失败的恢复提示（最小 checkpoint：已完成步骤 + 未决审批）。 */}
      {recovery ? (
        <div
          className="flex shrink-0 items-start gap-2 border-t border-[var(--color-warning)] bg-[var(--color-warning-soft)] px-3 py-2"
          data-tm-ai-recovery=""
          data-tm-ai-recovery-class={recovery.failureClass}
          data-tm-ai-recovery-run={recovery.runId}
          data-tm-ai-recovery-steps={recovery.completedSteps}
          data-tm-ai-recovery-pending={recovery.pendingApprovals}
          data-tm-ai-recovery-resumable={recovery.resumable ? '1' : '0'}
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[color:var(--color-warning)]" />
          <span className="tm-hint min-w-0 flex-1 break-words" data-tm-ai-recovery-text="">
            {humanizeDisplayText(recovery.message ?? `上次运行未完成（${failureClassLabel(recovery.failureClass)}）`, displayLabelOf)}
            {` · 已完成 ${recovery.completedSteps} 步`}
            {recovery.pendingApprovals > 0 ? ` · ${recovery.pendingApprovals} 项审批待处理` : ''}
            {recovery.pendingProposalRequestId ? ' · 有待确认的变更建议' : ''}
            {recovery.resumable ? ' · 可重试继续' : ' · 需重新发起'}
          </span>
          <button
            type="button"
            title="关闭恢复提示"
            aria-label="关闭恢复提示"
            data-tm-ai-recovery-dismiss=""
            onClick={() => useAgentSessionStore.getState().clearRecovery()}
            className={TM_UI.iconButton}
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      ) : null}

      {/* 输出被 max_tokens 截断：必须可见。旧实现有正文时静默收尾，用户只看到「回答一半没了」。 */}
      {truncation ? (
        <div
          className="flex shrink-0 items-start gap-2 border-t border-[var(--color-warning)] bg-[var(--color-warning-soft)] px-3 py-2"
          data-tm-ai-truncation=""
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-[color:var(--color-warning)]" />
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

      <AgentPlanCard steps={taskPlan} labelOf={displayLabelOf} />

      {/* 上下文漂移：发问后用户换了选中 / 房间 / 标签页，模型这一轮仍按冻结的快照工作。 */}
      {contextDrift.changed ? (
        <div
          className="flex shrink-0 items-start gap-2 border-t border-[var(--color-border-light)] px-3 py-1.5"
          data-tm-ai-context-drift=""
          data-tm-ai-context-drift-turn={contextManifest?.turnId ?? ''}
          data-tm-ai-context-drift-layers={contextManifest ? contextManifest.layers.filter((layer) => layer.included).map((layer) => layer.id).join(' ') : ''}
          title={contextManifest ? `本轮上下文注入层：${contextManifest.layers.filter((layer) => layer.included).map((layer) => layer.id).join('、') || '无'}` : undefined}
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
        onSend={(text, resources) => void (isStreaming ? steerText(text, resources) : sendText(text, resources))}
        onStop={stop}
        streaming={isStreaming}
        blocked={Boolean(pendingPlan)}
        fontClass={chatFontClass}
        contextMeter={(
          <AgentContextMeter
            onRefresh={refreshContextUsage}
            onCompact={compactContext}
            compacting={compacting}
            disabled={!activeSessionId}
          />
        )}
      />
    </div>
  )
}
