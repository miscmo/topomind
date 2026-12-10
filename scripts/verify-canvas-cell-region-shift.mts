/**
 * 「按格子矩形整体平移」验证（2026-12-10）。
 *
 * 跑法：npm run verify:canvas:cell-region-shift
 *
 * 契约：
 *  - 命中口径恒为「完全包含」：只蹭到一角的宽节点不参与平移；
 *  - 越界一律拒绝并回填 maxSteps，绝不静默截断、绝不逐节点钳到 0；
 *  - 平移是纯平移（±步数 × 房间格子），同向同量 ⇒ 选区内部永不产生新重叠；
 *  - 目标坐标恒 ≥ 0（世界原点硬边界）；
 *  - 只提示不阻止：压到区域外节点只进 outsideOverlapCount；
 *  - 写回必须是一步 undo + saveLater，预览 / 标出命中节点不得写库。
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
  MAX_CELL_REGION_SHIFT_STEPS,
  CELL_REGION_SHIFT_DIRECTIONS,
  normalizeCellRegion,
  normalizeCellRegionShiftSteps,
  isCellRegionShiftDirection,
  nodeCellRect,
  isCellRectInsideRegion,
  collectNodesInsideRegion,
  planCellRegionShift,
} = await loadBundled('../src/domain/graph/cellRegionShift.ts')

const GRID = { width: 30, height: 24 }

/** 造一个占 (col,row,cols,rows) 格的节点：像素 = 格数 × 房间格子。 */
const nodeAt = (id: string, col: number, row: number, columns = 1, rows = 1) => ({
  id,
  position: { x: col * GRID.width, y: row * GRID.height },
  width: columns * GRID.width,
  height: rows * GRID.height,
})

// ---- 1) 常量与方向 ----
assert.equal(MAX_CELL_REGION_SHIFT_STEPS, 20, '单次平移上限 20 格')
assert.deepEqual([...CELL_REGION_SHIFT_DIRECTIONS], ['up', 'down', 'left', 'right'])
for (const dir of ['up', 'down', 'left', 'right']) {
  assert.ok(isCellRegionShiftDirection(dir), `${dir} 是合法方向`)
}
for (const raw of [null, undefined, 'UP', 'north', 0, {}]) {
  assert.equal(isCellRegionShiftDirection(raw), false, `脏方向 ${String(raw)} 必须被拒`)
}

// ---- 2) 区域归一化 ----
assert.deepEqual(normalizeCellRegion({ startCol: 2, startRow: 1, endCol: 4, endRow: 3 }),
  { startCol: 2, startRow: 1, endCol: 4, endRow: 3 })
assert.deepEqual(normalizeCellRegion({ startCol: 4, startRow: 3, endCol: 2, endRow: 1 }),
  { startCol: 2, startRow: 1, endCol: 4, endRow: 3 }, '起止颠倒自动交换')
assert.deepEqual(normalizeCellRegion({ startCol: -5, startRow: -2, endCol: 3, endRow: 4 }),
  { startCol: 0, startRow: 0, endCol: 3, endRow: 4 }, '负数钳到原点')
assert.deepEqual(normalizeCellRegion({ startCol: 1.4, startRow: 2.6, endCol: 3.5, endRow: 4.4 }),
  { startCol: 1, startRow: 3, endCol: 4, endRow: 4 }, '就近取整')
for (const raw of [null, undefined, [], 'x', 42, {},
  { startCol: 1, startRow: 1, endCol: 2 },
  { startCol: Number.NaN, startRow: 1, endCol: 2, endRow: 2 },
  { startCol: '1', startRow: 1, endCol: 2, endRow: 2 }]) {
  assert.equal(normalizeCellRegion(raw), null, `脏区域 ${JSON.stringify(raw)} 整条丢弃`)
}

// ---- 3) 步数归一化 ----
assert.equal(normalizeCellRegionShiftSteps(1), 1)
assert.equal(normalizeCellRegionShiftSteps(20), 20)
assert.equal(normalizeCellRegionShiftSteps(20.6), 20, '超过上限夹到 20')
assert.equal(normalizeCellRegionShiftSteps(999), 20)
assert.equal(normalizeCellRegionShiftSteps(2.4), 2, '就近取整')
for (const raw of [null, undefined, 0, -3, 0.4, Number.NaN, '3', {}]) {
  assert.equal(normalizeCellRegionShiftSteps(raw), null, `脏步数 ${String(raw)} 必须被拒`)
}

