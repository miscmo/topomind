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
 *  P0-2 相机手势 Canvas2D 投影：
 *     - canvasPaintLite 单宿主激活订阅（多 tab 隔离、重复 touch 不重复通知）；
 *     - canvasProjectionModel 真跑：场景构建 / 贴边裁剪 / xyflow 同口径边可见性 / 格线原点；
 *     - CanvasProjectionLayer 仅在首帧绘制完成后挂 data-tm-canvas-projection，
 *       pointerdown 同步恢复 DOM，节点外框保留命中盒；静止态画布隐藏；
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
  isCanvasPaintLiteActive,
  subscribeCanvasPaintLiteHost,
  isHostCanvasPaintLiteActive,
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

// 1e) 多宿主隔离：一个宿主 reset 不得清掉另一个仍在手势中的宿主的全局 lite 状态
{
  const { host: hostA } = createFakeHost()
  const { host: hostB } = createFakeHost()
  beginCanvasPaintLiteHold(hostA)
  beginCanvasPaintLiteHold(hostB)
  assert.equal(isCanvasPaintLiteActive(), true)
  resetCanvasPaintLite(hostA)
  assert.equal(hostA.getAttribute(CANVAS_PAINT_LITE_ATTR), null)
  assert.equal(hostB.getAttribute(CANVAS_PAINT_LITE_ATTR), 'true')
  assert.equal(isCanvasPaintLiteActive(), true, '另一个宿主仍在手势中时必须保持 lite')
  resetCanvasPaintLite(hostB)
  assert.equal(isCanvasPaintLiteActive(), false)
}

