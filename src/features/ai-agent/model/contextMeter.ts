/**
 * 上下文用量环形指示器的纯函数视图模型（无 React / 无 DOM，门禁可在 Node 里直接跑）。
 *
 * 口径与主进程 `electron/services/pi-context-usage.js` 对齐：
 *  - 环形与进度条的三色阈值：<65% 正常（绿）、65%~85% 警告（琥珀橙）、>=85% 危险（红）；
 *    超过 100% 自然落入危险档，并额外给出「超出窗口会被截断」的提示；
 *  - 分项固定 6 类：System Prompt / 对话历史 / 附加文档/RAG / 工具定义 & 工具返回 /
 *    推理内容 / 模型输出。旧快照缺 buckets 时按旧 categories 回退归并，保证 UI 不空白；
 *  - 每一行的「占比」= 占已用 token 的比例（六行加起来 100%）；另附占窗口比例供 title 展示。
 */
import type {
  PiContextBucketId,
  PiContextCategory,
  PiContextUsage,
  PiContextWindowSource,
} from '@/core/pi-backend'

/** 警告阈值：>= 65% 进入琥珀橙。 */
export const CONTEXT_METER_WARNING_RATIO = 0.65
/** 危险阈值：>= 85% 进入红色。 */
export const CONTEXT_METER_DANGER_RATIO = 0.85
/** hover 轻提示延迟，防止扫过圆环时误触闪现。 */
export const CONTEXT_METER_TOOLTIP_DELAY_MS = 100

/**
 * 环形触发器几何：外径 16px / 线宽 1.75px，与底栏 14px 线性图标的视觉重量对齐；
 * 圆心 (8,8)，半径 7.125 → 描边外缘刚好 16px。
 */
export const CONTEXT_RING_SIZE = 16
export const CONTEXT_RING_STROKE = 1.75
export const CONTEXT_RING_RADIUS = (CONTEXT_RING_SIZE - CONTEXT_RING_STROKE) / 2
export const CONTEXT_RING_CENTER = CONTEXT_RING_SIZE / 2
export const CONTEXT_RING_CIRCUMFERENCE = 2 * Math.PI * CONTEXT_RING_RADIUS

/** 浮窗固定宽度（px）。 */
export const CONTEXT_POPOVER_WIDTH = 280

export type ContextMeterTone = 'normal' | 'warning' | 'danger'
export type ContextMeterPhase = 'loading' | 'empty' | 'ready'

export const CONTEXT_TONE_COLOR: Record<ContextMeterTone, string> = {
  normal: 'var(--color-success)',
  warning: 'var(--color-warning)',
  danger: 'var(--color-danger)',
}

/** 无数据：灰色弱化；加载：灰色旋转。 */
export const CONTEXT_IDLE_COLOR = 'var(--color-border-strong)'
export const CONTEXT_LOADING_COLOR = 'var(--color-text-muted)'

/** 6 个固定分项的顺序（明细行顺序）。 */
export const CONTEXT_BUCKET_ORDER: readonly PiContextBucketId[] = [
  'system',
  'history',
  'documents',
  'tools',
  'thinking',
  'output',
]

/** 6 个固定分项的名称与色板（色值来自 tokens.css 的 --color-context-* 语义令牌）。 */
export const CONTEXT_BUCKET_META: Record<PiContextBucketId, { label: string; color: string }> = {
  system: { label: 'System Prompt', color: 'var(--color-context-system)' },
  history: { label: '对话历史', color: 'var(--color-context-history)' },
  documents: { label: '附加文档/RAG', color: 'var(--color-context-documents)' },
  tools: { label: '工具定义 & 工具返回', color: 'var(--color-context-tools)' },
  thinking: { label: '推理内容', color: 'var(--color-context-thinking)' },
  output: { label: '模型输出', color: 'var(--color-context-output)' },
}

/** 旧 5 分类 → 6 分项的回退映射（旧快照没有 buckets 时使用，Σ 仍等于 used）。 */
const LEGACY_CATEGORY_TO_BUCKET: Record<PiContextCategory['id'], PiContextBucketId> = {
  system: 'system',
  tools: 'tools',
  messages: 'history',
  toolResults: 'tools',
  thinking: 'thinking',
}

/** 窗口来源说明：只给数字不给来源，用户无法判断该不该信。 */
export const CONTEXT_SOURCE_LABELS: Record<PiContextWindowSource, string> = {
  configured: '手动配置',
  gateway: '来自网关',
  known: '来自内置表',
  fallback: '估算默认值',
}