// ---- 4) 节点格矩形 ----
assert.deepEqual(nodeCellRect(nodeAt('a', 3, 2, 4, 3), GRID), { col: 3, row: 2, columns: 4, rows: 3 })
assert.deepEqual(
  nodeCellRect({ id: 'b', position: { x: 0, y: 0 } }, GRID),
  { col: 0, row: 0, columns: 4, rows: 2 },
  '缺尺寸时回落 120×52 兜底（30×24 格子下 = 4×2 格），宽高至少 1 格',
)
assert.deepEqual(
  nodeCellRect({ id: 'c', position: { x: 0, y: 0 }, width: 1, height: 1 }, GRID),
  { col: 0, row: 0, columns: 1, rows: 1 },
  '不足一格也按 1 格算',
)

// ---- 5) 命中口径：完全包含（与设计图的四节点情形一一对应） ----
const region = { startCol: 2, startRow: 1, endCol: 4, endRow: 3 }
const inside = isCellRectInsideRegion({ col: 2, row: 1, columns: 2, rows: 2 }, region)
const straddling = isCellRectInsideRegion({ col: 4, row: 1, columns: 2, rows: 2 }, region)
const cornerTouching = isCellRectInsideRegion({ col: 1, row: 3, columns: 2, rows: 2 }, region)
const outside = isCellRectInsideRegion({ col: 6, row: 0, columns: 2, rows: 1 }, region)
assert.deepEqual([inside, straddling, cornerTouching, outside], [true, false, false, false],
  '只有完全落在区域内的节点命中：横跨右边界 / 只蹭一角 / 完全在外都不算')

// ---- 6) 拒绝顺序与越界 ----
const nodes = [
  nodeAt('a', 0, 0, 2, 1),   // 左上，不动
  nodeAt('b', 3, 0, 2, 1),   // 区域正上方，不动
  nodeAt('c', 0, 2, 2, 1),   // 区域左侧同行带，不动（少动左边）
  nodeAt('d', 2, 2, 2, 1),   // 完全在区域内 → 命中
  nodeAt('e', 5, 2, 2, 1),   // 区域右侧同行带，不命中
  nodeAt('f', 3, 3, 3, 1),   // 横跨区域右边界 → 不命中
]
const okPlan = planCellRegionShift(nodes, GRID, region, 'right', 2)
assert.equal(okPlan.ok, true, '向右平移永远可行')
assert.deepEqual(okPlan.affectedIds, ['d'])
assert.equal(okPlan.steps, 2)
assert.equal(okPlan.maxSteps, 2, '向右 / 向下没有边界限制')
assert.deepEqual(okPlan.positions.get('d'), { x: (2 + 2) * GRID.width, y: 2 * GRID.height })

assert.equal(planCellRegionShift(nodes, GRID, null, 'right', 2).rejection, 'invalid-region')
assert.equal(planCellRegionShift(nodes, GRID, region, 'north', 2).rejection, 'invalid-direction')
assert.equal(planCellRegionShift(nodes, GRID, region, 'right', 0).rejection, 'invalid-steps')
assert.equal(
  planCellRegionShift(nodes, GRID, { startCol: 50, startRow: 50, endCol: 52, endRow: 52 }, 'right', 1).rejection,
  'empty-selection',
)

// 向左：节点 c 在第 0 列 → 最多 0 格；节点 d 在第 2 列 → 最多 2 格。
const leftBlocked = planCellRegionShift(nodes, GRID, { startCol: 0, startRow: 2, endCol: 3, endRow: 2 }, 'left', 3)
assert.equal(leftBlocked.ok, false)
assert.equal(leftBlocked.rejection, 'out-of-bounds', '越界必须拒绝，不静默截断')
assert.equal(leftBlocked.maxSteps, 0, '最靠边的节点决定整组可移格数')
assert.equal(leftBlocked.steps, 0)
assert.equal(leftBlocked.positions.size, 0, '被拒绝时绝不产出位置')
assert.deepEqual(leftBlocked.affectedIds, ['c', 'd'], '越界被拒也要回填命中集合，UI 才能提示')

