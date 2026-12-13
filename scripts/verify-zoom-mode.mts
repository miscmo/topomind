/**
 * 画布缩放「单一普通缩放模式」验证：纯函数 esbuild 真跑 + 配置白名单 + 源码接线契约。
 *
 * 跑法：npm run verify:zoom:mode
 *
 * 【2026-12-06】远景缩放（far / 语义缩放）整体下线。根因：远景按
 * `--tm-glyph-comp` 放大节点视觉壳，放大量正比于节点自身宽度，导致节点边框
 * 的中心线离开格线坐标，同一格列的边界互相错开。画布现在只有 normal 一种行为：
 * 纯几何等比缩放，30%~200%，不隐藏节点、不做字形补偿、任意比例可编辑。
 * 旧 `_config.json` 里存过 `far` 的房间经归一化收敛为 normal，无需磁盘迁移。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const readSrc = (p: string) => readFile(new URL('../' + p, import.meta.url), 'utf-8')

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
  DEFAULT_ZOOM_MODE, ZOOM_MODE_IDS, ZOOM_MODE_BOUNDS, ZOOM_MODE_LABELS, ZOOM_MODE_HINTS,
  NORMAL_MIN_RAW_ZOOM, NORMAL_MAX_RAW_ZOOM, NORMAL_SEMANTIC_ZOOM_VARS,
  normalizeZoomMode, normalizeRoomZoomModes, resolveZoomModeForRoom,
  clampRawZoomForMode, rebaseViewportZoomForMode, rebaseViewportForMode,
  fromDisplayPercentForMode, semanticZoomVarsForMode, screenCompensationForMode,
  detailTierForMode, computeCanvasReadOnlyForMode, isCompactZoomForMode,
  lodModeForZoomMode,
} = await loadBundled('../src/domain/graph/zoomModes.ts')

// ---- 1) 单一模式：远景已移除，默认与唯一可选值都是 normal ----
assert.equal(DEFAULT_ZOOM_MODE, 'normal', '远景模式下线后默认必须是普通缩放')
assert.deepEqual([...ZOOM_MODE_IDS], ['normal'], '只能有一个缩放模式')
assert.equal(ZOOM_MODE_LABELS.normal, '普通缩放')
assert.ok(ZOOM_MODE_HINTS.normal.includes('可编辑'))
assert.equal((ZOOM_MODE_BOUNDS as Record<string, unknown>).far, undefined, '远景边界必须移除')
assert.equal(ZOOM_MODE_BOUNDS.normal.minRawZoom, 0.3)
assert.equal(ZOOM_MODE_BOUNDS.normal.maxRawZoom, 2)
assert.equal(ZOOM_MODE_BOUNDS.normal.minDisplayPercent, 30)
assert.equal(ZOOM_MODE_BOUNDS.normal.maxDisplayPercent, 200)
assert.equal(NORMAL_MIN_RAW_ZOOM, 0.3)
assert.equal(NORMAL_MAX_RAW_ZOOM, 2)

// ---- 2) 旧档兼容：任何 far / 脏值都收敛为 normal，按房间互不串味 ----
for (const raw of ['far', 'normal', 'bogus', undefined, null, 42]) {
  assert.equal(normalizeZoomMode(raw), 'normal', `脏值 ${String(raw)} 必须收敛到 normal`)
}
assert.deepEqual(normalizeRoomZoomModes(null), {})
assert.deepEqual(normalizeRoomZoomModes([]), {})
assert.deepEqual(normalizeRoomZoomModes({ a: 'far', b: 'normal', '': 'far' }),
  { a: 'normal', b: 'normal' }, '旧档 far 必须自动迁移，且空房间键被丢弃')
const legacyModes = { '/kb/room-a': 'far', '/kb/room-b': 'normal' }
const normalized = normalizeRoomZoomModes(legacyModes)
assert.deepEqual(normalizeRoomZoomModes(normalized), normalized, '归一化必须幂等')
assert.equal(resolveZoomModeForRoom(legacyModes, '/kb/room-a'), 'normal')
assert.equal(resolveZoomModeForRoom(legacyModes, '/kb/unknown'), 'normal')
assert.equal(resolveZoomModeForRoom(legacyModes, ''), 'normal')

// ---- 3) 钳制与重定基：只钳到 30%~200%，绝不改写用户镜头 ----
assert.equal(clampRawZoomForMode('normal', 4), 2)
assert.equal(clampRawZoomForMode('normal', 0.01), 0.3)
assert.equal(clampRawZoomForMode('normal', 1.8), 1.8)
for (const legacy of [1, 0.5, 0.65]) {
  assert.equal(rebaseViewportZoomForMode('normal', legacy), legacy,
    `历史默认值 ${legacy} 不得再被重定基到 100%`)
}
assert.equal(rebaseViewportZoomForMode('normal', 0.65), 0.65, '手动停在 65% 重开必须还是 65%')
assert.equal(rebaseViewportZoomForMode('normal', 1.8), 1.8, '180% 必须保留')
assert.equal(rebaseViewportZoomForMode('normal', 9), 2)
assert.equal(rebaseViewportZoomForMode('normal', Number.NaN), 1)
assert.deepEqual(rebaseViewportForMode('normal', { x: 12, y: 34, zoom: 0.65 }),
  { x: 12, y: 34, zoom: 0.65 }, '重定基只改 zoom，pan 原样保留')
assert.equal(fromDisplayPercentForMode('normal', 150), 1.5, '150% 必须真的放大')
assert.equal(fromDisplayPercentForMode('normal', 999), 2)
assert.equal(fromDisplayPercentForMode('normal', 1), 0.3)

// ---- 4) 全部远景语义恒等：字形 / 细节 / 正文 / 只读 / 紧凑 / LOD ----
assert.deepEqual(NORMAL_SEMANTIC_ZOOM_VARS,
  { glyphCompensation: 1, detailAlpha: 1, detailHit: 'auto' })
for (const raw of [0.3, 0.5, 1, 1.8, 2]) {
  assert.deepEqual(semanticZoomVarsForMode('normal', raw), NORMAL_SEMANTIC_ZOOM_VARS,
    `${raw} 的语义变量必须恒等（不得随镜头放大节点）`)
  assert.equal(screenCompensationForMode('normal', raw, 1), 1, '正文预览必须跟镜头等比缩放')
  assert.equal(detailTierForMode('normal', raw), 2, '缩小也不得卸载工具栏 / resizer / 手柄')
  assert.equal(isCompactZoomForMode('normal', raw), false, '不存在紧凑行程')
  const state = computeCanvasReadOnlyForMode('normal', raw, 0)
  assert.equal(state.readOnly, false, `${raw} 必须可编辑`)
  assert.equal(state.reason, 'editable')
  assert.equal(lodModeForZoomMode('normal', 'force'), 'off', 'LOD 必须恒关')
  assert.equal(lodModeForZoomMode('normal', 'auto'), 'off')
}
// 即便传入已废弃的 far，也不得复活远景语义（单模式是硬契约）。
assert.deepEqual(semanticZoomVarsForMode('far' as never, 0.2), NORMAL_SEMANTIC_ZOOM_VARS)
assert.equal(screenCompensationForMode('far' as never, 0.2, 6.5), 1)
assert.equal(detailTierForMode('far' as never, 0.2), 2)
assert.equal(isCompactZoomForMode('far' as never, 0.1), false)
assert.equal(computeCanvasReadOnlyForMode('far' as never, 0.5, 3).readOnly, false)
assert.equal(lodModeForZoomMode('far' as never, 'force'), 'off')

// ---- 5) _config.json 白名单：旧值写进配置后必须能原样收敛读回来 ----
const { normalizeConfig } = await loadBundled('../src/core/storage/normalizeConfig.ts')
const roundTrip = normalizeConfig({ roomZoomModes: legacyModes, roomProfiles: { '/kb/room-a': 'tree' } })
assert.deepEqual(roundTrip.roomZoomModes, { '/kb/room-a': 'normal', '/kb/room-b': 'normal' })
assert.deepEqual(roundTrip.roomProfiles, { '/kb/room-a': 'tree' }, '不得顺手破坏 roomProfiles')
assert.deepEqual(normalizeConfig({}).roomZoomModes, {})
assert.deepEqual(normalizeConfig({ roomZoomModes: { r: 'far' } }).roomZoomModes, { r: 'normal' })

// ---- 6) 源码接线契约：远景分支不得复活 + 描边 / hover 契约 ----
const [
  typesSrc, configSrc, serviceSrc, hydrateSrc, uiStoreSrc,
  zoomModesSrc, canvasSrc, modelSrc, lodHookSrc, viewSrc, bridgeSrc,
  cardSrc, containerSrc, edgeSrc,
] = await Promise.all([
  readSrc('src/core/storage/types.ts'),
  readSrc('src/core/storage/normalizeConfig.ts'),
  readSrc('src/core/storage/service.ts'),
  readSrc('src/application/config/configService.ts'),
  readSrc('src/stores/graphUiStore.ts'),
  readSrc('src/domain/graph/zoomModes.ts'),
  readSrc('src/features/graph/GraphCanvas/GraphCanvas.tsx'),
  readSrc('src/features/graph/GraphCanvas/model/useGraphCanvasModel.ts'),
  readSrc('src/features/graph/GraphCanvas/model/useSemanticLod.ts'),
  readSrc('src/features/graph/GraphPage/components/CanvasViewSettings.tsx'),
  readSrc('src/features/graph/GraphCanvas/components/CanvasZoomBridge.tsx'),
  readSrc('src/features/graph/GraphCanvas/nodes/KnowledgeCard/KnowledgeCard.tsx'),
  readSrc('src/features/graph/GraphCanvas/nodes/ContainerCard/ContainerCard.tsx'),
  readSrc('src/features/graph/GraphCanvas/edges/FloatingEdge.tsx'),
])

assert.ok(typesSrc.includes('roomZoomModes?: Record<string, ZoomMode>'), 'VaultConfig 必须保留旧档字段')
assert.ok(configSrc.includes('normalizeRoomZoomModes(c.roomZoomModes)'), 'normalizeConfig 必须显式重建字段')
assert.ok(serviceSrc.includes('if (config.roomZoomModes !== undefined)')
  && serviceSrc.includes('nextConfig.roomZoomModes = config.roomZoomModes'), 'writeConfig 必须显式透传字段')
assert.ok(hydrateSrc.includes('setRoomZoomModes('), '启动 hydrate 必须把配置灌进 store')
assert.ok(uiStoreSrc.includes('roomZoomModes: {}') && uiStoreSrc.includes('activeZoomMode: DEFAULT_ZOOM_MODE'),
  'store 必须有按房间配置与活跃模式两份状态')

// 远景分支全链路不得复活。
for (const [name, src] of [
  ['zoomModes', zoomModesSrc], ['GraphCanvas', canvasSrc], ['useGraphCanvasModel', modelSrc],
  ['CanvasViewSettings', viewSrc], ['CanvasZoomBridge', bridgeSrc],
  ['KnowledgeCard', cardSrc], ['ContainerCard', containerSrc], ['FloatingEdge', edgeSrc],
] as const) {
  assert.ok(!src.includes("=== 'far'") && !src.includes("=== \"far\""),
    `${name} 不得再有远景模式分支`)
}
assert.ok(!zoomModesSrc.includes('semanticZoomVarsForZoom'), '模式规则源不得再引用远景换算')
assert.ok(!viewSrc.includes('data-tm-zoom-mode='), '左栏不得再暴露缩放模式两态开关')
assert.ok(!viewSrc.includes('data-tm-lod-preserved-depth-select'), '左栏不得再留失效的 LOD 控件')

// 节点视觉壳 1:1：这是「边框与格线重合」的几何前提，绝不能被 transform 破坏。
assert.ok(cardSrc.includes('data-tm-glyph-layer'), '视觉壳语义宿主必须保留')
assert.ok(!cardSrc.includes('scale(var(--tm-glyph-comp'), '视觉壳不得再被字形补偿缩放')
assert.ok(!cardSrc.includes('scale(var(--tm-screen-comp'), '正文预览不得再反向撑大')
assert.ok(cardSrc.includes('buildCenteredNodeStroke('), '居中描边单一真源必须保留')
assert.ok(canvasSrc.includes("setProperty('--tm-glyph-comp'")
  && canvasSrc.includes('NORMAL_SEMANTIC_ZOOM_VARS'), '画布必须下发恒等语义变量')
assert.ok(canvasSrc.includes('publishCanvasEditable(tabId)')
  && !canvasSrc.includes('publishCanvasReadOnly('), '画布必须恒发布可编辑态')
assert.ok(canvasSrc.includes('ZOOM_MODE_BOUNDS[zoomMode]')
  && canvasSrc.includes('minZoom={zoomBounds.minRawZoom}') && canvasSrc.includes('maxZoom={zoomBounds.maxRawZoom}'),
  'ReactFlow 边界仍取唯一规则源')
assert.ok(canvasSrc.includes('data-tm-canvas-zoom-mode={zoomMode}'), '画布必须暴露模式语义属性')
assert.ok(modelSrc.includes("rebaseViewportForMode('normal', storedViewport)")
  && !modelSrc.includes('rebaseViewport(storedViewport)'), '落盘 viewport 不得重定基')
assert.ok(lodHookSrc.includes('lodModeForZoomMode(zoomMode, prefs.mode)'), 'LOD 必须经单一模式闸门（恒 off）')
assert.ok(bridgeSrc.includes("fromDisplayPercentForMode('normal', percent)"), 'GUI 桥必须支持 >100%')

// hover 临时反馈（抬层 / 换色 / 控件挂载）已整体下线：鼠标悬停时节点必须完全静止，
// 只有点击选中才出现高亮框 + 工具条 + 四角 resize（选中态由 xyflow elevateNodesOnSelect 抬层）。
assert.ok(!cardSrc.includes('HOVER_FEEDBACK_Z_INDEX')
  && !cardSrc.includes('setHoverElevated')
  && !cardSrc.includes('onPointerEnter') && !cardSrc.includes('onPointerLeave'),
  'hover 不得再产生抬层 / 进出事件，节点悬停时保持静止')
// 容器 / 连线不再按远景阈值降级细节。
assert.ok(!containerSrc.includes('PREVIEW_MIN_DISPLAY_PERCENT')
  && !edgeSrc.includes('ARROW_MIN_ZOOM'), '远景细节降级必须下线')

// 【2026-12-08 P0 镜头节流】滚轮缓动按房间规模分级的纯函数与接线契约。
// 慢帧瓶颈是每次 viewport 变化后的 Blink style/layout/Layerize，所以「一次手势
// 触发多少次镜头更新」是可压缩自变量；但总缩放量必须严格守恒，小图手感不得变化。
const {
  WHEEL_SMOOTH_TAU_MS, WHEEL_SMOOTH_TAU_COMPACT_MS,
  wheelSmoothTauForGraph, wheelDeltaStep,
} = await loadBundled('../src/domain/graph/zoomScale.ts')

let prevTau = Infinity
for (const count of [0, 1, 100, 300, 600, 800, 1200, 1600, 2000, 4000, 10000]) {
  const tau = wheelSmoothTauForGraph(count)
  assert.ok(Number.isFinite(tau) && tau >= WHEEL_SMOOTH_TAU_COMPACT_MS && tau <= WHEEL_SMOOTH_TAU_MS,
    `节点数 ${count} 的缓动常数必须落在 [${WHEEL_SMOOTH_TAU_COMPACT_MS}, ${WHEEL_SMOOTH_TAU_MS}]`)
  assert.ok(tau <= prevTau, `缓动常数必须随节点数单调不增（${count}）`)
  prevTau = tau
}
assert.equal(wheelSmoothTauForGraph(600), WHEEL_SMOOTH_TAU_MS, '600 节点以下必须保持历史手感')
assert.equal(wheelSmoothTauForGraph(1600), WHEEL_SMOOTH_TAU_COMPACT_MS, '1600 节点以上必须全量收紧')
assert.equal(wheelSmoothTauForGraph(4000), WHEEL_SMOOTH_TAU_COMPACT_MS, '4000 节点仍在紧凑档')
assert.equal(wheelSmoothTauForGraph(Number.NaN), WHEEL_SMOOTH_TAU_MS, '非有限节点数回退默认手感')
assert.equal(wheelDeltaStep(80, 16), wheelDeltaStep(80, 16, WHEEL_SMOOTH_TAU_MS),
  '省略 tau 时行为必须与历史默认完全一致')

// 指数衰减拆分是可乘的：无论 tau 取哪一档，累计派发的 deltaY 都必须收敛到原始增量。
function simulateGesture(tau: number) {
  let remaining = 80
  let total = 0
  let frames = 0
  while (Math.abs(remaining) > 0.3 && frames < 500) {
    const step = wheelDeltaStep(remaining, 16, tau)
    remaining -= step
    total += step
    frames += 1
  }
  return { total, frames }
}
const smallGesture = simulateGesture(WHEEL_SMOOTH_TAU_MS)
const largeGesture = simulateGesture(WHEEL_SMOOTH_TAU_COMPACT_MS)
assert.ok(Math.abs(smallGesture.total - 80) < 0.5 && Math.abs(largeGesture.total - 80) < 0.5,
  '两档缓动的总缩放量都必须守恒（不改变一格滚轮的缩放幅度）')
assert.ok(largeGesture.frames * 2 < smallGesture.frames,
  `大图手势帧数必须不到小图的一半（小 ${smallGesture.frames} / 大 ${largeGesture.frames}）`)
// 【2026-12-12】自由画布下线：滚轮不再缩放，画布侧的逐帧缓动接线整体移除，
// zoomScale 的分级缓动纯函数仍作为历史规则源在这里真跑（Ctrl/⌘+滚轮走锚定缩放）。
assert.ok(!canvasSrc.includes('wheelSmoothTauForGraph(')
  && !canvasSrc.includes('wheelDeltaStep(')
  && !canvasSrc.includes('wheelTauRef'),
  '画布不得再接旧滚轮缩放缓动链')

// 【2026-12-13 P0】固定左上角模式的镜头更新节流：纯函数真跑 + 外壳接线形状。
// 与上面 12-08 的分级缓动是两代链路：旧链逐帧缓动已随自由画布下线移除，
// 新链在滚动外壳把同窗 wheel 事件合并成一次镜头更新，总缩放量仍严格守恒。
const {
  ZOOM_THROTTLE_RAMP_FROM, ZOOM_THROTTLE_RAMP_TO, ZOOM_THROTTLE_MAX_FRAMES,
  canvasZoomThrottleFramesForGraph, normalizeWheelDelta,
  MAX_WHEEL_DELTA, clampPendingWheelDelta,
} = await loadBundled('../src/domain/graph/zoomScale.ts')

let prevThrottleFrames = 0
for (const count of [0, 1, 100, 600, 800, 1200, 1600, 4000, 10000]) {
  const frames = canvasZoomThrottleFramesForGraph(count)
  assert.ok(Number.isInteger(frames) && frames >= 1 && frames <= ZOOM_THROTTLE_MAX_FRAMES,
    `节点数 ${count} 的节流帧间隔必须落在 [1, ${ZOOM_THROTTLE_MAX_FRAMES}]`)
  assert.ok(frames >= prevThrottleFrames, `节流帧间隔必须随节点数单调不减（${count}）`)
  prevThrottleFrames = frames
}
assert.equal(canvasZoomThrottleFramesForGraph(ZOOM_THROTTLE_RAMP_FROM), 1, '600 节点以下零行为变化')
assert.equal(canvasZoomThrottleFramesForGraph(ZOOM_THROTTLE_RAMP_TO), ZOOM_THROTTLE_MAX_FRAMES,
  '1600 节点以上全量节流')
assert.equal(canvasZoomThrottleFramesForGraph(Number.NaN), 1, '非有限节点数回退不节流')
// 归一化守恒：任一 deltaMode 下 2^(-normalized·0.002) 必须等于原 2^(-clamped·scale)。
for (const [deltaY, scale] of [[220, 0.002], [3, 0.002], [5, 0.05], [1, 1], [-220, 0.002]]) {
  const normalized = normalizeWheelDelta(deltaY, scale)
  const expected = Math.pow(2, -Math.min(MAX_WHEEL_DELTA, Math.max(-MAX_WHEEL_DELTA, deltaY)) * scale)
  assert.ok(Math.abs(Math.pow(2, -normalized * 0.002) - expected) < 1e-12,
    `归一后缩放因子必须与原口径严格相等（deltaY=${deltaY}, scale=${scale}）`)
}
assert.equal(clampPendingWheelDelta(normalizeWheelDelta(220, 0.002) * 10), MAX_WHEEL_DELTA * 2,
  '连续捏合的积压增量必须被钳住，不能让镜头一次跳太多')
const frameSrcThrottle = await readSrc('src/features/graph/GraphCanvas/components/CanvasScrollFrame.tsx')
assert.ok(frameSrcThrottle.includes('canvasZoomThrottleFramesForGraph(nodeCount)')
  && frameSrcThrottle.includes('clampPendingWheelDelta(pendingDelta + normalized)')
  && frameSrcThrottle.includes('applyLegalViewport(next.viewport)')
  && frameSrcThrottle.includes('cancelAnimationFrame(raf)'),
  '滚动外壳必须接按规模分级的镜头节流，仍走统一合法视口投影，且卸载时丢弃残留增量')

// 【2026-12-13 P1】LOD 恒 off 时不得为每张可见卡片建立折叠徽标订阅。
assert.equal(lodModeForZoomMode('normal', 'auto'), 'off', '单一普通缩放模式下 LOD 必须恒 off')
const cardSrcThrottle = await readSrc('src/features/graph/GraphCanvas/nodes/KnowledgeCard/KnowledgeCard.tsx')
assert.ok(cardSrcThrottle.includes('LOD_COLLAPSE_BADGE_ENABLED && <LodCollapseBadge nodeId={id} />')
  && cardSrcThrottle.includes("lodModeForZoomMode(DEFAULT_ZOOM_MODE, 'auto') !== 'off'"),
  '徽标必须用模式真源短路；恢复语义缩放后链路须自动复原')

console.log('ZOOM_MODE_VERIFIED')
