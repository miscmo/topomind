/**
 * 上下文用量环形指示器 + 点击明细浮窗（替代原先占满整行的多行用量条）。
 *
 * 【为什么改成环形】旧用量条（标题行 + 注入清单 + 堆叠条 + 图例 + 自动压缩 + 统计行）
 * 常驻在输入框上方，占了 5~6 行高度，但用户 90% 的时间只需要一个「还剩多少」的读数。
 * 现在收进输入区底栏的 20px 甜甜圈：常态只占一个图标位，hover 出轻提示，
 * 点击才展开 280px 明细浮窗（汇总 / 三色阈值进度条 / 6 分项 / 压缩与原始上下文）。
 *
 * 【口径】数据来源仍是主进程 `estimateContextUsage()`（字符数 / 4，与 pi 的
 * `estimateTokens()` 一致）；分项固定 6 类，旧快照缺 buckets 时按旧 categories 回退。
 * 三色阈值：<65% 绿、65%~85% 琥珀橙、>=85% 红；超过 100% 强制红色并提示溢出截断。
 *
 * 【交互契约】
 *  - hover：延迟 100ms 出轻提示（已用 / 上限 + 百分比），不拦截指针；
 *  - click：切换固定 Popover（floating-ui 自动避让边界与翻转方向），
 *    点外部 / Esc / 再点圆环关闭（关闭判定接入统一 overlayStack）；
 *  - 键盘：原生 button，Tab 聚焦，Enter / Space 打开，focus-visible 焦点环；
 *  - 流式更新：圆环 dashoffset 与进度条宽度走 CSS 过渡，已有读数时刷新不退回加载态；
 *  - 「查看原始上下文」打开只读对话框，展示完整 usage / manifest JSON 与会话统计。
 *
 * 【稳定性契约】data-tm-ai-context-* / data-tm-ai-usage-stats 选择器保留（门禁断言）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { autoUpdate, flip, offset, shift, useFloating } from '@floating-ui/react'
import { AlertTriangle, Braces, Minimize2, RefreshCw, X } from 'lucide-react'
import { TM_UI, tmUI } from '@/shared/ui/controlStyles'
import { TM_MOTION } from '@/shared/ui/motion'
import {
  modalOverlayBaseClassName,
  modalOverlayEnterClassName,
  modalPanelEnterClassName,
} from '@/shared/ui/modal'
import { useOverlay } from '@/shared/ui/overlayStack'
import type {
  AiContextManifest,
  PiContextUsage,
  PiSessionStats,
} from '@/core/pi-backend'
import { useAgentPreferencesStore } from '../model/agentPreferencesStore'
import { contextLayerLabel } from '../model/contextAssembler'
import { useAgentSessionStore } from '../model/agentSessionStore'
import {
  CONTEXT_METER_TOOLTIP_DELAY_MS,
  CONTEXT_POPOVER_WIDTH,
  CONTEXT_RING_CENTER,
  CONTEXT_RING_CIRCUMFERENCE,
  CONTEXT_RING_RADIUS,
  CONTEXT_RING_SIZE,
  CONTEXT_RING_STROKE,
  CONTEXT_SOURCE_HINTS,
  CONTEXT_SOURCE_LABELS,
  buildContextMeterSummary,
  contextToneColor,
  formatPercent,
  formatTokens,
  resolveContextBuckets,
  type ContextMeterSummary,
} from '../model/contextMeter'

/** Popover 通过 portal 渲染到 body，关闭判定要把它视为「触发器自身的一部分」。 */
const POPOVER_OWNED_SELECTORS = ['[data-tm-ai-context-popover]'] as const

/**
 * 20px 环形图形：12 点钟方向起顺时针。
 * SVG 圆默认从 3 点钟起画，用 rotate(-90) 把起点转到 12 点；
 * dashoffset = C * (1 - ratio) 控制已画比例，>100% 时按满环封顶但文字如实显示。
 */
