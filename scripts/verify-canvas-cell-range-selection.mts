/**
 * 「表格式格区域多选」验证（2026-12-11 全模式统一）。
 *
 * 跑法：npm run verify:canvas:cell-range-selection
 *
 * 契约：
 *  - 唯一真源 = 一组 CellRange（anchor + focus）；所有输入走同一个 planCellRangeSelection；
 *  - 一次按下 = 新 anchor，拖动只改 focus ⇒ 可扩可缩，anchor 恒不动；
 *  - Ctrl 追加独立 region，Shift 替换；Esc / dismiss 一次性收口；
 *  - 命中口径恒为**完全包含**（与 cellRegionShift / nodeGroups 同口径）；
 *  - 选区边界恒贴格线；世界原点硬边界，格索引恒 ≥ 0；
 *  - ReactFlow 的 selectionKeyCode / multiSelectionKeyCode 对 Shift 的绑定必须已下线；
 *  - 选区矩形 / 行列标头高亮只在 dragging 期间可见，松手即收（状态与选中集合不回滚）；
 *  - 旧的三套多选分支（selectNode 的 multiSelect、onNodeClick 的 shift、卡片的 shift）不得复活。
 */
import { readGalaxyText } from './lib/source-galaxy.mjs'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const readSrc = (p: string) => readGalaxyText(new URL('../' + p, import.meta.url))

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
  normalizeCellPoint,
  flowPointToCell,
  emptyCellRangeSelection,
  planCellRangeSelection,
  cellRangeToRegion,
  cellRangeSelectionRegions,
  cellRangeSelectionSignature,
  collectNodesInsideCellRanges,
  cellRegionsToPixelRects,
  isCellPointInsideRegions,
} = await loadBundled('../src/domain/graph/cellRangeSelection.ts')

const GRID = { width: 30, height: 24 }
const nodeAt = (id: string, col: number, row: number, columns = 1, rows = 1) => ({
  id,
  position: { x: col * GRID.width, y: row * GRID.height },
  width: columns * GRID.width,
  height: rows * GRID.height,
})
const begin = (cell: { col: number; row: number }, additive = false) => ({ kind: 'begin', cell, additive })
const extend = (cell: { col: number; row: number }) => ({ kind: 'extend', cell })
const empty = () => emptyCellRangeSelection('tab-a')

// ---- 1) 格坐标归一化 ----
assert.deepEqual(normalizeCellPoint({ col: 2, row: 3 }), { col: 2, row: 3 })
assert.deepEqual(normalizeCellPoint({ col: -5, row: -2 }), { col: 0, row: 0 }, '负数钳到原点')
assert.deepEqual(normalizeCellPoint({ col: 1.4, row: 2.6 }), { col: 1, row: 3 }, '就近取整')
for (const raw of [null, undefined, [], 'x', 42, {}, { col: 1 }, { col: 1, row: Number.NaN }, { col: '1', row: 2 }]) {
  assert.equal(normalizeCellPoint(raw), null, `脏格坐标 ${JSON.stringify(raw)} 整条丢弃`)
}

// ---- 2) 世界像素 → 格（floor：鼠标进入哪一格就整格纳入） ----
assert.deepEqual(flowPointToCell({ x: 0, y: 0 }, GRID), { col: 0, row: 0 })
assert.deepEqual(flowPointToCell({ x: 29, y: 23 }, GRID), { col: 0, row: 0 })
assert.deepEqual(flowPointToCell({ x: 30, y: 24 }, GRID), { col: 1, row: 1 }, '格线上归右/下格')
assert.deepEqual(flowPointToCell({ x: 95, y: 71 }, GRID), { col: 3, row: 2 })
assert.deepEqual(flowPointToCell({ x: -60, y: -48 }, GRID), { col: 0, row: 0 }, '原点硬边界')
assert.deepEqual(flowPointToCell({ x: Number.NaN, y: Number.POSITIVE_INFINITY }, GRID), { col: 0, row: 0 }, '脏值回落原点')

