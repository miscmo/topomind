/**
 * 画布帧性能改造（2026-12-22，macOS 掉帧专项）验证：纯状态机真跑 + 静态契约。
 *
 * 跑法：npm run verify:canvas:frame-performance
 *
 * 锁住四层：
 *  P0 手势期绘制降级（canvasPaintLite + base.css + 拖拽 hold + 边箭头 marker 退场）：
 *     - 属性名 / 恢复延时 / 不写内联样式 / useSyncExternalStore 订阅；
 *     - base.css 只挂在 .tm-canvas-scroll-host[data-tm-canvas-paint-lite='true'] 下，
 *       隐藏描边层 / 正文 / 标题装饰 / handle / 缩放控件 / 边标签层；
 *     - 拖拽阈值处 begin hold、松手 end hold、卸载 reset；scroll 同步 touch；
 *     - EdgeArrowMarkerDefs 在手势期不渲染 <marker>。
 *  P1 击杀每帧强制布局与标头 React 重渲染：
 *     - CanvasScrollFrame 以 hostSizeRef + readHostSize 缓存宿主尺寸，ResizeObserver
 *       是唯一常规 DOM 读点；syncFromScroll / applySpacerSize / publish* 不再读
 *       clientWidth/clientHeight（总读取点只允许 readHostSize 兜底 + measure）；
 *     - CanvasRulerHeaders 不再调用 useCanvasRuler(，改为订阅 rAF 合并通道直写 DOM；
 *       刻度带位置只走 transform: translate3d，CSS left/top 固定为 0。
 *  P2 输入总线被动化：
 *     - wheel / scroll / resize 在 window 捕获阶段以 { capture: true, passive: true } 注册；
 *     - 被动通道上不调用 preventDefault；非被动捕获监听字面量（overlay 门禁锁的）保留。
 *  P3 远景细节挂载硬预算（farViewDetailBudget 真跑 + KnowledgeCard 接线）：
 *     - 每 scope 上限 96；超出淘汰 priority 最大（距视口中心最远）；先摘表再回调；
 *     - 幂等 acquire / 只删自己那份 / 脏 priority 归一 / scope 隔离 / reset；
 *     - KnowledgeCard 仅在 L2 非选中非连线态申请租约，被淘汰降为纯底色壳。
 * 最后：新门禁必须登记进 package.json 与 verify-all.mjs STEPS。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { readGalaxyText } from './lib/source-galaxy.mjs'

const readSrc = (p: string) => readGalaxyText(new URL('../' + p, import.meta.url)).replace(/\r\n/g, '\n')

const { build } = await import('esbuild')
const { fileURLToPath } = await import('node:url')

async function loadBundled(relative: string): Promise<Record<string, any>> {
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL(relative, import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
  })
  return await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`) as Record<string, any>
}

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) })

// ============================================================
// 1) P0 canvasPaintLite 状态机真跑
// ============================================================
const paintLite = await loadBundled('../src/features/graph/GraphCanvas/model/canvasPaintLite.ts')
const {
  CANVAS_PAINT_LITE_ATTR,
  CANVAS_PAINT_LITE_RESTORE_MS,
  beginCanvasPaintLiteHold,
  endCanvasPaintLiteHold,
  touchCanvasPaintLite,
  resetCanvasPaintLite,
} = paintLite

assert.equal(CANVAS_PAINT_LITE_ATTR, 'data-tm-canvas-paint-lite')
assert.equal(CANVAS_PAINT_LITE_RESTORE_MS, 150, '手势停止后恢复延时必须是 150ms')

// Node 里给状态机一个最小 window 计时器桩（模块只在调用时读 window.setTimeout/clearTimeout）
;(globalThis as any).window = {
  setTimeout: (handler: () => void, timeout?: number) => setTimeout(handler, timeout),
  clearTimeout: (timer: any) => clearTimeout(timer),
}

function createFakeHost() {
  const attrs = new Map<string, string>()
  const host = {
    getAttribute: (name: string) => attrs.get(name) ?? null,
    setAttribute: (name: string, value: string) => { attrs.set(name, value) },
    removeAttribute: (name: string) => { attrs.delete(name) },
  } as unknown as HTMLElement
  return { host, attrs }
}

// 1a) touch：置位属性，延时后自动摘除
{
  const { host } = createFakeHost()
  touchCanvasPaintLite(host, 20)
  assert.equal(host.getAttribute(CANVAS_PAINT_LITE_ATTR), 'true', 'scroll 同步必须立刻挂上降级属性')
  await sleep(70)
  assert.equal(host.getAttribute(CANVAS_PAINT_LITE_ATTR), null, '停止滚动后必须摘掉降级属性')
}

// 1b) 拖拽 hold 引用计数：touch 不得缩短保持期；计数归零后延时恢复
{
  const { host } = createFakeHost()
  beginCanvasPaintLiteHold(host)
  assert.equal(host.getAttribute(CANVAS_PAINT_LITE_ATTR), 'true')
  touchCanvasPaintLite(host, 15)
  await sleep(60)
  assert.equal(host.getAttribute(CANVAS_PAINT_LITE_ATTR), 'true', '拖拽 hold 期间滚动 touch 不得触发恢复')
  beginCanvasPaintLiteHold(host)
  endCanvasPaintLiteHold(host, 15)
  await sleep(60)
  assert.equal(host.getAttribute(CANVAS_PAINT_LITE_ATTR), 'true', '还有一层 hold 时必须保持降级')
  endCanvasPaintLiteHold(host, 15)
  assert.equal(host.getAttribute(CANVAS_PAINT_LITE_ATTR), 'true', 'end 只安排恢复计时，不得同步摘属性')
  await sleep(70)
  assert.equal(host.getAttribute(CANVAS_PAINT_LITE_ATTR), null, '计数归零且延时结束后必须恢复')
}

// 1c) reset：卸载立即摘属性并清掉挂起的计时器，不污染下一个房间
{
  const { host } = createFakeHost()
  beginCanvasPaintLiteHold(host)
  endCanvasPaintLiteHold(host, 15)
  resetCanvasPaintLite(host)
  assert.equal(host.getAttribute(CANVAS_PAINT_LITE_ATTR), null, '卸载 reset 必须立即摘属性')
  beginCanvasPaintLiteHold(host)
  await sleep(60)
  assert.equal(host.getAttribute(CANVAS_PAINT_LITE_ATTR), 'true', 'reset 后重新 hold 不得被旧计时器摘掉')
  resetCanvasPaintLite(host)
}

// 1d) 多次 end 不会把计数压成负数导致后续 hold 失效
{
  const { host } = createFakeHost()
  endCanvasPaintLiteHold(host, 10)
  await sleep(40)
  beginCanvasPaintLiteHold(host)
  endCanvasPaintLiteHold(host, 10)
  await sleep(40)
  assert.equal(host.getAttribute(CANVAS_PAINT_LITE_ATTR), null, '多余 end 后单次 hold/end 仍能正常恢复')
}

// ============================================================
// 2) P3 farViewDetailBudget 淘汰语义真跑
// ============================================================
const farBudget = await loadBundled('../src/features/graph/GraphCanvas/nodes/KnowledgeCard/model/farViewDetailBudget.ts')
const {
  FAR_VIEW_DETAIL_MAX_ACTIVE,
  activeFarViewDetailCount,
  evictedFarViewDetailCount,
  acquireFarViewDetailLease,
  updateFarViewDetailPriority,
  resetFarViewDetailBudget,
} = farBudget

assert.equal(FAR_VIEW_DETAIL_MAX_ACTIVE, 96, '每 scope 远景完整骨架上限必须是 96')

// 2a) 填满 96：不淘汰
{
  resetFarViewDetailBudget()
  const scope = {}
  const demoted: string[] = []
  const releases: Array<() => void> = []
  for (let i = 1; i <= FAR_VIEW_DETAIL_MAX_ACTIVE; i += 1) {
    releases.push(acquireFarViewDetailLease(scope, `n${i}`, i, () => { demoted.push(`n${i}`) }))
  }
  assert.equal(activeFarViewDetailCount(scope), 96)
  assert.equal(activeFarViewDetailCount(), 96)
  assert.equal(evictedFarViewDetailCount(), 0)
  assert.equal(demoted.length, 0, '上限内不得淘汰任何卡片')

  // 2b) 第 97 张：淘汰 priority 最大（最远）的 n96
  const release97 = acquireFarViewDetailLease(scope, 'n97', 1, () => { demoted.push('n97') })
  assert.deepEqual(demoted, ['n96'], '超出上限必须淘汰距视口中心最远的卡片')
  assert.equal(activeFarViewDetailCount(scope), 96, '淘汰后表大小必须保持在上限')
  assert.equal(evictedFarViewDetailCount(), 1)
  release97()
  assert.equal(activeFarViewDetailCount(scope), 95)
  assert.equal(activeFarViewDetailCount(), 95)
  // 释放其余
  for (const release of releases) release()
  assert.equal(activeFarViewDetailCount(scope), 0, '全部释放后 scope 必须清空')
  assert.equal(activeFarViewDetailCount(), 0)
}

// 2c) 幂等 acquire：更新 priority / 回调；旧 release 不得删掉新租约
{
  resetFarViewDetailBudget()
  const scope = {}
  const calls: string[] = []
  const releaseOld = acquireFarViewDetailLease(scope, 'dup', 10, () => { calls.push('old') })
  const releaseNew = acquireFarViewDetailLease(scope, 'dup', 5, () => { calls.push('new') })
  assert.equal(activeFarViewDetailCount(scope), 1, '重复 acquire 同一节点不得占两个名额')
  releaseOld()
  assert.equal(activeFarViewDetailCount(scope), 1, '旧 release 不得删掉新租约')
  updateFarViewDetailPriority(scope, 'dup', 5000)
  updateFarViewDetailPriority(scope, 'missing', 1)
  const padding: Array<() => void> = []
  for (let i = 1; i < FAR_VIEW_DETAIL_MAX_ACTIVE; i += 1) {
    padding.push(acquireFarViewDetailLease(scope, `pad${i}`, i, () => { calls.push(`pad${i}`) }))
  }
  assert.equal(activeFarViewDetailCount(scope), FAR_VIEW_DETAIL_MAX_ACTIVE)
  const releaseOther = acquireFarViewDetailLease(scope, 'other', 1, () => { calls.push('other') })
  assert.deepEqual(calls, ['new'], 'update 后的 priority 生效，淘汰时调用最新回调')
  assert.equal(activeFarViewDetailCount(scope), FAR_VIEW_DETAIL_MAX_ACTIVE)
  releaseNew()
  releaseOther()
  for (const release of padding) release()
  assert.equal(activeFarViewDetailCount(scope), 0)
}

// 2d) 脏 priority：NaN / Infinity 归一为最大（优先淘汰），负数夹到 0
{
  resetFarViewDetailBudget()
  const scope = {}
  const demoted: string[] = []
  acquireFarViewDetailLease(scope, 'nan', Number.NaN, () => { demoted.push('nan') })
  acquireFarViewDetailLease(scope, 'normal', 0.5, () => { demoted.push('normal') })
  for (let i = 0; i < FAR_VIEW_DETAIL_MAX_ACTIVE - 2; i += 1) {
    acquireFarViewDetailLease(scope, `f${i}`, 0.1, () => { demoted.push(`f${i}`) })
  }
  acquireFarViewDetailLease(scope, 'newcomer', 0.01, () => { demoted.push('newcomer') })
  assert.deepEqual(demoted, ['nan'], 'NaN priority 必须按最远处理优先淘汰')

  resetFarViewDetailBudget()
  const scopeB = {}
  const demotedB: string[] = []
  acquireFarViewDetailLease(scopeB, 'neg', -100, () => { demotedB.push('neg') })
  acquireFarViewDetailLease(scopeB, 'p1', 0.1, () => { demotedB.push('p1') })
  for (let i = 0; i < FAR_VIEW_DETAIL_MAX_ACTIVE - 2; i += 1) {
    acquireFarViewDetailLease(scopeB, `g${i}`, 0.05, () => { demotedB.push(`g${i}`) })
  }
  acquireFarViewDetailLease(scopeB, 'newcomer', 0.01, () => { demotedB.push('newcomer') })
  assert.deepEqual(demotedB, ['p1'], '负数 priority 夹到 0 后不应先于更远节点被淘汰')
}

// 2e) scope 隔离：标签页之间互不挤占名额
{
  resetFarViewDetailBudget()
  const scopeA = {}
  const scopeB = {}
  const releasesA: Array<() => void> = []
  for (let i = 0; i < FAR_VIEW_DETAIL_MAX_ACTIVE; i += 1) {
    releasesA.push(acquireFarViewDetailLease(scopeA, `a${i}`, i, () => {}))
  }
  const releaseB = acquireFarViewDetailLease(scopeB, 'b0', 0, () => {})
  assert.equal(activeFarViewDetailCount(scopeA), 96)
  assert.equal(activeFarViewDetailCount(scopeB), 1)
  assert.equal(activeFarViewDetailCount(), 97)
  assert.equal(evictedFarViewDetailCount(), 0, '另一个 scope 的申请不得淘汰本 scope 租约')
  for (const release of releasesA) release()
  assert.equal(activeFarViewDetailCount(scopeA), 0)
  assert.equal(activeFarViewDetailCount(scopeB), 1)
  releaseB()
  assert.equal(activeFarViewDetailCount(), 0)
}

// 2f) 先摘表再回调：demote 内触发自己的 release 不得误删刚换上的新租约
{
  resetFarViewDetailBudget()
  const scope = {}
  let releaseVictim: (() => void) | null = null
  let victimDemotions = 0
  const demoted: string[] = []
  releaseVictim = acquireFarViewDetailLease(scope, 'victim', 1000, () => {
    victimDemotions += 1
    demoted.push('victim')
    releaseVictim?.()
  })
  for (let i = 1; i <= FAR_VIEW_DETAIL_MAX_ACTIVE - 1; i += 1) {
    acquireFarViewDetailLease(scope, `k${i}`, i, () => { demoted.push(`k${i}`) })
  }
  acquireFarViewDetailLease(scope, 'newcomer', 0.5, () => { demoted.push('newcomer') })
  assert.deepEqual(demoted, ['victim'])
  assert.equal(victimDemotions, 1, 'demote 回调只允许触发一次')
  assert.equal(activeFarViewDetailCount(scope), 96, 'demote 内 release 不得删掉 newcomer 租约')
}

// 2g) 纯 TS：farViewDetailBudget 零依赖；模块无 React / DOM
{
  resetFarViewDetailBudget()
  assert.equal(activeFarViewDetailCount(), 0)
  assert.equal(evictedFarViewDetailCount(), 0, 'reset 必须归零累计淘汰计数')
  const farSrc = await readSrc('src/features/graph/GraphCanvas/nodes/KnowledgeCard/model/farViewDetailBudget.ts')
  assert.ok(!/\bfrom\s+['"]/.test(farSrc) && !/\brequire\(/.test(farSrc), '远景预算必须是零依赖纯 TS，Node 才能真跑')
  assert.equal(/\.style\.|document\.|window\./.test(farSrc), false, '远景预算不得触碰 DOM')
}

// ============================================================
// 3) P0 静态契约：base.css / 手势 / 边箭头
// ============================================================
const paintLiteSrc = await readSrc('src/features/graph/GraphCanvas/model/canvasPaintLite.ts')
assert.ok(paintLiteSrc.includes('useSyncExternalStore(subscribe, getSnapshot, getSnapshot)'), 'marker 订阅必须走 useSyncExternalStore')
assert.equal(/\.style\./.test(paintLiteSrc), false, 'paint-lite 不得写任何内联样式（只切属性）')

const baseCss = await readSrc('src/styles/base.css')
for (const selector of [
  "[data-tm-node-stroke='true']",
  '[data-tm-node-body]',
  '[data-tm-node-body-static]',
  '[data-tm-node-title-leading]',
  '[data-tm-node-title-trailing]',
  '[data-tm-node-title-emojis]',
  '.react-flow__handle',
  '.react-flow__resize-control',
  '[data-tm-resize-label]',
]) {
  assert.ok(
    baseCss.includes(`.tm-canvas-scroll-host[data-tm-canvas-paint-lite='true'] ${selector}`),
    `base.css 缺少 paint-lite 规则：${selector}（必须挂在滚动宿主属性下，不能全局隐藏）`,
  )
}
assert.ok(
  baseCss.includes('.tm-canvas-scroll-host[data-tm-canvas-paint-lite=\'true\'] .react-flow__edgelabel-renderer{opacity:0!important}'),
  'paint-lite 必须隐藏边标签层',
)
assert.ok(baseCss.includes('opacity:0!important;box-shadow:none!important'), 'paint-lite 必须同时去 opacity 与 box-shadow')

const panGestureSrc = await readSrc('src/features/graph/GraphCanvas/model/useFixedCanvasPanGesture.ts')
assert.ok(panGestureSrc.includes("import {\n  beginCanvasPaintLiteHold,\n  endCanvasPaintLiteHold,\n  resetCanvasPaintLite,") || panGestureSrc.includes('beginCanvasPaintLiteHold,'),
  '拖拽手势必须引入 paint-lite 三函数')
assert.ok(panGestureSrc.includes('beginCanvasPaintLiteHold(host)'), '越过拖拽阈值必须开始 hold')
assert.ok(panGestureSrc.includes('if (session?.dragging) endCanvasPaintLiteHold(host)'), '拖拽结束必须释放 hold（仅限真实拖拽态）')
assert.ok(panGestureSrc.includes('resetCanvasPaintLite(host)'), '手势卸载必须 reset')
{
  const thresholdIdx = panGestureSrc.indexOf("host.setAttribute('data-tm-canvas-pan-dragging', 'true')")
  const beginIdx = panGestureSrc.indexOf('beginCanvasPaintLiteHold(host)')
  assert.ok(thresholdIdx > 0 && beginIdx > thresholdIdx && beginIdx - thresholdIdx < 400,
    'begin hold 必须和 data-tm-canvas-pan-dragging 同一处越过阈值分支')
}

const arrowSrc = await readSrc('src/features/graph/GraphCanvas/edges/edgeArrowMarkers.tsx')
assert.ok(arrowSrc.includes("import { useCanvasPaintLite } from '../model/canvasPaintLite'"), '边箭头必须订阅 paint-lite')
assert.ok(arrowSrc.includes('const paintLite = useCanvasPaintLite()'), '边箭头必须读取 paint-lite 快照')
assert.ok(arrowSrc.includes('if (specs.length === 0 || paintLite) return null'), '手势期必须不渲染 <marker>（引用失效即不画箭头）')

// ============================================================
// 4) P1 静态契约：尺寸缓存 / 标头脱离 React / transform 定位
// ============================================================
const frameSrc = await readSrc('src/features/graph/GraphCanvas/components/CanvasScrollFrame.tsx')
assert.ok(frameSrc.includes("import { resetCanvasPaintLite, touchCanvasPaintLite } from '../model/canvasPaintLite'"))
assert.ok(frameSrc.includes('const hostSizeRef = useRef({ width: 0, height: 0 })'), '宿主尺寸必须按 ref 缓存')
assert.ok(frameSrc.includes('const readHostSize = useCallback((host: HTMLElement)'), '必须有统一 readHostSize 读取入口')
assert.ok(frameSrc.includes('if (cached.width === 0 && cached.height === 0) {'), '仅 0x0 兜底时才读一次真实尺寸')
assert.ok(frameSrc.includes('const observer = new ResizeObserver(measure)'), 'ResizeObserver 仍是唯一常规 DOM 读点')
assert.ok(frameSrc.includes('hostSizeRef.current.width = next.width') && frameSrc.includes('hostSizeRef.current.height = next.height'),
  'ResizeObserver 回调必须回写尺寸缓存')

{
  // 全文件 clientWidth / clientHeight 读取只允许两处：readHostSize 兜底 + ResizeObserver measure
  const widthReads = (frameSrc.match(/\.clientWidth/g) || []).length
  const heightReads = (frameSrc.match(/\.clientHeight/g) || []).length
  assert.equal(widthReads, 2, `CanvasScrollFrame 只允许 readHostSize 兜底与 measure 读 clientWidth（实际 ${widthReads} 处）`)
  assert.equal(heightReads, 2, `CanvasScrollFrame 只允许 readHostSize 兜底与 measure 读 clientHeight（实际 ${heightReads} 处）`)
}
{
  const start = frameSrc.indexOf('const syncFromScroll = useCallback')
  const end = frameSrc.indexOf('const applyLegalViewport = useCallback')
  assert.ok(start > 0 && end > start, '必须仍能定位 syncFromScroll 函数体')
  const body = frameSrc.slice(start, end)
  assert.equal(/\.client(Width|Height)/.test(body), false, 'syncFromScroll 每帧路径不得读 clientWidth/clientHeight')
  assert.ok(body.includes('const size = readHostSize(host)'), 'syncFromScroll 必须复用尺寸缓存')
  assert.ok(body.includes('touchCanvasPaintLite(host)'), 'syncFromScroll 必须刷新 paint-lite')
  assert.ok(body.includes('panZoom.syncViewport(next)'), 'scroll → transform 同步通道契约不变')
}
{
  const start = frameSrc.indexOf('const applySpacerSize = useCallback')
  const end = frameSrc.indexOf('const scheduleLegalViewport = useCallback')
  assert.ok(start > 0 && end > start, '必须仍能定位 applySpacerSize 函数体')
  const body = frameSrc.slice(start, end)
  assert.equal(/\.client(Width|Height)/.test(body), false, 'applySpacerSize 不得再读 clientWidth/clientHeight')
  assert.ok(body.includes('const size = readHostSize(host)'), 'applySpacerSize 必须复用尺寸缓存')
}
{
  const start = frameSrc.indexOf('function publishRulerState(')
  const end = frameSrc.indexOf('interface CanvasScrollFrameProps')
  assert.ok(start > 0 && end > start, '必须仍能定位 publish* 函数区')
  const body = frameSrc.slice(start, end)
  assert.equal(/\.client(Width|Height)/.test(body), false, 'publishRulerState / publishScrollbarState 不得读宿主尺寸')
  assert.ok(body.includes('publishRulerState(host, size, zoom, ruler)'), 'publishFrameState 必须把缓存尺寸传给标尺')
  assert.ok(body.includes('publishScrollbarState(host, size, bounds, zoom, ruler)'), 'publishFrameState 必须把缓存尺寸传给滚动条')
  assert.ok(frameSrc.includes('function publishRulerState(\n  host: HTMLElement,\n  size: { width: number; height: number },'),
    'publishRulerState 必须以 size 为参数')
  assert.ok(frameSrc.includes('function publishScrollbarState(\n  host: HTMLElement,\n  size: { width: number; height: number },'),
    'publishScrollbarState 必须以 size 为参数')
}
assert.ok(frameSrc.includes('if (host) resetCanvasPaintLite(host)'), '外壳卸载必须 reset paint-lite')
assert.ok(frameSrc.includes('publishFrameState(host, readHostSize(host), boundsRef.current'),
  '标头开关切换必须复用尺寸缓存')

const rulerRuntimeSrc = await readSrc('src/features/graph/GraphCanvas/model/canvasRulerRuntime.ts')
assert.ok(rulerRuntimeSrc.includes('export function subscribeCanvasRuler(listener: () => void): () => void'),
  '标尺运行时必须暴露低频订阅通道')
assert.ok(rulerRuntimeSrc.includes('export function getCanvasRulerSnapshot(): CanvasRulerSnapshot'),
  '标尺运行时必须暴露同步快照读取')

const headersSrc = await readSrc('src/features/graph/GraphCanvas/components/CanvasRulerHeaders.tsx')
assert.equal(headersSrc.includes('useCanvasRuler('), false, '标头组件不得再订阅 useCanvasRuler 触发每帧 React 重渲染')
assert.ok(headersSrc.includes('subscribeCanvasRuler(syncRulerNow)'), '标头必须订阅 rAF 合并通道并直接写 DOM')
assert.ok(headersSrc.includes('getCanvasRulerSnapshot()'), '标头同步入口必须读快照')
assert.ok(headersSrc.includes('computeCanvasRulerAxis(') && headersSrc.includes('formatColumnLabel') && headersSrc.includes('formatRowLabel'),
  '标头刻度计算必须继续复用领域纯函数')
assert.ok(headersSrc.includes('translate3d('), '刻度带位置必须走 transform: translate3d')
assert.equal(headersSrc.includes('.style.left'), false, '刻度带不得写 style.left（会标脏布局）')
assert.equal(headersSrc.includes('.style.top'), false, '刻度带不得写 style.top（会标脏布局）')
assert.ok(headersSrc.includes("setAttrIfChanged(columnHost, 'data-tm-canvas-ruler-step'"), '标头语义属性必须仍写入')
assert.ok(headersSrc.includes('data-tm-canvas-ruler-column') && headersSrc.includes('data-tm-canvas-ruler-row') && headersSrc.includes('data-tm-canvas-ruler-corner'),
  '标头语义宿主必须保留')

const controlsCss = await readSrc('src/styles/controls.css')
{
  const start = controlsCss.indexOf('.tm-canvas-ruler-band {')
  const end = controlsCss.indexOf('}', start)
  assert.ok(start > 0 && end > start, 'controls.css 必须保留 .tm-canvas-ruler-band 基础规则')
  const rule = controlsCss.slice(start, end)
  assert.ok(rule.includes('left: 0;') && rule.includes('top: 0;'), '刻度带基础定位必须固定 left/top 为 0')
  assert.ok(rule.includes('position: absolute;'), '刻度带必须仍脱离文档流绝对定位')
}
{
  const colStart = controlsCss.indexOf('.tm-canvas-ruler-column > .tm-canvas-ruler-band {')
  const colEnd = controlsCss.indexOf('}', colStart)
  assert.ok(colStart > 0 && colEnd > colStart)
  assert.ok(controlsCss.slice(colStart, colEnd).includes('height: 100%;'), '列标刻度带高度必须交给 CSS 100%')
  const rowStart = controlsCss.indexOf('.tm-canvas-ruler-row > .tm-canvas-ruler-band {')
  const rowEnd = controlsCss.indexOf('}', rowStart)
  assert.ok(rowStart > 0 && rowEnd > rowStart)
  assert.ok(controlsCss.slice(rowStart, rowEnd).includes('width: 100%;'), '行号刻度带宽度必须交给 CSS 100%')
}

// ============================================================
// 5) P2 静态契约：inputBus 被动捕获
// ============================================================
const busSrc = await readSrc('src/shared/input/inputBus.ts')
assert.ok(busSrc.includes("const PASSIVE_CAPTURE_TYPES: readonly InputEventType[] = ['wheel', 'scroll', 'resize']"),
  'wheel / scroll / resize 必须单列为被动捕获类型')
assert.ok(busSrc.includes("target.addEventListener(type, (event) => dispatchInput(type, event), { capture: true, passive: true })"),
  '被动捕获类型必须以 { capture: true, passive: true } 注册')
assert.ok(busSrc.includes('if (preventDefault && !PASSIVE_TYPE_SET.has(type)) event.preventDefault()'),
  '被动通道不得调用 preventDefault（浏览器会告警且无效）')
assert.ok(busSrc.includes('target.addEventListener(type, (event) => dispatchInput(type, event), true)'),
  '非被动捕获监听的旧字面量必须保留（verify-overlay-dismiss 断言锁定）')
{
  const start = busSrc.indexOf('const captureTypes: InputEventType[] = [')
  const end = busSrc.indexOf(']', start)
  assert.ok(start > 0 && end > start, '必须仍能定位 captureTypes 列表')
  const list = busSrc.slice(start, end)
  for (const type of ['wheel', 'scroll', 'resize']) {
    assert.equal(list.includes(`'${type}'`), false, `${type} 不得再放进非被动捕获列表`)
  }
}

// ============================================================
// 6) P3 静态契约：KnowledgeCard 远景骨架分支
// ============================================================
const cardSrc = await readSrc('src/features/graph/GraphCanvas/nodes/KnowledgeCard/KnowledgeCard.tsx')
assert.ok(cardSrc.includes("import { acquireFarViewDetailLease } from './model/farViewDetailBudget'"), '卡片必须引入远景预算')
assert.ok(cardSrc.includes('const budgetKey = isMinimalDetail && !visuallySelected && !isConnectTarget && !isConnectSource'),
  '只有 L2 且非选中 / 非连线态才占预算名额')
assert.ok(cardSrc.includes('acquireFarViewDetailLease(flowStore, budgetKey, priority, demoteCard)'),
  '优先级必须按距视口中心距离计算，scope 用本标签页 flowStore')
assert.ok(cardSrc.includes('if (budgetSkeleton) {'), '必须有被淘汰后的骨架早退分支')
{
  const start = cardSrc.indexOf('if (budgetSkeleton) {')
  const end = cardSrc.indexOf('\n  return (', start)
  assert.ok(start > 0 && end > start, '必须仍能定位骨架分支')
  const branch = cardSrc.slice(start, end)
  assert.ok(branch.includes('data-tm-card-anchor="true"') && branch.includes('data-tm-glyph-layer="true"'),
    '骨架壳必须保留锚点壳与视觉壳语义宿主')
  assert.ok(branch.includes('data-tm-node-budget-skeleton="true"'), '骨架壳必须暴露 data-tm-node-budget-skeleton')
  assert.ok(branch.includes('onPointerDownCapture={selectNode}'), '骨架壳必须仍可点选')
  assert.equal(/<NodeHeader|<Handle|<NodeResizer|data-tm-node-stroke/.test(branch), false,
    '骨架壳不得挂标题 / 描边 / Handle / 缩放控件')
}

// ============================================================
// 7) 总入口登记
// ============================================================
const verifyAllSrc = await readFile(new URL('./verify-all.mjs', import.meta.url), 'utf-8')
assert.ok(verifyAllSrc.includes("'verify:canvas:frame-performance'"), 'verify:canvas:frame-performance 必须登记进 verify-all STEPS')
const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf-8'))
assert.ok(typeof pkg.scripts['verify:canvas:frame-performance'] === 'string', 'package.json 必须登记 verify:canvas:frame-performance')

console.log(
  `CANVAS_FRAME_PERFORMANCE_VERIFIED: paint-lite ${CANVAS_PAINT_LITE_RESTORE_MS}ms 恢复 · 宿主尺寸缓存 0 热帧读取 · 标头脱离 React + translate3d · wheel/scroll/resize passive · 远景硬预算 ${FAR_VIEW_DETAIL_MAX_ACTIVE}/scope`,
)