function ContextRingGlyph({ summary }: { summary: ContextMeterSummary }) {
  const { phase, ringColor } = summary
  const circleBase = {
    cx: CONTEXT_RING_CENTER,
    cy: CONTEXT_RING_CENTER,
    r: CONTEXT_RING_RADIUS,
    fill: 'none',
    strokeWidth: CONTEXT_RING_STROKE,
  } as const

  if (phase === 'loading') {
    return (
      <svg
        width={CONTEXT_RING_SIZE}
        height={CONTEXT_RING_SIZE}
        viewBox={`0 0 ${CONTEXT_RING_SIZE} ${CONTEXT_RING_SIZE}`}
        className="animate-spin motion-reduce:animate-none"
        aria-hidden="true"
        data-tm-ai-context-ring="loading"
      >
        <circle {...circleBase} stroke="var(--color-border)" />
        <circle
          {...circleBase}
          stroke={ringColor}
          strokeLinecap="round"
          strokeDasharray={`${CONTEXT_RING_CIRCUMFERENCE * 0.28} ${CONTEXT_RING_CIRCUMFERENCE}`}
          transform={`rotate(-90 ${CONTEXT_RING_CENTER} ${CONTEXT_RING_CENTER})`}
        />
      </svg>
    )
  }

  if (phase === 'empty') {
    return (
      <svg
        width={CONTEXT_RING_SIZE}
        height={CONTEXT_RING_SIZE}
        viewBox={`0 0 ${CONTEXT_RING_SIZE} ${CONTEXT_RING_SIZE}`}
        className="opacity-60"
        aria-hidden="true"
        data-tm-ai-context-ring="empty"
      >
        <circle {...circleBase} stroke={ringColor} />
        <text
          x={CONTEXT_RING_CENTER}
          y={CONTEXT_RING_CENTER}
          textAnchor="middle"
          dominantBaseline="central"
          fontSize={8}
          fill="var(--color-text-muted)"
        >
          –
        </text>
      </svg>
    )
  }

  // 20px 环内居中百分比：2~3 字符用 6.8px，4 字符以上（如 100% / 118%）缩到 5.4px 保证不溢出内圆。
  const labelSize = summary.ringLabel.length >= 4 ? 5.4 : 6.8
  return (
    <svg
      width={CONTEXT_RING_SIZE}
      height={CONTEXT_RING_SIZE}
      viewBox={`0 0 ${CONTEXT_RING_SIZE} ${CONTEXT_RING_SIZE}`}
      aria-hidden="true"
      data-tm-ai-context-ring="ready"
      data-tm-ai-context-tone={summary.tone}
    >
      <circle {...circleBase} stroke="var(--color-border)" />
      <circle
        {...circleBase}
        stroke={ringColor}
        strokeLinecap="round"
        strokeDasharray={CONTEXT_RING_CIRCUMFERENCE}
        strokeDashoffset={summary.ringDashOffset}
        transform={`rotate(-90 ${CONTEXT_RING_CENTER} ${CONTEXT_RING_CENTER})`}
        style={{
          transition: 'stroke-dashoffset 320ms cubic-bezier(0.16, 1, 0.3, 1), stroke 200ms ease',
        }}
      />
      <text
        x={CONTEXT_RING_CENTER}
        y={CONTEXT_RING_CENTER}
        textAnchor="middle"
        dominantBaseline="central"
        fontSize={labelSize}
        fontWeight={600}
        fill={ringColor}
        style={{ fontVariantNumeric: 'tabular-nums', transition: 'fill 200ms ease' }}
      >
        {summary.ringLabel}
      </text>
    </svg>
  )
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
      className="flex flex-wrap items-center gap-x-1.5 gap-y-1 rounded-md border border-[var(--color-border-light)] bg-[var(--color-bg-muted)] px-2 py-1.5 text-[length:var(--font-size-xs)] text-[color:var(--color-text-muted)]"
      data-tm-ai-context-manifest=""
      data-tm-ai-context-manifest-total={manifest.totalTokens}
      data-tm-ai-context-manifest-budget={manifest.budget}
      data-tm-ai-context-manifest-turn={manifest.turnId}
      title={`本轮上下文装配清单（ContextManifest）：${droppedTitle}`}
    >
      <span className="shrink-0 text-[color:var(--color-text-secondary)]">
        本轮注入 {formatTokens(manifest.totalTokens)} / {formatTokens(manifest.budget)}
      </span>
      {included.map((layer) => (
        <span
          key={layer.id}
          className="rounded-sm bg-[var(--color-surface)] px-1 tabular-nums"
          data-tm-ai-context-layer={layer.id}
          title={`${contextLayerLabel(layer.id)} · ${layer.source}：${formatTokens(layer.tokens)} tokens`}
        >
          {contextLayerLabel(layer.id)} {formatTokens(layer.tokens)}
        </span>
      ))}
      {overBudget.length > 0 ? (
        <span
          className="text-[color:var(--color-warning)]"
          data-tm-ai-context-dropped={overBudget.length}
          title={overBudget.map((layer) => `${contextLayerLabel(layer.id)}：${formatTokens(layer.tokens)} tokens 超出预算`).join('；')}
        >
          超预算裁掉 {overBudget.length} 层
        </span>
      ) : null}
    </div>
  )
}