// 向上同理；向下不受限。
const upBlocked = planCellRegionShift(nodes, GRID, { startCol: 0, startRow: 0, endCol: 3, endRow: 3 }, 'up', 1)
assert.equal(upBlocked.rejection, 'out-of-bounds')
assert.equal(upBlocked.maxSteps, 0)
const downOk = planCellRegionShift(nodes, GRID, { startCol: 0, startRow: 0, endCol: 3, endRow: 3 }, 'down', 20)
assert.equal(downOk.ok, true, '向下永不越界')

// ---- 7) 纯平移 + 同向同量 ⇒ 内部不重叠 + 坐标非负 ----
const packed = [
  nodeAt('p1', 0, 0, 2, 1),
  nodeAt('p2', 2, 0, 2, 1),
  nodeAt('p3', 4, 0, 2, 1),
  nodeAt('p4', 6, 0, 2, 1),
]
const packedRegion = { startCol: 0, startRow: 0, endCol: 7, endRow: 0 }
for (const dir of ['up', 'down', 'left', 'right'] as const) {
  const plan = planCellRegionShift(packed, GRID, packedRegion, dir, 1)
  if (dir === 'up' || dir === 'left') {
    assert.equal(plan.rejection, 'out-of-bounds', `${dir} 在原点会被硬边界拒绝`)
    continue
  }
  assert.equal(plan.ok, true)
  const offsets = new Set<string>()
  for (const node of packed) {
    const next = plan.positions.get(node.id)!
    offsets.add(`${next.x - node.position.x},${next.y - node.position.y}`)
    assert.ok(next.x >= 0 && next.y >= 0, '目标坐标恒 ≥ 0')
  }
  assert.equal(offsets.size, 1, '所有节点位移完全相同（同向同量）')
  const rects = packed.map((node) => nodeCellRect({ ...node, position: plan.positions.get(node.id)! }, GRID))
  for (let i = 0; i < rects.length; i += 1) {
    for (let j = i + 1; j < rects.length; j += 1) {
      const a = rects[i]
      const b = rects[j]
      const overlap = a.col < b.col + b.columns && b.col < a.col + a.columns
        && a.row < b.row + b.rows && b.row < a.row + a.rows
      assert.equal(overlap, false, '同向同量平移后选区内部不得出现重叠')
    }
  }
}

// 位移与节点自身所在格无关：不同列的节点位移相同（纯平移，不是「移到某处」）。
const mixed = [nodeAt('m1', 0, 0, 1, 1), nodeAt('m2', 5, 0, 1, 1)]
const mixedPlan = planCellRegionShift(mixed, GRID, { startCol: 0, startRow: 0, endCol: 9, endRow: 0 }, 'down', 3)
assert.equal(mixedPlan.ok, true)
assert.deepEqual(mixedPlan.positions.get('m1'), { x: 0, y: 3 * GRID.height })
assert.deepEqual(mixedPlan.positions.get('m2'), { x: 5 * GRID.width, y: 3 * GRID.height })

// ---- 8) 未命中节点绝不出现在 positions 里；collect 与 plan 同源 ----
for (const id of ['a', 'b', 'c', 'e', 'f']) {
  assert.equal(okPlan.positions.has(id), false, `${id} 不在区域内，不得被平移`)
}
assert.deepEqual(collectNodesInsideRegion(nodes, GRID, region), okPlan.affectedIds)
assert.deepEqual(collectNodesInsideRegion(nodes, GRID, null), [], '非法区域返回空数组而不是抛')

// ---- 9) 只提示不阻止：压到区域外节点 ----
const crowd = [
  nodeAt('x', 0, 0, 2, 1),   // 区域内
  nodeAt('y', 4, 0, 2, 1),   // 区域外右侧 → 右移 4 格后正好压到
]
const crowdPlan = planCellRegionShift(crowd, GRID, { startCol: 0, startRow: 0, endCol: 1, endRow: 0 }, 'right', 4)
assert.equal(crowdPlan.ok, true, '压到区域外节点不阻止执行')
assert.equal(crowdPlan.outsideOverlapCount, 1)

