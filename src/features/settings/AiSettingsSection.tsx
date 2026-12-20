/**
 * 设置窗口「AI 助手」分区（P0；P5 升级为多模型）。
 *
 * 一个模型 = 显示名称 + 服务地址 + 模型名称 + 可选专属 API Key。列表支持
 * 新增 / 删除 / 编辑 / 设为全局默认；对话界面底部还能临时覆盖本次会话的模型。
 *
 * 兼容契约（GUI 冒烟按这些属性定位，勿动）：
 *  - 根 `data-tm-settings-ai`；输入 `#ai-base-url` / `#ai-model` / `#ai-api-key`；
 *  - 按钮文字「保存」「测试连接」「清除密钥」；保存必须把顶层 config.baseURL/model
 *    一并更新（主进程把默认模型镜像回顶层）；
 *  - 对话字号 / 工具轮次上限两块与文案「预览并确认后才会写入」。
 *
 * 明文 Key 只单向写入主进程，刷新拿到的永远只有每项的 hasKey 布尔值。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Plus, Sparkles, Trash2 } from 'lucide-react'
import { testAiConnection } from '@/core/ai-backend'
import {
  getPiContextAssets,
  listPiPolicyGrants,
  probePiContextWindow,
  revokePiPolicyGrant,
  setPiUserInstructions,
} from '@/core/pi-backend'
import type { PiPolicyGrant } from '@/core/pi-backend'
import type { AiModelProfile, AiModelProfileInput } from '@/core/ai-types'
import { TM_UI, tmUI } from '@/shared/ui/controlStyles'
import {
  AI_CHAT_FONT_SIZE_OPTIONS,
  DEFAULT_MAX_TOOL_ROUNDS,
  MAX_TOOL_ROUNDS_OPTIONS,
  PERMISSION_MODE_OPTIONS,
  CACHE_WARMING_OPTIONS,
  useAgentPreferencesStore,
} from '@/features/ai-agent/model/agentPreferencesStore'
import {
  newModelDraft,
  toModelInput,
  useAiModelStore,
} from '@/features/ai-agent/model/aiModelStore'
import { MAX_MEMORY_ENTRIES, MAX_MEMORY_TEXT } from '@/features/ai-agent/model/agentMemory'
import { useAgentMemoryStore } from '@/features/ai-agent/model/agentMemoryStore'
import { buildEvalCases, feedbackStats, MAX_FEEDBACK_RECORDS } from '@/features/ai-agent/model/agentFeedback'
import { useAgentFeedbackStore } from '@/features/ai-agent/model/agentFeedbackStore'

const SECTION = 'mt-4 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-5'
const ROW = 'flex flex-col gap-1 border-b border-[var(--color-border-light)] py-3 last:border-b-0'
const INPUT = 'w-full'

interface FormState {
  name: string
  baseURL: string
  model: string
  apiKey: string
  /** 用字符串存：留空 = 「自动」，由主进程按 网关 → 内置表 → 兜底 解析。 */
  contextWindow: string
  /** 用字符串存：单次回答的最大输出 token 数（max_tokens）。 */
  maxTokens: string
}

const EMPTY_FORM: FormState = { name: '', baseURL: '', model: '', apiKey: '', contextWindow: '', maxTokens: '' }

function formFromProfile(profile: AiModelProfile): FormState {
  return {
    name: profile.name,
    baseURL: profile.baseURL,
    model: profile.model,
    apiKey: '',
    contextWindow: profile.contextWindow ? String(profile.contextWindow) : '',
    maxTokens: String(profile.maxTokens),
  }
}

/** 手填窗口：留空 / 非数字 / 非正数一律回落到 null（自动），绝不写 0 进配置。 */
function parseContextWindow(raw: string): number | null {
  const text = raw.trim()
  if (!text) return null
  const value = Number(text)
  if (!Number.isFinite(value) || value <= 0) return null
  return Math.round(value)
}

/**
 * 最大输出（max_tokens）：夹到主进程 normalizeConnection 的同口径区间 [1, 32768]。
 * 非数字 / 留空时**沿用原值**而不是写默认值 —— 否则用户清空输入框点保存，
 * 会悄悄把他配好的预算改掉。
 */
function parseMaxTokens(raw: string, fallback: number): number {
  const text = raw.trim()
  if (!text) return fallback
  const value = Number(text)
  if (!Number.isFinite(value) || value <= 0) return fallback
  return Math.round(Math.min(32768, Math.max(1, value)))
}