/**
 * 会话用量与成本统计（pi 官方 getSessionStats()，覆盖整个会话含已压缩历史）。
 * 放在「查看原始上下文」对话框顶部，不再常驻主界面。
 */
function UsageStatsRow({ stats }: { stats: PiSessionStats }) {
  // 缓存命中率 = 读缓存的输入 / 全部输入；没有输入样本时不显示，避免 0% 误导。
  const cacheHitRatio = stats.session.input > 0
    ? Math.min(1, stats.session.cacheRead / stats.session.input)
    : null
  return (
    <div
      className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-[var(--color-border-light)] bg-[var(--color-bg-muted)] px-2.5 py-2 text-[length:var(--font-size-xs)] text-[color:var(--color-text-muted)]"
      data-tm-ai-usage-stats=""
    >
      {stats.run ? (
        <span title="本轮输入 / 输出 token（pi 官方统计）">
          本轮 ↑{formatTokens(stats.run.input)} ↓{formatTokens(stats.run.output)}
        </span>
      ) : null}
      <span title="整个会话累计 token，含已被压缩掉的历史">
        累计 {formatTokens(stats.session.total)}
      </span>
      {cacheHitRatio !== null ? (
        <span title="命中 prompt 缓存的输入占比；越高越省钱、越快">
          缓存命中 {formatPercent(cacheHitRatio)}
        </span>
      ) : null}
      {stats.session.cost > 0 ? (
        <span title="按模型目录价估算的累计费用">≈ ${stats.session.cost.toFixed(4)}</span>
      ) : null}
    </div>
  )
}