// ---- 3) 状态机：一次按下 = 新 anchor，拖动只改 focus ----
let state = planCellRangeSelection(empty(), begin({ col: 2, row: 1 }))
assert.equal(state.dragging, true)
assert.equal(state.activeIndex, 0)
assert.deepEqual(state.ranges, [{ anchor: { col: 2, row: 1 }, focus: { col: 2, row: 1 } }])
state = planCellRangeSelection(state, extend({ col: 5, row: 4 }))
assert.deepEqual(state.ranges[0].anchor, { col: 2, row: 1 }, 'anchor 恒不动')
assert.deepEqual(state.ranges[0].focus, { col: 5, row: 4 })
state = planCellRangeSelection(state, extend({ col: 3, row: 2 }))
assert.deepEqual(state.ranges[0].focus, { col: 3, row: 2 }, '往回拖可以缩回')
const sameFocus = planCellRangeSelection(state, extend({ col: 3, row: 2 }))
assert.equal(sameFocus, state, '同一格不产生新状态引用（合帧去抖）')
assert.equal(planCellRangeSelection(state, extend({ col: null, row: 2 })), state, '脏 focus 不改状态')
state = planCellRangeSelection(state, { kind: 'end' })
assert.equal(state.dragging, false)
assert.equal(planCellRangeSelection(state, { kind: 'end' }), state, '重复 end 幂等')
assert.equal(planCellRangeSelection(state, extend({ col: 9, row: 9 })), state, 'end 后不再响应 extend')

// ---- 4) Ctrl 追加 / Shift 替换 / 方向键 / Esc ----
let multi = planCellRangeSelection(empty(), begin({ col: 0, row: 0 }))
multi = planCellRangeSelection(multi, extend({ col: 1, row: 1 }))
multi = planCellRangeSelection(multi, { kind: 'end' })
multi = planCellRangeSelection(multi, begin({ col: 6, row: 3 }, true))
assert.equal(multi.ranges.length, 2, 'Ctrl 追加一个独立 region')
assert.equal(multi.activeIndex, 1)
assert.deepEqual(multi.ranges[0].focus, { col: 1, row: 1 }, '旧 region 原样保留')
const replaced = planCellRangeSelection(multi, begin({ col: 2, row: 2 }))
assert.equal(replaced.ranges.length, 1, 'Shift 替换掉全部旧 region')
const nudged = planCellRangeSelection(replaced, { kind: 'nudge', dCol: -5, dRow: 1 })
assert.deepEqual(nudged.ranges[0].focus, { col: 0, row: 3 }, '方向键扩展且钳到原点')
assert.deepEqual(planCellRangeSelection(planCellRangeSelection(empty(), { kind: 'nudge', dCol: 1, dRow: 1 }), { kind: 'dismiss' }),
  empty(), 'dismiss 一次性收口')

// ---- 5) region：起止颠倒交换、签名稳定 ----
assert.deepEqual(cellRangeToRegion({ anchor: { col: 5, row: 4 }, focus: { col: 2, row: 1 } }),
  { startCol: 2, startRow: 1, endCol: 5, endRow: 4 })
assert.deepEqual(cellRangeSelectionRegions(null), [])
assert.equal(cellRangeSelectionSignature(null), '')
const sig = cellRangeSelectionSignature(state)
assert.equal(sig, '2,1,3,2')
assert.equal(cellRangeSelectionSignature(planCellRangeSelection(state, { kind: 'end' })), sig, 'end 不改变选区签名')

// ---- 6) 命中口径：完全包含 + 多 region 并集 + 顺序稳定 ----
const nodes = [
  nodeAt('inside', 2, 1),
  nodeAt('wide-inside', 2, 2, 2, 1),
  nodeAt('edge', 3, 1, 2, 1),   // 尾列超出 endCol=3 → 不选
  nodeAt('outside', 9, 9),
  nodeAt('far', 6, 3),
]
const regions = cellRangeSelectionRegions(state)
assert.deepEqual(collectNodesInsideCellRanges(nodes, GRID, regions), ['inside', 'wide-inside'])
assert.deepEqual(collectNodesInsideCellRanges(nodes, GRID, [...regions, { startCol: 6, startRow: 3, endCol: 6, endRow: 3 }]),
  ['inside', 'wide-inside', 'far'], '多 region 取并集且按 nodes 顺序输出')
assert.deepEqual(collectNodesInsideCellRanges(nodes, GRID, []), [])
assert.deepEqual(collectNodesInsideCellRanges([], GRID, regions), [])

// ---- 7) 选区矩形恒贴格线（闭区间 ⇒ +1 格） ----
assert.deepEqual(cellRegionsToPixelRects([{ startCol: 2, startRow: 1, endCol: 3, endRow: 2 }], GRID),
  [{ x: 60, y: 24, width: 60, height: 48 }])
assert.deepEqual(cellRegionsToPixelRects([], GRID), [])

// ---- 8) 右键命中判定 ----
assert.equal(isCellPointInsideRegions({ col: 2, row: 2 }, regions), true)
assert.equal(isCellPointInsideRegions({ col: 4, row: 2 }, regions), false)
assert.equal(isCellPointInsideRegions({ col: 0, row: 0 }, []), false)

