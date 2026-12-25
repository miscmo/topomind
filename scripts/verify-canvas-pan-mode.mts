/**
 * 画布「固定左上角」单模式验证：纯函数 esbuild 真跑 + 配置白名单 + 源码接线契约。
 *
 * 跑法：npm run verify:canvas:pan
 *
 * 【2026-12-08】固定模式把 xyflow 的无限平面换成「内容边界 + 原生滚动条」：
 *  - 滚动 0 位 = 包围盒左上角（含留白），负坐标节点不改盘也能看到；
 * 【2026-12-09 改】滚动 0 位改为**恒等于世界原点 (0,0)**，与节点分布无关：
 *  - 节点坐标全局钳制为非负，老房间负坐标在首次加载时带文件级备份整体平移归位；
 *  - 内容只向右 / 下按节点最大边界 + 留白扩展，尺寸 = 世界尺寸 × zoom，与视口取 max；
 *  - scrollLeft/Top 与 viewport.x/y 互为逆运算，程序化定位后滚动条自动跟上；
 *  - 缩放锚点是视口左上角那个世界点，不是 xyflow 默认的朝光标缩放。
 * 这些换算一旦在组件里各写一份就会静默错位，所以全部收在 canvasPan.ts 里真跑断言。
 */
import { readGalaxyText } from './lib/source-galaxy.mjs'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { readMainProcessSource, readPreloadContractSource } from './lib/electron-sources.mjs'

const readSrc = (p: string) => readGalaxyText(new URL('../' + p, import.meta.url))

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

const {
  CANVAS_PAN_CONTENT_PADDING, CANVAS_ORIGIN,
  computeScrollContentBounds, boundsAreEqual, scrollContentSizeForBounds,
  maxScrollOffset, viewportForScrollOffset, scrollOffsetForViewport,
  compensateScrollOffsetForBounds, zoomAtViewportTopLeft,
  clampCanvasOriginPosition, clampCanvasPositionChanges,
  computeCanvasMigrationOffset, applyCanvasMigrationOffset,
  clampScrollOffset, clampFixedViewport, unionScrollContentBounds,
} = await loadBundled('../src/domain/graph/canvasPan.ts')

const {
  planCanvasAutoScroll, isAutoScrolling, CANVAS_DRAG_AUTOPAN_EDGE_ZONE_PX,
} = await loadBundled('../src/domain/graph/canvasAutoScroll.ts')