export default function AiSettingsSection() {
  const profiles = useAiModelStore((state) => state.profiles)
  const defaultModelId = useAiModelStore((state) => state.defaultModelId)
  const loaded = useAiModelStore((state) => state.loaded)
  const ensureLoaded = useAiModelStore((state) => state.ensureLoaded)
  const saveModels = useAiModelStore((state) => state.saveModels)
  const [selectedId, setSelectedId] = useState('')
  /** 只存用户改过的字段；当前模型的基准值一律从 store 派生，不需要 effect 同步 setState。 */
  const [formOverride, setFormOverride] = useState<Partial<FormState> | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [isError, setIsError] = useState(false)
  const fontSize = useAgentPreferencesStore((state) => state.fontSize)
  const setFontSize = useAgentPreferencesStore((state) => state.setFontSize)
  const maxToolRounds = useAgentPreferencesStore((state) => state.maxToolRounds)
  const setMaxToolRounds = useAgentPreferencesStore((state) => state.setMaxToolRounds)
  const permissionMode = useAgentPreferencesStore((state) => state.permissionMode)
  const setPermissionMode = useAgentPreferencesStore((state) => state.setPermissionMode)
  /** 完全自动默认不可用：必须二次确认后才真正写入档位。 */
  const [confirmFullAuto, setConfirmFullAuto] = useState(false)
  const cacheWarming = useAgentPreferencesStore((state) => state.cacheWarming)
  const setCacheWarming = useAgentPreferencesStore((state) => state.setCacheWarming)
  const deferHeavyTools = useAgentPreferencesStore((state) => state.deferHeavyTools)
  const setDeferHeavyTools = useAgentPreferencesStore((state) => state.setDeferHeavyTools)
  const delegateModelId = useAgentPreferencesStore((state) => state.delegateModelId)
  const setDelegateModelId = useAgentPreferencesStore((state) => state.setDelegateModelId)
  const memoryEnabled = useAgentPreferencesStore((state) => state.memoryEnabled)
  const setMemoryEnabled = useAgentPreferencesStore((state) => state.setMemoryEnabled)
  const memoryEntries = useAgentMemoryStore((state) => state.entries)
  const memoryLoaded = useAgentMemoryStore((state) => state.loaded)
  const ensureMemoryLoaded = useAgentMemoryStore((state) => state.ensureLoaded)
  const addMemory = useAgentMemoryStore((state) => state.addEntry)
  const removeMemory = useAgentMemoryStore((state) => state.removeEntry)
  const clearMemory = useAgentMemoryStore((state) => state.clearEntries)
  const [memoryDraft, setMemoryDraft] = useState('')
  const feedbackRecords = useAgentFeedbackStore((state) => state.records)
  const feedbackLoaded = useAgentFeedbackStore((state) => state.loaded)
  const ensureFeedbackLoaded = useAgentFeedbackStore((state) => state.ensureLoaded)
  const clearFeedback = useAgentFeedbackStore((state) => state.clear)
  const feedbackSummary = useMemo(() => feedbackStats(feedbackRecords), [feedbackRecords])
  /** §5.6：用户级全局指令（<agentDir>/AGENTS.md），空草稿 null 表示未改动。 */
  const [userInstructions, setUserInstructions] = useState('')
  const [userInstructionsDraft, setUserInstructionsDraft] = useState<string | null>(null)
  const [savingInstructions, setSavingInstructions] = useState(false)
  const refreshUserInstructions = useCallback(async () => {
    try {
      const result = await getPiContextAssets()
      if (result?.ok && result.instructions) {
        setUserInstructions(result.instructions.userText)
        setUserInstructionsDraft(null)
      }
    } catch {
      // 引擎未就绪时保持空态，保存按钮仍可写入。
    }
  }, [])
  const saveUserInstructions = async () => {
    if (userInstructionsDraft === null || savingInstructions) return
    setSavingInstructions(true)
    try {
      const result = await setPiUserInstructions(userInstructionsDraft)
      if (result?.ok) {
        const next = result.instructions?.userText ?? userInstructionsDraft
        setUserInstructions(next)
        setUserInstructionsDraft(null)
        report(result.truncated ? `已保存（超过 8000 字已截断，当前 ${next.length} 字）` : `已保存用户级全局指令（${next.length} 字）`)
      } else {
        report(result?.message ?? '保存用户级全局指令失败', true)
      }
    } catch (error) {
      report(error instanceof Error ? error.message : '保存用户级全局指令失败', true)
    } finally {
      setSavingInstructions(false)
    }
  }
  /** Phase 2：SQLite 审批记忆里已记住的工具授权（可撤销）。 */
  const [policyGrants, setPolicyGrants] = useState<PiPolicyGrant[]>([])
  const refreshPolicyGrants = useCallback(async () => {
    try {
      const result = await listPiPolicyGrants()
      setPolicyGrants(Array.isArray(result?.grants) ? result.grants : [])
    } catch {
      setPolicyGrants([])
    }
  }, [])

  // 工作区切换会 resetForWorkspace()，loaded 变 false 时自动重拉新目录的配置。
  useEffect(() => { if (!loaded) void ensureLoaded() }, [loaded, ensureLoaded])
  // 跨会话记忆按工作区隔离，换工作区后同样要重读。
  useEffect(() => { if (!memoryLoaded) void ensureMemoryLoaded() }, [memoryLoaded, ensureMemoryLoaded])
  useEffect(() => { if (!feedbackLoaded) void ensureFeedbackLoaded() }, [feedbackLoaded, ensureFeedbackLoaded])
  // Phase 2：已记住的工具授权存在当前工作区 SQLite，打开设置页即刷新一次。
  // 走微任务异步触发，避免 effect 体内同步进入 setState 链路（react-hooks/set-state-in-effect）。
  useEffect(() => { void Promise.resolve().then(refreshPolicyGrants) }, [refreshPolicyGrants])
  // §5.6：打开设置页刷新一次用户级全局指令（同样走微任务，避免同步 setState 链路）。
  useEffect(() => { void Promise.resolve().then(refreshUserInstructions) }, [refreshUserInstructions])

  const report = (text: string, error = false) => {
    setMessage(text)
    setIsError(error)
  }

  /** Phase 2：撤销一条已记住的工具授权（列表以主进程返回的最新值为准）。 */
  const revokeGrant = async (key: string) => {
    try {
      const result = await revokePiPolicyGrant({ key })
      setPolicyGrants(Array.isArray(result?.grants) ? result.grants : [])
      report(result?.removed ? `已撤销授权：${key}` : '该授权已不存在', !result?.removed)
    } catch (error) {
      report(error instanceof Error ? error.message : '撤销授权失败', true)
    }
  }

  /**
   * P2-1：把差评样本导出成 JSONL 评测集（一行一个用例），供外部批量回放。
   * 只导出问题 / 评分 / 工具轨迹 / 备注，**不含回答正文**。
   */
  const exportEvalCases = () => {
    const jsonl = buildEvalCases(feedbackRecords)
    if (!jsonl) {
      report('还没有「需要改进」的评价可导出', true)
      return
    }
    try {
      const url = URL.createObjectURL(new Blob([jsonl], { type: 'application/x-ndjson' }))
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = 'topomind-ai-eval.jsonl'
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      URL.revokeObjectURL(url)
      report(`已导出 ${jsonl.split('\n').length} 条评测用例`)
    } catch {
      report('导出失败：当前环境不支持文件下载', true)
    }
  }

  const inputs: AiModelProfileInput[] = profiles.map(toModelInput)
  const selected = profiles.find((item) => item.id === selectedId) ?? null
  // selectedId 失效（首次载入 / 模型被删 / 换工作区）时自然回落到全局默认，
  // 不做任何 effect 里同步 setState，避免 React 19 级联渲染。
  const current = selected ?? profiles.find((item) => item.id === defaultModelId) ?? profiles[0] ?? null
  const defaultProfile = profiles.find((item) => item.id === defaultModelId) ?? profiles[0] ?? null
  // 存档里的子委托模型可能已被删除 / 换了工作区：下拉必须回落到「跟随绑定」，
  // 否则会显示成一个不存在的空白选项（真正的兜底在 agentDelegation.resolveDelegateModelId）。
  const delegateValue = delegateModelId && profiles.some((item) => item.id === delegateModelId)
    ? delegateModelId
    : ''
  const form: FormState = {
    ...(current ? formFromProfile(current) : EMPTY_FORM),
    ...(formOverride ?? {}),
  }
  // 首次挂载 / IPC 还没回来时也能保存：至少有一条可提交的默认模型。
  const resolvedDefaultId = defaultModelId || inputs[0]?.id || 'model.default'
  const targetId = selected ? selected.id : resolvedDefaultId
  const baseList = inputs.length > 0 ? inputs : [{ ...newModelDraft(null), id: resolvedDefaultId }]

  /** 把当前表单合并进待提交列表；模型名不能为空（主进程会回退成旧值，界面会骗人）。 */
  const merged = (): AiModelProfileInput[] | null => {
    if (!form.model.trim()) {
      report('模型名称不能为空', true)
      return null
    }
    return baseList.map((item) => (item.id === targetId
      ? {
        ...item,
        name: form.name.trim() || form.model.trim(),
        baseURL: form.baseURL.trim(),
        model: form.model.trim(),
        contextWindow: parseContextWindow(form.contextWindow),
        maxTokens: parseMaxTokens(form.maxTokens, item.maxTokens),
      }
      : item))
  }

  const save = async (): Promise<boolean> => {
    const models = merged()
    if (!models) return false
    setBusy(true)
    const key = form.apiKey.trim()
    const saved = await saveModels(models, resolvedDefaultId, key
      ? (targetId === resolvedDefaultId ? { apiKey: key } : { modelKeys: { [targetId]: key } })
      : {})
    setBusy(false)
    if (!saved) {
      report(useAiModelStore.getState().error ?? '保存配置失败', true)
      return false
    }
    // 表单基准值来自 store，保存成功后清掉覆盖项即为「已保存的最新值」，Key 也一并清空。
    setFormOverride(null)
    report('配置已保存')
    return true
  }

  const test = async () => {
    setBusy(true)
    try {
      const saved = await save()
      if (!saved) return
      const result = await testAiConnection(selectedId)
      report(result.ok ? `连接成功 · ${result.model ?? ''}` : (result.message ?? '连接失败'), !result.ok)
    } catch {
      report('连接测试失败', true)
    } finally {
      setBusy(false)
    }
  }

  /**
   * 自动探测上下文窗口：先保存（探测读的是已落盘的服务地址 / 模型名），
   * 再向网关要窗口；探到就写回该模型配置，探不到则保持「自动」并说明原因。
   * 探测本身只读，不写任何配置 —— 写入发生在用户点了这个按钮之后。
   */
  const probeWindow = async () => {
    setBusy(true)
    try {
      const saved = await save()
      if (!saved) return
      const result = await probePiContextWindow(targetId)
      if (!result.ok) {
        report(result.message ?? '探测失败', true)
        return
      }
      const probed = result.probed
      if (!probed) {
        report(`${result.message ?? '网关未返回上下文窗口'}（已尝试：${(result.tried ?? []).join('、')}）`, true)
        return
      }
      const next = (merged() ?? baseList).map((item) => (
        item.id === targetId ? { ...item, contextWindow: probed } : item
      ))
      const ok = await saveModels(next, resolvedDefaultId)
      setFormOverride(null)
      report(ok ? `已探测并保存上下文窗口：${probed} tokens` : '探测成功，但保存失败', !ok)
    } catch {
      report('探测上下文窗口失败', true)
    } finally {
      setBusy(false)
    }
  }

  const clearKey = async () => {
    if (!current) return
    setBusy(true)
    const saved = await saveModels(baseList, resolvedDefaultId, {
      clearModelKeys: [current.id],
      // 默认模型用共享 Key；清掉它才真正让「未配置」状态生效，其它模型的专属 Key 保留。
      ...(current.id === resolvedDefaultId ? { clearKey: true } : {}),
    })
    setBusy(false)
    setFormOverride(null)
    report(saved ? '已清除该模型的 API Key' : '清除密钥失败', !saved)
  }

  const addModel = async () => {
    const draft = newModelDraft(defaultProfile)
    const saved = await saveModels([...baseList, draft], resolvedDefaultId)
    if (!saved) {
      report('新增模型失败', true)
      return
    }
    // 先落盘再选中：否则 store 尚未包含新 id，选中态会被上面的自动选择 effect 拉回默认。
    setSelectedId(draft.id)
    setFormOverride(null)
    report('已新增模型，可修改名称 / 服务地址 / 模型名称后点「保存」')
  }

  const removeModel = async (id: string) => {
    if (profiles.length <= 1) {
      report('至少保留一个模型', true)
      return
    }
    const next = baseList.filter((item) => item.id !== id)
    const nextDefault = id === resolvedDefaultId ? (next[0]?.id ?? '') : resolvedDefaultId
    const saved = await saveModels(next, nextDefault, { clearModelKeys: [id] })
    if (saved) setFormOverride(null)
    report(saved ? '已删除模型' : '删除模型失败', !saved)
  }

  const setDefault = async (id: string) => {
    const models = id === selectedId ? (merged() ?? baseList) : baseList
    const saved = await saveModels(models, id)
    if (saved) setFormOverride(null)
    report(saved ? '已设为全局默认模型' : '设置默认模型失败', !saved)
  }

  const selectModel = (profile: AiModelProfile) => {
    setSelectedId(profile.id)
    setFormOverride(null)
  }

  return (
    <div className={SECTION} data-tm-settings-ai="">
      <h2 className="mb-1 flex items-center gap-2 font-medium text-[var(--color-text-primary)]">
        <Sparkles className="h-4 w-4 text-[var(--color-accent)]" />AI 助手
      </h2>
      <p className="tm-hint mb-4 leading-relaxed">
        使用你自己的模型服务与 API Key。密钥经系统安全存储加密后保存在本地工作目录，不会出现在日志中。
        AI 可调用只读工具检索工作区；默认「询问」档位下写操作只生成变更建议，需你在对话面板预览并确认后才会写入。
        可在下方「写入权限」切换低风险自动 / 完全自动（破坏性操作永远拒绝，文档有未保存草稿时自动应用会暂停）。
      </p>

      <div className={ROW} data-tm-ai-model-list-host="">
        <div className="flex items-center justify-between gap-2">
          <span className="tm-label">大模型列表 · {profiles.length}</span>
          <button
            type="button"
            disabled={busy}
            onClick={() => void addModel()}
            className={tmUI(TM_UI.button, 'shrink-0 disabled:opacity-50')}
            data-tm-ai-model-add=""
          >
            <Plus className="mr-1 inline h-3.5 w-3.5" />新增模型
          </button>
        </div>
        <div className="flex flex-col gap-1" data-tm-ai-model-list="">
          {profiles.map((profile) => (
            <div
              key={profile.id}
              data-tm-ai-model-row={profile.id}
              className="flex min-w-0 items-center gap-2 rounded border border-[var(--color-border-light)] p-1.5"
            >
              <button
                type="button"
                title={`编辑模型：${profile.name}`}
                onClick={() => selectModel(profile)}
                className={tmUI(
                  profile.id === selectedId ? TM_UI.buttonActive : TM_UI.button,
                  'min-w-0 flex-1 text-left',
                )}
                data-tm-ai-model-select={profile.id}
              >
                <span className="block truncate">{profile.name}</span>
                <span className="tm-hint block truncate">{profile.model} · {profile.baseURL}</span>
              </button>
              {profile.id === resolvedDefaultId ? (
                <span className={tmUI(TM_UI.badgeAccent, 'shrink-0')}>全局默认</span>
              ) : (
                <button
                  type="button"
                  title={`把「${profile.name}」设为全局默认`}
                  disabled={busy}
                  onClick={() => void setDefault(profile.id)}
                  className={tmUI(TM_UI.button, 'shrink-0 disabled:opacity-50')}
                  data-tm-ai-model-default={profile.id}
                >
                  设为默认
                </button>
              )}
              <button
                type="button"
                title={`删除模型：${profile.name}`}
                aria-label={`删除模型：${profile.name}`}
                disabled={busy || profiles.length <= 1}
                onClick={() => void removeModel(profile.id)}
                className={tmUI(TM_UI.iconButton, 'shrink-0 disabled:opacity-50')}
                data-tm-ai-model-delete={profile.id}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
        <span className="tm-hint">
          全局默认：{defaultProfile?.name ?? '—'} · 对话界面底部可临时切换模型，Agent 也可单独绑定模型。
        </span>
      </div>

      <div className={ROW} data-tm-ai-model-form="">
        <span className="tm-label">编辑模型 · {current?.name ?? '未选择'}</span>
        <label className="tm-hint flex flex-col gap-1">
          显示名称
          <input
            id="ai-model-name"
            type="text"
            spellCheck={false}
            value={form.name}
            onChange={(event) => setFormOverride((prev) => ({ ...(prev ?? {}), name: event.target.value }))}
            placeholder="例如：DeepSeek V3"
            className={tmUI(TM_UI.input, INPUT)}
            data-tm-ai-model-name=""
          />
        </label>
        <label className="tm-label" htmlFor="ai-base-url">服务地址（OpenAI 兼容 /v1）</label>
        <input
          id="ai-base-url"
          type="text"
          spellCheck={false}
          value={form.baseURL}
          onChange={(event) => setFormOverride((prev) => ({ ...(prev ?? {}), baseURL: event.target.value }))}
          placeholder="https://api.openai.com/v1"
          className={tmUI(TM_UI.input, INPUT)}
        />
        <label className="tm-label" htmlFor="ai-model">模型名称</label>
        <input
          id="ai-model"
          type="text"
          spellCheck={false}
          value={form.model}
          onChange={(event) => setFormOverride((prev) => ({ ...(prev ?? {}), model: event.target.value }))}
          placeholder="gpt-4o-mini"
          className={tmUI(TM_UI.input, INPUT)}
        />
        <label className="tm-label" htmlFor="ai-api-key">API Key</label>
        <input
          id="ai-api-key"
          type="password"
          autoComplete="off"
          value={form.apiKey}
          onChange={(event) => setFormOverride((prev) => ({ ...(prev ?? {}), apiKey: event.target.value }))}
          placeholder={current?.hasKey ? '已配置 · 留空表示保持不变' : '输入 API Key'}
          className={tmUI(TM_UI.input, INPUT)}
        />
        <span className="tm-hint">
          当前状态：{current?.hasKey ? '已配置' : '未配置'}
          {targetId === resolvedDefaultId ? ' · 默认模型使用共享 API Key' : ' · 留空则共用共享 API Key，也可填专属 Key'}
        </span>
        <label className="tm-label" htmlFor="ai-context-window">上下文窗口（tokens）</label>
        <div className="flex items-center gap-2">
          <input
            id="ai-context-window"
            type="text"
            inputMode="numeric"
            spellCheck={false}
            value={form.contextWindow}
            onChange={(event) => setFormOverride((prev) => ({ ...(prev ?? {}), contextWindow: event.target.value }))}
            placeholder="留空 = 自动（网关自报 → 内置表 → 默认值）"
            className={tmUI(TM_UI.input, INPUT)}
            data-tm-ai-context-window=""
          />
          <button
            type="button"
            disabled={busy}
            onClick={() => void probeWindow()}
            className={tmUI(TM_UI.button, 'shrink-0 disabled:opacity-50')}
            data-tm-ai-context-window-probe=""
          >
            自动探测
          </button>
        </div>
        <span className="tm-hint">
          模型的真实上下文窗口，决定对话面板里「上下文用量」的百分比，也决定 pi 何时自动压缩。
          留空时按「网关 /models 自报 → 内置已知模型表 → 保守默认值」解析，用量条会标出窗口来源。
          网关不返回窗口时，点「自动探测」会告诉你试过哪些接口。
        </span>
        <label className="tm-label" htmlFor="ai-max-tokens">最大输出（max_tokens）</label>
        <input
          id="ai-max-tokens"
          type="text"
          inputMode="numeric"
          spellCheck={false}
          value={form.maxTokens}
          onChange={(event) => setFormOverride((prev) => ({ ...(prev ?? {}), maxTokens: event.target.value }))}
          placeholder="2048"
          className={tmUI(TM_UI.input, INPUT)}
          data-tm-ai-max-tokens=""
        />
        <span className="tm-hint">
          单次回答允许模型输出的最大 token 数（1 – 32768）。这与上下文窗口无关：回答在「明明窗口还很空」时突然中断，
          多数是它被用完了 —— 开着深度思考时思考过程与正文共用这份预算，本项目会自动把预算翻倍。
          回答被截断时对话面板会明确提示，并提供「继续生成」。
        </span>
      </div>

      <div className={ROW}>
        <span className="tm-label">对话字号</span>
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="对话字号">
          {AI_CHAT_FONT_SIZE_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              aria-pressed={fontSize === option.value}
              title={option.hint}
              onClick={() => setFontSize(option.value)}
              className={fontSize === option.value ? TM_UI.buttonActive : TM_UI.button}
            >
              {option.label}
            </button>
          ))}
          <span className="tm-hint">立即生效 · 作用于 AI 回答与输入框</span>
        </div>
      </div>

      <div className={ROW}>
        <span className="tm-label">工具调用轮次上限</span>
        <div
          className="flex flex-wrap items-center gap-2"
          role="group"
          aria-label="工具调用轮次上限"
          data-tm-ai-max-tool-rounds-group=""
        >
          {MAX_TOOL_ROUNDS_OPTIONS.map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={maxToolRounds === value}
              title={`一次提问最多连续调用 ${value} 轮工具`}
              onClick={() => setMaxToolRounds(value)}
              data-tm-ai-max-tool-rounds={value}
              className={maxToolRounds === value ? TM_UI.buttonActive : TM_UI.button}
            >
              {value} 轮
            </button>
          ))}
          <span className="tm-hint">默认 {DEFAULT_MAX_TOOL_ROUNDS} 轮 · 立即生效</span>
        </div>
        <span className="tm-hint">
          一次提问允许模型连续调用只读工具的轮数。达到上限后不再硬截断：AI 会基于已取得的结果继续作答；
          需要更长链路可调高，50 轮为防无限循环的安全阀。默认档位下写工具一旦出现会停下来等你预览确认，自动档位由上方「写入权限」决定。
        </span>
      </div>

      <div className={ROW}>
        <span className="tm-label">写入权限</span>
        <div
          className="flex flex-wrap items-center gap-2"
          role="group"
          aria-label="写入权限"
          data-tm-ai-permission-mode-group=""
        >
          {PERMISSION_MODE_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              aria-pressed={permissionMode === option.value}
              title={option.hint}
              onClick={() => {
                if (option.value === 'full_auto' && permissionMode !== 'full_auto') {
                  setConfirmFullAuto(true)
                  return
                }
                setConfirmFullAuto(false)
                setPermissionMode(option.value)
              }}
              data-tm-ai-permission-mode={option.value}
              className={permissionMode === option.value ? TM_UI.buttonActive : TM_UI.button}
            >
              {option.label}
            </button>
          ))}
          <span className="tm-hint">默认询问 · 立即生效 · 下一次提问起按新档位执行</span>
        </div>
        {confirmFullAuto && permissionMode !== 'full_auto' && (
          <div className="flex flex-wrap items-center gap-2" data-tm-ai-permission-confirm-full-auto="">
            <span className="tm-hint">
              完全自动会跳过变更预览直接写入（文档草稿、节点 / 边、画板等），仅保留草稿闸门与破坏性能力拦截。
            </span>
            <button type="button" className={TM_UI.button} onClick={() => setConfirmFullAuto(false)}>取消</button>
            <button
              type="button"
              className={TM_UI.button}
              onClick={() => { setPermissionMode('full_auto'); setConfirmFullAuto(false) }}
              data-tm-ai-permission-confirm="full_auto"
            >
              确认开启完全自动
            </button>
          </div>
        )}
        <span className="tm-hint">
          计划：只读，写入建议只写在回答里；询问：每次写入先展示变更预览等你确认；
          低风险自动：只有文档草稿 / 润色 / 大纲这类低风险可逆写入自动应用，其余仍询问；
          完全自动：所有非破坏性写入自动应用，需在这里显式确认开启。破坏性能力永远拒绝；
          文档存在未保存草稿时自动应用会自动暂停，等你保存后再手动确认。
        </span>
      </div>

      <div className={ROW} data-tm-ai-policy-grants="">
        <span className="tm-label">已记住的工具授权 · {policyGrants.length}</span>
        {policyGrants.length > 0 ? (
          <ul className="flex flex-col gap-1" data-tm-ai-policy-grant-list="">
            {policyGrants.map((grant) => (
              <li
                key={grant.key}
                className="flex min-w-0 items-center gap-2 rounded border border-[var(--color-border-light)] p-1.5"
                data-tm-ai-policy-grant={grant.key}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm">{grant.capabilityId}</span>
                  <span className="tm-hint block truncate">{grant.key}</span>
                </span>
                <button
                  type="button"
                  title={`撤销授权：${grant.capabilityId}`}
                  aria-label={`撤销授权：${grant.capabilityId}`}
                  onClick={() => { void revokeGrant(grant.key) }}
                  className={TM_UI.button}
                  data-tm-ai-policy-grant-revoke={grant.key}
                >
                  撤销
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <span className="tm-hint" data-tm-ai-policy-grant-empty="">
            暂无已记住的工具授权。在变更预览中勾选「记住这些工具的授权」并在应用成功后生效。
          </span>
        )}
        <span className="tm-hint">
          审批记忆存在当前工作区 SQLite（ai_policy_grants）：命中已记住授权的工具，在「询问」档位下也会按已有审批放行。
          撤销后下一次提问恢复询问；破坏性能力永不开放，无法记住。
        </span>
      </div>

      <div className={ROW}>
        <span className="tm-label">Prompt 缓存预热</span>
        <div
          className="flex flex-wrap items-center gap-2"
          role="group"
          aria-label="Prompt 缓存预热"
          data-tm-ai-cache-warming-group=""
        >
          {CACHE_WARMING_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              aria-pressed={cacheWarming === option.value}
              title={option.hint}
              onClick={() => setCacheWarming(option.value)}
              data-tm-ai-cache-warming={option.value}
              className={cacheWarming === option.value ? TM_UI.buttonActive : TM_UI.button}
            >
              {option.label}
            </button>
          ))}
          <span className="tm-hint">立即生效 · 下一次提问起按新档位保活缓存</span>
        </div>
        <span className="tm-hint">
          系统提示词与工具声明每轮完全固定，命中 prompt 缓存能同时降低首字延迟与输入费用。
          是否真的发送预热请求由 pi 按「预热成本 / 未命中代价 / 继续追问概率」自行判断，这里只透传档位。
          「空闲时」会在你读完回答后继续保活缓存，适合边读边追问；长时间离开可切回「关」。
        </span>
      </div>

      <div className={ROW}>
        <span className="tm-label">按需加载重工具</span>
        <div className="flex flex-wrap items-center gap-2" data-tm-ai-tool-search-group="">
          <button
            type="button"
            aria-pressed={deferHeavyTools}
            onClick={() => setDeferHeavyTools(true)}
            className={deferHeavyTools ? TM_UI.buttonActive : TM_UI.button}
            data-tm-ai-tool-search="on"
          >
            开启
          </button>
          <button
            type="button"
            aria-pressed={!deferHeavyTools}
            onClick={() => setDeferHeavyTools(false)}
            className={deferHeavyTools ? TM_UI.button : TM_UI.buttonActive}
            data-tm-ai-tool-search="off"
          >
            关闭
          </button>
          <span className="tm-hint">立即生效 · 下一次提问起按新口径声明工具</span>
        </div>
        <span className="tm-hint">
          画板、HTML 卡片、知识卡片这三个生成工具的声明占了全部工具声明的近四成，但并不是每轮都要用。
          开启后它们不再随每次请求声明，模型需要时先用工具搜索（pi 官方 tool_search）按需加载，
          能明显降低每轮输入 token；代价是这类任务会多一次「先搜索再调用」的往返。
          关闭后恢复为全部工具直接声明。
        </span>
      </div>

      <div className={ROW}>
        <span className="tm-label">子委托模型</span>
        <div className="flex flex-wrap items-center gap-2" data-tm-ai-delegate-model-group="">
          <select
            className={TM_UI.select}
            aria-label="子委托模型"
            value={delegateValue}
            onChange={(event) => setDelegateModelId(event.target.value || null)}
            data-tm-ai-delegate-model=""
          >
            <option value="">跟随子智能体自己的绑定</option>
            {profiles.map((profile) => (
              <option key={profile.id} value={profile.id} disabled={!profile.hasKey}>
                {profile.name}（{profile.model}）{profile.hasKey ? '' : ' · 未配置密钥'}
              </option>
            ))}
          </select>
          <span className="tm-hint">立即生效 · 下一次委托起按新模型执行</span>
        </div>
        <span className="tm-hint">
          主 Agent 把检索、归纳这类子任务派给子智能体时，强制使用这里指定的模型。
          子任务通常不需要最强推理能力，换成更便宜更快的模型能明显降低整轮成本与等待时间，
          委托卡片上会显示实际使用的模型。未配置密钥的模型不可选；指定的模型被删除后自动回落到子智能体自己的绑定。
        </span>
      </div>

      <div className={ROW}>
        <span className="tm-label">跨会话记忆</span>
        <div className="flex flex-wrap items-center gap-2" data-tm-ai-memory-group="">
          <button
            type="button"
            aria-pressed={memoryEnabled}
            onClick={() => setMemoryEnabled(true)}
            className={memoryEnabled ? TM_UI.buttonActive : TM_UI.button}
            data-tm-ai-memory-toggle="on"
          >
            开启
          </button>
          <button
            type="button"
            aria-pressed={!memoryEnabled}
            onClick={() => setMemoryEnabled(false)}
            className={memoryEnabled ? TM_UI.button : TM_UI.buttonActive}
            data-tm-ai-memory-toggle="off"
          >
            关闭
          </button>
          <span className="tm-hint">
            {memoryEntries.length} / {MAX_MEMORY_ENTRIES} 条 · 立即生效
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input
            className={tmUI(TM_UI.input, 'min-w-0 flex-1')}
            value={memoryDraft}
            maxLength={MAX_MEMORY_TEXT}
            placeholder="记一条长期事实，例如：本项目里的 TM 一律指 TopoMind"
            onChange={(event) => setMemoryDraft(event.target.value)}
            data-tm-ai-memory-input=""
          />
          <button
            type="button"
            className={TM_UI.button}
            onClick={() => {
              void (async () => {
                const added = await addMemory(memoryDraft)
                if (added) setMemoryDraft('')
                else report('记忆内容为空、已存在，或已达条数上限', true)
              })()
            }}
            data-tm-ai-memory-add=""
          >
            添加
          </button>
          <button
            type="button"
            disabled={memoryEntries.length === 0}
            className={tmUI(TM_UI.button, 'disabled:opacity-50')}
            onClick={() => { void clearMemory() }}
            data-tm-ai-memory-clear=""
          >
            清空
          </button>
        </div>
        {memoryEntries.length > 0 ? (
          <ul className="mt-1 flex flex-col gap-1" data-tm-ai-memory-list="">
            {memoryEntries.map((entry) => (
              <li
                key={entry.id}
                className="flex items-start gap-2"
                data-tm-ai-memory-item={entry.id}
              >
                <span className="tm-hint min-w-0 flex-1 break-words">{entry.text}</span>
                <button
                  type="button"
                  title="删除这条记忆"
                  aria-label="删除这条记忆"
                  className={TM_UI.iconButton}
                  onClick={() => { void removeMemory(entry.id) }}
                  data-tm-ai-memory-remove={entry.id}
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <span className="tm-hint">
          这里的每一条都会随每次提问一起发给模型，跨会话有效（存在当前工作区的 .topomind/ai/memory.json 里）。
          记忆只由你手动添加 —— AI 不会自动往里写，避免错误结论长期污染回答；
          在回答气泡上点书签图标也能把那条回答记进来。关闭后提示词恢复为不带记忆的旧行为。
        </span>
      </div>

      <div className={ROW}>
        <span className="tm-label">回答反馈与评测集</span>
        <div className="flex flex-wrap items-center gap-2" data-tm-ai-feedback-group="">
          <span className="tm-hint" data-tm-ai-feedback-stats="">
            共 {feedbackSummary.total} / {MAX_FEEDBACK_RECORDS} 条 · 有用 {feedbackSummary.up} · 待改进 {feedbackSummary.down}
            {feedbackSummary.total > 0 ? ` · 好评率 ${Math.round(feedbackSummary.ratio * 100)}%` : ''}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className={TM_UI.button}
            onClick={exportEvalCases}
            data-tm-ai-feedback-export=""
          >
            导出评测集
          </button>
          <button
            type="button"
            disabled={feedbackRecords.length === 0}
            className={tmUI(TM_UI.button, 'disabled:opacity-50')}
            onClick={() => { void clearFeedback() }}
            data-tm-ai-feedback-clear=""
          >
            清空反馈
          </button>
        </div>
        {Object.keys(feedbackSummary.byModel).length > 0 ? (
          <ul className="mt-1 flex flex-col gap-1" data-tm-ai-feedback-by-model="">
            {Object.entries(feedbackSummary.byModel).map(([modelId, bucket]) => (
              <li key={modelId} className="tm-hint">
                {modelId}：{bucket.total} 条 · 好评率 {bucket.total > 0 ? Math.round((bucket.up / bucket.total) * 100) : 0}%
              </li>
            ))}
          </ul>
        ) : null}
        <span className="tm-hint">
          在回答气泡上点 👍 / 👎 即可打分。只记录「当时的问题、评分、调用过的工具和你补充的备注」，
          不保存回答正文；数据存在当前工作区的 .topomind/ai/feedback.json 里。
          「导出评测集」会把所有「需要改进」的样本导出成 JSONL（一行一个用例），方便你批量回放、对比改动前后的效果。
        </span>
      </div>

      <div className={ROW} data-tm-ai-user-instructions="">
        <span className="tm-label">用户级全局指令（AGENTS.md）</span>
        <textarea
          className={tmUI(TM_UI.input, 'min-h-[96px] w-full resize-y')}
          value={userInstructionsDraft ?? userInstructions}
          maxLength={8000}
          rows={4}
          placeholder="例如：回答一律使用简体中文；引用代码时给出文件路径。"
          onChange={(event) => setUserInstructionsDraft(event.target.value)}
          data-tm-ai-user-instructions-input=""
        />
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={savingInstructions || userInstructionsDraft === null || userInstructionsDraft === userInstructions}
            className={tmUI(TM_UI.buttonPrimary, 'disabled:opacity-50')}
            onClick={() => { void saveUserInstructions() }}
            data-tm-ai-user-instructions-save=""
          >
            写入用户级指令
          </button>
          <button
            type="button"
            disabled={savingInstructions || userInstructionsDraft === null}
            className={tmUI(TM_UI.button, 'disabled:opacity-50')}
            onClick={() => setUserInstructionsDraft(null)}
            data-tm-ai-user-instructions-reset=""
          >
            还原
          </button>
          <span className="tm-hint" data-tm-ai-user-instructions-count="">
            {(userInstructionsDraft ?? userInstructions).length} / 8000 字
          </span>
        </div>
        <span className="tm-hint">
          存在用户目录的 AGENTS.md，对所有工作区生效；工作区自己的 AGENTS.md
          优先级更高。指令只作为提示词的一部分发给模型，不会授予任何权限；对话开始时自动装配。
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-3">
        <button type="button" disabled={busy} onClick={() => void save()} className={tmUI(TM_UI.buttonPrimary, 'disabled:opacity-50')} data-tm-ai-model-save="">保存</button>
        <button type="button" disabled={busy} onClick={() => void test()} className={tmUI(TM_UI.button, 'disabled:opacity-50')}>测试连接</button>
        <button type="button" disabled={busy || !current?.hasKey} onClick={() => void clearKey()} className={tmUI(TM_UI.button, 'disabled:opacity-50')}>清除密钥</button>
        {message && <span className={isError ? TM_UI.badgeDanger : TM_UI.badgeAccent}>{message}</span>}
      </div>

      <p className="tm-hint mt-3 leading-relaxed">
        隐私提示：提问时，当前会话中的对话内容会发送给你所配置的模型服务。后续版本会提供更精细的范围控制。
      </p>
    </div>
  )
}
