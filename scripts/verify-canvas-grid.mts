/**
 * 画布格子定位（最小验证版）单项验证：纯函数 esbuild 真跑 + 源码接线契约。
 *
 * 跑法：npm run verify:canvas:grid
 *
 * 只验证「画布 = 唯一视图，格子 = 坐标尺」的最小契约：纯函数真跑 + 源码接线。
 * 表格视图已整体下线，本脚本不依赖任何表格代码。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const readSrc = (p: string) => readFile(new URL('../' + p, import.meta.url), 'utf-8')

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

const grid = await loadBundled('../src/domain/graph/canvasGrid.ts')
const {
  CANVAS_GRID_CELL_WIDTH,
  CANVAS_GRID_CELL_HEIGHT,
  snapCanvasGridPosition,
  snapCanvasGridDimensions,
  applyCanvasGridSnap,
} = grid

assert.equal(CANVAS_GRID_CELL_WIDTH, 30, '格子宽固定 30')
assert.equal(CANVAS_GRID_CELL_HEIGHT, 24, '格子高固定 24')

// 位置：左上角吸附到格点，含 0 / 负方向（格子向四周无限延伸）。
assert.deepEqual(snapCanvasGridPosition({ x: 13, y: 17 }), { x: 0, y: 24 })
assert.deepEqual(snapCanvasGridPosition({ x: 123, y: 87 }), { x: 120, y: 96 })
assert.deepEqual(snapCanvasGridPosition({ x: -13, y: -17 }), { x: 0, y: -24 })
assert.deepEqual(snapCanvasGridPosition({ x: 0, y: 0 }), { x: 0, y: 0 })
const nanPos = snapCanvasGridPosition({ x: Number.NaN, y: 10 })
assert.ok(Number.isNaN(nanPos.x) && nanPos.y === 0, '非有限坐标原样保留，绝不写脏值')

// 宽高：整数格，最小 1 格。
assert.deepEqual(snapCanvasGridDimensions({ width: 13, height: 17 }), { width: 30, height: 24 })
assert.deepEqual(snapCanvasGridDimensions({ width: 95, height: 100 }), { width: 90, height: 96 })
assert.deepEqual(snapCanvasGridDimensions({ width: 0, height: 0 }), { width: 30, height: 24 })
assert.deepEqual(snapCanvasGridDimensions({ width: 30, height: 48 }), { width: 30, height: 48 })

// change 过滤：只认手动交互，存量数据 / auto-size / 自动测量一律不碰。
const changes = [
  { type: 'position', id: 'a', position: { x: 123, y: 87 }, dragging: true },
  { type: 'position', id: 'a', position: { x: 124, y: 88 }, dragging: false },
  { type: 'dimensions', id: 'a', dimensions: { width: 95, height: 100 }, resizing: true },
  { type: 'dimensions', id: 'a', dimensions: { width: 95, height: 100 }, resizing: false },
  { type: 'dimensions', id: 'a', dimensions: { width: 137, height: 63 }, resizing: false, origin: 'auto-size' },
  { type: 'dimensions', id: 'a', dimensions: { width: 137, height: 63 } },
  { type: 'select', id: 'a', selected: true },
  { type: 'remove', id: 'b' },
]
assert.equal(applyCanvasGridSnap(changes), changes, '就地吸附，返回同一数组引用')
assert.deepEqual(changes[0].position, { x: 120, y: 96 }, '拖动过程帧吸附')
assert.deepEqual(changes[1].position, { x: 120, y: 96 }, '松手结束帧也必须吸附，否则回弹')
assert.deepEqual(changes[2].dimensions, { width: 90, height: 96 }, '手动 resize 过程帧吸附')
assert.deepEqual(changes[3].dimensions, { width: 90, height: 96 }, '手动 resize 结束帧吸附')
assert.deepEqual(changes[4].dimensions, { width: 137, height: 63 }, 'auto-size 不被格子破坏')
assert.deepEqual(changes[5].dimensions, { width: 137, height: 63 }, '自动测量不被格子破坏')
assert.equal(changes[6].selected, true, '选中 change 不动')
assert.equal(changes[7].type, 'remove', '删除 change 不动')

// 源码接线：背景格线与拖动吸附的常量必须与纯函数同源。
const canvasSrc = await readSrc('src/features/graph/GraphCanvas/GraphCanvas.tsx')
const modelSrc = await readSrc('src/features/graph/GraphCanvas/model/useGraphCanvasModel.ts')
assert.match(canvasSrc, /snapToGrid=\{true\}/, 'React Flow 拖拽层开启格点吸附')
assert.match(canvasSrc, /snapGrid=\{\[CANVAS_GRID_CELL_WIDTH, CANVAS_GRID_CELL_HEIGHT\]\}/, '拖拽吸附用同一组格子常量')
assert.match(canvasSrc, /variant=\{'lines' as BackgroundVariant\}/, '背景必须是格线而不是点阵')
assert.match(canvasSrc, /gap=\{\[CANVAS_GRID_CELL_WIDTH, CANVAS_GRID_CELL_HEIGHT\]\}/, '格线间距必须是 30×24')
assert.match(canvasSrc, /lineWidth=\{1\}/, '格线宽度固定 1')
assert.doesNotMatch(canvasSrc, /variant=\{'dots'/, '点阵背景已下线')
assert.match(modelSrc, /graph\.onNodesChange\(applyCanvasGridSnap\(nextChanges\)\)/, '落盘前统一吸附')
assert.match(modelSrc, /from '\.\.\/\.\.\/\.\.\/\.\.\/domain\/graph\/canvasGrid'/, '模型层从唯一真源取吸附函数')

console.log('CANVAS_GRID_VERIFIED  格子 30×24 / 手动交互吸附 / 存量与自动尺寸不动 / 源码接线齐全')