const approx = (a: number, b: number, message = '', eps = 1e-6) =>
  assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b} ${message}`)

// ---- 1) 2026-12-12 自由画布下线：只有「固定左上角」一种形态 ----
// 模式枚举 / 标签 / 提示 / 归一化 / 房间模式映射全部随开关一起删除；
// 旧 _config.json 里残留的 roomCanvasPanModes 由 normalizeConfig 字段白名单自然丢弃。
const panDomainSrc = await readSrc('src/domain/graph/canvasPan.ts')
assert.ok(!panDomainSrc.includes('CANVAS_PAN_MODE_IDS')
  && !panDomainSrc.includes('normalizeCanvasPanMode')
  && !panDomainSrc.includes('normalizeRoomCanvasPanModes')
  && !panDomainSrc.includes('resolveCanvasPanMode')
  && !panDomainSrc.includes('DEFAULT_CANVAS_PAN_MODE'),
  '平移模式归一化与房间模式映射已整体下线')

// ---- 2) 单向内容边界：左上角恒为世界原点，负坐标只按 0 兜底，右 / 下按最大边界扩展 ----
const padding = 40
const bounds = computeScrollContentBounds([
  { position: { x: -200, y: -100 }, width: 100, height: 80 },
  { position: { x: 500, y: 300 }, measured: { width: 200, height: 120 } },
  { position: { x: NaN, y: 0 }, width: 10, height: 10 },
  { position: { x: 0, y: 0 }, width: Infinity, height: 10 },
], { padding, fallbackWidth: 120, fallbackHeight: 90 })
assert.deepEqual(bounds, { minX: 0, minY: 0, maxX: 740, maxY: 460 },
  'min 恒为 0；负坐标节点按贴边处理；右 / 下 = 最大右边界 + 留白')
assert.equal(CANVAS_ORIGIN.x, 0)
assert.equal(CANVAS_ORIGIN.y, 0)
assert.ok(Object.isFrozen(CANVAS_ORIGIN), 'CANVAS_ORIGIN 只读，别在组件里另立常量')
assert.equal(boundsAreEqual(bounds, { ...bounds }), true)
assert.equal(boundsAreEqual(bounds, { ...bounds, maxX: 741 }), false)
assert.equal(CANVAS_PAN_CONTENT_PADDING, 240, '缺省留白必须是稳定的单一常量')
const empty = computeScrollContentBounds([], { padding: 0 })
assert.deepEqual(empty, { minX: 0, minY: 0, maxX: 1600, maxY: 1200 }, '空房间也要有内容可滚')
assert.deepEqual(computeScrollContentBounds(null), computeScrollContentBounds([]), 'null 与空数组等价')
// 脏尺寸回落到格数兜底，不让 Infinity / NaN 撑坏边界
const fallbackBounds = computeScrollContentBounds(
  [{ position: { x: 0, y: 0 } }],
  { padding: 0, fallbackWidth: 120, fallbackHeight: 90 },
)
assert.deepEqual(fallbackBounds, { minX: 0, minY: 0, maxX: 120, maxY: 90 })
// 节点往右 / 下拖远 → 边界长大；往左 / 上被钳住 → 边界与 0 位都不动
const expanded = computeScrollContentBounds(
  [{ position: { x: 900, y: 600 }, width: 100, height: 80 }], { padding },
)
assert.ok(expanded.maxX > bounds.maxX && expanded.maxY > bounds.maxY, '右下必须可扩展')
assert.deepEqual(computeScrollContentBounds(
  [{ position: { x: -9999, y: -9999 }, width: 100, height: 80 }], { padding },
), { minX: 0, minY: 0, maxX: 140, maxY: 120 }, '左上绝不被节点拖动改写')

// ---- 2b) 全局左上边界钳制 + 老房间整体迁移 ----
assert.deepEqual(clampCanvasOriginPosition({ x: -30, y: 20 }), { x: 0, y: 20 })
assert.deepEqual(clampCanvasOriginPosition({ x: 120, y: 80 }), { x: 120, y: 80 })
assert.deepEqual(clampCanvasOriginPosition({ x: NaN, y: undefined }), { x: 0, y: 0 }, '脏值保守归原点')
assert.deepEqual(clampCanvasOriginPosition(null), { x: 0, y: 0 })
const group = [
  { type: 'position', position: { x: -100, y: -50 } },
  { type: 'position', position: { x: 50, y: 100 } },
  { type: 'select', position: { x: -999, y: -999 } },
  { type: 'position', position: undefined },
]
clampCanvasPositionChanges(group)
assert.deepEqual(group[0].position, { x: 0, y: 0 })
assert.deepEqual(group[1].position, { x: 150, y: 150 }, '整组共用一个偏移，队形不能被压扁')
assert.deepEqual(group[2].position, { x: -999, y: -999 }, '非 position change 不许被改写')
assert.equal(group[3].position, undefined, 'drag end 帧没有 position，跳过')
const noOverflow = [{ type: 'position', position: { x: 10, y: 20 } }]
clampCanvasPositionChanges(noOverflow)
assert.deepEqual(noOverflow[0].position, { x: 10, y: 20 }, '没越界就零改写')
const legacyPoints = [{ x: -200, y: -100 }, { x: 500, y: 300 }, { x: NaN, y: 0 }]
const migration = computeCanvasMigrationOffset(legacyPoints)
assert.deepEqual(migration, { dx: 200, dy: 100 })
const migratedPoints = legacyPoints.map((p) => applyCanvasMigrationOffset(p, migration))
assert.deepEqual(computeCanvasMigrationOffset(migratedPoints), { dx: 0, dy: 0 }, '迁移必须天然幂等')
assert.deepEqual(migratedPoints[0], { x: 0, y: 0 })
assert.deepEqual(migratedPoints[1], { x: 700, y: 400 }, '相对位置保持不变')
assert.deepEqual(computeCanvasMigrationOffset([{ x: 0, y: 0 }, { x: 90, y: 60 }]), { dx: 0, dy: 0 })
assert.deepEqual(computeCanvasMigrationOffset([]), { dx: 0, dy: 0 })

// ---- 3) 滚动尺寸：内容小于视口时无可滚距离，大于时按 zoom 投影 ----
const viewport = { width: 1200, height: 800 }
const small = { minX: 0, minY: 0, maxX: 400, maxY: 300 }
assert.deepEqual(scrollContentSizeForBounds(small, 1, viewport), viewport)
assert.deepEqual(maxScrollOffset(small, 1, viewport), { left: 0, top: 0 })
const big = { minX: 0, minY: 0, maxX: 2000, maxY: 1280 }
assert.deepEqual(scrollContentSizeForBounds(big, 1, viewport), { width: 2000, height: 1280 })
assert.deepEqual(maxScrollOffset(big, 1, viewport), { left: 800, top: 480 })
assert.deepEqual(scrollContentSizeForBounds(big, 0.5, viewport), viewport, '50% 时整张内容装进视口')
assert.deepEqual(scrollContentSizeForBounds(big, 2, viewport), { width: 4000, height: 2560 })

// ---- 4) scroll ↔ viewport 互逆；滚动 0 位恒等于世界原点 (0,0) ----
const zero = viewportForScrollOffset(big, 1, { left: 0, top: 0 })
assert.deepEqual(zero, { x: 0, y: 0, zoom: 1 }, 'min 恒为 0 ⇒ viewport 0 位就是世界原点')
assert.deepEqual(scrollOffsetForViewport(big, zero), { left: 0, top: 0 })
for (const offset of [{ left: 0, top: 0 }, { left: 137.5, top: 42 }, { left: 800, top: 480 }]) {
  for (const zoom of [0.3, 1, 1.65, 2]) {
    const vp = viewportForScrollOffset(big, zoom, offset)
    const back = scrollOffsetForViewport(big, vp)
    approx(back.left, offset.left)
    approx(back.top, offset.top)
  }
}
assert.deepEqual(scrollOffsetForViewport(big, { x: 500, y: 500, zoom: 1 }), { left: 0, top: 0 },
  '视口不可能滚到世界原点左侧之外')

// ---- 5) 左上角锚定缩放：屏幕左上角那个世界点保持不变 ----
// 【2026-12-10 收紧】锚点入参是**当前 viewport**（精确浮点），不再是 DOM 的 scrollLeft/Top：
// 浏览器会把滚动位置量化到设备像素（dpr=1 时取整），用它反解世界点会让 110%→100%
// 往返一次漂 0.27~0.36px，且误差逐次累积。
for (const fromZoom of [0.5, 1, 1.4]) {
  for (const toZoom of [0.3, 1, 2]) {
    const offset = { left: 320, top: 180 }
    const current = viewportForScrollOffset(big, fromZoom, offset)
    const worldLeftBefore = big.minX + offset.left / fromZoom
    const worldTopBefore = big.minY + offset.top / fromZoom
    const next = zoomAtViewportTopLeft(big, fromZoom, toZoom, current)
    approx(worldLeftBefore * toZoom + next.viewport.x, 0, '缩放后世界点仍在屏幕 x=0')
    approx(worldTopBefore * toZoom + next.viewport.y, 0, '缩放后世界点仍在屏幕 y=0')
    const back = scrollOffsetForViewport(big, next.viewport)
    approx(back.left, next.offset.left, '反向同步必须得出同一个滚动位置')
    approx(back.top, next.offset.top)
    approx(next.offset.left, (worldLeftBefore - big.minX) * toZoom)
  }
}
// 滚动 0 位缩放：视口左上角内容点不动 ⇒ 滚动位置仍是 0
const zeroZoom = zoomAtViewportTopLeft(big, 1, 2, { x: 0, y: 0, zoom: 1 })
assert.deepEqual(zeroZoom.offset, { left: 0, top: 0 })
assert.deepEqual(zeroZoom.viewport, { x: 0, y: 0, zoom: 2 }, '0 位缩放后 viewport 仍是世界原点')

// ---- 5b) 往返零漂移：锚点取 viewport 时，110%→100%→110% 必须回到同一个世界点 ----
// 旧实现锚点取 DOM scroll（被浏览器量化到设备像素），往返一次就漂；这里模拟浏览器量化，
// 断言新实现完全不受影响。
{
  const quantize = (v: number) => Math.round(v) // dpr=1 时浏览器对 scrollLeft/Top 的量化
  for (const startScroll of [0, 137, 93, 411, 1000, 2600.4]) {
    // 100% 滚到 startScroll，+10% 到 110%，再回 100%
    const at100 = viewportForScrollOffset(big, 1, { left: startScroll, top: startScroll })
    const up = zoomAtViewportTopLeft(big, 1, 1.1, at100)
    // 浏览器把写进去的 scroll 量化了，但 transform 保持精确 —— 下一轮锚点必须读 transform
    const quantizedScroll = { left: quantize(up.offset.left), top: quantize(up.offset.top) }
    const drifted = scrollOffsetForViewport(big, viewportForScrollOffset(big, 1.1, quantizedScroll))
    assert.ok(Math.abs(drifted.left - up.offset.left) <= 0.5, '量化确实存在（否则这条断言没有意义）')
    const down = zoomAtViewportTopLeft(big, 1.1, 1, up.viewport)
    approx(down.viewport.x, at100.x, `往返后左上角世界点必须逐像素还原（startScroll=${startScroll}）`)
    approx(down.viewport.y, at100.y, `往返后左上角世界点必须逐像素还原（startScroll=${startScroll}）`)
    approx(down.offset.left, startScroll, '往返后滚动位置也必须还原')
    approx(down.offset.top, startScroll)
  }
  // 非法 viewport（x > 0，autoPan 写出）锚点贴回包围盒左上角，不产生负世界点
  const illegal = zoomAtViewportTopLeft(big, 1, 2, { x: 600, y: 120, zoom: 1 })
  assert.deepEqual(illegal.viewport, { x: 0, y: 0, zoom: 2 }, '非法正偏移必须贴回原点')
  assert.deepEqual(illegal.offset, { left: 0, top: 0 })
  // 脏值保守归原点，不产生 NaN
  const dirty = zoomAtViewportTopLeft(big, 1, 2, { x: NaN, y: -Infinity, zoom: 1 })
  assert.deepEqual(dirty.viewport, { x: 0, y: 0, zoom: 2 })
}

// ---- 6) 左上定死后：右下扩展不改滚动位置，补偿链路退化为恒等 ----
const grownRightDown = { ...big, maxX: big.maxX + 100, maxY: big.maxY + 50 }
assert.deepEqual(compensateScrollOffsetForBounds(big, grownRightDown, 1, { left: 300, top: 200 }),
  { left: 300, top: 200 }, '节点往右下拖远 / 缩小，滚动位置绝不能跳')
assert.deepEqual(compensateScrollOffsetForBounds(big, big, 2, { left: 10, top: 10 }), { left: 10, top: 10 })
// 函数本身的历史能力保留（将来若重新引入动态锚点仍可用），但真实链路的 min 恒为 0。
const grown = { ...big, minX: big.minX - 100, minY: big.minY - 50 }
assert.deepEqual(compensateScrollOffsetForBounds(big, grown, 1, { left: 300, top: 200 }), { left: 400, top: 250 })
assert.deepEqual(compensateScrollOffsetForBounds(big, grown, 2, { left: 0, top: 0 }), { left: 200, top: 100 })

// ---- 7) 配置白名单：模式字段整体移除，行列标头 / 图型字段链路不受影响 ----
const [typesSrc, normalizeSrc, serviceSrc, configSrc, uiStoreSrc, viewSrc] = await Promise.all([
  readSrc('src/core/storage/types.ts'),
  readSrc('src/core/storage/normalizeConfig.ts'),
  readSrc('src/core/storage/service.ts'),
  readSrc('src/application/config/configService.ts'),
  readSrc('src/stores/graphUiStore.ts'),
  readSrc('src/features/graph/GraphPage/components/CanvasViewSettings.tsx'),
])
for (const [name, src] of [
  ['VaultConfig', typesSrc], ['normalizeConfig', normalizeSrc], ['writeConfig', serviceSrc],
  ['hydrate', configSrc], ['graphUiStore', uiStoreSrc], ['CanvasViewSettings', viewSrc],
] as const) {
  assert.ok(!src.includes('roomCanvasPanModes'), `${name} 不得再保留按房间记忆的平移模式`)
}
assert.ok(normalizeSrc.includes('roomCanvasRulers: normalizeRoomCanvasRulers(c.roomCanvasRulers)')
  && serviceSrc.includes('if (config.roomCanvasRulers !== undefined)')
  && configSrc.includes('setRoomCanvasRulers(normalizeRoomCanvasRulers(config.roomCanvasRulers))'),
  '其余房间级配置的字段白名单链路保持完整')
assert.ok(!viewSrc.includes('data-tm-canvas-pan-mode-fixed')
  && !viewSrc.includes('data-tm-canvas-pan-mode-free')
  && viewSrc.includes('data-tm-canvas-pan-mode="fixed"')
  && viewSrc.includes('data-tm-canvas-ruler-setting'),
  '左栏画布平移两态开关已移除，只留静态语义属性与行列标头开关')

// ---- 8) 源码接线契约：手势 / 滚动 / 视口回落 / 控件 ----
const [canvasSrc, modelSrc, frameSrc, controlSrc, bridgeSrc, cssSrc, tokensSrc, verifyAllSrc,
  runtimeSrc, returnSrc, bannerSrc, cardModelSrc, persistSrc, panSrc] = await Promise.all([
  readSrc('src/features/graph/GraphCanvas/GraphCanvas.tsx'),
  readSrc('src/features/graph/GraphCanvas/model/useGraphCanvasModel.ts'),
  readSrc('src/features/graph/GraphCanvas/components/CanvasScrollFrame.tsx'),
  readSrc('src/features/graph/GraphCanvas/components/FixedCanvasZoomControl.tsx'),
  readSrc('src/features/graph/GraphCanvas/components/CanvasZoomBridge.tsx'),
  readSrc('src/styles/controls.css'),
  readSrc('src/shared/ui/controlStyles.ts'),
  readSrc('scripts/verify-all.mjs'),
  readSrc('src/features/graph/GraphCanvas/model/canvasPanRuntime.ts'),
  readSrc('src/features/graph/GraphCanvas/components/ViewportReturnButton.tsx'),
  readSrc('src/features/graph/GraphCanvas/components/CanvasReadOnlyBanner.tsx'),
  readSrc('src/features/graph/GraphCanvas/nodes/KnowledgeCard/model/useKnowledgeCardModel.ts'),
  readSrc('src/domain/graph/canvasViewportPersistence.ts'),
  readSrc('src/domain/graph/canvasPan.ts'),
])
assert.ok(canvasSrc.includes('data-tm-canvas-pan-mode="fixed"'), '画布根容器必须暴露稳定的单模式语义属性')
assert.ok(canvasSrc.includes('<CanvasScrollFrame')
  && !canvasSrc.includes('enabled=')
  && canvasSrc.includes('bounds={contentBounds}')
  && canvasSrc.includes('grid={grid}')
  && canvasSrc.includes('rulersVisible={rulersVisible}'),
  '外壳恒挂载（无模式开关），且格子尺寸 / 标头开关与画布同源')
assert.ok(canvasSrc.includes('panOnDrag={false}')
  && canvasSrc.includes('panActivationKeyCode={null}'),
  'xyflow 拖拽恒禁（空白拖拽改走 scroll 真源）；空格恒不作为临时平移激活键（已让给组选择层级）')
assert.ok(!canvasSrc.includes('PAN_ON_DRAG') && !canvasSrc.includes('fixedPan'),
  '自由画布的 panOnDrag 数组与模式分支已整体删除')
assert.ok(canvasSrc.includes('zoomOnScroll={false}') && canvasSrc.includes('preventScrolling={false}'),
  '普通滚轮必须放行给原生滚动容器')
assert.ok(!canvasSrc.includes('onWheelCapture=') && !canvasSrc.includes('wheelDeltaStep(')
  && !canvasSrc.includes('CanvasZoomIndicator'),
  '自由画布的滚轮缩放阻尼链与瞬时读数已整体删除')
// 【2026-12-09 比例按房间持久化】只同步 zoom、x/y 恒原样保留（由滚动条派生），
// 写回后必须排一次 debounced 落盘；2026-12-12 起纯函数不再接 panMode 参数。
assert.ok(modelSrc.includes('planPersistedViewport(storedViewport, viewport)')
  && modelSrc.includes('setStoredViewport(next)')
  && modelSrc.includes('graph.scheduleCurrentRoomSave()'),
  '视口写回必须走唯一纯函数，且写回后必须落盘')
assert.ok(!persistSrc.includes('panMode')
  && persistSrc.includes('return zoomChanged ? { ...stored, zoom: current.zoom } : null'),
  '滚动派生的 x/y 绝不覆盖落盘视口，只同步 zoom')
assert.ok(!modelSrc.includes('panMode') && modelSrc.includes('applyCanvasRawZoom(renderViewport.zoom, tabId)'),
  '镜头完全交给滚动外壳；落盘倍率经统一 applier 贴回真实画布')
assert.ok(!frameSrc.includes('return <>{children}</>') && !frameSrc.includes('enabled'),
  '滚动外壳不再有自由画布的 Fragment 回落 / 模式开关')
assert.ok(frameSrc.includes('store.subscribe(') && frameSrc.includes('syncFromTransform(')
  && frameSrc.includes("host.addEventListener('scroll', syncFromScroll, { passive: true })")
  && !frameSrc.includes('onScroll={syncFromScroll}')
  && frameSrc.includes('viewportForScrollOffset(')
  && frameSrc.includes('clampFixedViewport('),
  'scroll ↔ transform 必须双向同步，且 transform 侧必须经 clampFixedViewport 投影（不再直用有损的 scrollOffsetForViewport）；scroll 监听必须走原生 passive，不走 React 合成事件')
assert.ok(frameSrc.includes("host.addEventListener('wheel', onWheel, { capture: true, passive: false })"),
  'Ctrl/⌘+滚轮必须在非 passive 捕获阶段拦下，否则浏览器会缩放整页')
assert.ok(frameSrc.includes('registerCanvasZoomApplier('), '左下角控件与 GUI 桥必须共用同一缩放入口')
assert.ok(controlSrc.includes('data-tm-canvas-zoom-control')
  && controlSrc.includes('data-tm-canvas-zoom-presets')
  && controlSrc.includes('data-tm-canvas-zoom-reset'), '常驻控件必须有稳定语义选择器')
assert.ok(controlSrc.includes('nodrag nowheel nopan'), '控件必须让 xyflow 手势层放行')
// 【2026-12-18】拖动条下线：hover / 键盘焦点让 − / + 左右长出，点击读数浮出预设列表；
// 步进 5%、预设 25% 粒度，关闭走统一浮层栈（不自己挂第二套 window 监听）。
assert.ok(controlSrc.includes("data-tm-canvas-zoom-control-expanded={expanded ? 'true' : 'false'}")
  && controlSrc.includes('const expanded = hovered || focused || listOpen')
  && controlSrc.includes('STEP_PERCENT = 5')
  && controlSrc.includes('PRESET_PERCENTS')
  && controlSrc.includes('data-tm-canvas-zoom-preset')
  && controlSrc.includes('useDismissableOverlay')
  && controlSrc.includes('onPointerEnter=') && controlSrc.includes('onPointerLeave=')
  && controlSrc.includes('pointerFocus')
  && !controlSrc.includes('type="range"'),
  '展开态由 hover / 键盘焦点 / 预设列表合成，拖动条必须下线且预设走统一浮层栈')
assert.match(cssSrc, /\.tm-canvas-zoom-btn\.tm-canvas-zoom-step\s*\{[^}]*width:\s*0/,
  '− / + 默认零宽，不常显')
assert.match(cssSrc, /\.tm-canvas-zoom-btn\.tm-canvas-zoom-step\s*\{[^}]*visibility:\s*hidden/,
  '− / + 默认不可见 / 不拦画布手势')
assert.match(cssSrc,
  /\[data-tm-canvas-zoom-control-expanded="true"\]\s*\.tm-canvas-zoom-step\s*\{[^}]*visibility:\s*visible/,
  '只有展开态才放行 − / +')
assert.match(cssSrc, /\.tm-canvas-zoom-presets\s*\{[^}]*bottom:\s*calc\(100%/,
  '预设列表必须浮在控件上方')
assert.match(cssSrc, /\.tm-canvas-zoom-control\s*\{[^}]*border:\s*1px solid transparent/,
  '默认态必须无边框（沉浸式：只留一行比例读数）')
assert.ok(bridgeSrc.includes('if (applyCanvasZoomPercent(percent)) return')
  && !bridgeSrc.includes('panMode'),
  'GUI 缩放桥恒走左上角锚定，外壳未挂载才临时回落 zoomTo')

// 新增 .tm-* 类必须 controls.css + controlStyles.ts 两边同步（verify:design 也会查，这里再钉一次）
for (const cls of [
  'tm-canvas-scroll-host', 'tm-canvas-scroll-spacer', 'tm-canvas-scroll-sticky',
  'tm-canvas-zoom-control', 'tm-canvas-zoom-btn', 'tm-canvas-zoom-step',
  'tm-canvas-zoom-value', 'tm-canvas-zoom-presets', 'tm-canvas-zoom-preset',
  'tm-canvas-ruler-content', 'tm-canvas-ruler-corner', 'tm-canvas-ruler-column',
  'tm-canvas-ruler-row', 'tm-canvas-ruler-band',
]) {
  assert.ok(cssSrc.includes(`.${cls}`), `controls.css 缺少 .${cls}`)
  assert.ok(tokensSrc.includes(`'${cls}'`), `controlStyles.ts 缺少 ${cls}`)
}
assert.ok(cssSrc.includes('.tm-canvas-scroll-host') && cssSrc.includes('overflow: scroll'),
  '滚动条必须是真原生且常驻（overflow: scroll）')
// 【2026-12-10 浮层契约】左右栏只是盖在画布上方的浮窗：滚动外壳恒等于画布全幅，
// 绝不能读左右栏几何变量（旧实现 left = 左边界 B、right = 右栏宽度，面板一开合画布就被挤压）。
assert.match(cssSrc, /\.tm-canvas-scroll-host\s*\{[^}]*inset:\s*0/,
  '固定模式滚动外壳必须恒等于 #graph-panel 全幅（inset: 0），与左右栏状态无关')
for (const forbidden of ['--tm-right-panel-width', '--tm-workspace-left-boundary', '--tm-node-tree-offset']) {
  assert.doesNotMatch(cssSrc, new RegExp(`\\.tm-canvas-scroll-host\\s*\\{[^}]*${forbidden.replace(/-/g, '\\-')}`),
    `画布层几何不得读 ${forbidden}：面板展开 / 收缩不能挤压画布`)
}
assert.ok(cssSrc.includes('position: sticky'), 'ReactFlow 必须住在 sticky 层里保持视口尺寸')
assert.ok(verifyAllSrc.includes('verify:canvas:pan'), '新门禁必须接入 npm run verify 全量链')

// ---- 8b) 第四轮：viewport 合法域守卫 + 程序化定位统一入口 ----
for (const prop of [
  'autoPanOnNodeDrag', 'autoPanOnConnect', 'autoPanOnNodeFocus', 'autoPanOnSelection', 'zoomOnPinch',
]) {
  assert.ok(canvasSrc.includes(`${prop}={false}`), `必须关闭 ${prop}（它会绕过滚动条真源直接写 transform）`)
}
assert.ok(frameSrc.includes('clampFixedViewport(') && frameSrc.includes('scheduleLegalViewport(')
  && frameSrc.includes('applyLegalViewport('),
  '任何 transform 写入都必须投影到合法域，越界要回写')
assert.ok(frameSrc.includes('clampScrollOffset('), '滚动位置必须双向钳制（含倍率变化后的上界收缩）')
assert.ok(frameSrc.includes('registerFixedViewportApplier(') && runtimeSrc.includes('applyFixedViewport('),
  '程序化定位必须有单一 applier 入口')

// ---- 8b-2) 固定模式空白拖拽平移（2026-12-12）：只写 scroll，范围交给合法域 ----
const panGestureSrc = await readSrc('src/features/graph/GraphCanvas/model/useFixedCanvasPanGesture.ts')
const panGestureCode = panGestureSrc
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\/\/.*$/gm, '')
const baseCssSrc = await readSrc('src/styles/base.css')
assert.ok(frameSrc.includes('useFixedCanvasPanGesture(scrollHostRef, tabId)'),
  '滚动外壳必须挂上空白拖拽手势（并把 tabId 交给视觉滚动 applier）')
assert.ok(panGestureCode.includes("id: 'canvas-fixed-pan'") && panGestureCode.includes('priority: 50')
  && panGestureCode.includes('host.contains(event.target as Node)'),
  '起手必须订阅输入总线（gesture 档 priority 50：晚于组手势 100、早于格选区 40），并自己补回「只管滚动宿主内部」的边界')
assert.ok(panGestureCode.includes('applier.scrollTo(next.left, next.top)')
  && panGestureCode.includes('host.scrollLeft = next.left') && panGestureCode.includes('host.scrollTop = next.top'),
  '拖拽优先走视觉滚动 applier；外壳未挂载时回落写 scrollLeft/scrollTop')
assert.ok(panGestureCode.includes('requestAnimationFrame(applyPendingScroll)')
  && panGestureCode.includes('scheduleScroll(session.startLeft - dx, session.startTop - dy)'),
  '拖拽位移必须按 rAF 合并后写 scrollLeft/Top，避免高回报率指针事件反复写滚动')
assert.ok(!panGestureCode.includes('setViewport') && !panGestureCode.includes('panBy')
  && !panGestureCode.includes('transform') && !panGestureCode.includes('panOnDrag'),
  '手势层绝不写 transform：d3-zoom 绕过滚动条会让无限网格向负世界漂移')
assert.ok(panGestureSrc.includes('PAN_BLANK_SELECTOR') && panGestureSrc.includes('PAN_BLOCKED_SELECTOR')
  && panGestureSrc.includes('.react-flow__node') && panGestureSrc.includes('[data-tm-group-resize-handle]'),
  '落点判定必须是「空白层白名单 + 交互目标黑名单」，节点 / 组控件保留自己的交互')
assert.ok(panGestureCode.includes("event.pointerType !== 'mouse'")
  && panGestureCode.includes('event.shiftKey || event.ctrlKey || event.metaKey || event.altKey')
  && !panGestureCode.includes('data-tm-group-scope'),
  '鼠标左键才有空白平移：修饰键让给格选区、触屏让给原生滚动；scoped 空格层级键已下线')
assert.ok(panGestureCode.includes('event.button === 1') && panGestureSrc.includes('preventMiddleDefault'),
  '中键拖拽平移：任何落点（避开浮层控件）都能用，且阻止浏览器中键自动滚动')
assert.ok(frameSrc.includes('useCanvasReadingMode(tabId, scrollHostRef)')
  && panGestureCode.includes("id: 'canvas-reading-pan'")
  && panGestureCode.includes('priority: 120')
  && panGestureSrc.includes('isCanvasReadingModeActive()'),
  '阅读模式：滚动外壳挂按键层，平移手势 gesture 档 priority 120 高于组手势 100，整块画布可拖')
assert.ok(frameSrc.includes('isCanvasReadingModeActive()')
  && frameSrc.includes('event.preventDefault()'),
  '阅读模式滚轮缩放必须在捕获阶段拦下默认滚动，复用左上角锚定缩放')
assert.ok(panGestureSrc.includes('PAN_CHROME_SELECTOR')
  && panGestureSrc.includes('[data-tm-canvas-zoom-control]')
  && panGestureSrc.includes('[data-tm-canvas-scrollbar]'),
  '中键 / 阅读模式平移必须避开画布浮层控件（缩放控件 / 滚动条 / 面包屑 / 菜单）')
assert.ok(baseCssSrc.includes(".tm-canvas-scroll-host[data-tm-canvas-reading='true']")
  && baseCssSrc.includes(".tm-canvas-scroll-host[data-tm-canvas-reading='true'] [data-tm-group-frames]")
  && baseCssSrc.includes('pointer-events:none!important'),
  '阅读模式必须用 CSS 让节点 / 连线 / 组覆盖层整层穿透指针（cursor: grab 反馈）')
assert.ok(panGestureSrc.includes('PAN_DRAG_THRESHOLD_PX') && panGestureSrc.includes('suppressFollowUpClick'),
  '小于阈值仍算单击，拖完必须吞掉补发的 click 保住选中态')
assert.ok(panGestureCode.includes('session.startLeft - dx') && panGestureCode.includes('session.startTop - dy'),
  '每帧按起点绝对位置重算，浏览器量化不会逐帧累积漂移')
assert.ok(baseCssSrc.includes(".tm-canvas-scroll-host[data-tm-canvas-pan-dragging='true'] .react-flow__pane"),
  '拖拽期间必须有 grabbing 光标反馈（pane 不会再挂 xyflow 的 dragging 类）')
assert.ok(modelSrc.includes('applyFixedViewport(') && cardModelSrc.includes('applyFixedViewport('),
  '搜索定位 / 同名节点跳转都必须走统一入口')
assert.ok(returnSrc.includes('applyFixedViewport(') && bridgeSrc.includes('applyFixedViewport(')
  && bannerSrc.includes('applyCanvasZoomPercent(100)'),
  '返回视野 / GUI 复位 / 恢复 100% 也必须走统一入口')
assert.ok(modelSrc.includes('animationMs: jumped ? 0 : 300'),
  '定位无动画直达；外壳尚未挂载时保留 300ms 镜头动画回落')

// ---- 8c) 缩放锚点必须取 transform，禁止取 DOM scroll（2026-12-10）----
// 浏览器把 scrollLeft/Top 量化到设备像素（dpr=1 时取整），用它反解世界点会让
// 110%→100% 往返一次漂 0.27~0.36px 且逐次累积。三个缩放入口都必须传 transform。
{
  const anchorCalls = [...frameSrc.matchAll(/zoomAtViewportTopLeft\(([^;]*?)\)\s*\n\s*applyLegalViewport/g)]
  assert.equal(anchorCalls.length, 3, '三个缩放入口（左下角控件 / raw 倍率恢复 / Ctrl+滚轮）都必须走左上角锚定')
  for (const call of anchorCalls) {
    assert.ok(/\{ x, y, zoom: fromZoom \}/.test(call[1]),
      `缩放锚点必须传当前 transform：${call[1].trim().slice(0, 80)}`)
    assert.ok(!/scrollLeft|scrollTop/.test(call[1]),
      `缩放锚点禁止读 DOM scrollLeft/Top（会被浏览器量化到设备像素）：${call[1].trim().slice(0, 80)}`)
  }
  assert.ok(panSrc.includes('current: ViewportLike'),
    'zoomAtViewportTopLeft 的锚点入参类型必须是 ViewportLike，从签名上杜绝传 DOM scroll')
}

// ---- 9) 世界原点硬边界：所有 position 写入口 + 带备份的一次性迁移链路 ----
const [gridSrc, nodeChangeSrc, roomLoaderSrc, loaderSrc, gridOpsSrc,
  patchNormSrc, patchDrySrc, patchCommitSrc, toolSrc,
  mainSrc, fileServiceSrc, preloadSrc, fsbSrc, storageTypesSrc, storageFileSrc, storageServiceSrc] = await Promise.all([
  readSrc('src/domain/graph/canvasGrid.ts'),
  readSrc('src/hooks/useGraph/nodeChangeOperations.ts'),
  readSrc('src/hooks/useGraph/roomLoader.ts'),
  readSrc('src/hooks/useGraph/useGraphRoomLoader.ts'),
  readSrc('src/hooks/useGraph/gridOperations.ts'),
  readSrc('src/application/ai/patch/normalizeAgentPatch.ts'),
  readSrc('src/application/ai/patch/dryRunAgentPatch.ts'),
  readSrc('src/application/ai/patch/commitAgentPatch.ts'),
  readSrc('src/features/ai-agent/tools/toolHandlers.ts'),
  readMainProcessSource(),
  readSrc('scripts/legacy-fixtures/electron/file-service.js'),
  readPreloadContractSource(),
  readSrc('src/core/db-backend.ts'),
  readSrc('src/core/storage/types.ts'),
  readSrc('src/core/storage/db.ts'),
  readSrc('src/core/storage/service.ts'),
])
assert.ok(gridSrc.includes('clampCanvasPositionChanges(')
  && gridSrc.includes('Math.max(0, position.x)'),
  '手动拖拽整组钳制 + 位置吸附必须都在 canvasGrid 里')
assert.ok(!gridSrc.includes('clampCanvasOriginPosition({ x: col'),
  '改格子换算的中间态禁止逐点钳制：会把队形压扁且绕过备份')
assert.ok(roomLoaderSrc.includes('rescaleNodesToGrid(entries.map('),
  '惰性对齐只做单位换算，绝不顺带做无备份迁移')
assert.ok(nodeChangeSrc.includes('clampCanvasOriginPosition(cp)'), '落盘层必须留最后一道钳制闸')
assert.ok(gridOpsSrc.includes('computeCanvasMigrationOffset('), '改格子出口必须整组收敛到第一象限')
assert.ok(patchNormSrc.includes('Math.max(0, x)') && patchNormSrc.includes('Math.max(0, y)'),
  'AI patch 的 position 必须钳制而不是静默写负值')
assert.ok(patchDrySrc.includes('atOrigin') && patchDrySrc.includes('clampCanvasOriginPosition(op.position)'),
  'AI 布局 / 新建的预览位置必须等于 commit 落点')
assert.ok(patchCommitSrc.includes('clampCanvasOriginPosition({'), 'AI 自动排布容器也要钳制')
assert.ok(toolSrc.includes('Math.max(0, Number(point.x)'), 'AI 工具入口同样钳制')
assert.ok(loaderSrc.includes('computeCanvasMigrationOffset(baseNodes.map(')
  && loaderSrc.includes('storage.backupRoomGraph(dirPath)')
  && loaderSrc.includes('originMigrated'),
  '房间加载时必须先算迁移量、备份成功才置 originMigrated')
assert.ok(loaderSrc.includes('level: \'error\'') && loaderSrc.includes('画布坐标归位已中止'),
  '备份失败必须给用户可见提示并中止迁移')
assert.ok(loaderSrc.includes('applyCanvasMigrationOffset(node.position, migrationOffset)'),
  '迁移必须整房间共用一个偏移，不能逐个 clamp')
assert.ok(loaderSrc.includes('migrationOffset.dx * loadedViewport.zoom'),
  '迁移后必须补偿 viewport.pan，画面不跳')
assert.ok(loaderSrc.includes('loaded.gridAligned || originMigrated'), '迁移后必须走正规保存链路落盘')
assert.ok(mainSrc.includes("ipcMain.handle('db:backupRoomGraph'")
  && preloadSrc.includes("'db:backupRoomGraph'")
  && fileServiceSrc.includes('backupRoomGraph: function(rootDir, roomPath)')
  && fileServiceSrc.includes("'_graph.json'")
  && fileServiceSrc.includes("'_backup.json'"),
  '备份必须是主进程文件级复制（索引 + 分片 + 清单），且 IPC 白名单放通')
assert.ok(fsbSrc.includes('backupRoomGraph:') && storageTypesSrc.includes('backupRoomGraph:')
  && storageFileSrc.includes('backupRoomGraph: async') && storageServiceSrc.includes('Store.backupRoomGraph'),
  '备份链路必须贯穿 db-backend → StorageBackend → file → store，缺一环就会静默失败')

// ---- 10) 第四轮：fixed 视口合法域（autoPan / 程序化定位越界的收口）----
const legalBounds = { minX: 0, minY: 0, maxX: 3000, maxY: 2200 }
const legalSize = { width: 1200, height: 800 }
const legalMax = maxScrollOffset(legalBounds, 1, legalSize)
assert.deepEqual(legalMax, { left: 1800, top: 1400 })
assert.deepEqual(clampScrollOffset({ left: -120, top: NaN }, legalMax), { left: 0, top: 0 },
  '负偏移 / 脏值保守归 0')
assert.deepEqual(clampScrollOffset({ left: 9999, top: 700 }, legalMax), { left: 1800, top: 700 },
  '超过上界必须截断，而不是让 transform 越过滚动条')
assert.deepEqual(clampScrollOffset({ left: 100, top: 100 }, { left: 0, top: 0 }), { left: 0, top: 0 },
  '内容比视口小时没有任何可滚距离')

// 左上越界：autoPan 写出的正偏移必须被投影回 0，不能累积成滚动条到不了的幽灵区域
const positive = clampFixedViewport(legalBounds, { x: 600, y: 120, zoom: 1 }, legalSize)
assert.deepEqual(positive.offset, { left: 0, top: 0 })
assert.deepEqual(positive.viewport, { x: 0, y: 0, zoom: 1 })
assert.deepEqual(positive.max, legalMax)

// 右下越界：截到滚动上界，绝不允许 viewport.x < -max
const negative = clampFixedViewport(legalBounds, { x: -2500, y: -900, zoom: 1 }, legalSize)
assert.deepEqual(negative.offset, { left: 1800, top: 900 })
assert.deepEqual(negative.viewport, { x: -1800, y: -900, zoom: 1 })
assert.deepEqual(scrollOffsetForViewport(legalBounds, negative.viewport), negative.offset,
  '收敛结果必须与 scroll 投影互为逆运算')

// 幂等：把收敛结果再喂一次必须完全不变，守卫不会自己触发回写死循环
const again = clampFixedViewport(legalBounds, negative.viewport, legalSize)
assert.deepEqual(again.viewport, negative.viewport)
assert.deepEqual(again.offset, negative.offset)

// 倍率变化导致上界收缩：旧的滚动位置不能留在新上界之外
const half = clampFixedViewport(legalBounds, { x: -1600, y: 0, zoom: 0.5 }, legalSize)
assert.deepEqual(half.offset, { left: 300, top: 0 })
assert.deepEqual(half.viewport, { x: -300, y: 0, zoom: 0.5 })

// 标头让位量必须参与上界：不传会少算 44 / 26，最右最下留白被裁
const withRuler = clampFixedViewport(legalBounds, { x: -9999, y: -9999, zoom: 1 },
  legalSize, { width: 44, height: 26 })
assert.deepEqual(withRuler.offset, { left: 1844, top: 1426 })
assert.deepEqual(withRuler.viewport, { x: -1844, y: -1426, zoom: 1 })

const dirty = clampFixedViewport(legalBounds, { x: NaN, y: -Infinity, zoom: 0 }, legalSize)
assert.deepEqual(dirty.viewport, { x: 0, y: 0, zoom: 1 }, '脏 viewport 保守收敛到世界原点')

// ---- 11) 拖节点 / 拖组贴边自动滚 + 拖拽期间包围盒单调（2026-12-16）----
// 两个手感问题：① 拖到窗口贴边时画布不滚；② 往回拖时画布却自动缩小（包围盒
// 实时收缩 ⇒ spacer 变短 ⇒ 浏览器把 scroll 钳回新上界 ⇒ 屏幕内容整体跳）。
// 规则全部收在纯函数里真跑，接线用静态断言锁死。
{
  const rect = { left: 100, top: 100, right: 900, bottom: 700 }
  const zone = CANVAS_DRAG_AUTOPAN_EDGE_ZONE_PX
  assert.ok(zone > 0, '拖拽感应带必须是正数')

  // 11a) 缺省 edgeZone = 0：只有真正越界才滚 —— 选区手势的既有手感一行不变
  assert.deepEqual(planCanvasAutoScroll({ x: 500, y: 400 }, rect), { dx: 0, dy: 0 }, '画布内一律不滚')
  assert.deepEqual(planCanvasAutoScroll({ x: 880, y: 400 }, rect), { dx: 0, dy: 0 },
    '缺省口径下贴边不算越界')
  const outside = planCanvasAutoScroll({ x: 940, y: 400 }, rect)
  assert.ok(outside.dx > 0 && outside.dy === 0, '越界才滚，且两轴独立')

  // 11b) edgeZone > 0：进入边缘带就开始滚，四向对称，越靠边越快
  assert.deepEqual(planCanvasAutoScroll({ x: 500, y: 400 }, rect, { edgeZone: zone }), { dx: 0, dy: 0 },
    '感应带之外仍然不滚')
  const inBand = planCanvasAutoScroll({ x: 880, y: 400 }, rect, { edgeZone: zone })
  assert.ok(inBand.dx > 0 && inBand.dy === 0, '进入右边缘带就开始往右滚')
  const deeper = planCanvasAutoScroll({ x: 895, y: 400 }, rect, { edgeZone: zone })
  assert.ok(deeper.dx >= inBand.dx, '越靠边越快')
  assert.ok(planCanvasAutoScroll({ x: 110, y: 400 }, rect, { edgeZone: zone }).dx < 0,
    '左边缘带往回滚：左上还有可滚距离时必须能往回滚')
  const topBand = planCanvasAutoScroll({ x: 500, y: 105 }, rect, { edgeZone: zone })
  assert.ok(topBand.dy < 0 && topBand.dx === 0, '上边缘带往上滚')
  assert.ok(planCanvasAutoScroll({ x: 500, y: 695 }, rect, { edgeZone: zone }).dy > 0, '下边缘带往下滚')
  assert.deepEqual(planCanvasAutoScroll({ x: 900 - zone, y: 400 }, rect, { edgeZone: zone }),
    { dx: 0, dy: 0 }, '带边界上恰好为 0：连续，不会在边缘来回抖')

  // 11c) 退化保护：zone 再大也不许把矩形收缩成「指针在哪都算越界」
  assert.deepEqual(planCanvasAutoScroll({ x: 15, y: 10 }, { left: 0, top: 0, right: 30, bottom: 20 },
    { edgeZone: 9999 }), { dx: 0, dy: 0 }, '收缩后内矩形至少留 2px：正中间永远不滚')
  assert.deepEqual(planCanvasAutoScroll({ x: 15, y: 10 }, { left: 0, top: 0, right: 0, bottom: 0 },
    { edgeZone: zone }), { dx: 0, dy: 0 }, '退化矩形一律不滚')
  assert.deepEqual(planCanvasAutoScroll({ x: NaN, y: NaN }, rect, { edgeZone: zone }), { dx: 0, dy: 0 },
    '脏指针不滚')
  assert.deepEqual(planCanvasAutoScroll(null, rect, { edgeZone: zone }), { dx: 0, dy: 0 })
  assert.equal(isAutoScrolling({ dx: 0, dy: 0 }), false)
  assert.equal(isAutoScrolling({ dx: 1, dy: 0 }), true)

  // 11d) 拖拽期间包围盒只增不减；没有会话（floor = null）时行为一行不变
  const tight = { minX: 0, minY: 0, maxX: 1200, maxY: 900 }
  const grown = { minX: 0, minY: 0, maxX: 3000, maxY: 2400 }
  assert.deepEqual(unionScrollContentBounds(tight, null), tight)
  assert.deepEqual(unionScrollContentBounds(tight, grown), grown, 'floor 更大 ⇒ 托住不缩')
  assert.deepEqual(unionScrollContentBounds(grown, tight), grown, 'floor 更小 ⇒ 允许增长')
  assert.deepEqual(unionScrollContentBounds(tight, { minX: -500, minY: -400, maxX: 100, maxY: 80 }),
    { minX: 0, minY: 0, maxX: 1200, maxY: 900 },
    '左上恒为世界原点：floor 的负 min 绝不参与并集（否则滚动 0 位会被拖到负坐标）')
  assert.deepEqual(unionScrollContentBounds({ minX: 0, minY: 0, maxX: NaN, maxY: Infinity }, null),
    { minX: 0, minY: 0, maxX: 0, maxY: 0 }, '脏值保守归原点，不把内容尺寸撑爆')
  let floor: any = null
  const widths: number[] = []
  for (const t of [tight, { minX: 0, minY: 0, maxX: 2000, maxY: 900 },
    { minX: 0, minY: 0, maxX: 800, maxY: 600 }, tight]) {
    floor = unionScrollContentBounds(t, floor)
    widths.push(floor.maxX)
  }
  assert.deepEqual(widths, [1200, 2000, 2000, 2000], '往回拖时包围盒不得收缩')

  // 11e) 接线：画布 / 组手势 / 跟随循环 / 会话真源
  const [dragSessionSrc, dragAutoPanSrc, groupGestureSrc, rangeGestureSrc] = await Promise.all([
    readSrc('src/features/graph/GraphCanvas/model/canvasDragSession.ts'),
    readSrc('src/features/graph/GraphCanvas/model/useCanvasDragAutoPan.ts'),
    readSrc('src/features/graph/GraphCanvas/group/useGroupGesture.ts'),
    readSrc('src/features/graph/GraphCanvas/model/useCellRangeSelectionGesture.ts'),
  ])
  const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  const autoPanCode = strip(dragAutoPanSrc)
  const groupGestureCode = strip(groupGestureSrc)

  assert.ok(canvasSrc.includes('useCanvasDragAutoPan(containerRef)'), '画布必须挂上拖拽跟随循环')
  assert.ok(canvasSrc.includes('unionScrollContentBounds(tightContentBounds, boundsFloorRef.current)')
    && canvasSrc.includes('boundsFloorRef.current = null'),
    '拖拽期间包围盒必须走单调 union；松手后必须清空 floor 才能自动收紧')
  assert.ok(canvasSrc.includes('onNodeDragStart={beginCanvasDragSession}')
    && canvasSrc.includes('onNodeDragStop={endCanvasDragSession}')
    && canvasSrc.includes('onSelectionDragStart={beginCanvasDragSession}')
    && canvasSrc.includes('onSelectionDragStop={endCanvasDragSession}'),
    'xyflow 节点 / 选区拖拽必须开关拖拽会话')

  assert.ok(autoPanCode.includes('host.scrollLeft = beforeLeft + delta.dx')
    && autoPanCode.includes('host.scrollTop = beforeTop + delta.dy'),
    '跟随循环只写 scrollLeft/Top：镜头唯一真源仍是原生滚动')
  assert.ok(!autoPanCode.includes('setViewport') && !autoPanCode.includes('panBy')
    && !autoPanCode.includes('applyFixedViewport'),
    '跟随循环绝不写 transform：绕过滚动条会让网格向负世界漂移')
  assert.ok(autoPanCode.includes('CANVAS_DRAG_AUTOPAN_EDGE_ZONE_PX'),
    '拖拽必须用贴边感应带（选区手势保持 0）')
  assert.ok(!rangeGestureSrc.includes('edgeZone'),
    '选区手势不得传 edgeZone：画布内一律不滚，既有框选手感不变')
  assert.ok(autoPanCode.includes("new PointerEvent('pointermove'") && autoPanCode.includes("new MouseEvent('mousemove'"),
    '必须同时补发 pointermove（组手势）与 mousemove（d3-drag / xyflow）')
  assert.ok(autoPanCode.includes('pointerId: move.pointerId') && autoPanCode.includes('view: window'),
    '合成事件必须带 pointerId（组手势按它过滤会话）与 view: window（d3 的 select(event.view)）')
  const dispatchIdx = autoPanCode.indexOf('dispatchSyntheticMove(move)')
  const scrollIdx = autoPanCode.indexOf('host.scrollLeft = beforeLeft + delta.dx')
  assert.ok(dispatchIdx > 0 && scrollIdx > dispatchIdx,
    '顺序必须是「先补发上一帧的合成事件、再滚本帧」：同帧补发会读到旧 transform')
  assert.ok(autoPanCode.includes('resetCanvasDragSession()')
    && autoPanCode.includes('event.buttons === 0')
    && autoPanCode.includes(".key === 'Escape'")
    && autoPanCode.includes("'windowblur'"),
    '安全网必须齐全：blur / Escape / pointerup / pointercancel / buttons === 0')
  assert.ok(autoPanCode.includes('window.cancelAnimationFrame(raf)'),
    '松手后跟随循环必须立刻停，否则镜头会被带离用户松手的位置')

  assert.ok(dragSessionSrc.includes('export function resetCanvasDragSession')
    && dragSessionSrc.includes('useSyncExternalStore'),
    '会话真源必须模块级 + 计数器 + reset 兜底')

  assert.ok(groupGestureCode.includes('beginCanvasDragSession()')
    && groupGestureCode.includes('endCanvasDragSession()'),
    '组 move / resize 同样要开关拖拽会话')
  assert.ok(groupGestureCode.includes('openDragSession()') && groupGestureCode.includes('closeDragSession()'),
    '组手势必须用 ref 记账开关会话：提前 return 的分支太多，靠 begin/end 配对会漏')

  // 11f) 【2026-12-16】节点 resize 也是「拖」：必须走同一套会话（否则贴边不自动滚、往回缩画布立刻缩小）
  const canvasModelSrc2 = await readSrc('src/features/graph/GraphCanvas/model/useGraphCanvasModel.ts')
  const canvasModelCode2 = strip(canvasModelSrc2)
  assert.ok(canvasModelCode2.includes('syncResizeDragSession(changes)')
    && canvasModelCode2.includes('beginCanvasDragSession()')
    && canvasModelCode2.includes('endCanvasDragSession()'),
    '节点 resize 必须开关拖拽会话：接在 handleNodesChange 这个唯一尺寸收口点，不必每种卡片各接一遍')
  assert.ok(canvasModelCode2.includes("if (change.type !== 'dimensions') continue")
    && canvasModelCode2.includes('change.resizing === true')
    && canvasModelCode2.includes('change.resizing === false'),
    '只认手动 resize（带 resizing 标记）：xyflow 自动测量派发的 dimensions 不得误开会话')
  assert.ok(canvasModelCode2.includes('resizeSessionOpenRef.current && getCanvasDragSessionSnapshot().active'),
    'resize 逐帧都会派发 resizing:true，必须用 ref 防重复 begin；且要核对快照仍 active，否则安全网 reset 后 resize 会永久失去跟随')
  assert.ok(canvasModelCode2.includes('if (!resizeSessionOpenRef.current) return')
    && canvasModelCode2.includes('useEffect(() => () => {'),
    '切 tab / 卸载时必须收掉 resize 会话：否则跟随循环与单调包围盒会常驻')

  // 11g) 【2026-12-16】组拖拽的收口安全网必须覆盖**事务**，不只是镜头
  // 只 reset 镜头会话时，写回层 moveSession 会一直挂着：temporal.pause() 冻结撤销历史，
  // 且 beginGroupMove 因 moveSession 非空永久拒绝后续所有组拖拽（组再也拖不动，只能刷新）。
  assert.ok(groupGestureCode.includes('if (event.isTrusted && event.buttons === 0)'),
    'pointermove 必须识别「真实事件但没有任何按键」= 手势早就结束了（窗口外松手收不到 pointerup）')
  const buttonsGuardAt = groupGestureCode.indexOf('if (event.isTrusted && event.buttons === 0)')
  const cancelAt = groupGestureCode.indexOf('cancelActiveSession()', buttonsGuardAt)
  assert.ok(buttonsGuardAt > 0 && cancelAt > buttonsGuardAt,
    '识别到按键全松开时必须 cancelActiveSession（收口事务），不能只关镜头会话')
  assert.ok(/cancelActiveSession\(\)\s*\n\s*setGroupDropTargets\(\[\]\)/.test(groupGestureCode),
    '新一次 pointerdown 必须先收口可能悬挂的上一次会话：否则 beginGroupMove 会被残留的 moveSession 拒绝')
  assert.ok(!/closeDragSession\(\)\s*\n\s*setGroupDropTargets\(\[\]\)/.test(groupGestureCode),
    'pointerdown 不得退回「只关镜头会话」：那正是「组再也拖不动」的根因')
}

console.log('Canvas pan mode (fixed world origin + viewport clamp guard + migration) verified')