// ---- 10) 命中集合与格子像素尺寸无关（算法在格数层） ----
const bigGrid = { width: 40, height: 32 }
const bigNodes = [
  { id: 'g1', position: { x: 0, y: 0 }, width: 2 * 40, height: 32 },
  { id: 'g2', position: { x: 5 * 40, y: 0 }, width: 40, height: 32 },
]
assert.deepEqual(
  collectNodesInsideRegion(bigNodes, bigGrid, { startCol: 0, startRow: 0, endCol: 3, endRow: 0 }),
  ['g1'],
  '改格子像素尺寸不改变命中集合',
)

// ---- 11) 源码接线契约 ----
const [domainSrc, opsSrc, selectionSrc, useGraphSrc, contextSrc, panelSrc,
  settingsSrc, previewSrc, canvasSrc, storeSrc, pkgSrc, verifyAllSrc] = await Promise.all([
  readSrc('src/domain/graph/cellRegionShift.ts'),
  readSrc('src/hooks/useGraph/cellRegionShiftOperations.ts'),
  readSrc('src/hooks/useGraph/selectionOperations.ts'),
  readSrc('src/hooks/useGraph.ts'),
  readSrc('src/contexts/GraphContext.tsx'),
  readSrc('src/features/graph/GraphPage/components/CanvasSettingsPanel.tsx'),
  readSrc('src/features/graph/GraphPage/components/CanvasCellShiftSettings.tsx'),
  readSrc('src/features/graph/GraphCanvas/components/CellRegionShiftPreview.tsx'),
  readSrc('src/features/graph/GraphCanvas/GraphCanvas.tsx'),
  readSrc('src/stores/cellRegionShiftPreviewStore.ts'),
  readSrc('package.json'),
  readSrc('scripts/verify-all.mjs'),
])

assert.ok(!/from '(react|zustand)/.test(domainSrc) && !/stores\//.test(domainSrc),
  '规则真源必须是纯领域层：不依赖 React / zustand / store')
assert.ok(domainSrc.includes("from './canvasGrid.ts'"),
  '像素 → 格数必须复用 canvasGrid 的换算，不另立一套取整口径')

assert.ok(opsSrc.includes('captureGraphHistorySnapshot') && opsSrc.includes('temporalState.pause()')
  && opsSrc.includes('commitGraphHistorySnapshot'),
  '整批平移必须合并成一步 undo（pause → set → resume → commit）')
assert.ok(opsSrc.includes('computeIncrementalNodes') && opsSrc.includes('setNodesPreservingSelection'),
  '只换真正变化的节点引用，且保留选中态')
assert.ok(opsSrc.includes('await saveLater(roomPath)'), '必须落盘（saveLater）')
assert.ok(opsSrc.includes('if (!plan.ok) return plan'), '被拒绝时不得写库')
assert.ok(selectionSrc.includes('const selectNodeIds'), '选中态唯一写入口必须新增批量版本')

assert.ok(useGraphSrc.includes('previewCellRegionShift: ops.previewCellRegionShift')
  && useGraphSrc.includes('selectNodesInsideCellRegion: ops.selectNodesInsideCellRegion'),
  '预览 / 标出命中节点是只读或视图态，不许过写闸门')
assert.ok(useGraphSrc.includes('shiftNodesInCellRegion: edit(ops.shiftNodesInCellRegion, noRegionShiftPlan)'),
  '只有执行平移过画布只读写闸门')
assert.ok(contextSrc.includes('shiftNodesInCellRegion:') && contextSrc.includes('previewCellRegionShift:'),
  'GraphContext 必须暴露三个入口')

assert.ok(panelSrc.includes('<CanvasCellShiftSettings tabId={tabId} />'), '左栏画布设置已挂区域平移分区')
for (const selector of [
  'data-tm-canvas-cell-shift-settings', 'data-tm-canvas-cell-shift-start-col',
  'data-tm-canvas-cell-shift-start-row', 'data-tm-canvas-cell-shift-end-col',
  'data-tm-canvas-cell-shift-end-row', 'data-tm-canvas-cell-shift-fill-from-selection',
  'data-tm-canvas-cell-shift-direction', 'data-tm-canvas-cell-shift-steps',
  'data-tm-canvas-cell-shift-mark', 'data-tm-canvas-cell-shift-apply',
  'data-tm-canvas-cell-shift-cancel', 'data-tm-canvas-cell-shift-status',
]) {
  assert.ok(settingsSrc.includes(selector), `设置分区必须暴露稳定语义选择器 ${selector}`)
}