// ---- 9) 静态契约：旧三套 Shift 多选分支不得复活 ----
const canvasSrc = await readSrc('src/features/graph/GraphCanvas/GraphCanvas.tsx')
assert.match(canvasSrc, /selectionKeyCode=\{null\}/, 'ReactFlow 不再持有 selectionKeyCode')
assert.match(canvasSrc, /multiSelectionKeyCode=\{null\}/, 'ReactFlow 不再持有 multiSelectionKeyCode')
assert.match(canvasSrc, /onPointerDownCapture=\{rangeGesture\.handlePointerDownCapture\}/, '捕获阶段统一接管手势')
assert.match(canvasSrc, /CellRangeSelectionOverlay/, '选区矩形由统一派生层渲染')
assert.match(canvasSrc, /regions=\{rangeGesture\.selection\?\.dragging \? rangeGesture\.regions : \[\]\}/,
  '选区矩形只在 dragging 期间渲染，松手后不得残留')
const rulerHeadersSrc = await readSrc('src/features/graph/GraphCanvas/components/CanvasRulerHeaders.tsx')
assert.ok(rulerHeadersSrc.includes('selection?.dragging'),
  '行列标头高亮必须与选区矩形同生命周期，松手一起收起')
assert.ok(!canvasSrc.includes('按住 Shift'), '画布上按住 Shift 的提示框已下线，不得复活')
const selectionSrc = await readSrc('src/hooks/useGraph/selectionOperations.ts')
assert.ok(!selectionSrc.includes('multiSelect'), 'selectNode 不得再有累加式多选分支')
const handlersSrc = await readSrc('src/hooks/useGraph/graphEventHandlers.ts')
assert.ok(!handlersSrc.includes('selectNode(node.id, event.shiftKey)'), 'onNodeClick 不得再传 shiftKey')
const cardSrc = await readSrc('src/features/graph/GraphCanvas/nodes/KnowledgeCard/model/useKnowledgeCardModel.ts')
assert.ok(!cardSrc.includes('e.shiftKey'), '卡片 pointerdown 不得再判断 shiftKey')
const dialogSrc = await readSrc('src/features/settings/ShortcutsDialog.tsx')
assert.ok(dialogSrc.includes('按格范围多选'), '快捷键说明已改为统一口径')
const gestureSrc = await readSrc('src/features/graph/GraphCanvas/model/useCellRangeSelectionGesture.ts')
assert.ok(!gestureSrc.includes('panMode') && !gestureSrc.includes('fixedPan'),
  '手势层不得残留平移模式分支：选区链路与画布镜头真源解耦')
assert.ok(gestureSrc.includes('native.preventDefault()') && gestureSrc.includes('stopPropagation()'),
  '捕获阶段必须掐断 xyflow 拖拽，节点上起手才不会移动节点')
const overlaySrc = await readSrc('src/features/graph/GraphCanvas/components/CellRangeSelectionOverlay.tsx')
assert.ok(overlaySrc.includes('ViewportPortal') && overlaySrc.includes("pointerEvents: 'none'"),
  '选区矩形必须挂在 viewport portal 且不接指针事件')
// 半格错位（2026-12-11）：画布 snapToGrid=true 会被 screenToFlowPosition 默认继承，
// 吸附值再 floor 会把判定边界从格线提前到格中心 → 点中心右/下半边跳到相邻右/下格。
assert.ok(gestureSrc.includes('snapToGrid: false'),
  '手势层坐标换算必须显式关闭 snapToGrid，离散化只由 flowPointToCell 负责')
const canvasModelSrc = await readSrc('src/features/graph/GraphCanvas/model/useGraphCanvasModel.ts')
assert.ok(canvasModelSrc.includes('snapToGrid: false'),
  '右键选区命中判定也必须拿未吸附的连续世界坐标')

// ---- 10) 【2026-12-16】选区拖出画布时镜头跟随（速度规则真跑） ----
const {
  planCanvasAutoScroll,
  isAutoScrolling,
  CANVAS_AUTOSCROLL_MIN_PX,
  CANVAS_AUTOSCROLL_MAX_PX,
} = await loadBundled('../src/domain/graph/canvasAutoScroll.ts')

const VIEW = { left: 100, top: 50, right: 1100, bottom: 850 }
assert.deepEqual(planCanvasAutoScroll({ x: 500, y: 400 }, VIEW), { dx: 0, dy: 0 },
  '指针在画布内：一步都不滚，既有选区手感不变')
