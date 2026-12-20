/**
 * 对话框下方的上下文窗口用量条。
 *
 * 【为什么需要】只给一个「已用 38%」的数字，用户无法判断该怎么办 —— 是提示词
 * 太长、工具声明太多，还是工具结果把窗口塞爆了。这里按分类给占比，并直接给出
 * 两个动作：手动压缩、开关 pi 官方自动压缩。
 *
 * 【数据来源】主进程在任务收尾 / 手动检视 / 压缩后推来的占用快照，口径与 pi 的
 * `estimateTokens()`（字符数 / 4）一致，因此和 pi 自己的压缩阈值判断不会各说各话。
 *
 * 【压缩策略】完全走 pi 官方的 `AgentSession.compact()` 与 `setAutoCompactionEnabled()`：
 * 切点（findCutPoint）、保留最近 keepRecentTokens、摘要生成与 compaction entry 落盘
 * 都由 pi 负责，本项目不自造第二套策略。
 */
import { Minimize2, RefreshCw } from 'lucide-react'
import { TM_UI, tmUI } from '@/shared/ui/controlStyles'
import type { AiContextManifest, PiContextWindowSource } from '@/core/pi-backend'
import { useAgentPreferencesStore } from '../model/agentPreferencesStore'
import { contextLayerLabel } from '../model/contextAssembler'
import { useAgentSessionStore } from '../model/agentSessionStore'

/** 分类配色：全部取语义令牌，明暗主题自动跟随，不写死色值。 */
const CATEGORY_COLOR: Record<string, string> = {
  system: 'var(--color-primary)',
  tools: 'var(--color-accent)',
  messages: 'var(--color-success)',
  toolResults: 'var(--color-warning)',
  thinking: 'var(--color-edge-evolution)',
}

/**
 * 窗口来源说明。只显示数字不显示来源，用户无法判断该不该信：
 * 「来自网关」是模型自己报的，「估算默认值」只是兜底，两者不能同等对待。
 */
const SOURCE_LABEL: Record<PiContextWindowSource, string> = {
  configured: '手动配置',
  gateway: '来自网关',
  known: '来自内置表',
  fallback: '估算默认值',
}

const SOURCE_HINT: Record<PiContextWindowSource, string> = {
  configured: '上下文窗口取自你在 AI 设置里手填的值。',
  gateway: '上下文窗口由网关的 /models 接口自报（Ollama 走 /api/show）。',
  known: '网关未自报窗口，按模型名匹配内置已知模型表得出。',
  fallback: '网关未自报且内置表也查不到，这里显示的是保守估算值；可在 AI 设置里手填真实窗口。',
}

