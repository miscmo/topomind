/**
 * 固定左上角模式的「Excel 风格行列标头」验证（2026-12-09）。
 *
 * 跑法：npm run verify:canvas:ruler
 *
 * 标头看起来只是几条文字，但一旦在组件里另算一遍刻度就会和格线静默错位：
 *  - 列名格式化必须和 Excel 同构（26 列后 AA/AB），不能出现越界字符；
 *  - 抽稀步长只从整齐序列里挑，且缩放后带边界仍要落在格线上；
 *  - 显示带按 scroll offset 连续平移，跨带时标签自然换批，不产生跳格；
 *  - 标头让位厚度必须进 spacer 换算，否则最右 / 最下的 240px 留白被裁掉。
 * 所以全部收在领域纯函数里 esbuild 真跑，组件只负责把它们画出来。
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
  CANVAS_RULER_ROW_WIDTH, CANVAS_RULER_COLUMN_HEIGHT,
  CANVAS_RULER_THICKNESS, NO_CANVAS_RULER,
  MIN_COLUMN_LABEL_SPACING, MIN_ROW_LABEL_SPACING, CANVAS_RULER_STEPS,
  normalizeRoomCanvasRulers, resolveCanvasRulerVisible,
  formatColumnLabel, formatRowLabel, rulerCellSizePx, pickRulerStep,
  computeRulerBands, computeCanvasRulerAxis,
  CANVAS_RULER_SNAPSHOT_KEYS, CANVAS_RULER_PIXEL_EPSILON, CANVAS_RULER_ZOOM_EPSILON,
  CANVAS_RULER_EPSILONS, canvasRulerValueChanged,
} = await loadBundled('../src/domain/graph/canvasRuler.ts')
const { scrollContentSizeForBounds, maxScrollOffset } =
  await loadBundled('../src/domain/graph/canvasPan.ts')

// ---- 1) 常量与房间级开关归一化（旧档缺省开启） ----
assert.equal(CANVAS_RULER_ROW_WIDTH, 44)
assert.equal(CANVAS_RULER_COLUMN_HEIGHT, 26)
assert.deepEqual({ ...CANVAS_RULER_THICKNESS }, { width: 44, height: 26 })
assert.deepEqual({ ...NO_CANVAS_RULER }, { width: 0, height: 0 })
assert.equal(MIN_COLUMN_LABEL_SPACING, 28)
assert.equal(MIN_ROW_LABEL_SPACING, 22)
assert.deepEqual([...CANVAS_RULER_STEPS].slice(0, 6), [1, 2, 5, 10, 20, 50],
  '抽稀步长只能是整齐序列，不许出现 3 / 7')
for (const raw of [null, undefined, [], 'x', 42]) {
  assert.deepEqual(normalizeRoomCanvasRulers(raw), {}, `脏值 ${String(raw)} 归一化为空`)
}
assert.deepEqual(normalizeRoomCanvasRulers({ a: false, b: true, c: 'off', d: 0, '': true }),
  { a: false, b: true }, '只保留 boolean 值与非空房间键')
assert.equal(resolveCanvasRulerVisible(undefined, 'room-a'), true, '旧档 / 缺省必须开启')
assert.equal(resolveCanvasRulerVisible({}, 'room-a'), true)
assert.equal(resolveCanvasRulerVisible({ 'room-a': false }, 'room-a'), false)
assert.equal(resolveCanvasRulerVisible({ 'room-a': false }, 'room-b'), true, '房间之间不串味')
assert.equal(resolveCanvasRulerVisible({ 'room-a': false }, ''), true, '空 roomKey 保守开启')

// ---- 2) 列名 / 行号格式化：与 Excel 同构，没有越界字符 ----
assert.equal(formatColumnLabel(0), 'A')
assert.equal(formatColumnLabel(25), 'Z')
assert.equal(formatColumnLabel(26), 'AA')
assert.equal(formatColumnLabel(51), 'AZ')
assert.equal(formatColumnLabel(52), 'BA')
assert.equal(formatColumnLabel(701), 'ZZ')
assert.equal(formatColumnLabel(702), 'AAA')
assert.equal(formatColumnLabel(-5), 'A', '负索引保守落到第一列')
assert.equal(formatColumnLabel(NaN), 'A')
assert.equal(formatRowLabel(0), '1')
assert.equal(formatRowLabel(9), '10')
assert.equal(formatRowLabel(999), '1000')

// ---- 3) 屏幕格距与抽稀步长 ----
assert.equal(rulerCellSizePx(30, 1), 30)
assert.equal(rulerCellSizePx(30, 0.3), 9)
assert.equal(rulerCellSizePx(24, 2), 48)
assert.equal(rulerCellSizePx(30, NaN), 30, '脏 zoom 收敛为 1')
assert.equal(pickRulerStep(30, MIN_COLUMN_LABEL_SPACING), 1, '100% 下每列都标')
assert.equal(pickRulerStep(24, MIN_ROW_LABEL_SPACING), 1, '100% 下每行都标')
assert.equal(pickRulerStep(9, MIN_COLUMN_LABEL_SPACING), 5, '30% 下列宽 9px → 每 5 格')
assert.equal(pickRulerStep(7.2, MIN_ROW_LABEL_SPACING), 5, '30% 下行高 7.2px → 每 5 行')
assert.equal(pickRulerStep(60, MIN_COLUMN_LABEL_SPACING), 1, '200% 下回到每格都标')
assert.equal(pickRulerStep(2.4, MIN_COLUMN_LABEL_SPACING), 20)
assert.equal(pickRulerStep(0, MIN_COLUMN_LABEL_SPACING), 1, '非法格距防御')
assert.equal(pickRulerStep(NaN, MIN_COLUMN_LABEL_SPACING), 1)

// ---- 4) 可见显示带：连续平移、跨带换批、负索引不画 ----
const bands0 = computeRulerBands({
  offsetPx: 0, cellSizePx: 30, viewportSizePx: 300, step: 1,
  formatLabel: formatColumnLabel,
})
assert.equal(bands0.length, 10, '0 位正好 10 个完整带，不画视口外那一格')
assert.deepEqual(bands0[0], { index: 0, positionPx: 0, sizePx: 30, label: 'A' })
assert.deepEqual(bands0[9], { index: 9, positionPx: 270, sizePx: 30, label: 'J' })
assert.ok(bands0.every((b: any) => b.positionPx + b.sizePx > 0 && b.positionPx < 300),
  '每个带都至少部分可见')

const bands45 = computeRulerBands({
  offsetPx: 45, cellSizePx: 30, viewportSizePx: 300, step: 1,
  formatLabel: formatColumnLabel,
})
assert.equal(bands45[0].label, 'B', '滚过 45px 后第一个完整带是 B')
assert.equal(bands45[0].positionPx, -15, '被裁一半的带仍保留，标签平滑左移')
assert.ok(bands45.some((b: any) => b.label === 'K'), '右端补出新的带')

const sparse = computeRulerBands({
  offsetPx: 0, cellSizePx: 9, viewportSizePx: 300, step: 5,
  formatLabel: formatColumnLabel,
})
assert.deepEqual(sparse.map((b: any) => b.label), ['A', 'F', 'K', 'P', 'U', 'Z', 'AE'],
  '抽稀后只标整齐格号，带边界仍落在格线上')
assert.equal(sparse[1].positionPx, 45, '带尺寸 = 格距 × step')
assert.equal(sparse[0].sizePx, 45)
assert.deepEqual(computeRulerBands({
  offsetPx: 0, cellSizePx: 0, viewportSizePx: 300, step: 1,
  formatLabel: formatColumnLabel,
}), [], '格距非法时不生成 DOM')
assert.ok(computeRulerBands({
  offsetPx: 0, cellSizePx: 1, viewportSizePx: 100000, step: 1,
  formatLabel: formatColumnLabel, maxBands: 8,
}).length <= 8, 'maxBands 防御异常输入')

// ---- 5) 单轴派生：缩放只换步长，锚点恒为世界原点 ----
const axis100 = computeCanvasRulerAxis({
  offsetPx: 0, worldCellSize: 30, zoom: 1, viewportSizePx: 300,
  minSpacingPx: MIN_COLUMN_LABEL_SPACING, formatLabel: formatColumnLabel,
})
assert.equal(axis100.step, 1)
assert.equal(axis100.cellSizePx, 30)
assert.equal(axis100.bandSizePx, 30)
assert.equal(axis100.bands[0].label, 'A')
const axis30 = computeCanvasRulerAxis({
  offsetPx: 0, worldCellSize: 30, zoom: 0.3, viewportSizePx: 300,
  minSpacingPx: MIN_COLUMN_LABEL_SPACING, formatLabel: formatColumnLabel,
})
assert.equal(axis30.step, 5)
assert.equal(axis30.bandSizePx, 45)
assert.equal(axis30.bands[0].label, 'A', '缩放后起点仍标 A，锚点不漂')
const rowAxis = computeCanvasRulerAxis({
  offsetPx: 120, worldCellSize: 24, zoom: 1, viewportSizePx: 240,
  minSpacingPx: MIN_ROW_LABEL_SPACING, formatLabel: formatRowLabel,
})
assert.equal(rowAxis.step, 1)
assert.equal(rowAxis.bands[0].label, '6', '滚过 120px = 5 行，第一个完整带是第 6 行')

// ---- 6) 标头让位厚度进 spacer 换算：最右 / 最下留白不被裁 ----
const bounds = { minX: 0, minY: 0, maxX: 1000, maxY: 800 }
const viewport = { width: 600, height: 400 }
const plain = scrollContentSizeForBounds(bounds, 1, viewport)
assert.deepEqual(plain, { width: 1000, height: 800 }, '不传 ruler 与加标头之前完全一致')
const withRuler = scrollContentSizeForBounds(bounds, 1, viewport, CANVAS_RULER_THICKNESS)
assert.deepEqual(withRuler, { width: 1044, height: 826 })
assert.deepEqual(scrollContentSizeForBounds(bounds, 1, viewport, NO_CANVAS_RULER), plain,
  '开关关闭 = 让位量为 0，滚动换算退回原行为')
assert.deepEqual(maxScrollOffset(bounds, 1, viewport), { left: 400, top: 400 })
assert.deepEqual(maxScrollOffset(bounds, 1, viewport, CANVAS_RULER_THICKNESS),
  { left: 444, top: 426 },
  '可滚距离 = 内容投影 − (视口 − 让位)，保证能滚到内容最右下')
assert.equal(444, 1000 - (600 - CANVAS_RULER_ROW_WIDTH))
assert.equal(426, 800 - (400 - CANVAS_RULER_COLUMN_HEIGHT))
const tiny = scrollContentSizeForBounds({ minX: 0, minY: 0, maxX: 10, maxY: 10 }, 1, viewport,
  CANVAS_RULER_THICKNESS)
assert.deepEqual(tiny, { width: 600, height: 400 }, '内容比视口小时仍然没有可滚距离')

// ---- 7) 源码接线契约：纯函数真源 / 冻结层 / 配置白名单 / 语义宿主 ----
const [rulerSrc, runtimeSrc, headersSrc, frameSrc, canvasSrc, viewSrc,
  uiStoreSrc, typesSrc, normalizeSrc, serviceSrc, configSrc,
  cssSrc, tokensSrc, verifyAllSrc, crumbSrc, panGuiSrc] = await Promise.all([
    readSrc('src/domain/graph/canvasRuler.ts'),
    readSrc('src/features/graph/GraphCanvas/model/canvasRulerRuntime.ts'),
    readSrc('src/features/graph/GraphCanvas/components/CanvasRulerHeaders.tsx'),
    readSrc('src/features/graph/GraphCanvas/components/CanvasScrollFrame.tsx'),
    readSrc('src/features/graph/GraphCanvas/GraphCanvas.tsx'),
    readSrc('src/features/graph/GraphPage/components/CanvasViewSettings.tsx'),
    readSrc('src/stores/graphUiStore.ts'),
    readSrc('src/core/storage/types.ts'),
    readSrc('src/core/storage/normalizeConfig.ts'),
    readSrc('src/core/storage/service.ts'),
    readSrc('src/application/config/configService.ts'),
    readSrc('src/styles/controls.css'),
    readSrc('src/shared/ui/controlStyles.ts'),
    readSrc('scripts/verify-all.mjs'),
    readSrc('src/features/graph/GraphCanvas/components/RoomBreadcrumb.tsx'),
    readSrc('scripts/verify-canvas-pan-mode-gui.mjs'),
  ])

assert.ok(!/^import /m.test(rulerSrc), 'canvasRuler.ts 必须是零 import 的纯领域层')
assert.ok(runtimeSrc.includes('useSyncExternalStore') && runtimeSrc.includes('requestAnimationFrame(flush)')
  && runtimeSrc.includes('publishCanvasRuler') && runtimeSrc.includes('resetCanvasRuler'),
  '高频数据必须走外部订阅通道 + rAF 合并，不能每帧重渲染整个滚动外壳')
// 【2026-12-10 回归】标尺不跟随画布缩放的根因：通道对五个键统一用 0.25 阈值，
// 等价于「倍率变化不足 25 个百分点就丢弃」。阈值只允许来自领域层，通道里不许再出现像素阈值。
assert.ok(!/< 0\.25/.test(runtimeSrc) && !/< 0\.25\b/.test(runtimeSrc),
  '高频通道不得自带像素阈值：zoom 是无量纲比值，0.25 等于 25 个百分点')
assert.ok(runtimeSrc.includes('canvasRulerValueChanged') && runtimeSrc.includes('CANVAS_RULER_SNAPSHOT_KEYS'),
  '通道必须复用领域层的按量阈值判据与快照键清单，不许另写一份')
// 【2026-12-22 P1 标尺脱离 React】标头改用 rAF 合并通道回调直写 DOM，不再每帧重渲染：
// 断言订阅入口与直写通道同时存在，且 runtime 仍保留 useSyncExternalStore 兜底导出。
assert.ok(runtimeSrc.includes('subscribeCanvasRuler') && runtimeSrc.includes('getCanvasRulerSnapshot')
  && headersSrc.includes('subscribeCanvasRuler(') && headersSrc.includes('getCanvasRulerSnapshot(')
  && !headersSrc.includes('useCanvasRuler('),
  '标头必须走 rAF 合并通道直接写 DOM，不能再每帧触发 React 重渲染')
assert.ok(headersSrc.includes('computeCanvasRulerAxis(')
  && headersSrc.includes('formatColumnLabel') && headersSrc.includes('formatRowLabel')
  && headersSrc.includes('data-tm-canvas-ruler-column')
  && headersSrc.includes('data-tm-canvas-ruler-row')
  && headersSrc.includes('data-tm-canvas-ruler-corner'),
  '标头组件只消费领域纯函数，且暴露稳定语义宿主')
assert.ok(!frameSrc.includes('return <>{children}</>') && !frameSrc.includes('enabled'),
  '自由画布模式开关已下线：滚动外壳恒挂载，不再有 Fragment 回落')
assert.ok(frameSrc.includes('CANVAS_RULER_THICKNESS') && frameSrc.includes('NO_CANVAS_RULER')
  && frameSrc.includes('scrollContentSizeForBounds(boundsRef.current, zoom, size, rulerRef.current)')
  && frameSrc.includes('publishRulerState(')
  && frameSrc.includes('data-tm-canvas-ruler-content')
  && frameSrc.includes('rulersVisible && <CanvasRulerHeaders')
  && frameSrc.includes('--tm-canvas-ruler-row-width')
  && frameSrc.includes('--tm-canvas-ruler-column-height'),
  '内容区让位、spacer 加厚、刻度同步与厚度变量注入必须在同一外壳里')
assert.ok(canvasSrc.includes('resolveCanvasRulerVisible(')
  && canvasSrc.includes('data-tm-canvas-ruler-visible=')
  && canvasSrc.includes('rulersVisible={rulersVisible}')
  && canvasSrc.includes('grid={grid}'),
  '画布必须把房间格子与标头开关按同一 roomKey 传下去')
assert.ok(viewSrc.includes('data-tm-canvas-ruler-setting')
  && viewSrc.includes('data-tm-canvas-ruler-on')
  && viewSrc.includes('data-tm-canvas-ruler-off')
  && viewSrc.includes('storage.writeConfig({ roomCanvasRulers: map })')
  && !viewSrc.includes('panMode ==='),
  '左栏标头开关恒渲染、真写盘，不留模式分支的死控件')

// 字段白名单铁律：漏一处就会让「隐藏」写进 _config.json 后读回来又变回显示。
for (const [name, src] of [
  ['graphUiStore', uiStoreSrc], ['VaultConfig', typesSrc], ['normalizeConfig', normalizeSrc],
  ['writeConfig', serviceSrc], ['hydrate', configSrc],
] as const) {
  assert.ok(src.includes('roomCanvasRulers'), `${name} 必须显式透传 roomCanvasRulers`)
}
assert.ok(uiStoreSrc.includes('normalizeRoomCanvasRulers(roomCanvasRulers)'), 'store setter 归一化')
assert.ok(normalizeSrc.includes('normalizeRoomCanvasRulers(c.roomCanvasRulers)'), '归一化读盘')
assert.ok(configSrc.includes('normalizeRoomCanvasRulers(config.roomCanvasRulers)'), 'hydrate')

for (const cls of [
  'tm-canvas-ruler-content', 'tm-canvas-ruler-corner', 'tm-canvas-ruler-column',
  'tm-canvas-ruler-row', 'tm-canvas-ruler-band',
]) {
  assert.ok(cssSrc.includes(`.${cls}`), `controls.css 缺少 .${cls}`)
  assert.ok(tokensSrc.includes(`'${cls}'`), `controlStyles.ts 缺少 ${cls}`)
}
assert.ok(cssSrc.includes('pointer-events: none'), '标头是纯标识，绝不能抢滚轮 / 拖拽手势')
assert.ok(cssSrc.includes('var(--tm-canvas-ruler-row-width, 0px)')
  && cssSrc.includes('var(--tm-canvas-ruler-column-height, 0px)'),
  '让位厚度由 TS 常量注入，CSS 里不重复硬编码')
assert.ok(verifyAllSrc.includes('verify:canvas:ruler'), '新门禁必须接入 npm run verify 全量链')

// ---- 8) 高频通道阈值：像素量与倍率必须分开判（2026-12-10 标尺不跟随缩放）----
assert.deepEqual([...CANVAS_RULER_SNAPSHOT_KEYS],
  ['scrollLeft', 'scrollTop', 'zoom', 'viewportWidth', 'viewportHeight'],
  '快照键清单与通道严格同源')
assert.equal(CANVAS_RULER_PIXEL_EPSILON, 0.25, '像素量沿用 0.25px 抖动阈值')
assert.ok(CANVAS_RULER_ZOOM_EPSILON > 0 && CANVAS_RULER_ZOOM_EPSILON <= 0.001,
  '倍率阈值必须远小于 1：0.25 等于 25 个百分点，会把滑块 / 按钮 / 滚轮的每一步都吞掉')
assert.deepEqual({ ...CANVAS_RULER_EPSILONS }, {
  scrollLeft: 0.25, scrollTop: 0.25, zoom: CANVAS_RULER_ZOOM_EPSILON,
  viewportWidth: 0.25, viewportHeight: 0.25,
})

// 左下角控件：+10% / −10% / 滑块 1% 一步 / Ctrl+滚轮小步进，全部必须算「变了」。
for (const [from, to] of [[1, 1.1], [1, 0.9], [1, 1.01], [1, 0.99], [0.5, 0.51], [1.2, 1.21]]) {
  assert.equal(canvasRulerValueChanged('zoom', from, to), true,
    `倍率 ${from} → ${to} 必须被提交，否则标尺停在旧倍率上与格线错位`)
}
// 浮点尾数级别的噪声仍然丢弃，避免无意义的标签 DOM 重建。
assert.equal(canvasRulerValueChanged('zoom', 1, 1.00001), false, '倍率尾数噪声丢弃')
assert.equal(canvasRulerValueChanged('zoom', 1, 1 + CANVAS_RULER_ZOOM_EPSILON / 2), false)
// 像素量保持 0.25px 语义，不因修倍率而放宽。
assert.equal(canvasRulerValueChanged('scrollLeft', 100, 100.2), false, '亚像素滚动抖动丢弃')
assert.equal(canvasRulerValueChanged('scrollLeft', 100, 100.3), true)
assert.equal(canvasRulerValueChanged('viewportWidth', 800, 800.1), false)
assert.equal(canvasRulerValueChanged('viewportHeight', 600, 601), true)
// 脏值一律不算变化（与旧实现一致）。
for (const dirty of [NaN, Infinity, -Infinity]) {
  assert.equal(canvasRulerValueChanged('zoom', 1, dirty), false, `脏值 ${String(dirty)} 不提交`)
  assert.equal(canvasRulerValueChanged('scrollTop', 0, dirty), false)
}
// 旧快照本身是脏值时，任何有限新值都要落地，否则永远收敛不了。
assert.equal(canvasRulerValueChanged('zoom', NaN, 1), true)

// 端到端：标尺格距必须与「房间格宽 × 画布真实倍率」一致（标尺与格线同源的可见后果）。
for (const zoom of [0.3, 0.5, 0.9, 1, 1.1, 2]) {
  const axis = computeCanvasRulerAxis({
    offsetPx: 0, worldCellSize: 30, zoom, viewportSizePx: 900,
    minSpacingPx: MIN_COLUMN_LABEL_SPACING, formatLabel: formatColumnLabel,
  })
  assert.ok(Math.abs(axis.cellSizePx - rulerCellSizePx(30, zoom)) < 1e-9,
    `倍率 ${zoom} 下标尺格距必须等于画布格线格距`)
  assert.ok(Math.abs(axis.bandSizePx - axis.cellSizePx * axis.step) < 1e-6)
}

// ---- 9) 子房间面包屑贴顶部列标条（2026-12-11）----
// 根因：ReactFlow 根容器 overflow:hidden，top-center Panel 里的内容无法向上跨进标头层，
// 面包屑只能压在内容区顶部挡视野。因此面包屑交给 sticky 层的列标槽位；
// 一条胶囊只允许出现一次，绝不双份渲染。
assert.ok(frameSrc.includes('data-tm-canvas-ruler-crumb-slot=""')
  && frameSrc.includes('<RoomBreadcrumb tabId={tabId} />')
  && frameSrc.includes("'--tm-canvas-crumb-band-height': `${CANVAS_RULER_COLUMN_HEIGHT}px`")
  && frameSrc.includes('TM_UI.canvasRulerCrumbSlot'),
  '固定模式外壳必须把面包屑挂进列标槽位，槽位高度取 TS 常量一份真源')
assert.ok(!canvasSrc.includes('<RoomBreadcrumb')
  && !canvasSrc.includes('fixedPan'),
  '自由画布下线后面包屑只在滚动外壳的列标槽位渲染一份')
assert.ok(tokensSrc.includes("canvasRulerCrumbSlot: 'tm-canvas-ruler-crumb-slot'")
  && cssSrc.includes('.tm-canvas-ruler-crumb-slot {')
  && cssSrc.includes('var(--tm-canvas-crumb-band-height, 26px)')
  && cssSrc.includes('z-index: calc(var(--z-popover) + 1)')
  && cssSrc.includes('pointer-events: none'),
  '列标槽位必须走 TM_UI 统一类，与列标条同高同边界、层级高一层的纯覆盖层')
assert.ok(cssSrc.includes('.tm-canvas-ruler-crumb-slot > .tm-crumb {')
  && /\.tm-canvas-ruler-crumb-slot > \.tm-crumb \{[^}]*opacity: 0\.6/s.test(cssSrc)
  && cssSrc.includes('.tm-canvas-ruler-crumb-slot > .tm-crumb:hover,')
  && cssSrc.includes('.tm-canvas-ruler-crumb-slot > .tm-crumb:focus-within')
  && cssSrc.includes('opacity: 1;')
  && cssSrc.includes('transition: opacity 140ms ease-out'),
  '胶囊默认半透明让标尺透出，hover / 聚焦恢复不透明，移开再回到半透明')
assert.ok(crumbSrc.includes('data-tm-room-breadcrumb=""')
  && crumbSrc.includes('if (items.length < 2) return null'),
  '面包屑组件本身仍是唯一渲染入口，根房间不留任何浮层')
assert.ok(panGuiSrc.includes('固定模式子房间面包屑贴在列标条上')
  && panGuiSrc.includes('面包屑默认半透明，hover 取消透明、移开恢复'),
  'GUI 必须端到端实测位置、透明度与 hover 往返')

console.log('Canvas ruler (frozen column / row headers) verified')