/** 只读「原始上下文」对话框：展示完整 usage / manifest JSON 与会话统计。 */
function ContextRawDialog({
  usage,
  manifest,
  onClose,
}: {
  usage: PiContextUsage | null
  manifest: AiContextManifest | null
  onClose: () => void
}) {
  const closeButtonRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    closeButtonRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const preClass = 'm-0 whitespace-pre-wrap break-words rounded-md border border-[var(--color-border-light)] bg-[var(--color-bg-muted)] p-2 font-mono text-[length:var(--font-size-xs)] leading-relaxed text-[color:var(--color-text-secondary)]'

  return createPortal(
    <div
      className={tmUI(modalOverlayBaseClassName, modalOverlayEnterClassName, 'z-[var(--z-dialog)]')}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="tm-ai-context-raw-title"
        className={tmUI(
          TM_UI.dialog,
          TM_UI.dialogFlush,
          modalPanelEnterClassName,
          'max-h-[min(640px,84vh)] w-[min(560px,92vw)]',
        )}
        data-tm-ai-context-raw=""
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-[var(--color-border-light)] bg-[var(--color-bg-muted)] px-4 py-2.5">
          <span
            id="tm-ai-context-raw-title"
            className="min-w-0 flex-1 truncate text-[length:var(--font-size-md)] font-semibold text-[color:var(--color-text-primary)]"
          >
            原始上下文
          </span>
          <button
            ref={closeButtonRef}
            type="button"
            title="关闭"
            aria-label="关闭原始上下文"
            onClick={onClose}
            className={TM_UI.iconButton}
            data-tm-ai-context-raw-close=""
          >
            <X className="h-3 w-3" />
          </button>
        </div>
        <div className={tmUI(TM_UI.scroll, 'min-h-0 flex-1 overflow-y-auto px-4 py-3')}>
          {usage?.stats ? <UsageStatsRow stats={usage.stats} /> : null}
          <section className="mb-3 last:mb-0">
            <h3 className="tm-label mb-1">占用快照 · contextUsage</h3>
            <pre className={preClass} data-tm-ai-context-raw-usage="">
              {usage ? JSON.stringify(usage, null, 2) : 'null'}
            </pre>
          </section>
          <section className="mb-3 last:mb-0">
            <h3 className="tm-label mb-1">本轮装配清单 · contextManifest</h3>
            <pre className={preClass} data-tm-ai-context-raw-manifest="">
              {manifest ? JSON.stringify(manifest, null, 2) : 'null'}
            </pre>
          </section>
        </div>
      </div>
    </div>,
    document.body,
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
  const loading = useAgentSessionStore((state) => state.contextUsageLoading)
  const autoCompact = useAgentPreferencesStore((state) => state.autoCompact)
  const setAutoCompact = useAgentPreferencesStore((state) => state.setAutoCompact)

  const [open, setOpen] = useState(false)
  const [rawOpen, setRawOpen] = useState(false)
  const [tooltipOpen, setTooltipOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverPanelRef = useRef<HTMLDivElement | null>(null)
  const tooltipTimerRef = useRef<number | null>(null)

  const summary = useMemo(() => buildContextMeterSummary(usage, loading), [usage, loading])
  const buckets = useMemo(() => resolveContextBuckets(usage), [usage])

  const {
    refs: popoverRefs,
    floatingStyles: popoverStyles,
    isPositioned: popoverPositioned,
  } = useFloating({
    open,
    placement: 'top-start',
    strategy: 'fixed',
    middleware: [offset(8), flip({ padding: 8 }), shift({ padding: 8 })],
    whileElementsMounted: autoUpdate,
  })

  const showTooltip = tooltipOpen && !open && !rawOpen
  const {
    refs: tooltipRefs,
    floatingStyles: tooltipStyles,
    isPositioned: tooltipPositioned,
  } = useFloating({
    open: showTooltip,
    placement: 'top',
    strategy: 'fixed',
    middleware: [offset(6), flip({ padding: 8, fallbackPlacements: ['bottom'] }), shift({ padding: 8 })],
    whileElementsMounted: autoUpdate,
  })

  /** 同一个圆环按钮同时作为 Popover 与 Tooltip 的定位锚点。 */
  const assignTriggerRef = useCallback((node: HTMLButtonElement | null) => {
    triggerRef.current = node
    popoverRefs.setReference(node)
    tooltipRefs.setReference(node)
  }, [popoverRefs, tooltipRefs])

  /** 浮层定位层挂载：交给 useCallback 转发，避免在渲染期直接读 refs。 */
  const setTooltipFloatingRef = useCallback((node: HTMLDivElement | null) => {
    tooltipRefs.setFloating(node)
  }, [tooltipRefs])

  const setPopoverFloatingRef = useCallback((node: HTMLDivElement | null) => {
    popoverRefs.setFloating(node)
  }, [popoverRefs])

  const closePopover = useCallback(() => {
    const panel = popoverPanelRef.current
    const active = typeof document === 'undefined' ? null : document.activeElement
    setOpen(false)
    // 键盘用户在浮窗内按 Esc / 操作后关闭时，焦点回到圆环；点外部关闭不抢焦点。
    if (panel && active && (active === panel || panel.contains(active))) {
      triggerRef.current?.focus()
    }
  }, [])

  // 点外部 / Esc 统一交给浮层栈裁决（输入总线 overlay 档位，不被手势层吞掉）。
  useOverlay({
    open,
    rootRef: triggerRef,
    ownedSelectors: POPOVER_OWNED_SELECTORS,
    onDismiss: closePopover,
    id: 'ai-context-meter',
  })

  const clearTooltipTimer = useCallback(() => {
    if (tooltipTimerRef.current !== null) {
      window.clearTimeout(tooltipTimerRef.current)
      tooltipTimerRef.current = null
    }
  }, [])

  const hideTooltip = useCallback(() => {
    clearTooltipTimer()
    setTooltipOpen(false)
  }, [clearTooltipTimer])

  const scheduleTooltip = useCallback(() => {
    if (open || rawOpen) return
    clearTooltipTimer()
    tooltipTimerRef.current = window.setTimeout(() => {
      tooltipTimerRef.current = null
      setTooltipOpen(true)
    }, CONTEXT_METER_TOOLTIP_DELAY_MS)
  }, [clearTooltipTimer, open, rawOpen])

  useEffect(() => () => clearTooltipTimer(), [clearTooltipTimer])

  // 打开浮窗后把焦点移入面板，键盘用户 Tab 可直达刷新 / 压缩 / 原始上下文。
  useEffect(() => {
    if (!open) return
    popoverPanelRef.current?.focus({ preventScroll: true })
  }, [open])

  const togglePopover = () => {
    hideTooltip()
    setOpen((prev) => !prev)
  }

  const openRawDialog = useCallback(() => {
    clearTooltipTimer()
    setTooltipOpen(false)
    setOpen(false)
    setRawOpen(true)
  }, [clearTooltipTimer])

  const closeRawDialog = useCallback(() => {
    setRawOpen(false)
    requestAnimationFrame(() => {
      triggerRef.current?.focus()
    })
  }, [])

  const triggerClassName = tmUI(
    TM_UI.iconButton,
    open && TM_UI.iconButtonOutlined,
    'h-6 w-6 focus-visible:outline-none focus-visible:shadow-[var(--shadow-focus-ring)]',
  )
  const triggerProps = {
    ref: assignTriggerRef,
    type: 'button' as const,
    className: triggerClassName,
    'aria-haspopup': 'dialog' as const,
    'aria-expanded': open,
    'aria-label': summary.ariaLabel,
    onClick: togglePopover,
    onPointerEnter: scheduleTooltip,
    onPointerLeave: hideTooltip,
    onFocus: hideTooltip,
    onBlur: hideTooltip,
  }

  return (
    <div className="relative inline-flex shrink-0 items-center" data-tm-ai-context-widget="">
      {usage ? (
        <button
          {...triggerProps}
          data-tm-ai-context-trigger=""
          data-tm-ai-context-meter=""
          data-tm-ai-context-used={summary.percent}
          data-tm-ai-context-tone={summary.tone}
        >
          <ContextRingGlyph summary={summary} />
        </button>
      ) : (
        <button
          {...triggerProps}
          data-tm-ai-context-trigger=""
          data-tm-ai-context-meter="empty"
          data-tm-ai-context-tone={summary.phase}
        >
          <ContextRingGlyph summary={summary} />
        </button>
      )}

      {/* hover 轻提示：延迟 100ms，只读不拦指针 */}
      {showTooltip ? createPortal(
        <div
          ref={setTooltipFloatingRef}
          role="tooltip"
          data-tm-ai-context-tooltip=""
          data-tm-overlay="none"
          className={tmUI(
            TM_MOTION.anchor,
            TM_MOTION.fadeEnter,
            'pointer-events-none rounded-md border border-[var(--color-border)] bg-[var(--titlebar-menu-bg)] px-2 py-1 shadow-[var(--shadow-popover)]',
          )}
          style={{
            ...tooltipStyles,
            zIndex: 'var(--z-popover)',
            visibility: tooltipPositioned ? 'visible' : 'hidden',
          }}
        >
          <div className="whitespace-nowrap text-[length:var(--font-size-xs)] font-medium tabular-nums text-[color:var(--color-text-primary)]">
            {summary.tooltipTitle}
          </div>
          <div className={tmUI(
            'whitespace-nowrap text-[length:var(--font-size-xs)] tabular-nums',
            summary.overflow ? 'text-[color:var(--color-danger)]' : 'text-[color:var(--color-text-muted)]',
          )}>
            {summary.tooltipDetail}
          </div>
        </div>,
        document.body,
      ) : null}

      {/* 固定 Popover：280px 明细浮窗 */}
      {open ? createPortal(
        <div
          ref={setPopoverFloatingRef}
          className={TM_MOTION.anchor}
          style={{
            ...popoverStyles,
            zIndex: 'var(--z-popover)',
            visibility: popoverPositioned ? 'visible' : 'hidden',
          }}
          data-tm-overlay=""
          data-tm-ai-context-popover=""
          role="dialog"
          aria-label="上下文窗口用量"
        >
          <div
            ref={popoverPanelRef}
            tabIndex={-1}
            className={tmUI(
              TM_UI.popover,
              TM_MOTION.enter,
              TM_UI.scroll,
              'flex max-h-[min(560px,calc(100vh-16px))] max-w-[calc(100vw-16px)] flex-col overflow-y-auto focus:outline-none',
            )}
            style={{ width: CONTEXT_POPOVER_WIDTH }}
          >
            <div className="flex shrink-0 items-center gap-2 border-b border-[var(--color-border-light)] bg-[var(--color-bg-muted)] px-3 py-2">
              <span className="min-w-0 flex-1 truncate text-[length:var(--font-size-md)] font-semibold text-[color:var(--color-text-primary)]">
                上下文窗口用量
              </span>
              <button
                type="button"
                onClick={onRefresh}
                disabled={disabled || compacting}
                title="重新检视上下文占用"
                aria-label="重新检视上下文占用"
                className={TM_UI.iconButton}
                data-tm-ai-context-refresh=""
              >
                <RefreshCw className={tmUI('h-3 w-3', loading && 'animate-spin motion-reduce:animate-none')} />
              </button>
            </div>

            {usage ? (
              <div className="flex flex-col gap-2 px-3 py-2.5">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="min-w-0 truncate text-[length:var(--font-size-base)] text-[color:var(--color-text-secondary)]">
                    已用{' '}
                    <span className="font-medium tabular-nums text-[color:var(--color-text-primary)]">{summary.usedText}</span>
                    {' '}/ 上限 <span className="tabular-nums">{summary.windowText}</span> tokens
                  </span>
                  <span
                    className="shrink-0 text-[length:var(--font-size-lg)] font-semibold leading-none tabular-nums"
                    style={{ color: contextToneColor(summary.tone) }}
                    data-tm-ai-context-percent=""
                  >
                    {summary.percentText}
                  </span>
                </div>

                {/* 总进度条：复用三色阈值（正常绿 / 警告琥珀橙 / 危险红），宽度平滑过渡 */}
                <div
                  className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--color-bg-muted)]"
                  role="progressbar"
                  aria-label={`上下文已用 ${summary.percentText}`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.min(100, summary.percent)}
                  data-tm-ai-context-progress=""
                  data-tm-ai-context-tone={summary.tone}
                >
                  <div
                    className="h-full rounded-full transition-[width,background-color] duration-300 ease-out motion-reduce:transition-none"
                    style={{
                      width: `${Math.min(100, Math.max(0, summary.ratio * 100))}%`,
                      backgroundColor: contextToneColor(summary.tone),
                    }}
                  />
                </div>

                <div className="flex items-center justify-between gap-2 text-[length:var(--font-size-xs)] text-[color:var(--color-text-muted)]">
                  <span className="tabular-nums">空闲 {summary.freeText} tokens</span>
                  {usage.contextWindowSource ? (
                    <span
                      className="min-w-0 truncate"
                      title={CONTEXT_SOURCE_HINTS[usage.contextWindowSource]}
                      data-tm-ai-context-window-source={usage.contextWindowSource}
                    >
                      窗口 · {CONTEXT_SOURCE_LABELS[usage.contextWindowSource]}
                    </span>
                  ) : null}
                </div>

                {summary.overflow && summary.overflowText ? (
                  <div
                    className="flex items-start gap-1.5 rounded-md border border-[var(--color-danger)] bg-[var(--color-danger-soft)] px-2 py-1.5 text-[length:var(--font-size-xs)] text-[color:var(--color-danger)]"
                    role="alert"
                    data-tm-ai-context-overflow=""
                  >
                    <AlertTriangle className="mt-px h-3 w-3 shrink-0" />
                    <span className="min-w-0 break-words">{summary.overflowText}</span>
                  </div>
                ) : null}

                {/* 6 个固定分项：名称 + 色块 + token 数 + 占已用比例 */}
                <div className="border-t border-[var(--color-border-light)] pt-2">
                  <div className="mb-1 flex items-center justify-between text-[length:var(--font-size-xs)] text-[color:var(--color-text-muted)]">
                    <span>分项明细</span>
                    <span>占已用</span>
                  </div>
                  <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                    {buckets.map((bucket) => (
                      <li
                        key={bucket.id}
                        className="flex min-w-0 items-center gap-2 rounded-sm px-0.5 py-0.5 text-[length:var(--font-size-sm)]"
                        data-tm-ai-context-bucket={bucket.id}
                        data-tm-ai-context-bucket-tokens={bucket.tokens}
                        title={`${bucket.label}：${formatTokens(bucket.tokens)} tokens（占已用 ${formatPercent(bucket.share)} · 占窗口 ${formatPercent(bucket.windowRatio)}）`}
                      >
                        <span
                          className="inline-block h-2 w-2 shrink-0 rounded-sm"
                          style={{ backgroundColor: bucket.color }}
                          aria-hidden="true"
                        />
                        <span className="min-w-0 flex-1 truncate text-[color:var(--color-text-secondary)]">
                          {bucket.label}
                        </span>
                        <span className="shrink-0 tabular-nums text-[color:var(--color-text-primary)]">
                          {formatTokens(bucket.tokens)}
                        </span>
                        <span className="w-9 shrink-0 text-right tabular-nums text-[color:var(--color-text-muted)]">
                          {formatPercent(bucket.share)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>

                {/* Phase 3：本轮注入清单（装配器产出；关闭开关时为旧行为 + 各层如实记账） */}
                {manifest ? <ManifestRow manifest={manifest} /> : null}

                <div className="flex flex-col gap-2 border-t border-[var(--color-border-light)] pt-2">
                  <label className="flex cursor-pointer items-center gap-1.5 text-[length:var(--font-size-xs)] text-[color:var(--color-text-secondary)]">
                    <input
                      type="checkbox"
                      checked={autoCompact}
                      onChange={(event) => setAutoCompact(event.target.checked)}
                      className="h-3 w-3 accent-[var(--color-accent)]"
                      data-tm-ai-context-auto=""
                    />
                    自动压缩
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={onCompact}
                      disabled={disabled || compacting}
                      title="用 pi 官方策略压缩历史上下文（保留最近若干轮，其余总结成摘要）"
                      className={tmUI(TM_UI.button, 'min-w-0 px-2')}
                      data-tm-ai-context-compact=""
                    >
                      <Minimize2 className={tmUI('h-3 w-3 shrink-0', compacting && 'animate-pulse')} />
                      <span className="truncate">{compacting ? '压缩中…' : '压缩上下文'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={openRawDialog}
                      title="查看原始上下文快照与本轮装配清单"
                      className={tmUI(TM_UI.button, 'min-w-0 px-2')}
                      data-tm-ai-context-raw-open=""
                    >
                      <Braces className="h-3 w-3 shrink-0" />
                      <span className="truncate">查看原始上下文</span>
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-2 px-3 py-3" data-tm-ai-context-empty-body="">
                <span className="text-[length:var(--font-size-xs)] text-[color:var(--color-text-muted)]">
                  {summary.phase === 'loading' ? '正在读取上下文用量…' : '上下文用量：发送一条消息后显示'}
                </span>
                {manifest ? <ManifestRow manifest={manifest} /> : null}
              </div>
            )}
          </div>
        </div>,
        document.body,
      ) : null}

      {/* 只读原始上下文对话框 */}
      {rawOpen ? (
        <ContextRawDialog usage={usage} manifest={manifest} onClose={closeRawDialog} />
      ) : null}
    </div>
  )
}