function formatTokens(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`
  return String(tokens)
}

function percent(ratio: number): string {
  return `${Math.max(0, Math.round(ratio * 100))}%`
}

/**
 * Phase 3：本轮注入清单（ContextManifest）—— 直接读装配器产出的每层来源 / token /
 * 是否注入，而不是只靠主进程事后的窗口估算。只展示 token 与来源标签，不含正文（C10）。
 */
function ManifestRow({ manifest }: { manifest: AiContextManifest }) {
  const included = manifest.layers.filter((layer) => layer.included)
  const dropped = manifest.layers.filter((layer) => !layer.included)
  const overBudget = dropped.filter((layer) => layer.droppedReason === 'over_budget')
  const droppedTitle = dropped.length > 0
    ? dropped.map((layer) => `${contextLayerLabel(layer.id)}未注入（${layer.droppedReason ?? 'unknown'}）`).join('；')
    : '全部已注入'
  return (
    <div
      className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[length:var(--font-size-xs)] text-[var(--color-text-muted)]"
      data-tm-ai-context-manifest=""
      data-tm-ai-context-manifest-total={manifest.totalTokens}
      data-tm-ai-context-manifest-budget={manifest.budget}
      data-tm-ai-context-manifest-turn={manifest.turnId}
      title={`本轮上下文装配清单（ContextManifest）：${droppedTitle}`}
    >
      <span>本轮注入 {formatTokens(manifest.totalTokens)} / {formatTokens(manifest.budget)}</span>
      {included.map((layer) => (
        <span
          key={layer.id}
          data-tm-ai-context-layer={layer.id}
          title={`${contextLayerLabel(layer.id)} · ${layer.source}：${formatTokens(layer.tokens)} tokens`}
        >
          {contextLayerLabel(layer.id)} {formatTokens(layer.tokens)}
        </span>
      ))}
      {overBudget.length > 0 ? (
        <span
          data-tm-ai-context-dropped={overBudget.length}
          title={overBudget.map((layer) => `${contextLayerLabel(layer.id)}：${formatTokens(layer.tokens)} tokens 超出预算`).join('；')}
        >
          超预算裁掉 {overBudget.length} 层
        </span>
      ) : null}
    </div>
  )
}

interface AgentContextMeterProps {
  /** 重新向主进程检视一次占用（会话切换 / 手动刷新）。 */
  onRefresh: () => void
  /** 手动触发 pi 官方压缩。 */
  onCompact: () => void
  /** 压缩进行中：按钮禁用并显示忙碌态。 */
  compacting: boolean
  /** 当前没有可用会话 / 尚未配置模型时禁用两个动作。 */
  disabled: boolean
}

export default function AgentContextMeter({
  onRefresh,
  onCompact,
  compacting,
  disabled,
}: AgentContextMeterProps) {
  const usage = useAgentSessionStore((state) => state.contextUsage)
  const manifest = useAgentSessionStore((state) => state.contextManifest)
  const autoCompact = useAgentPreferencesStore((state) => state.autoCompact)
  const setAutoCompact = useAgentPreferencesStore((state) => state.setAutoCompact)

  if (!usage) {
    if (!manifest) {
      return (
        <div
          className="flex shrink-0 items-center gap-2 border-t border-[var(--color-border-light)] px-3 py-1.5"
          data-tm-ai-context-meter="empty"
        >
          <span className="text-[length:var(--font-size-xs)] text-[var(--color-text-muted)]">
            上下文用量：发送一条消息后显示
          </span>
          <button
            type="button"
            onClick={onRefresh}
            disabled={disabled}
            title="重新检视上下文占用"
            aria-label="重新检视上下文占用"
            className={tmUI(TM_UI.iconButton, 'ml-auto')}
          >
            <RefreshCw className="h-3 w-3" />
          </button>
        </div>
      )
    }
    // 已发问、主进程尚未回推窗口估算：先展示本轮注入清单，不让用量条空等。
    return (
      <div
        className="shrink-0 border-t border-[var(--color-border-light)] px-3 py-1.5"
        data-tm-ai-context-meter="manifest"
      >
        <div className="flex items-center gap-2">
          <span className="text-[length:var(--font-size-xs)] text-[var(--color-text-muted)]">
            上下文用量：等待本轮收尾快照
          </span>
          <button
            type="button"
            onClick={onRefresh}
            disabled={disabled}
            title="重新检视上下文占用"
            aria-label="重新检视上下文占用"
            className={tmUI(TM_UI.iconButton, 'ml-auto')}
          >
            <RefreshCw className="h-3 w-3" />
          </button>
        </div>
        <ManifestRow manifest={manifest} />
      </div>
    )
  }

  const usedRatio = usage.contextWindow > 0 ? usage.used / usage.contextWindow : 0
  const freeRatio = usage.contextWindow > 0 ? usage.free / usage.contextWindow : 0
  // 缓存命中率 = 读缓存的输入 / 全部输入；没有输入样本时不显示，避免 0% 误导。
  const stats = usage.stats
  const cacheHitRatio = stats && stats.session.input > 0
    ? Math.min(1, stats.session.cacheRead / stats.session.input)
    : null
  // 已用超过窗口时条形会溢出，这里按 100% 封顶，数字仍如实显示。
  const barTotal = Math.min(1, usedRatio + freeRatio)

  return (
    <div
      className="shrink-0 border-t border-[var(--color-border-light)] px-3 py-1.5"
      data-tm-ai-context-meter=""
      data-tm-ai-context-used={Math.round(usedRatio * 100)}
    >
      <div className="flex items-center gap-2">
        <span className="text-[length:var(--font-size-xs)] text-[var(--color-text-secondary)]">
          上下文 {formatTokens(usage.used)} / {formatTokens(usage.contextWindow)}
        </span>
        <span className="text-[length:var(--font-size-xs)] tabular-nums text-[var(--color-text-muted)]">
          {percent(usedRatio)}
        </span>
        {usage.contextWindowSource ? (
          <span
            className="text-[length:var(--font-size-xs)] text-[var(--color-text-muted)]"
            title={SOURCE_HINT[usage.contextWindowSource]}
            data-tm-ai-context-window-source={usage.contextWindowSource}
          >
            · {SOURCE_LABEL[usage.contextWindowSource]}
          </span>
        ) : null}
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={onRefresh}
            disabled={disabled || compacting}
            title="重新检视上下文占用"
            aria-label="重新检视上下文占用"
            className={TM_UI.iconButton}
          >
            <RefreshCw className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={onCompact}
            disabled={disabled || compacting}
            title="用 pi 官方策略压缩历史上下文（保留最近若干轮，其余总结成摘要）"
            className={tmUI(
              TM_UI.button,
              'flex items-center gap-1 px-1.5 py-0.5 text-[length:var(--font-size-xs)]',
            )}
            data-tm-ai-context-compact=""
          >
            <Minimize2 className={tmUI('h-3 w-3', compacting && 'animate-pulse')} />
            {compacting ? '压缩中…' : '压缩上下文'}
          </button>
        </div>
      </div>

      {/* Phase 3：本轮注入清单（装配器产出；关闭开关时为旧行为 + 各层如实记账）。 */}
      {manifest ? <ManifestRow manifest={manifest} /> : null}

      {/* 堆叠比例条：每段的宽度就是它占上下文窗口的比例。 */}
      <div
        className="mt-1 flex h-1.5 w-full overflow-hidden rounded-full bg-[var(--color-bg-muted)]"
        role="img"
        aria-label={`上下文已用 ${percent(usedRatio)}，空闲 ${percent(freeRatio)}`}
      >
        {usage.categories.map((category) => {
          if (category.tokens <= 0) return null
          const width = barTotal > 0 ? (category.ratio / barTotal) * 100 : 0
          return (
            <div
              key={category.id}
              style={{ width: `${width}%`, backgroundColor: CATEGORY_COLOR[category.id] ?? 'var(--color-text-muted)' }}
              title={`${category.label}：${formatTokens(category.tokens)} tokens（${percent(category.ratio)}）`}
              data-tm-ai-context-segment={category.id}
            />
          )
        })}
      </div>

      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5">
        {usage.categories.map((category) => (
          <span
            key={category.id}
            className="flex items-center gap-1 text-[length:var(--font-size-xs)] text-[var(--color-text-muted)]"
            title={`${category.label}：${formatTokens(category.tokens)} tokens`}
          >
            <span
              className="inline-block h-2 w-2 rounded-full"
              style={{ backgroundColor: CATEGORY_COLOR[category.id] ?? 'var(--color-text-muted)' }}
            />
            {category.label} {percent(category.ratio)}
          </span>
        ))}
        <span className="flex items-center gap-1 text-[length:var(--font-size-xs)] text-[var(--color-text-muted)]">
          <span className="inline-block h-2 w-2 rounded-full bg-[var(--color-bg-muted)]" />
          空闲 {percent(freeRatio)}
        </span>
        <label className="ml-auto flex cursor-pointer items-center gap-1 text-[length:var(--font-size-xs)] text-[var(--color-text-secondary)]">
          <input
            type="checkbox"
            checked={autoCompact}
            onChange={(event) => setAutoCompact(event.target.checked)}
            data-tm-ai-context-auto=""
          />
          自动压缩
        </label>
      </div>

      {/* 用量与成本：pi 官方 getSessionStats()，覆盖整个会话（含已压缩掉的历史）。 */}
      {usage.stats ? (
        <div
          className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[length:var(--font-size-xs)] text-[var(--color-text-muted)]"
          data-tm-ai-usage-stats=""
        >
          {usage.stats.run ? (
            <span title="本轮输入 / 输出 token（pi 官方统计）">
              本轮 ↑{formatTokens(usage.stats.run.input)} ↓{formatTokens(usage.stats.run.output)}
            </span>
          ) : null}
          <span title="整个会话累计 token，含已被压缩掉的历史">
            累计 {formatTokens(usage.stats.session.total)}
          </span>
          {cacheHitRatio !== null ? (
            <span title="命中 prompt 缓存的输入占比；越高越省钱、越快">
              缓存命中 {percent(cacheHitRatio)}
            </span>
          ) : null}
          {usage.stats.session.cost > 0 ? (
            <span title="按模型目录价估算的累计费用">≈ ${usage.stats.session.cost.toFixed(4)}</span>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
