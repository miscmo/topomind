/**
 * 上下文用量环形指示器 + 浮窗明细 门禁。
 *
 * 锁住四层：
 *  1. 主进程估算（electron/services/pi-context-usage.js）真跑：6 分项固定顺序与标签、
 *     Σ buckets.tokens === used（最大余数法）、信封 / 图片块 / 思考 / 工具 / 输出的归类、
 *     旧 5 分类口径不变、溢出时空闲夹到 0；
 *  2. 视图模型（src/features/ai-agent/model/contextMeter.ts）真跑：三色阈值边界
 *     （<65% 绿 / 65%~85% 琥珀 / >=85% 红 / >100% 红+溢出提示）、环形几何
 *     （20px / stroke 2 / 12 点起顺时针）、token 与百分比文案、旧快照回退 6 分项；
 *  3. 组件静态契约（components/AgentContextMeter.tsx）：环形触发器 + 100ms 延迟 hover
 *     tooltip + floating-ui 固定 Popover（flip/shift/autoUpdate 自动避让）+ useOverlay
 *     关闭 + 键盘可访问 + 两个操作按钮 + 底部脚注；
 *  4. 接线：AgentComposer 底栏插槽挂载（不再占据消息区大块）、store 加载态复位、
 *     tokens.css 浅色基准与深色覆盖块都有 6 个分项色令牌。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const readSrc = (p: string) => readFile(new URL('../' + p, import.meta.url), 'utf-8')

let checks = 0
async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn()
  } catch (error) {
    console.error(`  FAIL ${name}`)
    throw error
  }
  checks += 1
  console.log(`  ok  ${name}`)
}

const usageSrc = await import(
  new URL('../electron/services/pi-context-usage.js', import.meta.url).href
) as Record<string, any>

const meter = await import(
  new URL('../src/features/ai-agent/model/contextMeter.ts', import.meta.url).href
) as Record<string, any>

const [
  meterComponentSrc,
  modelSrc,
  panelSrc,
  composerSrc,
  storeSrc,
  actionsSrc,
  tokensCss,
  pkgSrc,
  verifyAllSrc,
] = await Promise.all([
  readSrc('src/features/ai-agent/components/AgentContextMeter.tsx'),
  readSrc('src/features/ai-agent/model/contextMeter.ts'),
  readSrc('src/features/ai-agent/AgentPanel.tsx'),
  readSrc('src/features/ai-agent/components/AgentComposer.tsx'),
  readSrc('src/features/ai-agent/model/agentSessionStore.ts'),
  readSrc('src/features/ai-agent/AgentPanel.parts/useAgentPanelActions.ts'),
  readSrc('src/styles/tokens.css'),
  readSrc('package.json'),
  readSrc('scripts/verify-all.mjs'),
])

// ───────────────────────── 1. 主进程估算：6 分项 ─────────────────────────

await check('6 分项固定顺序与标签与产品口径逐字一致', () => {
  assert.deepEqual(usageSrc.CONTEXT_BUCKETS, ['system', 'history', 'documents', 'tools', 'thinking', 'output'])
  assert.deepEqual(usageSrc.CONTEXT_BUCKET_LABELS, {
    system: 'System Prompt',
    history: '对话历史',
    documents: '附加文档/RAG',
    tools: '工具定义 & 工具返回',
    thinking: '推理内容',
    output: '模型输出',
  })
  // 旧 5 分类口径保持兼容，旧消费者与既有门禁不受影响。
  assert.deepEqual(usageSrc.CONTEXT_CATEGORIES, ['system', 'tools', 'messages', 'toolResults', 'thinking'])
})

const mixed = usageSrc.estimateContextUsage({
  messages: [
    { role: 'system', content: 'S'.repeat(400), toolsAdded: [{ name: 'read_file' }] },
    { role: 'user', content: `请帮我总结这篇文档。${'[附加文件 · notes.md]'}\n${'D'.repeat(400)}` },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'T'.repeat(200) },
        { type: 'toolCall', name: 'read_file', arguments: { path: 'a.md' } },
        { type: 'text', text: 'O'.repeat(160) },
      ],
    },
    { role: 'toolResult', content: 'R'.repeat(320) },
  ],
  contextWindow: 128000,
})

await check('Σ buckets.tokens 严格等于 used，且 6 个分项都分到非负整数', () => {
  assert.equal(mixed.buckets.length, 6)
  assert.deepEqual(mixed.buckets.map((b: any) => b.id), usageSrc.CONTEXT_BUCKETS)
  const sum = mixed.buckets.reduce((acc: number, b: any) => acc + b.tokens, 0)
  assert.equal(sum, mixed.used)
  for (const bucket of mixed.buckets) {
    assert.ok(Number.isInteger(bucket.tokens) && bucket.tokens >= 0, `${bucket.id} 必须是非负整数`)
    assert.equal(bucket.label, usageSrc.CONTEXT_BUCKET_LABELS[bucket.id])
  }
  for (const id of ['system', 'history', 'documents', 'tools', 'thinking', 'output']) {
    const bucket = mixed.buckets.find((b: any) => b.id === id)
    assert.ok(bucket.tokens > 0, `${id} 分项在本样本中应有 token`)
  }
})

await check('混合样本：工具声明进 tools、思考进 thinking、正文进 output、工具结果进 tools', () => {
  const byId = Object.fromEntries(mixed.buckets.map((b: any) => [b.id, b.tokens]))
  assert.ok(byId.tools > 0 && byId.thinking > 0 && byId.output > 0 && byId.system > 0)
  assert.ok(byId.history > 0, '用户正文必须留在对话历史')
  assert.ok(byId.thinking < byId.output || byId.thinking > 0)
})

await check('用户消息信封识别：附加文件 / 附加引用 / 选中目标当前内容 → 附加文档/RAG', () => {
  const build = (prefix: string) => usageSrc.estimateContextUsage({
    messages: [{ role: 'user', content: `${prefix}${'X'.repeat(400)}` }],
    contextWindow: 100000,
  })
  const docsOnly = build('[附加文件 · a.md]\n')
  const currentOnly = build('[选中目标当前内容 · doc:1]\n')
  const refOnly = build('[附加引用 · ref:1]\n')
  const targetMeta = build('[选中目标 · doc:1]\n')
  for (const sample of [docsOnly, currentOnly, refOnly]) {
    const byId = Object.fromEntries(sample.buckets.map((b: any) => [b.id, b.tokens]))
    assert.ok(byId.documents > byId.history, '信封内容必须计入 documents 而不是 history')
  }
  const metaById = Object.fromEntries(targetMeta.buckets.map((b: any) => [b.id, b.tokens]))
  assert.ok(metaById.history > metaById.documents, '选中目标元信息仍属对话历史')
  assert.equal(
    docsOnly.buckets.reduce((acc: number, b: any) => acc + b.tokens, 0),
    docsOnly.used,
    '信封切分必须保持 token 守恒',
  )
})

await check('图片块按固定 4800 字符计入 documents，不污染 history', () => {
  const withImage = usageSrc.estimateContextUsage({
    messages: [{ role: 'user', content: [{ type: 'image', data: 'x' }, { type: 'text', text: '看图' }] }],
    contextWindow: 100000,
  })
  const byId = Object.fromEntries(withImage.buckets.map((b: any) => [b.id, b.tokens]))
  assert.ok(byId.documents >= 1200, '图片 4800 字符 ≈ 1200 tokens')
  assert.ok(byId.history < 10)
  assert.equal(withImage.buckets.reduce((acc: number, b: any) => acc + b.tokens, 0), withImage.used)
})

await check('systemPrompt 入 system 分项（无 system 消息时不重复计）', () => {
  const usage = usageSrc.estimateContextUsage({
    messages: [{ role: 'user', content: 'hi' }],
    systemPrompt: 'P'.repeat(400),
    contextWindow: 100000,
  })
  const byId = Object.fromEntries(usage.buckets.map((b: any) => [b.id, b.tokens]))
  assert.equal(byId.system, 100)
  const both = usageSrc.estimateContextUsage({
    messages: [{ role: 'system', content: 'P'.repeat(400) }, { role: 'user', content: 'hi' }],
    systemPrompt: 'P'.repeat(400),
    contextWindow: 100000,
  })
  const bothById = Object.fromEntries(both.buckets.map((b: any) => [b.id, b.tokens]))
  assert.equal(bothById.system, 100, '消息里已有 system 时不得把 systemPrompt 再算一遍')
})

await check('空会话与溢出：空会话 6 分项全 0；已用超窗口时空闲夹到 0', () => {
  const empty = usageSrc.estimateContextUsage({ messages: [], contextWindow: 1000 })
  assert.equal(empty.used, 0)
  assert.equal(empty.free, 1000)
  for (const bucket of empty.buckets) assert.equal(bucket.tokens, 0)
  const overflow = usageSrc.estimateContextUsage({
    messages: [{ role: 'user', content: 'X'.repeat(8000) }],
    contextWindow: 1000,
  })
  assert.ok(overflow.used > 1000)
  assert.equal(overflow.free, 0, '溢出时空闲必须夹到 0')
  assert.equal(overflow.buckets.reduce((acc: number, b: any) => acc + b.tokens, 0), overflow.used)
})

// ───────────────────────── 2. 视图模型纯函数真跑 ─────────────────────────

await check('三色阈值边界：<65% 绿、65%~85% 琥珀、>=85% 红（含 >100%）', () => {
  assert.equal(meter.CONTEXT_METER_WARNING_RATIO, 0.65)
  assert.equal(meter.CONTEXT_METER_DANGER_RATIO, 0.85)
  assert.equal(meter.contextMeterTone(0), 'normal')
  assert.equal(meter.contextMeterTone(0.649), 'normal')
  assert.equal(meter.contextMeterTone(0.65), 'warning')
  assert.equal(meter.contextMeterTone(0.849), 'warning')
  assert.equal(meter.contextMeterTone(0.85), 'danger')
  assert.equal(meter.contextMeterTone(1), 'danger')
  assert.equal(meter.contextMeterTone(1.18), 'danger')
  assert.equal(meter.contextToneColor('normal'), 'var(--color-success)')
  assert.equal(meter.contextToneColor('warning'), 'var(--color-warning)')
  assert.equal(meter.contextToneColor('danger'), 'var(--color-danger)')
})

await check('环形几何：16px 外径 / 1.75px 线宽 / 12 点起顺时针的 dashOffset', () => {
  assert.equal(meter.CONTEXT_RING_SIZE, 16)
  assert.equal(meter.CONTEXT_RING_STROKE, 1.75)
  assert.equal(meter.CONTEXT_RING_RADIUS, 7.125)
  assert.equal(meter.CONTEXT_RING_CENTER, 8)
  assert.ok(Math.abs(meter.CONTEXT_RING_CIRCUMFERENCE - 2 * Math.PI * 7.125) < 1e-9)
  assert.equal(meter.contextRingDashOffset(0), meter.CONTEXT_RING_CIRCUMFERENCE)
  assert.ok(Math.abs(meter.contextRingDashOffset(0.5) - meter.CONTEXT_RING_CIRCUMFERENCE / 2) < 1e-9)
  assert.equal(meter.contextRingDashOffset(1), 0)
  assert.equal(meter.contextRingDashOffset(1.5), 0, '超过 100% 时按满环封顶')
  assert.ok(meterComponentSrc.includes('rotate(-90 '), 'SVG 必须旋转 -90° 让环从 12 点钟起画')
  assert.ok(meterComponentSrc.includes('strokeDasharray'), '进度环要走 dasharray 画弧')
  assert.ok(meterComponentSrc.includes('CONTEXT_RING_CENTER'), '旋转中心必须取环心常量')
})

await check('token / 百分比文案：紧凑格式与不封顶百分比', () => {
  assert.equal(meter.formatTokens(0), '0')
  assert.equal(meter.formatTokens(999), '999')
  assert.equal(meter.formatTokens(1000), '1k')
  assert.equal(meter.formatTokens(4200), '4.2k')
  assert.equal(meter.formatTokens(128000), '128k')
  assert.equal(meter.formatTokens(999999), '1M')
  assert.equal(meter.formatTokens(1200000), '1.2M')
  assert.equal(meter.formatPercent(0.684), '68%')
  assert.equal(meter.formatPercent(0.65), '65%')
  assert.equal(meter.formatPercent(1.18), '118%')
  assert.equal(meter.formatPercent(Number.NaN), '0%')
})

await check('阶段解析：无数据灰色弱化、加载灰色旋转、已有读数时刷新不回退', () => {
  assert.equal(meter.resolveContextMeterPhase(null, false), 'empty')
  assert.equal(meter.resolveContextMeterPhase(null, true), 'loading')
  assert.equal(meter.resolveContextMeterPhase(undefined, true), 'loading')
  assert.equal(meter.resolveContextMeterPhase({ contextWindow: 1000, used: 100 }, true), 'ready',
    '有旧读数时后台刷新必须保持 ready，避免流式更新闪烁')
  const emptySummary = meter.buildContextMeterSummary(null, false)
  assert.equal(emptySummary.phase, 'empty')
  assert.equal(emptySummary.percentText, '--')
  assert.equal(emptySummary.ringColor, meter.CONTEXT_IDLE_COLOR)
  assert.equal(emptySummary.ringLabel, '')
  const loadingSummary = meter.buildContextMeterSummary(null, true)
  assert.equal(loadingSummary.phase, 'loading')
  assert.equal(loadingSummary.ringColor, meter.CONTEXT_LOADING_COLOR)
  assert.ok(meterComponentSrc.includes('animate-spin'), '加载态必须有旋转动画')
})

await check('汇总：正常 / 警告 / 危险 / 溢出（>100% 强制红 + 截断提示）', () => {
  const normal = meter.buildContextMeterSummary({ contextWindow: 1000, used: 400, free: 600 }, false)
  assert.equal(normal.phase, 'ready')
  assert.equal(normal.tone, 'normal')
  assert.equal(normal.percentText, '40%')
  assert.equal(normal.ringColor, 'var(--color-success)')
  assert.equal(normal.overflow, false)
  assert.equal(normal.percent, 40)
  assert.ok(normal.tooltipTitle.includes('已用') && normal.tooltipTitle.includes('上限'))
  assert.ok(normal.ariaLabel.includes('40%'))

  const warning = meter.buildContextMeterSummary({ contextWindow: 1000, used: 700, free: 300 }, false)
  assert.equal(warning.tone, 'warning')
  assert.equal(warning.ringColor, 'var(--color-warning)')

  const danger = meter.buildContextMeterSummary({ contextWindow: 1000, used: 900, free: 100 }, false)
  assert.equal(danger.tone, 'danger')
  assert.equal(danger.ringColor, 'var(--color-danger)')

  const overflow = meter.buildContextMeterSummary({ contextWindow: 1000, used: 1180, free: 0 }, false)
  assert.equal(overflow.tone, 'danger')
  assert.equal(overflow.ringColor, 'var(--color-danger)')
  assert.equal(overflow.percentText, '118%')
  assert.equal(overflow.percent, 118)
  assert.equal(overflow.overflow, true)
  assert.equal(overflow.freeText, '0')
  assert.equal(overflow.ringDashOffset, 0)
  assert.ok(overflow.overflowText?.includes('已超出上下文窗口'))
  assert.ok(overflow.overflowText?.includes('截断'))
  assert.ok(overflow.tooltipDetail.includes('已超出窗口'))
  assert.ok(overflow.ariaLabel.includes('超出'))
})

await check('6 分项解析：优先 buckets，旧快照按 categories 回退归并（token 守恒）', () => {
  const withBuckets = meter.resolveContextBuckets({
    contextWindow: 1000,
    used: 600,
    free: 400,
    categories: [],
    buckets: [
      { id: 'system', label: 'System Prompt', tokens: 100 },
      { id: 'history', label: '对话历史', tokens: 200 },
      { id: 'documents', label: '附加文档/RAG', tokens: 100 },
      { id: 'tools', label: '工具定义 & 工具返回', tokens: 150 },
      { id: 'thinking', label: '推理内容', tokens: 30 },
      { id: 'output', label: '模型输出', tokens: 20 },
    ],
  })
  assert.deepEqual(withBuckets.map((b: any) => b.id), ['system', 'history', 'documents', 'tools', 'thinking', 'output'])
  assert.deepEqual(withBuckets.map((b: any) => b.label), [
    'System Prompt', '对话历史', '附加文档/RAG', '工具定义 & 工具返回', '推理内容', '模型输出',
  ])
  for (const view of withBuckets) assert.ok(view.color.startsWith('var(--color-context-'))
  assert.ok(Math.abs(withBuckets.reduce((acc: number, b: any) => acc + b.share, 0) - 1) < 1e-9)
  assert.ok(Math.abs(withBuckets[0].windowRatio - 0.1) < 1e-9)

  const legacy = meter.resolveContextBuckets({
    contextWindow: 1000,
    used: 600,
    free: 400,
    categories: [
      { id: 'system', label: '提示词', tokens: 100, ratio: 0 },
      { id: 'tools', label: '工具声明', tokens: 50, ratio: 0 },
      { id: 'messages', label: '对话消息', tokens: 300, ratio: 0 },
      { id: 'toolResults', label: '工具调用与结果', tokens: 100, ratio: 0 },
      { id: 'thinking', label: '深度思考', tokens: 50, ratio: 0 },
    ],
  })
  const byId = Object.fromEntries(legacy.map((b: any) => [b.id, b.tokens]))
  assert.deepEqual(byId, { system: 100, history: 300, documents: 0, tools: 150, thinking: 50, output: 0 })
  assert.equal(legacy.reduce((acc: number, b: any) => acc + b.tokens, 0), 600, '回退归并后 Σ 仍等于 used')
})

// ───────────────────────── 3. 组件静态契约 ─────────────────────────

await check('触发器与浮窗：floating-ui 固定定位 + 自动避让 + portal 到 body', () => {
  for (const token of [
    'useFloating(',
    'strategy: \'fixed\'',
    'flip(',
    'shift(',
    'autoUpdate',
    'createPortal(',
    'document.body',
    'CONTEXT_POPOVER_WIDTH',
    'data-tm-ai-context-trigger',
    'data-tm-ai-context-popover',
    'data-tm-ai-context-tooltip',
    'data-tm-ai-context-progress',
    'data-tm-ai-context-bucket=',
    'data-tm-ai-context-overflow',
    'data-tm-ai-context-raw',
  ]) {
    assert.ok(meterComponentSrc.includes(token), `AgentContextMeter.tsx 缺少 ${token}`)
  }
  assert.ok(panelSrc.includes(`'contextMeter'`) || panelSrc.includes('contextMeter={'), 'AgentPanel 必须把指示器传进底栏插槽')
})

await check('交互契约：hover 延迟 100ms tooltip；点击切 Popover；useOverlay 管外部点击与 Esc', () => {
  assert.ok(meterComponentSrc.includes('CONTEXT_METER_TOOLTIP_DELAY_MS'), 'tooltip 必须走 100ms 延迟常量')
  assert.equal(meter.CONTEXT_METER_TOOLTIP_DELAY_MS, 100)
  assert.ok(meterComponentSrc.includes('useOverlay('), '浮窗关闭必须交给浮层栈统一裁决')
  assert.ok(meterComponentSrc.includes(`id: 'ai-context-meter'`))
  assert.ok(meterComponentSrc.includes('POPOVER_OWNED_SELECTORS'))
  assert.ok(meterComponentSrc.includes('setOpen((prev) => !prev)'), '再次点击圆环必须关闭浮窗')
  assert.ok(meterComponentSrc.includes(`'aria-haspopup'`), '键盘 / 读屏契约')
  assert.ok(meterComponentSrc.includes(`'aria-expanded'`))
  assert.ok(meterComponentSrc.includes(`'aria-label': summary.ariaLabel`))
  assert.ok(meterComponentSrc.includes('aria-label="上下文窗口用量"'))
  assert.ok(meterComponentSrc.includes('role="dialog"'))
  assert.ok(meterComponentSrc.includes('role="tooltip"'))
})

await check('浮窗内容：280px 宽 / 标题 / 汇总 / 6 分项 / 两按钮', () => {
  assert.equal(meter.CONTEXT_POPOVER_WIDTH, 280)
  for (const token of [
    '上下文窗口用量',
    '分项明细',
    '压缩上下文',
    '查看原始上下文',
  ]) {
    assert.ok(meterComponentSrc.includes(token), `浮窗缺少文案「${token}」`)
  }
  for (const label of ['System Prompt', '对话历史', '附加文档/RAG', '工具定义 & 工具返回', '推理内容', '模型输出']) {
    assert.ok(modelSrc.includes(label), `分项标签「${label}」必须来自 contextMeter 模型`)
  }
  assert.ok(meterComponentSrc.includes('width: CONTEXT_POPOVER_WIDTH'), '浮窗宽度必须取 280 常量')
  assert.ok(meterComponentSrc.includes('data-tm-ai-context-compact'), '压缩按钮')
  assert.ok(meterComponentSrc.includes('data-tm-ai-context-raw-open'), '查看原始上下文按钮')
  assert.ok(meterComponentSrc.includes('transition-[width,background-color]'), '进度条宽度需平滑过渡')
  assert.ok(meterComponentSrc.includes('stroke-dashoffset 320ms'), '环形进度需平滑过渡')
})

// ───────────────────────── 4. 接线 ─────────────────────────

await check('接线：AgentComposer 底栏插槽 + 旧大块渲染已移除 + store 加载态', () => {
  assert.ok(composerSrc.includes('contextMeter?: ReactNode'), 'Composer 需要底栏插槽 prop')
  assert.ok(composerSrc.includes('data-tm-ai-context-slot'), '底栏插槽需要稳定选择器')
  const slotAt = composerSrc.indexOf('data-tm-ai-context-slot')
  const footAt = composerSrc.indexOf('data-tm-ai-composer-foot')
  assert.ok(footAt >= 0 && slotAt > footAt, '插槽必须在 composer-foot 底栏内部')
  assert.ok(panelSrc.includes('contextMeter={('), 'AgentPanel 通过插槽传入指示器')
  assert.ok(storeSrc.includes('contextUsageLoading: boolean'), 'store 需要加载态字段')
  assert.ok(storeSrc.includes('setContextUsageLoading: (loading: boolean) => void'))
  assert.ok(storeSrc.includes('contextUsageLoading: false'), '初始 / 清空 / hydrate 必须复位加载态')
  assert.ok(actionsSrc.includes('setContextUsageLoading(true)'), '检视开始置加载态')
  assert.ok(actionsSrc.includes('setContextUsageLoading(false)'), '检视结束（含失败）复位加载态')
})

await check('底栏图标按钮展开态保持 24px 命中区，不切换 .tm-btn 挤压同排按钮', () => {
  assert.ok(composerSrc.includes('showAttachMenu ? TM_UI.iconButtonActive : TM_UI.iconButton'))
  assert.ok(composerSrc.includes('showHistory ? TM_UI.iconButtonActive : TM_UI.iconButton'))
  assert.ok(!composerSrc.includes('TM_UI.buttonActive'), '底栏图标按钮不得切到带左右 padding 的 .tm-btn--active')
})

await check('分项色令牌两主题齐备（浅色基准 + 深色覆盖）+ 门禁已登记 verify-all 与 package.json', () => {
  for (const id of ['system', 'history', 'documents', 'tools', 'thinking', 'output']) {
    const hits = (tokensCss.match(new RegExp(`--color-context-${id}:`, 'g')) ?? []).length
    assert.ok(hits >= 2, `tokens.css 缺 --color-context-${id}（浅色基准 :root 与深色覆盖块都要有，当前 ${hits} 处）`)
  }
  const pkg = JSON.parse(pkgSrc)
  assert.ok(pkg.scripts['verify:ai:context:meter'], 'package.json 需登记 verify:ai:context:meter')
  assert.ok(verifyAllSrc.includes(`'verify:ai:context:meter'`), 'verify-all.mjs STEPS 需登记该门禁')
})

console.log(`\nAI_CONTEXT_METER_VERIFIED (${checks} checks)`)