// ---- 12) 交互契约（2026-12-10）：下拉坐标 / 初始置灰 / 确认弹窗 / 取消平移 ----
// 坐标必须是下拉而不是数字输入：标尺是「列字母 / 行数字」，手输要用户自己做换算。
for (const selector of [
  'data-tm-canvas-cell-shift-start-col', 'data-tm-canvas-cell-shift-start-row',
  'data-tm-canvas-cell-shift-end-col', 'data-tm-canvas-cell-shift-end-row',
  'data-tm-canvas-cell-shift-steps',
]) {
  const index = settingsSrc.indexOf(selector)
  assert.ok(index >= 0, `必须保留 ${selector}`)
  const head = settingsSrc.slice(Math.max(0, index - 400), index)
  assert.ok(/<select\b/.test(head), `${selector} 必须是 <select> 下拉，不能是数字输入框`)
  assert.ok(!/type="number"/.test(head), `${selector} 不得再退回 type="number"`)
}
assert.ok(settingsSrc.includes("from '@/domain/graph/canvasRuler'")
  && settingsSrc.includes('formatColumnLabel') && settingsSrc.includes('formatRowLabel'),
  '下拉标签必须复用标尺真源（formatColumnLabel / formatRowLabel），不能另写一套列字母')
assert.ok(settingsSrc.includes('<option value="">'), '下拉必须有「未选择」空态选项，否则初始无法置灰')

// 初始空态 + 执行按钮只在 plan.ok 且非只读时亮起。
assert.ok(/useState\(''\)/.test(settingsSrc), '坐标与格数的初始值必须为空串')
assert.ok(settingsSrc.includes('const canApply = !readOnly && !!plan && plan.ok'),
  '执行按钮必须由 canApply（只读 + 规划器可执行）驱动')
assert.ok(/data-tm-canvas-cell-shift-apply[\s\S]{0,200}disabled=\{!canApply\}/.test(settingsSrc),
  '执行平移按钮必须 disabled={!canApply}')

// 执行前必须弹确认弹窗，且弹窗正文复述区域 / 命中数 / 方向 / 格数。
assert.ok(settingsSrc.includes("from '@/shared/ui/ConfirmModal/confirmStore'")
  && settingsSrc.includes('useConfirmStore.getState().open'),
  '执行平移前必须走 ConfirmModal 确认弹窗')
assert.ok(settingsSrc.includes('buildConfirmMessage') && settingsSrc.includes('describeRegion'),
  '确认弹窗必须复述这次动作（区域 + 命中数 + 方向 + 格数）')
assert.ok(/const confirmed = await[\s\S]{0,400}if \(!confirmed\)[\s\S]{0,200}return/.test(settingsSrc),
  '用户取消确认时绝不能写库')

// 取消平移：恢复初始空态。
assert.ok(/const reset = useCallback[\s\S]{0,400}setStartCol\(''\)[\s\S]{0,400}setStepsDraft\(''\)/.test(settingsSrc),
  '取消平移必须把四个坐标与格数全部恢复为空态')
assert.ok(previewSrc.includes('ViewportPortal') && previewSrc.includes('pointer-events-none'),
  '画布预览层必须画在世界坐标里且不拦截交互')
assert.ok(canvasSrc.includes('<CellRegionShiftPreview'), '画布必须挂预览层')
assert.ok(storeSrc.includes('useSyncExternalStore') && storeSrc.includes('sameDraft'),
  '草稿 store 必须先写快照再通知，且值没变不通知')

assert.ok(pkgSrc.includes('verify:canvas:cell-region-shift'), '门禁必须进 package.json')
assert.ok(verifyAllSrc.includes('verify:canvas:cell-region-shift'), '门禁必须接入 npm run verify 全量链')

console.log('CANVAS_CELL_REGION_SHIFT_VERIFIED  完全包含口径 / 越界拒绝不截断 / 纯平移同向同量内部不重叠 / 坐标恒非负 / 只提示不阻止 / 一步 undo + 落盘 / 下拉坐标复用标尺标签 / 初始置灰 + 确认弹窗 + 取消平移')
