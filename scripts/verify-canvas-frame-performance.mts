/**
 * 画布帧性能契约验证：真实 DOM 直出 + 静态契约。
 *
 * 跑法：npm run verify:canvas:frame-performance
 *
 * 锁住四层：
 *  P0 真实 DOM 直出（手势期不得替换/隐藏画布视觉层）：
 *     - base.css / controls.css 不得再出现 paint-lite / projection 隐藏规则；
 *     - CanvasProjectionLayer / canvasProjectionModel / canvasPaintLite 必须已移除；
 *     - CanvasScrollFrame / 平移手势 / EdgeArrowMarkerDefs 不得再切换手势降级；
 *     - 缩放期间不得用 isViewportZooming 强制降级节点细节，节点细节只由 zoom 档位决定。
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
import { existsSync } from 'node:fs'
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

// 2h) 视口平移后，被淘汰但更靠近中心的卡片必须能恢复（不永久骨架化）
{
  resetFarViewDetailBudget()
  const scope: Record<string, unknown> = {}
  let transform: [number, number, number] = [0, 0, 1]
  const nodeLookup = new Map<string, unknown>()
  nodeLookup.set('far', { internals: { positionAbsolute: { x: 500, y: 500 }, userNode: { measured: { width: 10, height: 10 } } } })
  for (let i = 1; i <= FAR_VIEW_DETAIL_MAX_ACTIVE; i += 1) {
    nodeLookup.set(`near${i}`, { internals: { positionAbsolute: { x: 100000 + i, y: 0 }, userNode: { measured: { width: 10, height: 10 } } } })
  }
  const listeners: Array<(next: unknown, prev: unknown) => void> = []
  scope.getState = () => ({ transform, width: 1000, height: 1000, nodeLookup })
  scope.subscribe = (listener: (next: unknown, prev: unknown) => void) => {
    listeners.push(listener)
    return () => {
      const index = listeners.indexOf(listener)
      if (index >= 0) listeners.splice(index, 1)
    }
  }
  let restored = 0
  const releases: Array<() => void> = []
  const releaseFar = acquireFarViewDetailLease(scope, 'far', 1000, () => {}, {
    restore: () => { restored += 1 }, width: 10, height: 10,
  })
  releases.push(releaseFar)
  for (let i = 1; i < FAR_VIEW_DETAIL_MAX_ACTIVE; i += 1) {
    releases.push(acquireFarViewDetailLease(scope, `near${i}`, i, () => {}, { width: 10, height: 10 }))
  }
  releases.push(acquireFarViewDetailLease(scope, `near${FAR_VIEW_DETAIL_MAX_ACTIVE}`, 1, () => {}, { width: 10, height: 10 }))
  assert.equal(activeFarViewDetailCount(scope), FAR_VIEW_DETAIL_MAX_ACTIVE)
  assert.equal(restored, 0, '刚被淘汰时不应立刻恢复')
  const prevState = (scope.getState as () => unknown)()
  transform = [1, 0, 1]
  const nextState = (scope.getState as () => unknown)()
  for (const listener of listeners.slice()) listener(nextState, prevState)
  await sleep(30)
  assert.equal(restored, 1, '视口平移后靠近中心的被淘汰卡片必须恢复')
  assert.equal(activeFarViewDetailCount(scope), FAR_VIEW_DETAIL_MAX_ACTIVE)
  for (const release of releases) release()
  assert.equal(activeFarViewDetailCount(scope), 0)
}

// 2i) React Flow useStoreApi() 每次返回新包装对象：共享底层 getState 时必须归一到同一预算域
{
  resetFarViewDetailBudget()
  let subscribeCalls = 0
  const sharedGetState = () => ({ transform: [0, 0, 1], width: 1000, height: 1000, nodeLookup: new Map<string, unknown>() })
  const sharedSubscribe = () => {
    subscribeCalls += 1
    return () => {}
  }
  const wrapper = () => ({ getState: sharedGetState, setState: () => {}, subscribe: sharedSubscribe })
  const demoted: string[] = []
  const releases: Array<() => void> = []
  for (let i = 1; i <= FAR_VIEW_DETAIL_MAX_ACTIVE; i += 1) {
    releases.push(acquireFarViewDetailLease(wrapper(), `w${i}`, i, () => { demoted.push(`w${i}`) }))
  }
  const extraWrapper = wrapper()
  const releaseExtra = acquireFarViewDetailLease(extraWrapper, 'w-extra', 1, () => { demoted.push('w-extra') })
  assert.equal(activeFarViewDetailCount(extraWrapper), FAR_VIEW_DETAIL_MAX_ACTIVE)
  assert.deepEqual(demoted, ['w-extra'], '名额已满且新卡片并不更近时必须直接进入等待表，不得抢走活跃名额或触发骨架 DOM 抖动')
  assert.equal(subscribeCalls, 1, '同一底层 store 只允许挂一份 transform 订阅（不得每卡片各挂一份）')
  releaseExtra()
  for (const release of releases) release()
  assert.equal(activeFarViewDetailCount(extraWrapper), 0)
}

// ============================================================
// 3) 静态契约：真实 DOM 直出（手势期不得隐藏任何画布视觉层）
// ============================================================
const baseCss = await readSrc('src/styles/base.css')
assert.equal(baseCss.includes('data-tm-canvas-paint-lite'), false, 'base.css 不得再按手势隐藏节点内容')
assert.equal(baseCss.includes('data-tm-canvas-projection'), false, 'base.css 不得再按手势隐藏整层 DOM')
assert.ok(baseCss.includes('.react-flow__viewport{\n  will-change:transform;'), '画布视口必须保留 GPU 合成层')

const realDomControlsCss = await readSrc('src/styles/controls.css')
assert.equal(realDomControlsCss.includes('.tm-canvas-projection'), false, 'controls.css 不得保留投影画布样式')

const panGestureSrc = await readSrc('src/features/graph/GraphCanvas/model/useFixedCanvasPanGesture.ts')
assert.equal(/canvasPaintLite|beginCanvasPaintLiteHold|endCanvasPaintLiteHold|resetCanvasPaintLite/.test(panGestureSrc), false,
  '平移手势不得再切换 paint-lite / 投影状态')
assert.ok(panGestureSrc.includes("host.setAttribute('data-tm-canvas-pan-dragging', 'true')"), '平移手势仍须维护拖拽态属性')

const arrowSrc = await readSrc('src/features/graph/GraphCanvas/edges/edgeArrowMarkers.tsx')
assert.equal(arrowSrc.includes('useCanvasPaintLite'), false, '边箭头不得在手势期卸载 marker')
assert.ok(arrowSrc.includes('if (specs.length === 0) return null'), '仅在没有箭头定义时卸载 marker')

const projectionPaths = [
  'src/features/graph/GraphCanvas/components/CanvasProjectionLayer.tsx',
  'src/features/graph/GraphCanvas/model/canvasProjectionModel.ts',
  'src/features/graph/GraphCanvas/model/canvasPaintLite.ts',
]
for (const rel of projectionPaths) {
  assert.equal(existsSync(new URL(`../${rel}`, import.meta.url)), false, `投影/降级模块应已移除: ${rel}`)
}
const uiStoreSrc = await readSrc('src/stores/graphUiStore.ts')
assert.equal(uiStoreSrc.includes('isViewportZooming'), false, '缩放期间不得再强制降低节点细节档位')
const cardModelSrc = await readSrc('src/features/graph/GraphCanvas/nodes/KnowledgeCard/model/useKnowledgeCardModel.ts')
assert.equal(cardModelSrc.includes('zoomDegradedDuringZoom'), false, '卡片模型不得在缩放手势中切换低细节渲染')
const cardViewSrc = await readSrc('src/features/graph/GraphCanvas/nodes/KnowledgeCard/KnowledgeCard.tsx')
assert.ok(cardViewSrc.includes('const detailLevel = detailLevelForCanvasTier(canvasDetailTier)'),
  '节点细节档位只能由镜头 zoom 档位决定，不随手势临场切换')

// ============================================================
// 4) P1 静态契约：尺寸缓存 / 标头脱离 React / transform 定位
// ============================================================
const frameSrc = await readSrc('src/features/graph/GraphCanvas/components/CanvasScrollFrame.tsx')
assert.equal(frameSrc.includes('CanvasProjectionLayer'), false, '画布外壳不得再挂投影层')
assert.equal(/CanvasPaintLite/.test(frameSrc), false, '画布外壳不得再驱动手势绘制降级')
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
  assert.equal(body.includes('CanvasPaintLite'), false, 'syncFromScroll 不得再触发 paint-lite')
  assert.ok(body.includes('applyVisualViewport(next)') && body.includes('flushVisualToStore()')
    && body.includes('publishVisualState(tabId, size, next'), 'scroll 每帧必须直写视觉 transform，store 仅低频同步')
  assert.ok(frameSrc.includes('panZoom.syncViewport(visual)') && frameSrc.includes('store.setState({ transform })'),
    '低频 store 同步仍必须经 d3 syncViewport + store.setState，保持事件与同步语义')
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
  assert.ok(body.includes('publishRulerState(host, size, zoom, ruler, offset)')
    && body.includes('publishScrollbarState(host, size, bounds, zoom, ruler, offset)'),
    'publishFrameState 必须把缓存尺寸与逻辑 scroll offset 传给标尺 / 滚动条')
  assert.ok(frameSrc.includes('function publishRulerState(\n  host: HTMLElement,\n  size: { width: number; height: number },'),
    'publishRulerState 必须以 size 为参数')
  assert.ok(frameSrc.includes('function publishScrollbarState(\n  host: HTMLElement,\n  size: { width: number; height: number },'),
    'publishScrollbarState 必须以 size 为参数')
}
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
assert.ok(headersSrc.includes("setAttrIfChanged(host, 'data-tm-canvas-ruler-step'")
  && headersSrc.includes("data-tm-canvas-ruler-offset"), '标头语义属性必须仍写入')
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
  const trackStart = controlsCss.indexOf('.tm-canvas-ruler-track {')
  const trackEnd = controlsCss.indexOf('}', trackStart)
  assert.ok(trackStart > 0 && trackEnd > trackStart, 'controls.css 必须登记 .tm-canvas-ruler-track')
  const trackRule = controlsCss.slice(trackStart, trackEnd)
  assert.ok(trackRule.includes('will-change: transform;'), '标尺轨迹必须独立合成层，平移只走合成')
  const colStart = controlsCss.indexOf('.tm-canvas-ruler-column > .tm-canvas-ruler-track > .tm-canvas-ruler-band {')
  const colEnd = controlsCss.indexOf('}', colStart)
  assert.ok(colStart > 0 && colEnd > colStart, '列标刻度带规则必须挂在轨迹层下')
  assert.ok(controlsCss.slice(colStart, colEnd).includes('height: 100%;'), '列标刻度带高度必须交给 CSS 100%')
  const rowStart = controlsCss.indexOf('.tm-canvas-ruler-row > .tm-canvas-ruler-track > .tm-canvas-ruler-band {')
  const rowEnd = controlsCss.indexOf('}', rowStart)
  assert.ok(rowStart > 0 && rowEnd > rowStart, '行号刻度带规则必须挂在轨迹层下')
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
assert.ok(cardSrc.includes("from './model/farViewDetailBudget'")
  && cardSrc.includes('acquireFarViewDetailLease') && cardSrc.includes('updateFarViewDetailPriority'),
  '卡片必须引入远景预算（acquire + priority 更新）')
assert.ok(cardSrc.includes('const budgetKey = isMinimalDetail && !visuallySelected && !isConnectTarget && !isConnectSource'),
  '只有 L2 且非选中 / 非连线态才占预算名额')
assert.ok(cardSrc.includes('acquireFarViewDetailLease(flowStore, budgetKey, computeBudgetPriority(')
  && cardSrc.includes('restore: restoreCard'),
  '优先级必须按距视口中心距离计算，scope 用本标签页 flowStore，并登记恢复回调')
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
  assert.ok(branch.includes('{nodeHandleElements}'), '骨架壳必须保留 Handle 供 React Flow 测量连线端点')
  assert.equal(/<NodeHeader|<NodeResizer|data-tm-node-stroke/.test(branch), false,
    '骨架壳不得挂标题 / 描边 / 缩放控件')
}

// ============================================================
// 6.5) 静态契约：真实 DOM 直出接线
// ============================================================
assert.equal(frameSrc.includes('CanvasProjectionLayer'), false, '画布外壳不得挂载投影层')
assert.equal(/touchCanvasPaintLite|resetCanvasPaintLite/.test(frameSrc), false, '滚轮/滚动同步不得再触发 paint-lite')
assert.ok(frameSrc.includes('syncingFromScrollRef.current = true')
  && frameSrc.includes('if (syncingFromScrollRef.current) return'),
  'scroll → transform 自己写 store 时必须跳过 store.subscribe 的重复收敛/发布')
assert.ok(frameSrc.includes('<FixedCanvasZoomControl />'), '缩放控件仍保持挂载')
assert.ok(baseCss.includes('.react-flow__node{\n  contain:layout style;\n}'),
  '节点 DOM 必须有 layout/style containment，避免内部挂载向整层扩散布局/样式计算')
const graphCanvasSrc = await readSrc('src/features/graph/GraphCanvas/GraphCanvas.tsx')
assert.ok(graphCanvasSrc.includes('useCanvasVisibilityWindow(tabId')
  && graphCanvasSrc.includes('nodes={visibilityWindow.nodes as Node[]}')
  && graphCanvasSrc.includes('allNodes={nodes as Node[]}')
  && !graphCanvasSrc.includes('onlyRenderVisibleElements'),
  '画布必须用可见性窗口批量驱动节点渲染，并传全量 allNodes 供多选拖拽；不得再传 NativeFlow 不支持的 onlyRenderVisibleElements')
assert.ok(graphCanvasSrc.includes('computeHiddenNodeBorderSides(visibilityWindow.nodes as Node[])'),
  '节点公共边融合必须只在池窗口内已挂载节点之间判定（避免未挂载邻居裁空可见边，也避免整图 O(N) 重算）')
assert.ok(graphCanvasSrc.includes('<CanvasGridBackground')
  && !graphCanvasSrc.includes('<Background'), '背景必须使用直写 DOM 的 CanvasGridBackground，不每帧走 React 重渲染')
const gridBackgroundSrc = await readSrc('src/features/graph/GraphCanvas/components/CanvasGridBackground.tsx')
assert.ok(gridBackgroundSrc.includes('subscribeVisualViewport(')
  && gridBackgroundSrc.includes("pattern.setAttribute('patternTransform'"),
  '格线 pattern 必须在视觉视口订阅回调里直写 DOM')
const viewportRuntimeSrc = await readSrc('src/features/graph/GraphCanvas/model/canvasViewportRuntime.ts')
assert.ok(viewportRuntimeSrc.includes('export function publishVisualViewport(scope: string')
  && viewportRuntimeSrc.includes('export function subscribeVisualViewport(scope: string')
  && viewportRuntimeSrc.includes('export function getVisualViewport(scope: string'),
  '视觉视口通道必须按 scope（tabId）隔离并提供发布 / 订阅 / 快照')
const visibilityWindowSrc = await readSrc('src/features/graph/GraphCanvas/model/useCanvasVisibilityWindow.ts')
assert.ok(visibilityWindowSrc.includes('CANVAS_VISIBILITY_WINDOW_MARGIN_RATIO = 0.06')
  && visibilityWindowSrc.includes('CANVAS_VISIBILITY_POOL_MARGIN_RATIO = 0.2')
  && visibilityWindowSrc.includes('subscribeVisualViewport(scope,')
  && visibilityWindowSrc.includes('poolRectRef.current'),
  '可见性窗口必须分池窗口（React 挂载）/ 可见窗口（边挂载 + 节点 visibility）两层，按 scope 订阅视觉视口')
assert.ok(visibilityWindowSrc.includes('CANVAS_VISIBILITY_POOL_MARGIN_RATIO > CANVAS_VISIBILITY_WINDOW_MARGIN_RATIO')
  || visibilityWindowSrc.includes('if (!node.hidden && intersects(box, poolRect)) include.add(node.id)'),
  '池窗口必须大于可见窗口：节点按池窗口挂载，可见性由 canvasNodePoolVisibility 按可见窗口直写')
assert.equal(visibilityWindowSrc.includes('CANVAS_VISIBILITY_WINDOW_STEP_RATIO'), false,
  '分片推进已回退（A/B 未证明收益且存在 transition 饿死风险）：不得再按帧推进窗口')
assert.ok(visibilityWindowSrc.includes('const include = new Set<string>()')
  && visibilityWindowSrc.includes('const union: NodeBox')
  && visibilityWindowSrc.includes('startTransition(() => setPoolRect(nextPool))')
  && visibilityWindowSrc.includes('setQueryRect(nextQuery)')
  && visibilityWindowSrc.includes('queryRect,')
  && visibilityWindowSrc.includes('poolRect,'),
  '可见性窗口必须节点池（transition 换批）与边窗口（同步换批）解耦提交，并同时下发 poolRect / queryRect')
assert.ok(visibilityWindowSrc.includes('left - padX < cachedPool.left')
  && visibilityWindowSrc.includes('top - padY < cachedPool.top')
  && visibilityWindowSrc.includes('intersects(union, poolRect)'),
  '池窗口必须包住可见边窗外扩，跨池边端点按池窗口纳入，避免边窗口换批抖动节点挂载或漏边')
assert.ok(visibilityWindowSrc.includes('function readInitialVisibilityRects(scope: string)')
  && visibilityWindowSrc.includes('const [initialRects] = useState')
  && visibilityWindowSrc.includes('if (!poolRect) return EMPTY_WINDOWED_NODES'),
  '首帧必须从当前视觉视口同步推导池/可见窗口；视觉视口未发布时渲染空集合，绝不回退全量 nodes 首屏挂载')
const nodePoolSrc = await readSrc('src/features/graph/GraphCanvas/model/canvasNodePoolVisibility.ts')
assert.ok(nodePoolSrc.includes('getCanvasVisibleWorldRect')
  && nodePoolSrc.includes("from './useCanvasVisibilityWindow'"),
  '节点可见窗口必须复用窗口模块的可视世界矩形口径（与边窗口同源，避免节点与边可见性错配）')
assert.ok(nodePoolSrc.includes("entry.element.style.visibility = visible ? '' : 'hidden'"),
  '池内窗口外节点必须用 visibility:hidden（display:none 会让 offsetWidth 归零导致误判）')
assert.ok(nodePoolSrc.includes('Number.isFinite(inlineWidth) ? inlineWidth : element.offsetWidth'),
  '重建缓存必须优先读内联 style 尺寸（offsetWidth 会强制同步布局）')
assert.ok(nodePoolSrc.includes('useLayoutEffect(() => {')
  && nodePoolSrc.includes('refreshEntryGeometry(entry)')
  && nodePoolSrc.includes('widthRaw === entry.widthRaw && heightRaw === entry.heightRaw')
  && nodePoolSrc.includes("transformRaw !== entry.transformRaw"),
  '节点池可见性必须在 layout effect 绘制前完成隐藏，并按内联 transform / 宽高字符串变化增量刷新缓存几何')
assert.ok(graphCanvasSrc.includes('useCanvasNodePoolVisibility(tabId, containerRef, visibilityWindow.poolRect)'),
  '画布必须挂上节点池可见性订阅')
assert.ok(frameSrc.includes('applyVisualViewport(next)') && frameSrc.includes('flushVisualToStore()')
  && frameSrc.includes("host.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true })")
  && frameSrc.includes('scrollSettleTimerRef'),
  '平移必须每帧直写视觉 transform，交互前 / 漂移超阈值 / 停止后低频同步 store')
assert.ok(frameSrc.includes('registerVisualScrollApplier(tabId')
  && frameSrc.includes('applyVisualScrollOffset') && frameSrc.includes('logicalScrollRef')
  && frameSrc.includes('const shiftHorizontal = event.shiftKey && event.deltaX === 0'),
  '拖拽 / 滚轮 / 滚动条必须走视觉滚动入口；普通滚轮在捕获阶段转成视觉滚动')
assert.ok(panGestureSrc.includes('getVisualScrollApplier') && panGestureSrc.includes('applier.scrollTo(')
  && panGestureSrc.includes('applier?.flush()') && panGestureSrc.includes('readScrollOffset()'),
  '平移手势必须优先走视觉滚动 applier，手势结束 flush 一次回写 host scroll / store')
const scrollbarSrc = await readSrc('src/features/graph/GraphCanvas/components/CanvasOverlayScrollbars.tsx')
assert.ok(scrollbarSrc.includes('getVisualScrollApplier(tabId)')
  && scrollbarSrc.includes('writeAxisScroll') && scrollbarSrc.includes('getVisualScrollApplier(tabId)?.flush()'),
  '滚动条拖拽 / 轨道点击必须走视觉滚动 applier，不每帧写 host scroll')
assert.ok(scrollbarSrc.includes('translate3d(')
  && !scrollbarSrc.includes('el.style.top = `${thumb.offset}px`'),
  '滑块位移必须走 transform（不每帧写 top/left 触发布局）')
assert.ok(panGestureSrc.includes('requestAnimationFrame(applyPendingScroll)')
  && panGestureSrc.includes('scheduleScroll(session.startLeft - dx'),
  '拖拽平移必须按 rAF 合并 pointermove 写入 scrollLeft/Top')
const viewportGestureSrc = await readSrc('src/features/graph/GraphCanvas/model/useGraphCanvasModel.parts/useCanvasViewportGesture.ts')
assert.equal(viewportGestureSrc.includes('setLodZoom') || viewportGestureSrc.includes('lodZoom'), false,
  '缩放不得再维护无消费方的 lodZoom/lodTier React 状态（跨 2% 台阶会整树重渲染）')
assert.equal(viewportGestureSrc.includes('setViewportZooming'), false, '缩放不得在每帧/阈值写全局 React 降级状态')

// ============================================================
// 7) 总入口登记
// ============================================================
const verifyAllSrc = await readFile(new URL('./verify-all.mjs', import.meta.url), 'utf-8')
assert.ok(verifyAllSrc.includes("'verify:canvas:frame-performance'"), 'verify:canvas:frame-performance 必须登记进 verify-all STEPS')
const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf-8'))
assert.ok(typeof pkg.scripts['verify:canvas:frame-performance'] === 'string', 'package.json 必须登记 verify:canvas:frame-performance')

console.log(
  `CANVAS_FRAME_PERFORMANCE_VERIFIED: 真实 DOM 直出（无 paint-lite / 手势投影）· 宿主尺寸缓存 0 热帧读取 · 标头脱离 React + translate3d · wheel/scroll/resize passive · 远景硬预算 ${FAR_VIEW_DETAIL_MAX_ACTIVE}/scope`,
)
