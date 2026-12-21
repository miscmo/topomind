/**
 * AgentPanel 的会话级动作编排（从 AgentPanel.tsx 拆出的伴生模块）。
 *
 * 收拢所有面向 pi 后端与全局 store 的动作：发送 / 插话 / 同步选中 / 回溯 /
 * 上下文检视与压缩 / 停止 / 记忆 / 反馈 / 应用变更。组件只负责状态订阅与渲染，
 * 输入框 draft 与 applying / compacting 这类本地状态仍由组件持有，通过参数注入。
 */
import { useCallback, useEffect, useRef } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import { toast } from '@/shared/ui/Toaster/toastStore'
import { useOptionalGraphContext } from '@/contexts/GraphContext'
import {
  startPiRun, compactPiContext, inspectPiContext, steerPiRun, clearPiQueue,
  listPiForkPoints, forkPiSession, getPiContextAssets,
} from '@/core/pi-backend'
import type { AiChatAgentPayload, AiChatImage } from '@/core/ai-types'
import type { ReasoningMode } from '../config/agentTypes'
import { buildPromptValues } from '../config/promptValues'
import { renderPrompt } from '../config/renderPrompt'
import { assembleContext } from '../model/contextAssembler'
import { assembleAssetFields } from '../model/contextAssets'
import { DEFERRED_CAPABILITY_IDS } from '../tools/capabilityRegistry'
import { useAgentMemoryStore } from '../model/agentMemoryStore'
import { useAgentFeedbackStore } from '../model/agentFeedbackStore'
import type { FeedbackRating } from '../model/agentFeedback'
import { useAgentComposerStore } from '../model/agentComposerStore'
import { getActiveAgent, useAgentDefinitionStore } from '../model/agentDefinitionStore'
import { abortDelegationsForRun, resetDelegationBudget } from '../model/agentDelegation'
import { useAgentPreferencesStore } from '../model/agentPreferencesStore'
import { useAiModelStore } from '../model/aiModelStore'
import { useAgentSessionListStore } from '../model/agentSessionListStore'
import { useAgentSessionStore } from '../model/agentSessionStore'
import { applyPendingPatch } from '../model/patchActions'
import { readAgentToolRuntimeMode } from '../model/toolRuntimeFlag'
import type { AgentToolBinding } from '../model/useAgentToolRuntime'
import { cancelRun } from '../pi/engineRouter'
import { setPiToolAllowlist } from '../pi/piToolEndpoint'
import { exportToolSchemas } from '../tools/toolRegistry'
import { EMPTY_SELECTION_SNAPSHOT, buildSelectionEnvelope } from '../model/aiSelectionSnapshot'
import { buildSelectionContentEnvelope } from '../model/selectionContent'
import { buildContextFingerprint } from '../model/contextDrift'
import { useAiSelectionStore } from '../model/aiSelectionStore'
import {
  MAX_STEER_INLINE_CHARS,
  buildResourceEnvelope,
  collectImageResources,
  collectInlineFileResources,
  resourceFromSelectionTarget,
  toPiResources,
  type ResourceRef,
} from '../model/resourceRefs'

/**
 * 「继续生成」的固定提示词。
 *
 * 输出被 max_tokens 截断时，模型并没有「答错」，只是没写完。直接让它接着写，
 * 并明确禁止重复已写内容与重新开头 —— 否则它会从头再讲一遍，用户看到的是重复。
 */
const CONTINUE_AFTER_TRUNCATION_PROMPT =
  '上一条回答因为达到最大输出长度被截断了。请从被截断的地方接着写完，不要重复已经写过的内容，也不要重新开头。'

/**
 * 面向用户的输出规范（只随本轮外发信封注入，不写进会话正文 / 不落盘）。
 *
 * 选中信封、资源信封、工具返回结果里必然带 docId / nodeId 等稳定主键，
 * 模型常会照抄进回答。这里明确把「工具定位用 id」与「给用户看用业务名称」
 * 分开，从源头上减少回答里冒出内部标识的情况。
 */
const USER_FACING_NAMING_RULE =
  '[输出规范] 定位实体与调用工具时必须使用随附的 id；面向用户的回答一律用文档标题、节点名称等业务名称指代对象，不要输出任何内部标识（如 docId / nodeId / blockId / 任务 id / 内部路径），也不要向用户解释这些 id。'

type AgentSessionSnapshot = ReturnType<typeof useAgentSessionStore.getState>

