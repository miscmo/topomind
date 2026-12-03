/**
 * 画布缩放模式（远景 / 普通）单项验证：纯函数 esbuild 真跑 + 配置白名单 + 源码接线契约。
 *
 * 跑法：npm run verify:zoom:mode
 *
 * 刻意不查 GUI：远景是默认值，既有 verify:linked:gui / verify:node:body:gui 的
 * LOD / 只读 / 字形断言全部逐值不变；普通模式的 GUI 走独立冒烟（不纳入 verify-all）。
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

const zm = await loadBundled('../src/domain/graph/zoomModes.ts')
const {
  DEFAULT_ZOOM_MODE, ZOOM_MODE_IDS, ZOOM_MODE_BOUNDS, ZOOM_MODE_LABELS, ZOOM_MODE_HINTS,
  NORMAL_MIN_RAW_ZOOM, NORMAL_MAX_RAW_ZOOM,
  normalizeZoomMode, normalizeRoomZoomModes, resolveZoomModeForRoom,
  clampRawZoomForMode, rebaseViewportZoomForMode, rebaseViewportForMode,
  fromDisplayPercentForMode, NORMAL_SEMANTIC_ZOOM_VARS, semanticZoomVarsForMode,
  screenCompensationForMode, detailTierForMode, computeCanvasReadOnlyForMode,
  isCompactZoomForMode, lodModeForZoomMode,
} = zm

// ---- 1) 默认值与边界：默认仍是远景，普通模式是 30%~200% 的纯几何缩放 ----
assert.equal(DEFAULT_ZOOM_MODE, 'far', '默认必须保持远景，既有回归零改动')
assert.deepEqual([...ZOOM_MODE_IDS], ['far', 'normal'])
assert.equal(ZOOM_MODE_BOUNDS.far.minRawZoom, 0.05)
assert.equal(ZOOM_MODE_BOUNDS.far.maxRawZoom, 1)
assert.equal(ZOOM_MODE_BOUNDS.far.minDisplayPercent, 5)
assert.equal(ZOOM_MODE_BOUNDS.far.maxDisplayPercent, 100)
assert.equal(ZOOM_MODE_BOUNDS.normal.minRawZoom, 0.3)
assert.equal(ZOOM_MODE_BOUNDS.normal.maxRawZoom, 2)
assert.equal(ZOOM_MODE_BOUNDS.normal.minDisplayPercent, 30)
assert.equal(ZOOM_MODE_BOUNDS.normal.maxDisplayPercent, 200)
assert.equal(NORMAL_MIN_RAW_ZOOM, 0.3)
assert.equal(NORMAL_MAX_RAW_ZOOM, 2)
assert.equal(ZOOM_MODE_LABELS.far, '远景缩放')
assert.equal(ZOOM_MODE_LABELS.normal, '普通缩放')
assert.ok(ZOOM_MODE_HINTS.far.includes('只读') && ZOOM_MODE_HINTS.normal.includes('可编辑'))

// ---- 2) 脏配置归一化：旧档 / 未知值一律收敛到默认，按房间互不串味 ----
assert.equal(normalizeZoomMode(undefined), 'far')
assert.equal(normalizeZoomMode('bogus'), 'far')
assert.equal(normalizeZoomMode(42), 'far')
assert.equal(normalizeZoomMode('normal'), 'normal')
assert.deepEqual(normalizeRoomZoomModes(null), {})
assert.deepEqual(normalizeRoomZoomModes([]), {})
assert.deepEqual(normalizeRoomZoomModes({ a: 'normal', b: 'bogus', '': 'normal' }), { a: 'normal', b: 'far' })
const roomModes = { '/kb/room-a': 'normal', '/kb/room-b': 'far' }
assert.deepEqual(normalizeRoomZoomModes(normalizeRoomZoomModes(roomModes)), normalizeRoomZoomModes(roomModes), '归一化必须幂等')
assert.equal(resolveZoomModeForRoom(roomModes, '/kb/room-a'), 'normal')
assert.equal(resolveZoomModeForRoom(roomModes, '/kb/room-b'), 'far')
assert.equal(resolveZoomModeForRoom(roomModes, '/kb/unknown'), 'far')
assert.equal(resolveZoomModeForRoom(roomModes, ''), 'far')

// ---- 3) 钳制与重定基：远景沿用历史白名单，普通模式绝不改写用户镜头 ----
assert.equal(clampRawZoomForMode('far', 4), 1)
assert.equal(clampRawZoomForMode('far', 0.01), 0.05)
assert.equal(clampRawZoomForMode('normal', 4), 2)
assert.equal(clampRawZoomForMode('normal', 0.01), 0.3)
assert.equal(clampRawZoomForMode('normal', 1.8), 1.8)
for (const legacy of [1, 0.5, 0.65]) {
  assert.equal(rebaseViewportZoomForMode('far', legacy), 1, `远景历史默认值 ${legacy} 必须重定基到 100%`)
  assert.equal(rebaseViewportZoomForMode('normal', legacy), clampRawZoomForMode('normal', legacy),
    `普通模式不得重定基历史值 ${legacy}`)
}
assert.equal(rebaseViewportZoomForMode('normal', 0.65), 0.65, '手动停在 65% 重开必须还是 65%')
assert.equal(rebaseViewportZoomForMode('normal', 1.8), 1.8, '普通模式 180% 必须保留')
assert.equal(rebaseViewportZoomForMode('normal', 9), 2)
assert.deepEqual(rebaseViewportForMode('normal', { x: 12, y: 34, zoom: 0.65 }),
  { x: 12, y: 34, zoom: 0.65 }, '重定基只改 zoom，pan 原样保留')
assert.equal(fromDisplayPercentForMode('far', 150), 1, '远景 150% 仍钳到 100%')
assert.equal(fromDisplayPercentForMode('normal', 150), 1.5, '普通 150% 必须真的放大')
assert.equal(fromDisplayPercentForMode('normal', 999), 2)
assert.equal(fromDisplayPercentForMode('normal', 1), 0.3)

// ---- 4) 普通模式关闭全部远景语义：字形 / 细节 / 紧凑 / 只读 / LOD ----
assert.deepEqual(NORMAL_SEMANTIC_ZOOM_VARS,
  { glyphCompensation: 1, detailAlpha: 1, detailHit: 'auto' })
for (const raw of [0.3, 0.5, 1, 1.8, 2]) {
  assert.deepEqual(semanticZoomVarsForMode('normal', raw), NORMAL_SEMANTIC_ZOOM_VARS,
    `普通模式 ${raw} 的语义变量必须恒等`)
  assert.equal(screenCompensationForMode('normal', raw, 1), 1, '正文预览必须跟镜头等比缩放')
  assert.equal(detailTierForMode('normal', raw), 2, '缩小也不得卸载工具栏 / resizer / 手柄')
  assert.equal(isCompactZoomForMode('normal', raw), false, '普通模式没有紧凑行程')
  const state = computeCanvasReadOnlyForMode('normal', raw, 0)
  assert.equal(state.readOnly, false, `普通模式 ${raw} 必须可编辑`)
  assert.equal(state.reason, 'editable')
}
assert.equal(computeCanvasReadOnlyForMode('far', 0.5, 0).readOnly, true, '远景 <100% 仍只读')
assert.equal(computeCanvasReadOnlyForMode('far', 1, 3).readOnly, true, '远景有隐藏节点仍只读')
assert.equal(isCompactZoomForMode('far', 0.1), true)
assert.equal(isCompactZoomForMode('far', 0.3), false)
assert.equal(lodModeForZoomMode('normal', 'force'), 'off', '普通模式强制关 LOD')
assert.equal(lodModeForZoomMode('normal', 'auto'), 'off')
assert.equal(lodModeForZoomMode('far', 'force'), 'force', '远景不改写用户 LOD 选择')
const farVars = semanticZoomVarsForMode('far', 0.2)
assert.ok(farVars.glyphCompensation > 1 && farVars.detailAlpha === 0, '远景分支仍保持语义缩放')
assert.equal(screenCompensationForMode('far', 0.2, farVars.glyphCompensation),
  1 / (0.2 * farVars.glyphCompensation), '远景正文补偿必须抵消两层 transform')

// ---- 5) _config.json 白名单：写进配置后必须能原样读回来 ----
const { normalizeConfig } = await loadBundled('../src/core/storage/normalizeConfig.ts')
const roundTrip = normalizeConfig({ roomZoomModes: roomModes, roomProfiles: { '/kb/room-a': 'tree' } })
assert.deepEqual(roundTrip.roomZoomModes, { '/kb/room-a': 'normal', '/kb/room-b': 'far' },
  '归一化白名单漏列会让模式写进 _config.json 后读回来凭空消失')
assert.deepEqual(roundTrip.roomProfiles, { '/kb/room-a': 'tree' }, '不得顺手破坏 roomProfiles')
assert.deepEqual(normalizeConfig({}).roomZoomModes, {}, '旧档缺省必须是远景')
assert.deepEqual(normalizeConfig({ roomZoomModes: { r: 'bogus' } }).roomZoomModes, { r: 'far' })

// ---- 6) 源码接线契约：配置链路五处 + 画布远景分支保留 + UI 开关 ----
const [
  typesSrc, configSrc, serviceSrc, hydrateSrc, uiStoreSrc,
  canvasSrc, modelSrc, lodHookSrc, viewSrc, bridgeSrc,
  cardSrc, containerSrc, edgeSrc, readOnlyStoreSrc,
] = await Promise.all([
  readSrc('src/core/storage/types.ts'),
  readSrc('src/core/storage/normalizeConfig.ts'),
  readSrc('src/core/storage/service.ts'),
  readSrc('src/application/config/configService.ts'),
  readSrc('src/stores/graphUiStore.ts'),
  readSrc('src/features/graph/GraphCanvas/GraphCanvas.tsx'),
  readSrc('src/features/graph/GraphCanvas/model/useGraphCanvasModel.ts'),
  readSrc('src/features/graph/GraphCanvas/model/useSemanticLod.ts'),
  readSrc('src/features/graph/GraphPage/components/CanvasViewSettings.tsx'),
  readSrc('src/features/graph/GraphCanvas/components/CanvasZoomBridge.tsx'),
  readSrc('src/features/graph/GraphCanvas/nodes/KnowledgeCard/KnowledgeCard.tsx'),
  readSrc('src/features/graph/GraphCanvas/nodes/ContainerCard/ContainerCard.tsx'),
  readSrc('src/features/graph/GraphCanvas/edges/FloatingEdge.tsx'),
  readSrc('src/stores/canvasReadOnlyStore.ts'),
])

assert.ok(typesSrc.includes('roomZoomModes?: Record<string, ZoomMode>'), 'VaultConfig 必须登记新字段')
assert.ok(configSrc.includes('normalizeRoomZoomModes(c.roomZoomModes)'), 'normalizeConfig 必须显式重建字段')
assert.ok(serviceSrc.includes('if (config.roomZoomModes !== undefined)')
  && serviceSrc.includes('nextConfig.roomZoomModes = config.roomZoomModes'), 'writeConfig 必须显式透传字段')
assert.ok(hydrateSrc.includes('setRoomZoomModes('), '启动 hydrate 必须把配置灌进 store')
assert.ok(uiStoreSrc.includes('roomZoomModes: {}') && uiStoreSrc.includes('activeZoomMode: DEFAULT_ZOOM_MODE'),
  'store 必须有按房间配置与活跃模式两份状态')

assert.ok(canvasSrc.includes('ZOOM_MODE_BOUNDS[zoomMode]')
  && canvasSrc.includes('minZoom={zoomBounds.minRawZoom}') && canvasSrc.includes('maxZoom={zoomBounds.maxRawZoom}'),
  'ReactFlow 边界必须按模式分流')
assert.ok(canvasSrc.includes('data-tm-canvas-zoom-mode={zoomMode}'), '画布必须暴露模式语义属性')
// 远景分支必须逐值保留既有调用，否则老回归会静默改语义。
assert.ok(canvasSrc.includes('semanticZoomVarsForZoom(zoomLevel)')
  && canvasSrc.includes("setProperty('--tm-glyph-comp'")
  && canvasSrc.includes('computeCanvasReadOnly(zoomLevel, hiddenNodeCount)')
  && canvasSrc.includes('publishCanvasReadOnly(tabId, zoomLevel, hiddenNodeCount)'),
  '远景语义变量 / 只读判定 / 只读发布必须保持原链路')
assert.ok(canvasSrc.includes("publishCanvasEditable(tabId)") && readOnlyStoreSrc.includes('export function publishCanvasEditable'),
  '普通模式必须发布可编辑态，否则写闸门仍锁着')
assert.ok(canvasSrc.includes('setActiveZoomMode(zoomMode)'), '叶子组件必须能拿到活跃模式')
assert.ok(modelSrc.includes('rebaseViewport(storedViewport)')
  && modelSrc.includes("rebaseViewportForMode('normal', storedViewport)"), '落盘重定基必须按模式分流')
assert.ok(lodHookSrc.includes('lodModeForZoomMode(zoomMode, prefs.mode)'), '普通模式必须强制关 LOD')
assert.ok(bridgeSrc.includes("fromDisplayPercentForMode('normal', percent)"), 'GUI 桥必须支持 >100%')

assert.ok(viewSrc.includes('data-tm-zoom-mode={id}') && viewSrc.includes('data-tm-canvas-zoom-mode-control')
  && viewSrc.includes('storage.writeConfig({ roomZoomModes: map })'), '左栏视图分区必须有两态开关且真写盘')
assert.ok(viewSrc.includes('disabled={!isFarMode}') && viewSrc.includes('data-tm-lod-disabled-hint'),
  '普通模式下远景专属控件必须禁用并给出说明')
assert.ok(viewSrc.includes('storage.writeConfig({ roomProfiles: map })'), '不得顺手破坏图型写盘')
for (const [name, src] of [['KnowledgeCard', cardSrc], ['ContainerCard', containerSrc], ['FloatingEdge', edgeSrc]] as const) {
  assert.ok(src.includes('activeZoomMode'), `${name} 必须按活跃模式决定是否降级细节`)
}
assert.ok(cardSrc.includes('detailTierForZoom(s.transform[2])'), '远景细节档位仍必须与连续 alpha 同源')

console.log('ZOOM_MODE_VERIFIED')