export const CONTEXT_SOURCE_HINTS: Record<PiContextWindowSource, string> = {
  configured: '上下文窗口取自你在 AI 设置里手填的值。',
  gateway: '上下文窗口由网关的 /models 接口自报（Ollama 走 /api/show）。',
  known: '网关未自报窗口，按模型名匹配内置已知模型表得出。',
  fallback: '网关未自报且内置表也查不到，这里显示的是保守估算值；可在 AI 设置里手填真实窗口。',
}

export interface ContextBucketView {
  id: PiContextBucketId
  label: string
  color: string
  tokens: number
  /** 占已用 token 的比例（0..1；六行之和为 1，used=0 时全为 0）。 */
  share: number
  /** 占上下文窗口的比例（0..1）。 */
  windowRatio: number
}

function safeFinite(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

function safePositive(value: unknown): number {
  return Math.max(0, safeFinite(value))
}

function stripTrailingZero(value: string): string {
  return value.endsWith('.0') ? value.slice(0, -2) : value
}

/** token 数量紧凑展示：87k / 4.2k / 128k / 1.2M（小于 1000 显示原数）。 */
export function formatTokens(tokens: number): string {
  const n = safePositive(tokens)
  if (n <= 0) return '0'
  if (n >= 1_000_000) return `${stripTrailingZero((n / 1_000_000).toFixed(1))}M`
  if (n >= 100_000) {
    const roundedK = Math.round(n / 1000)
    if (roundedK >= 1000) return `${stripTrailingZero((n / 1_000_000).toFixed(1))}M`
    return `${roundedK}k`
  }
  if (n >= 1000) return `${stripTrailingZero((n / 1000).toFixed(1))}k`
  return String(Math.round(n))
}

/** 比例 → 整数百分比文案；>100% 如实显示（例如 118%），不封顶。 */
export function formatPercent(ratio: number): string {
  const value = safeFinite(ratio)
  return `${Math.max(0, Math.round(value * 100))}%`
}

/** 占位比例 → 环形虚线偏移：12 点钟起顺时针，ratio 越大多画一截，>1 按满环封顶。 */
export function contextRingDashOffset(ratio: number): number {
  const clamped = Math.min(1, Math.max(0, safeFinite(ratio)))
  return CONTEXT_RING_CIRCUMFERENCE * (1 - clamped)
}

/** 三色阈值：<0.65 正常；[0.65, 0.85) 警告；>=0.85 危险（含 >100% 溢出）。 */
export function contextMeterTone(ratio: number): ContextMeterTone {
  const value = safeFinite(ratio)
  if (value >= CONTEXT_METER_DANGER_RATIO) return 'danger'
  if (value >= CONTEXT_METER_WARNING_RATIO) return 'warning'
  return 'normal'
}

export function contextToneColor(tone: ContextMeterTone): string {
  return CONTEXT_TONE_COLOR[tone]
}

/**
 * 解析触发器阶段：已有读数时即使正在后台刷新也保持 ready（平滑更新不闪烁）；
 * 只有尚无读数时才区分 loading（灰色旋转）与 empty（灰色弱化）。
 */
export function resolveContextMeterPhase(
  usage: PiContextUsage | null | undefined,
  loading: boolean,
): ContextMeterPhase {
  if (usage) return 'ready'
  return loading ? 'loading' : 'empty'
}

/**
 * 解析 6 个分项：优先使用主进程 buckets，缺失时按旧 categories 回退归并。
 * 旧快照的 messages 同时包含提问与回答，无法再拆，统一归入「对话历史」；
 * documents / output 为 0，Σ 仍等于旧 used。
 */
export function resolveContextBuckets(usage: PiContextUsage | null | undefined): ContextBucketView[] {
  const tokensById = new Map<PiContextBucketId, number>()
  for (const id of CONTEXT_BUCKET_ORDER) tokensById.set(id, 0)

  if (usage) {
    if (Array.isArray(usage.buckets) && usage.buckets.length > 0) {
      for (const bucket of usage.buckets) {
        if (!bucket || !CONTEXT_BUCKET_ORDER.includes(bucket.id)) continue
        tokensById.set(bucket.id, (tokensById.get(bucket.id) ?? 0) + safePositive(bucket.tokens))
      }
    } else if (Array.isArray(usage.categories)) {
      for (const category of usage.categories) {
        if (!category) continue
        const target = LEGACY_CATEGORY_TO_BUCKET[category.id]
        if (!target) continue
        tokensById.set(target, (tokensById.get(target) ?? 0) + safePositive(category.tokens))
      }
    }
  }

  const used = safePositive(usage?.used)
  const windowSize = safePositive(usage?.contextWindow)
  return CONTEXT_BUCKET_ORDER.map((id) => {
    const tokens = tokensById.get(id) ?? 0
    return {
      id,
      label: CONTEXT_BUCKET_META[id].label,
      color: CONTEXT_BUCKET_META[id].color,
      tokens,
      share: used > 0 ? tokens / used : 0,
      windowRatio: windowSize > 0 ? tokens / windowSize : 0,
    }
  })
}

export interface ContextMeterSummary {
  phase: ContextMeterPhase
  /** 已用 / 窗口（可 >1）。 */
  ratio: number
  tone: ContextMeterTone
  /** 整数百分比（可 >100）。 */
  percent: number
  percentText: string
  usedText: string
  windowText: string
  freeText: string
  overflow: boolean
  overflowText: string | null
  /** hover 轻提示第一行：已用 / 上限（空态 / 加载态给出说明）。 */
  tooltipTitle: string
  /** hover 轻提示第二行：百分比 + 操作提示。 */
  tooltipDetail: string
  ariaLabel: string
  ringColor: string
  ringDashOffset: number
  /** 环形内居中的短文案；加载态为空串（旋转动画不画文字）。 */
  ringLabel: string
}

/**
 * 汇总一次展示所需的全部派生值：比例、阈值色、文案、环形几何。
 * 浮窗与触发器只消费这里的结果，避免多处各算一遍口径漂移。
 */
export function buildContextMeterSummary(
  usage: PiContextUsage | null | undefined,
  loading: boolean,
): ContextMeterSummary {
  const phase = resolveContextMeterPhase(usage, loading)
  if (phase !== 'ready' || !usage) {
    const isEmpty = phase === 'empty'
    return {
      phase,
      ratio: 0,
      tone: 'normal',
      percent: 0,
      percentText: '--',
      usedText: '0',
      windowText: '0',
      freeText: '0',
      overflow: false,
      overflowText: null,
      tooltipTitle: isEmpty ? '上下文用量' : '正在读取上下文用量',
      tooltipDetail: isEmpty ? '发送一条消息后显示' : '请稍候…',
      ariaLabel: isEmpty ? '上下文用量：暂无数据' : '正在读取上下文用量',
      ringColor: isEmpty ? CONTEXT_IDLE_COLOR : CONTEXT_LOADING_COLOR,
      ringDashOffset: CONTEXT_RING_CIRCUMFERENCE,
      ringLabel: '',
    }
  }

  const windowSize = safePositive(usage.contextWindow)
  const used = safePositive(usage.used)
  const ratio = windowSize > 0 ? used / windowSize : 0
  const tone = contextMeterTone(ratio)
  const percent = Math.max(0, Math.round(ratio * 100))
  const percentText = formatPercent(ratio)
  const usedText = formatTokens(used)
  const windowText = formatTokens(windowSize)
  const free = windowSize > 0 ? Math.max(0, windowSize - used) : safePositive(usage.free)
  const freeText = formatTokens(free)
  const overflow = windowSize > 0 && used > windowSize
  const overflowPercent = overflow ? Math.max(1, Math.round((ratio - 1) * 100)) : 0
  const overflowText = overflow
    ? `已超出上下文窗口 ${overflowPercent}%，超出部分会被截断`
    : null

  return {
    phase,
    ratio,
    tone,
    percent,
    percentText,
    usedText,
    windowText,
    freeText,
    overflow,
    overflowText,
    tooltipTitle: `已用 ${usedText} / 上限 ${windowText} tokens`,
    tooltipDetail: overflow
      ? `${percentText} · 已超出窗口，会被截断`
      : `${percentText} · 点击查看明细`,
    ariaLabel: `上下文用量 ${percentText}，已用 ${usedText}，上限 ${windowText} tokens${overflow ? '，已超出上下文窗口，超出部分会被截断' : ''}。点击查看明细`,
    ringColor: contextToneColor(tone),
    ringDashOffset: contextRingDashOffset(ratio),
    ringLabel: percentText,
  }
}