assert.deepEqual(planCanvasAutoScroll({ x: 100, y: 50 }, VIEW), { dx: 0, dy: 0 }, '正好贴边不算越界')
// 右侧越界 100px：线性系数 0.3 → 30px/帧，方向为正（往右滚）。
const right = planCanvasAutoScroll({ x: 1200, y: 400 }, VIEW)
assert.equal(right.dx, 30, '右侧越界按越界距离线性加速')
assert.equal(right.dy, 0)
assert.equal(isAutoScrolling(right), true)
// 左侧 / 上方越界：方向为负。
const left = planCanvasAutoScroll({ x: 60, y: 400 }, VIEW)
assert.equal(left.dx, -Math.max(CANVAS_AUTOSCROLL_MIN_PX, 40 * 0.3), '左侧越界往左滚')
const up = planCanvasAutoScroll({ x: 500, y: 20 }, VIEW)
assert.equal(up.dy, -Math.max(CANVAS_AUTOSCROLL_MIN_PX, 30 * 0.3), '上方越界往上滚')
// 贴边一点点也要动（不能像卡住），甩出去再远也不失控。
assert.equal(planCanvasAutoScroll({ x: 1101, y: 400 }, VIEW).dx, CANVAS_AUTOSCROLL_MIN_PX,
  '刚越界 1px 用起步速度')
assert.equal(planCanvasAutoScroll({ x: 100000, y: 400 }, VIEW).dx, CANVAS_AUTOSCROLL_MAX_PX,
  '越界再远也钳在每帧上界')
// 斜向越界：两个轴各自独立。
const corner = planCanvasAutoScroll({ x: 1200, y: 900 }, VIEW)
assert.ok(corner.dx > 0 && corner.dy > 0, '右下角越界时两个方向同时滚')
// 脏输入一律不滚：绝不能因为脏读数把镜头推走。
for (const [pointer, rect] of [
  [null, VIEW], [undefined, VIEW],
  [{ x: Number.NaN, y: Number.NaN }, VIEW], [{ x: null, y: null }, VIEW],
  [{ x: 1, y: 1 }, null], [{ x: 1, y: 1 }, { left: Number.NaN, top: 0, right: 10, bottom: 10 }],
  [{ x: 1, y: 1 }, { left: 10, top: 10, right: 10, bottom: 10 }],   // 退化成 0 宽
  [{ x: 1, y: 1 }, { left: 10, top: 10, right: 5, bottom: 20 }],    // 上下界颠倒
]) {
  assert.deepEqual(planCanvasAutoScroll(pointer as any, rect as any), { dx: 0, dy: 0 },
    `脏输入不滚：${JSON.stringify(pointer)} / ${JSON.stringify(rect)}`)
}
// 单轴脏值只关掉那一轴：另一个轴的越界照常生效（两轴互相独立）。
assert.deepEqual(planCanvasAutoScroll({ x: Number.NaN, y: 900 }, VIEW), { dx: 0, dy: planCanvasAutoScroll({ x: 500, y: 900 }, VIEW).dy },
  'x 脏值不连累 y：y 越界照常滚')
assert.equal(isAutoScrolling({ dx: 0, dy: 0 }), false)
assert.equal(isAutoScrolling(null), false)

// 手势层必须真的接上这条规则：宿主来自 scroll 外壳、越界才滚、松手必须停。
assert.ok(gestureSrc.includes("querySelector('[data-tm-canvas-scroll-host]')"),
  '手势层必须从画布容器里找到原生滚动宿主（镜头唯一真源是 scrollLeft/Top）')
assert.ok(gestureSrc.includes('planCanvasAutoScroll(') && gestureSrc.includes('isAutoScrolling(delta)'),
  '拖拽期间必须按 planCanvasAutoScroll 滚动宿主，越界才滚')
assert.ok(gestureSrc.includes('host.scrollLeft += delta.dx') && gestureSrc.includes('host.scrollTop += delta.dy'),
  '跟随只能写 scrollLeft/Top：绝不能直接写 transform 绕过滚动条真源')
assert.ok(gestureSrc.includes('if (autoRaf) window.cancelAnimationFrame(autoRaf)'),
  '松手 / 收口必须停掉跟随循环，否则镜头会被带离用户松手的位置')
assert.ok(!gestureSrc.includes('setViewport(') && !gestureSrc.includes('panBy('),
  '手势层不得绕过滚动外壳直接改 viewport')

console.log('CELL_RANGE_SELECTION_VERIFY_PASSED')