// 1f) 单宿主订阅：投影层必须只收到「本宿主」的激活 / 释放通知，且重复 touch 不重复通知
{
  const { host: hostA } = createFakeHost()
  const { host: hostB } = createFakeHost()
  let eventsA = 0
  let eventsB = 0
  const unsubA = subscribeCanvasPaintLiteHost(hostA, () => { eventsA += 1 })
  const unsubB = subscribeCanvasPaintLiteHost(hostB, () => { eventsB += 1 })
  assert.equal(isHostCanvasPaintLiteActive(hostA), false)
  touchCanvasPaintLite(hostA, 20)
  assert.equal(eventsA, 1, '宿主首次激活必须通知一次')
  assert.equal(eventsB, 0, '另一个宿主的激活不得串到本宿主')
  assert.equal(isHostCanvasPaintLiteActive(hostA), true)
  touchCanvasPaintLite(hostA, 20)
  assert.equal(eventsA, 1, '持续滚动重复 touch 不得每次触发重渲染/重启动')
  await sleep(60)
  assert.equal(eventsA, 2, '延时释放必须通知本宿主')
  assert.equal(isHostCanvasPaintLiteActive(hostA), false)
  unsubA()
  unsubB()
  resetCanvasPaintLite(hostA)
  resetCanvasPaintLite(hostB)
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

// ============================================================
// 2.5) P0-2 手势投影模型真跑：场景 / 裁剪 / 格线对齐
// ============================================================
const projectionModel = await loadBundled('../src/features/graph/GraphCanvas/model/canvasProjectionModel.ts')
{
  const grid = { width: 30, height: 24 }
  const nodes = [
    {
      id: 'p-a', position: { x: 0, y: 0 }, width: 240, height: 156, selected: false,
      data: { label: 'Alpha', kind: 'knowledge', cardRef: 'p-a' },
    },
    {
      id: 'p-b', position: { x: 600, y: 300 }, width: 120, height: 72, selected: true,
      data: {
        label: 'Beta', kind: 'knowledge', cardRef: 'p-b',
        primaryDocumentId: 'doc-b', nodeStyle: { showNodeTitle: true },
      },
    },
    {
      id: 'p-c', position: { x: 1200, y: 0 }, width: 180, height: 90, selected: false,
      data: { label: 'Gamma', kind: 'knowledge', cardRef: 'p-c', primaryDocumentId: 'doc-c' },
    },
  ]
  const edges = [
    {
      id: 'p-e1', source: 'p-a', target: 'p-b',
      data: { relation: 'related', weight: 'minor', lineMode: 'smoothstep', lineStyle: 'dashed', color: '#999', lineWidth: 1.2 },
      style: { stroke: '#888888', strokeWidth: 1.2, strokeDasharray: '6 4', opacity: 0.6 },
    },
  ]
  const groups = {
    'grp-p': { id: 'grp-p', name: '测试组', frame: { col: 2, row: 2, columns: 4, rows: 4 } },
  }
  const scene = projectionModel.buildProjectionScene({ nodes, edges, groups }, { grid })
  assert.equal(scene.nodes.length, 3)
  assert.equal(scene.edges.length, 1)
  assert.equal(scene.groups.length, 1)
  const nodeA = scene.nodes.find((node: any) => node.id === 'p-a')
  const nodeB = scene.nodes.find((node: any) => node.id === 'p-b')
  const nodeC = scene.nodes.find((node: any) => node.id === 'p-c')
  assert.equal(nodeA.showTitle, true)
  assert.equal(nodeA.headerHeight, 156, '无正文节点标题区铺满整卡')
  assert.equal(nodeB.showTitle, true, '带正文但显式 showNodeTitle=true 必须保留标题')
  assert.equal(nodeB.headerHeight, 28, '带正文节点标题区固定 clamp 到 28')
  assert.ok(nodeB.selected && nodeB.border.includes('--color-accent') && nodeB.borderWidth >= 2,
    '选中节点必须用 accent 描边并加粗')
  assert.equal(nodeC.showTitle, false, '带正文且未显式开启标题时必须隐藏标题区')
  assert.equal(nodeC.headerHeight, 0)

  const edge = scene.edges[0]
  assert.ok(edge.path.startsWith('M'), '投影边必须复用 floating 路径函数产出 SVG 路径')
  assert.deepEqual(edge.dash, [6, 4])
  assert.ok(Math.abs(edge.opacity - 0.6) < 1e-6)
  assert.ok(edge.minX <= 0 && edge.maxX >= 720 && edge.minY <= 0 && edge.maxY >= 372,
    '边可见性包围盒按两端节点外包盒并集（xyflow 同口径）')
  const group = scene.groups[0]
  assert.equal(group.frameStyle, 'double')
  assert.equal(group.outerWidth, 1)
  assert.equal(group.headerAbove, true, '上方有空间时组标题在显示框顶部')
  assert.ok(group.x === 60 && group.width === 120)

  const vis = projectionModel.selectVisibleProjectionItems(scene, { x: 0, y: 0, zoom: 1 }, { width: 800, height: 600 })
  assert.deepEqual(vis.nodes.map((node: any) => node.id).sort(), ['p-a', 'p-b'])
  assert.deepEqual(vis.edges.map((item: any) => item.id), ['p-e1'])
  assert.deepEqual(vis.groups.map((item: any) => item.id), ['grp-p'])
  const zoomed = projectionModel.projectionViewportWorldRect({ x: -100, y: -50, zoom: 2 }, { width: 800, height: 600 })
  assert.deepEqual(zoomed, { x: 50, y: 25, width: 400, height: 300 })
  const visZoomed = projectionModel.selectVisibleProjectionItems(scene, { x: -100, y: -50, zoom: 2 }, { width: 800, height: 600 })
  assert.deepEqual(visZoomed.nodes.map((node: any) => node.id), ['p-a'])
  const far = projectionModel.selectVisibleProjectionItems(scene, { x: -10000, y: -10000, zoom: 1 }, { width: 800, height: 600 })
  assert.equal(far.nodes.length + far.edges.length + far.groups.length, 0, '视口外条目必须全部裁剪')

  // 两端节点都在视口外，但外包盒并集穿过视口：与 xyflow isEdgeVisible 同口径仍需画边。
  const crossing = projectionModel.buildProjectionScene({
    nodes: [
      { id: 'left', position: { x: 0, y: 0 }, width: 120, height: 72, data: { label: 'L' } },
      { id: 'right', position: { x: 4000, y: 0 }, width: 120, height: 72, data: { label: 'R' } },
    ],
    edges: [{ id: 'cross', source: 'left', target: 'right', data: { relation: 'related', weight: 'minor', lineMode: 'straight' } }],
    groups: {},
  }, { grid })
  const crossingVis = projectionModel.selectVisibleProjectionItems(crossing, { x: -1000, y: 0, zoom: 1 }, { width: 800, height: 600 })
  assert.equal(crossingVis.nodes.length, 0)
  assert.deepEqual(crossingVis.edges.map((item: any) => item.id), ['cross'])

  const origin = projectionModel.projectionGridLineOrigin({ x: -45, y: -20, zoom: 1 }, grid)
  assert.deepEqual(origin, { stepX: 30, stepY: 24, startX: 15, startY: 4 })
  const originHalf = projectionModel.projectionGridLineOrigin({ x: -15, y: -12, zoom: 0.5 }, grid)
  assert.deepEqual(originHalf, { stepX: 15, stepY: 12, startX: 0, startY: 0 })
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
// 6.5) P0-2 静态契约：手势投影层接线 / CSS / 无 React 帧内状态
// ============================================================
const projectionLayerSrc = await readSrc('src/features/graph/GraphCanvas/components/CanvasProjectionLayer.tsx')
const projectionModelSrc = await readSrc('src/features/graph/GraphCanvas/model/canvasProjectionModel.ts')
const portalsSrc = await readSrc('src/features/graph/GraphCanvas/components/CanvasLayerPortals.tsx')
assert.ok(frameSrc.includes("import CanvasProjectionLayer from './CanvasProjectionLayer'"), '画布外壳必须挂载投影层')
assert.ok(frameSrc.includes('<CanvasProjectionLayer hostRef={scrollHostRef} grid={grid} tabId={tabId} />'), '投影层必须传入滚动宿主、房间格子与标签页 id')
{
  const start = frameSrc.indexOf('const applyWheelZoom = (delta: number) => {')
  const end = frameSrc.indexOf('\n    }', start)
  assert.ok(start > 0 && end > start, '必须仍能定位 applyWheelZoom')
  const body = frameSrc.slice(start, end)
  assert.ok(body.includes('touchCanvasPaintLite(host)'), '滚轮缩放也必须触发 paint-lite / 投影激活')
}
assert.ok(paintLiteSrc.includes('const hostListeners = new WeakMap<HTMLElement, Set<() => void>>()'),
  '宿主订阅必须用 WeakMap，旧宿主可释放')
assert.ok(paintLiteSrc.includes('export function subscribeCanvasPaintLiteHost')
  && paintLiteSrc.includes('export function isHostCanvasPaintLiteActive'),
  'paint-lite 必须暴露单宿主激活订阅与查询')
assert.ok(portalsSrc.includes("domNode.querySelector<HTMLElement>('.react-flow__renderer')")
  && portalsSrc.includes('export function useCanvasRendererHost'),
  '投影画布必须能拿到 .react-flow__renderer 宿主（位于节点层与面板之间）')
assert.ok(projectionLayerSrc.includes('useCanvasRendererHost()'), '投影层必须 portal 进 renderer')
assert.ok(projectionLayerSrc.includes('subscribeCanvasPaintLiteHost(host, syncActivation)'),
  '投影层必须订阅本宿主 paint-lite 生命周期')
assert.ok(projectionLayerSrc.includes('getCanvasDragSessionSnapshot().active'), '节点/组拖动会话期间不得启用投影')
assert.ok(projectionLayerSrc.includes('new Path2D(edge.path)'), '投影边必须转成 Path2D 复用')
assert.ok(projectionLayerSrc.includes("host.setAttribute(CANVAS_PROJECTION_ATTR, 'true')"),
  '投影层必须等首帧画完再挂 data-tm-canvas-projection 隐藏 DOM')
assert.ok(projectionLayerSrc.includes("host.addEventListener('pointerdown', onPointerDown, { capture: true })"),
  '投影激活期 pointerdown 必须同步恢复 DOM，避免交互命中错位')
assert.equal(projectionLayerSrc.includes('useState('), false, '投影层不得引入 React 逐帧状态')
assert.ok(projectionLayerSrc.includes('requestAnimationFrame'), '逐帧绘制必须 rAF 合并')
assert.ok(projectionLayerSrc.includes('window.requestIdleCallback')
  && projectionLayerSrc.includes('schedulePrewarm()')
  && projectionLayerSrc.includes('unsubscribeGraph()'),
'投影场景必须在数据稳定后空闲预热，卸载时取消调度')
assert.ok(projectionLayerSrc.includes('useTabStore.subscribe')
  && projectionLayerSrc.includes('if (!isTabActive()) return')
  && projectionLayerSrc.includes('unsubscribeTab()'),
  '非活跃标签页必须跳过投影预热，切页时取消预热并停止投影')
assert.ok(projectionModelSrc.includes('getEdgeParams(')
  && projectionModelSrc.includes('getCurvedEdgePath(')
  && projectionModelSrc.includes('getSmoothStepPath(')
  && projectionModelSrc.includes('getStraightPath('),
  '投影模型必须复用 FloatingEdge 同一套几何路径函数')
for (const selector of [
  "[data-tm-canvas-projection='true'] .react-flow__background",
  "[data-tm-canvas-projection='true'] .react-flow__edges",
  "[data-tm-canvas-projection='true'] .react-flow__viewport-portal",
]) {
  assert.ok(baseCss.includes(selector), `base.css 缺少投影隐藏规则：${selector}`)
}
assert.ok(baseCss.includes(".tm-canvas-scroll-host[data-tm-canvas-projection='true'] .react-flow__node > *{display:none!important}"),
  '投影期必须隐藏节点视觉子节点，但保留 .react-flow__node 外框命中盒')
{
  const start = controlsCss.indexOf('.tm-canvas-projection {')
  const end = controlsCss.indexOf('}', start)
  assert.ok(start > 0 && end > start, 'controls.css 必须有 .tm-canvas-projection 规则')
  const rule = controlsCss.slice(start, end)
  assert.ok(rule.includes('position: absolute;') && rule.includes('inset: 0;'), '投影画布必须铺满 renderer')
  assert.ok(rule.includes('z-index: 3;'), '投影画布层级必须位于节点层(2)与面板(5)之间')
  assert.ok(rule.includes('pointer-events: none;'), '投影画布不得拦截指针事件')
  assert.ok(rule.includes('visibility: hidden;'), '静止态投影画布必须不可见')
}
assert.ok(controlsCss.includes(".tm-canvas-scroll-host[data-tm-canvas-projection='true'] .tm-canvas-projection"),
  '投影画布可见性必须由宿主投影属性控制')

// ============================================================
// 7) 总入口登记
// ============================================================
const verifyAllSrc = await readFile(new URL('./verify-all.mjs', import.meta.url), 'utf-8')
assert.ok(verifyAllSrc.includes("'verify:canvas:frame-performance'"), 'verify:canvas:frame-performance 必须登记进 verify-all STEPS')
const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf-8'))
assert.ok(typeof pkg.scripts['verify:canvas:frame-performance'] === 'string', 'package.json 必须登记 verify:canvas:frame-performance')

console.log(
  `CANVAS_FRAME_PERFORMANCE_VERIFIED: paint-lite ${CANVAS_PAINT_LITE_RESTORE_MS}ms 恢复 · 手势 Canvas2D 投影（场景裁剪 / 路径复用 / DOM 退场）· 宿主尺寸缓存 0 热帧读取 · 标头脱离 React + translate3d · wheel/scroll/resize passive · 远景硬预算 ${FAR_VIEW_DETAIL_MAX_ACTIVE}/scope`,
)