/**
 * 上下文用量检视请求序号：并发检视时只有最新一次请求负责把 loading 复位，
 * 避免旧请求先结束时把仍在进行的加载动画提前关掉。
 */
let contextUsageInspectSeq = 0

export interface UseAgentPanelActionsOptions {
  runtime: AgentToolBinding['runtime']
  workspaceApi: AgentToolBinding['workspaceApi']
  pendingPlan: AgentSessionSnapshot['pendingPlan']
  setDraft: Dispatch<SetStateAction<string>>
  setCompacting: Dispatch<SetStateAction<boolean>>
  setApplying: Dispatch<SetStateAction<boolean>>
}

export function useAgentPanelActions({
  runtime,
  workspaceApi,
  pendingPlan,
  setDraft,
  setCompacting,
  setApplying,
}: UseAgentPanelActionsOptions) {
  const graph = useOptionalGraphContext()
  /** Phase 2：待处理变更建议的策略标记，auto 时由下方 effect 自动触发提交。 */
  const pendingPatchMeta = useAgentSessionStore((state) => state.pendingPatchMeta)

  /** 实际发送一条文本。输入框清空由 AgentComposer 负责，快捷回复可复用本函数。 */
  const sendText = useCallback(async (raw: string, resources?: ResourceRef[]) => {
    const text = raw.trim()
    const inputResources = Array.isArray(resources) ? resources : []
    // 允许「只发图 / 只发文本文件不打字」：有资源时文本可以为空。
    if (!text && inputResources.length === 0) return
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
    // Phase 0 并发语义：切换会话不再 abort 在途任务，但本次发送必须绑定点击发送时的会话。
    // 后续每个 await 结束前若用户已切走（含切走又切回导致视图重载），本轮不启动并回填草稿，
    // 绝不把提问 / 流式气泡 / 失败提示写到另一条会话。
    const boundSessionId = useAgentSessionListStore.getState().activeSessionId ?? ''
    const prefs = useAgentPreferencesStore.getState()
    const initialAgent = getActiveAgent()
    const effectiveMode: ReasoningMode = prefs.reasoningMode ?? initialAgent?.model.reasoning.mode ?? 'auto'
    // 发问瞬间冻结选中快照：模型这一轮看到的 docId / nodeIds / blockIds 不会
    // 随用户中途点击漂移。信封只加在本轮外发的 user message 上，不写进会话正文，
    // 因此用户气泡里仍是自己敲的原文，历史也不会残留过期目标。
    const workspaceContext = runtime.getContext()
    const selection = workspaceContext.selection ?? EMPTY_SELECTION_SNAPSHOT
    const envelope = buildSelectionEnvelope(selection)
    // Phase 3（§5.5）：本轮统一资源在发问瞬间冻结 —— 输入区的图片 / 纯文本文件与 pinned
    // 引用（映射为 ref_only）合成一份资源清单，随 PiStartPayload.resources 下发并计入
    // turn_resources；pinned 的一次性语义由「发后 clearPinned」升级为随 run 冻结在本轮。
    const pinnedResources = useAiSelectionStore.getState().pinned.map(resourceFromSelectionTarget)
    const imageResources = collectImageResources(inputResources)
    const inlineFileResources = collectInlineFileResources(inputResources)
    // 纯文本文件正文内联进本轮外发信封（限长截断）；pinned 定位已由选中信封给出，不重复注入。
    const resourceEnvelope = buildResourceEnvelope(inputResources, {
      excludeRefIds: pinnedResources.map((item) => item.refId),
    })
    // 冻结本轮上下文指纹：之后用户换选中 / 切房间时，面板据此提示「模型还不知道」。
    store.setSentContext(buildContextFingerprint(workspaceContext))
    // pi 会话真源由主进程 JSONL 管理，渲染层不再自行组装 wire messages；
    // 历史里偶发的「我先读取…：」由 patchActions.looksLikeUnfinishedPreamble
    // 保持纯判定，但不参与请求拼装。
    const chatImages: AiChatImage[] | undefined = imageResources.length > 0
      ? imageResources.map((item) => ({ name: item.label, mimeType: item.mime ?? 'image/png', dataUrl: item.dataUrl }))
      : undefined
    const userMessageId = store.addUserMessage(text, { agentId: initialAgent?.id, reasoningMode: effectiveMode, ...(chatImages ? { images: chatImages } : {}) })
    // 用户消息仍在该会话视图里（未被 hydrate 换掉）才算仍停留在发送时的会话。
    const stillOnBoundSession = () => (useAgentSessionListStore.getState().activeSessionId ?? '') === boundSessionId
      && useAgentSessionStore.getState().messages.some((item) => item.id === userMessageId)
    const abortIfSwitched = (): boolean => {
      if (stillOnBoundSession()) return false
      setDraft(raw)
      toast({ level: 'info', title: '会话已切换', message: '这条消息未发送，已放回输入框。' })
      return true
    }
    // 输入历史只记「用户发出过什么」，与会话正文落盘互不耦合；无 Key 降级时也成立。
    useAgentComposerStore.getState().pushInput(text)
    // pi 未接管的失败路径（无 Key / 引擎未启动 / 启动失败 / 异常）要把用户提问正式追加进
    // JSONL 真源，否则无 Key 下的提问在切会话 / 重开软件后消失；正常路径由 pi 自己追加，
    // 这里按消息 id 幂等，重复调用不会写重。
    let userTurnAppended = false
    const appendUserTurn = () => {
      if (userTurnAppended) return
      userTurnAppended = true
      void useAgentSessionListStore.getState().appendUserTurn({
        id: userMessageId,
        content: text,
        ...(initialAgent?.id ? { agentId: initialAgent.id } : {}),
        reasoningMode: effectiveMode,
      }, boundSessionId)
    }
    const baseTaskId = `ai-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    let runStarted = false
    try {
      // P5：按「对话临时选择 > Agent 绑定 > 全局默认」解析本轮唯一生效模型，
      // 只检查该模型自己的 Key（多模型下别的模型没配 Key 不应阻塞当前对话）。
      await useAiModelStore.getState().ensureLoaded()
      if (abortIfSwitched()) return
      const activeModel = useAiModelStore.getState().resolveActive(initialAgent?.modelId ?? null)
      if (!activeModel?.hasKey) {
        useAgentSessionStore.getState().fail(
          'no_key',
          `尚未配置 API Key：模型「${activeModel?.name ?? '默认'}」还没有密钥，请到「AI 设置 → AI 助手」填写后再试`,
        )
        appendUserTurn()
        return
      }
      // S2：取当前 Agent → 渲染最终 prompt → 合并会话级深度思考覆盖，
      // 只把最终字符串与已钳制参数交给主进程，不传模板、不传密钥。
      await useAgentDefinitionStore.getState().ensureLoaded()
      // P1-5：跨会话记忆必须在渲染 systemPrompt 之前读到位，否则这一轮会漏掉用户维护的事实。
      await useAgentMemoryStore.getState().ensureLoaded()
      const active = getActiveAgent()
      // 选中目标的当前内容随本轮一起外发：模型无需先调 document.read 就能作答，
      // 也不会因为网关没回传 tool_calls 而卡在一句「我先读取…：」上。
      // 读文档走与 document.read 同源的 runtime 端口，失败静默降级为空串。
      const contentEnvelope = envelope
        ? await buildSelectionContentEnvelope({
          selection,
          readDocument: (docId) => runtime.read.readDocument(docId),
        })
        : ''
      const outboundText = [text, envelope, contentEnvelope, resourceEnvelope, USER_FACING_NAMING_RULE]
        .filter((part): part is string => Boolean(part))
        .join('\n\n')
      if (abortIfSwitched()) return
      // P2：tools 快照由当前 Agent 的 toolIds 固定，一轮会话内不再变化。
      // 附加引用是一次性意图，已经冻结进本轮信封与系统提示词装配，发完即清。
      useAiSelectionStore.getState().clearPinned()
      // 阶段 2B（唯一引擎 pi）：把本轮快照交给主进程 AgentSession，工具由
      // pi:tool:request 反向打回渲染层复用同一个 ToolRuntime；会话真源是 pi JSONL。
      const sessionId = boundSessionId
      if (!sessionId) {
        useAgentSessionStore.getState().fail('bad_response', '当前没有可用的会话，请新建会话后重试')
        appendUserTurn()
        return
      }
      const piToolIds = active?.toolIds ?? []
      const toolDefinitions = exportToolSchemas(piToolIds)
      setPiToolAllowlist(piToolIds)
      // 每轮只重置本 run 的委托预算；绝不取消其它后台会话名下的委托（多会话并行）。
      resetDelegationBudget(baseTaskId)
      runStarted = true
      useAgentSessionStore.getState().startAssistant(baseTaskId)
      // Phase 3：上下文装配器统一产出最终 systemPrompt 与本轮 ContextManifest。
      // 关闭各层开关时与旧链逐字节一致；manifest 只记来源 / token，不含正文（C10）。
      const deferHeavyTools = useAgentPreferencesStore.getState().deferHeavyTools
      // Phase 3 §5.6：每轮装配前现读上下文资产（工作区 / 用户级指令、受控技能索引、压缩摘要）；
      // 读取失败不阻断发问，三层在 manifest 里如实记 not_configured。
      const contextAssets: unknown = await getPiContextAssets(sessionId).catch(() => null)
      const assetFields = assembleAssetFields(contextAssets)
      const renderedPrompt = active
        ? renderPrompt(
            active.systemPrompt,
            buildPromptValues(active.toolIds, {
              selection,
              activeTabId: workspaceContext.activeTabId,
              roomPath: workspaceContext.roomPath,
            }),
            active.promptVars,
          ).prompt
        : 'You are TopoMind AI assistant.'
      const assembled = assembleContext({
        turnId: baseTaskId,
        agentPrompt: renderedPrompt,
        agentSource: active ? `agent:${active.id}` : 'agent:default',
        ...assetFields,
        ...(active
          ? {
              memory: {
                entries: useAgentMemoryStore.getState().entries,
                enabled: useAgentPreferencesStore.getState().memoryEnabled,
                source: 'memory:global',
              },
            }
          : {}),
        turnResources: {
          selectionEnvelope: envelope,
          selectionContent: contentEnvelope,
          ...(chatImages ? { attachments: chatImages } : {}),
          ...(inlineFileResources.length > 0
            ? {
                resources: inlineFileResources.map((item) => ({
                  kind: item.kind,
                  injection: item.injection,
                  label: item.label,
                  // 仅用于 token 估算；manifest 只记计数与 token，不保存正文（C10）。
                  text: item.text,
                })),
              }
            : {}),
          ...(pinnedResources.length > 0 ? { pinnedCount: pinnedResources.length } : {}),
        },
        toolSchemas: {
          definitions: toolDefinitions,
          deferred: DEFERRED_CAPABILITY_IDS,
          deferHeavyTools,
        },
        createdAt: Date.now(),
      })
      if (stillOnBoundSession()) useAgentSessionStore.getState().setContextManifest(assembled.manifest)
      const chatAgent: AiChatAgentPayload | undefined = active ? {
        agentId: active.id,
        // 模型 id 随本轮快照下发；主进程按 id 取服务地址与密钥，不含任何敏感信息。
        modelId: activeModel.id,
        systemPrompt: assembled.systemPrompt,
        model: active.model,
        reasoning: {
          mode: prefs.reasoningMode ?? active.model.reasoning.mode,
          protocol: prefs.reasoningProtocol ?? active.model.reasoning.protocol,
          effort: active.model.reasoning.effort,
        },
      } : undefined
      // Phase 1：把本轮工作区上下文快照随 run 下发，主进程工具运行时据此定位房间 / 选中对象；
      // toolRuntime 缺省 'main'（主进程执行），localStorage 可切回 'renderer' 走旧反向链路。
      const workspacePayload = {
        activeTabId: workspaceContext.activeTabId,
        roomPath: workspaceContext.roomPath,
        selectedNodeIds: workspaceContext.selectedNodeIds,
        activeDocumentId: workspaceContext.activeDocumentId,
        ...(workspaceContext.selection ? { selection: workspaceContext.selection } : {}),
        ...(workspaceContext.viewport ? { viewport: workspaceContext.viewport } : {}),
      }
      const result = await startPiRun({
        taskId: baseTaskId,
        sessionId,
        text,
        outboundText,
        agentSnapshot: chatAgent,
        modelId: activeModel.id,
        toolDefinitions,
        allowedToolIds: piToolIds,
        maxToolRounds: useAgentPreferencesStore.getState().maxToolRounds,
        // Phase 2：写入权限档位随本轮下发，主进程写闸门据此决定 deny / ask / auto。
        permissionMode: useAgentPreferencesStore.getState().permissionMode,
        // 自动压缩开关随本轮下发；主进程只把它透传给 pi 的 setAutoCompactionEnabled。
        autoCompact: useAgentPreferencesStore.getState().autoCompact,
        cacheWarming: useAgentPreferencesStore.getState().cacheWarming,
        deferHeavyTools: useAgentPreferencesStore.getState().deferHeavyTools,
        contextManifest: assembled.manifest,
        workspaceContext: workspacePayload,
        toolRuntime: readAgentToolRuntimeMode(),
        ...(chatImages ? { images: chatImages.map((item) => ({ dataUrl: item.dataUrl, mimeType: item.mimeType, name: item.name })) } : {}),
        // Phase 3：统一资源元数据（白名单投影，不含 dataUrl / text）；pinned 引用随本轮冻结。
        ...(inputResources.length > 0 || pinnedResources.length > 0
          ? { resources: toPiResources([...inputResources, ...pinnedResources]) }
          : {}),
      })
      if (!result.ok) {
        if (stillOnBoundSession()) useAgentSessionStore.getState().fail('bad_response', result.message ?? '无法启动 AI 引擎')
        appendUserTurn()
      }
    } catch {
      if (runStarted) abortDelegationsForRun(baseTaskId)
      if (stillOnBoundSession()) useAgentSessionStore.getState().fail('network', '无法连接 AI 引擎，请稍后重试')
      appendUserTurn()
    }
  }, [pendingPlan, runtime, setDraft])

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
   * 运行中插话：任务还在跑时，用户补一句纠偏（「别动那个文档」「先给大纲」）。
   *
   * 旧实现只能「停止 → 重来」，用户敲的字和模型的进度一起丢掉。现在走 pi 官方的
   * `AgentSession.steer()`：当前轮工具跑完、下一次 LLM 调用之前送达，不打断在途工具。
   * 待发队列由 pi 的 `queue_update` 事件实时回推，用户随时可以撤回。
   */
  const steerText = useCallback(async (raw: string, resources?: ResourceRef[]) => {
    const text = raw.trim()
    const inputResources = Array.isArray(resources) ? resources : []
    if (!text && inputResources.length === 0) return
    const store = useAgentSessionStore.getState()
    const taskId = store.taskId
    if (store.status !== 'streaming' || !taskId) {
      await sendText(text, inputResources.length > 0 ? inputResources : undefined)
      return
    }
    const imageResources = collectImageResources(inputResources)
    // 插话路径：纯文本文件内联进插话文本（压缩上限更低，主进程 steer 文本另有 8000 字符上限）；
    // 图片仍走 pi 官方 steer 的 images 参数。
    const inlineEnvelope = buildResourceEnvelope(inputResources, { maxInlineChars: MAX_STEER_INLINE_CHARS })
    const steerPayloadText = [text, inlineEnvelope].filter(Boolean).join('\n\n') || '（见附图）'
    store.addSteerMessage(
      text || '（见附图）',
      imageResources.length > 0
        ? imageResources.map((item) => ({ name: item.label, mimeType: item.mime ?? 'image/png', dataUrl: item.dataUrl }))
        : undefined,
    )
    useAgentComposerStore.getState().pushInput(text)
    try {
      const result = await steerPiRun({
        taskId,
        text: steerPayloadText,
        mode: 'steer',
        ...(imageResources.length > 0
          ? { images: imageResources.map((item) => ({ dataUrl: item.dataUrl, mimeType: item.mime ?? 'image/png', name: item.label })) }
          : {}),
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
  }, [setDraft])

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
    const toolDefinitions = exportToolSchemas(toolIds)
    // Phase 3 §5.6：检视与发问同源读取上下文资产（同一份指令 / 技能索引 / 压缩摘要口径）。
    const contextAssets: unknown = await getPiContextAssets(sessionId).catch(() => null)
    const assetFields = assembleAssetFields(contextAssets)
    // 与发问同源：systemPrompt 由上下文装配器按同一口径生成（关闭各层开关时与旧链逐字节一致）。
    const assembly = assembleContext({
      turnId: `inspect-${Date.now().toString(36)}`,
      agentPrompt: active
        ? renderPrompt(
            active.systemPrompt,
            buildPromptValues(toolIds, {
              selection: workspaceContext.selection ?? EMPTY_SELECTION_SNAPSHOT,
              activeTabId: workspaceContext.activeTabId,
              roomPath: workspaceContext.roomPath,
            }),
            active.promptVars,
          ).prompt
        : '',
      agentSource: active ? `agent:${active.id}` : 'agent:default',
      ...assetFields,
      ...(active
        ? {
            memory: {
              entries: useAgentMemoryStore.getState().entries,
              enabled: prefs.memoryEnabled,
              source: 'memory:global',
            },
          }
        : {}),
      toolSchemas: {
        definitions: toolDefinitions,
        deferred: DEFERRED_CAPABILITY_IDS,
        deferHeavyTools: prefs.deferHeavyTools,
      },
    })
    return {
      sessionId,
      modelId: activeModel.id,
      agentSnapshot: active ? {
        agentId: active.id,
        modelId: activeModel.id,
        systemPrompt: assembly.systemPrompt,
        model: active.model,
        reasoning: {
          mode: prefs.reasoningMode ?? active.model.reasoning.mode,
          protocol: prefs.reasoningProtocol ?? active.model.reasoning.protocol,
          effort: active.model.reasoning.effort,
        },
      } : undefined,
      toolDefinitions,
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
  }, [buildContextPayload, setDraft])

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
      const seq = ++contextUsageInspectSeq
      useAgentSessionStore.getState().setContextUsageLoading(true)
      try {
        const result = await inspectPiContext(payload)
        if (result.ok && result.usage) useAgentSessionStore.getState().setContextUsage(result.usage)
      } finally {
        if (contextUsageInspectSeq === seq) useAgentSessionStore.getState().setContextUsageLoading(false)
      }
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
  }, [buildContextPayload, setCompacting])

  const stop = useCallback(() => {
    const taskId = useAgentSessionStore.getState().taskId
    if (taskId) abortDelegationsForRun(taskId)
    if (taskId) {
      void cancelRun(taskId).then((result) => {
        // 中止时还没送达的插话原文必须还给用户，不能凭空消失。
        const restored = [...(result?.restored?.steering ?? []), ...(result?.restored?.followUp ?? [])].join('\n')
        if (restored) setDraft(restored)
      }).catch(() => { /* 已结束 */ })
    }
    if (taskId) useAgentSessionStore.getState().finish(taskId, true)
  }, [setDraft])

  /**
   * 渲染层兜底看门狗：主进程 90s 看门狗在 run 泄漏 / 事件通道断掉时不会触发，
   * 这里保证会话一定能收敛 —— 否则 status 永远停在 streaming，之后每次发送都被吞掉。
   */
  const handleActivityTimeout = useCallback((taskId: string) => {
    abortDelegationsForRun(taskId)
    void cancelRun(taskId)
    useAgentSessionStore.getState().fail(
      'timeout',
      '模型已 2 分钟没有任何响应，任务已自动中止。请检查服务地址、密钥与网络后重试。',
      taskId,
    )
  }, [])

  const applyPatch = useCallback(async () => {
    setApplying(true)
    try {
      const outcome = await applyPendingPatch(workspaceApi)
      // 主进程提交成功后，画布数据在 SQLite 里已变化，但渲染层房间还是旧内存态；
      // 原地刷新当前房间（不切房间、不跳相机），让节点 / 边 / 容器立即反映提交结果。
      if (outcome?.applied) {
        try {
          await graph?.refreshCurrentRoom()
        } catch {
          // 刷新失败不阻断审批结果展示，下一次回房间会重新读库。
        }
      }
    } finally {
      setApplying(false)
    }
  }, [graph, setApplying, workspaceApi])

  /**
   * Phase 2：策略判定为 auto 的变更建议自动提交。仍复用 applyPatch → commitAgentPatch
   * 唯一写点与房间刷新；按 requestId 幂等，避免 StrictMode 重放或引用变化重复提交。
   * 草稿闸门命中时 applyRuntimePendingPatch 会把 meta.auto 清掉并置 autoPaused，
   * 此时不再触发，改由 PatchPreview 等待人工确认。
   */
  const autoAppliedRequestRef = useRef<string | null>(null)
  const autoRequestId = pendingPatchMeta?.auto && !pendingPatchMeta.autoPaused ? pendingPatchMeta.requestId : ''
  useEffect(() => {
    if (!autoRequestId || autoAppliedRequestRef.current === autoRequestId) return
    autoAppliedRequestRef.current = autoRequestId
    void applyPatch()
  }, [autoRequestId, applyPatch])

  return {
    sendText,
    continueTruncated,
    steerText,
    syncContext,
    withdrawQueue,
    reaskFrom,
    remember,
    submitFeedback,
    refreshContextUsage,
    compactContext,
    stop,
    handleActivityTimeout,
    applyPatch,
  }
}
