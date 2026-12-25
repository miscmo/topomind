/**
 * 画布格子定位 单项验证：纯函数 esbuild 真跑 + 源码接线契约。
 *
 * 跑法：npm run verify:canvas:grid
 *
 * 契约：格子是房间自己的离散坐标尺（不再是全局硬编码常量），节点位置与尺寸
 * 一律是整数格；改格子尺寸 = 换单位，格数不变。这里同时守住画布外观的
 * 几条同源契约（格线淡化、瞬时缩放比例、当前画布节点批量外观）。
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

const grid = await loadBundled('../src/domain/graph/canvasGrid.ts')
const {
  DEFAULT_CANVAS_GRID_SIZE,
  CANVAS_GRID_CELL_WIDTH,
  CANVAS_GRID_CELL_HEIGHT,
  CANVAS_GRID_CELL_MIN,
  CANVAS_GRID_CELL_MAX,
  CANVAS_GRID_LINE_WIDTH,
  normalizeCanvasGridSize,
  snapCanvasGridPosition,
  snapCanvasGridDimensions,
  applyCanvasGridSnap,
  pixelsToGridSteps,
  rescaleNodesToGrid,
  dimensionsToGridCells,
  gridCellsToDimensions,
} = grid

// 缺省只是「没有 grid 记录的旧房间」的回落值，运行时一律读房间配置。
assert.deepEqual(DEFAULT_CANVAS_GRID_SIZE, { width: 30, height: 24 }, '旧档回落 30×24')
assert.equal(CANVAS_GRID_CELL_WIDTH, 30, '兼容常量仍指向缺省格宽')
assert.equal(CANVAS_GRID_CELL_HEIGHT, 24, '兼容常量仍指向缺省格高')
assert.equal(CANVAS_GRID_LINE_WIDTH, 0.6, '格线宽度固定 0.6，比默认 1px 更轻')
assert.deepEqual([CANVAS_GRID_CELL_MIN, CANVAS_GRID_CELL_MAX], [8, 200], '格子尺寸可调区间')

// 读写边界归一化：脏值回落、越界夹到区间、兼容旧字段名。
assert.deepEqual(normalizeCanvasGridSize(undefined), { width: 30, height: 24 }, '无 grid 的旧档回落缺省')
assert.deepEqual(normalizeCanvasGridSize({ width: 40, height: 32 }), { width: 40, height: 32 }, '房间级尺寸原样保留')
assert.deepEqual(normalizeCanvasGridSize({ width: 1, height: 9999 }), { width: 8, height: 200 }, '越界夹到可调区间')
assert.deepEqual(normalizeCanvasGridSize({ cellWidth: 36, cellHeight: 30 }), { width: 36, height: 30 }, '兼容旧字段名')
assert.deepEqual(normalizeCanvasGridSize({ width: Number.NaN, height: 'x' }), { width: 30, height: 24 }, '脏值回落缺省')

// 位置：左上角吸附到格点；世界原点是硬边界，负方向一律钳到 0。
assert.deepEqual(snapCanvasGridPosition({ x: 13, y: 17 }), { x: 0, y: 24 })
assert.deepEqual(snapCanvasGridPosition({ x: 123, y: 87 }), { x: 120, y: 96 })
assert.deepEqual(snapCanvasGridPosition({ x: -13, y: -17 }), { x: 0, y: 0 }, '负坐标钳到世界原点')
assert.deepEqual(snapCanvasGridPosition({ x: 0, y: 0 }), { x: 0, y: 0 })
const nanPos = snapCanvasGridPosition({ x: Number.NaN, y: 10 })
assert.ok(Number.isNaN(nanPos.x) && nanPos.y === 0, '非有限坐标原样保留，绝不写脏值')

// 宽高：整数格，最小 1 格。
assert.deepEqual(snapCanvasGridDimensions({ width: 13, height: 17 }), { width: 30, height: 24 })
assert.deepEqual(snapCanvasGridDimensions({ width: 95, height: 100 }), { width: 90, height: 96 })
assert.deepEqual(snapCanvasGridDimensions({ width: 0, height: 0 }), { width: 30, height: 24 })
assert.deepEqual(snapCanvasGridDimensions({ width: 30, height: 48 }), { width: 30, height: 48 })

// change 过滤：只认手动交互，自动测量 / 程序化定位一律不碰。
const changes = [
  { type: 'position', id: 'a', position: { x: 123, y: 87 }, dragging: true },
  { type: 'position', id: 'a', position: { x: 124, y: 88 }, dragging: false },
  { type: 'dimensions', id: 'a', dimensions: { width: 95, height: 100 }, resizing: true },
  { type: 'dimensions', id: 'a', dimensions: { width: 95, height: 100 }, resizing: false },
  { type: 'dimensions', id: 'a', dimensions: { width: 137, height: 63 }, origin: 'programmatic' },
  { type: 'dimensions', id: 'a', dimensions: { width: 137, height: 63 } },
  { type: 'select', id: 'a', selected: true },
  { type: 'remove', id: 'b' },
]
assert.equal(applyCanvasGridSnap(changes), changes, '就地吸附，返回同一数组引用')
assert.deepEqual(changes[0].position, { x: 120, y: 96 }, '拖动过程帧吸附')
assert.deepEqual(changes[1].position, { x: 120, y: 96 }, '松手结束帧也必须吸附，否则回弹')
assert.deepEqual(changes[2].dimensions, { width: 90, height: 96 }, '手动 resize 过程帧吸附')
assert.deepEqual(changes[3].dimensions, { width: 90, height: 96 }, '手动 resize 结束帧吸附')
assert.deepEqual(changes[4].dimensions, { width: 137, height: 63 }, '程序化定位不带 resizing，不吸附')
assert.deepEqual(changes[5].dimensions, { width: 137, height: 63 }, '自动测量不被格子破坏')
assert.equal(changes[6].selected, true, '选中 change 不动')
assert.equal(changes[7].type, 'remove', '删除 change 不动')

// 自定义房间格子：吸附必须跟着房间配置走，不能再用全局 30×24。
const bigGrid = { width: 40, height: 32 }
assert.deepEqual(snapCanvasGridPosition({ x: 123, y: 87 }, bigGrid), { x: 120, y: 96 }, '自定义格宽高的位置吸附')
assert.deepEqual(snapCanvasGridDimensions({ width: 95, height: 100 }, bigGrid), { width: 80, height: 96 }, '自定义格宽高的尺寸吸附')
const customChanges = [{ type: 'position', position: { x: 123, y: 87 }, dragging: true }]
assert.deepEqual(applyCanvasGridSnap(customChanges, bigGrid)[0].position, { x: 120, y: 96 }, 'change 链路接收房间格子参数')

// 格数 ↔ 像素：UI 与新建节点都只填格数，换算统一走这两支纯函数。
assert.deepEqual(gridCellsToDimensions({ columns: 4, rows: 3 }), { width: 120, height: 72 }, '默认 4 列 × 3 行')
assert.deepEqual(gridCellsToDimensions({ width: 4, height: 3 }, bigGrid), { width: 160, height: 96 }, '兼容 DefaultNodeSize 字段名')
assert.deepEqual(gridCellsToDimensions({ columns: 0, rows: -2 }), { width: 30, height: 24 }, '最小 1 格')
assert.deepEqual(dimensionsToGridCells({ width: 160, height: 96 }, bigGrid), { columns: 4, rows: 3 }, '像素尺寸回读成格数')
assert.equal(pixelsToGridSteps(-45, 30), -1, '负坐标按格数就近取整')
assert.equal(pixelsToGridSteps(5, 30, 1), 1, '宽高至少 1 格')

// 格数不变重算：改格子尺寸时 (col,row) 与 (cols,rows) 不变，只换像素单位。
const before = [
  { id: 'a', position: { x: 120, y: 48 }, width: 120, height: 72, label: 'A' },
  { id: 'b', position: { x: 0, y: 0 }, width: 30, height: 24 },
  { id: 'c', position: null, width: 95, height: 100, extra: 1 },
]
const after = rescaleNodesToGrid(before, DEFAULT_CANVAS_GRID_SIZE, bigGrid)
assert.deepEqual(after[0], { id: 'a', position: { x: 160, y: 64 }, width: 160, height: 96, label: 'A' },
  '位置与尺寸一起按格数换算，其它字段原样保留')
assert.deepEqual(after[1], { id: 'b', position: { x: 0, y: 0 }, width: 40, height: 32 }, '最小卡片仍是 1 格')
assert.equal(after[2].position, null, '没有 position 的磁盘节点不能被凭空塞 (0,0)')
assert.deepEqual({ width: after[2].width, height: after[2].height }, { width: 120, height: 128 }, '非整格尺寸先就近取整再换算')
assert.deepEqual(rescaleNodesToGrid(after, bigGrid, bigGrid), after, 'from === to 是幂等的整格对齐（惰性迁移用）')

// 节点只有一份尺寸（没有展开 / 折叠两套状态）：rescaleNodesToGrid 换算
// width/height 与 xyflow 的 initial*，data 里的非尺寸字段一律原样保留。
const withRuntimeSize = [{
  id: 'd', position: { x: 90, y: 96 }, width: 180, height: 96,
  initialWidth: 180, initialHeight: 96,
  data: { label: 'D', nodeStyle: { borderRadius: 4 } },
}]
const runtimeAfter = rescaleNodesToGrid(withRuntimeSize, DEFAULT_CANVAS_GRID_SIZE, bigGrid)[0]
assert.deepEqual(runtimeAfter.position, { x: 120, y: 128 }, '节点位置按格数换算')
assert.deepEqual({ width: runtimeAfter.width, height: runtimeAfter.height },
  { width: 240, height: 128 }, '运行时尺寸按格数换算')
assert.deepEqual({ width: runtimeAfter.initialWidth, height: runtimeAfter.initialHeight },
  { width: 240, height: 128 }, 'xyflow 初始尺寸同步换算')
assert.deepEqual(runtimeAfter.data, { label: 'D', nodeStyle: { borderRadius: 4 } },
  'data 整体原样保留：不再有任何双尺寸字段需要跟着换算')

// KBNode（_graph.json 的 nodes 项）顶层只有 width/height，房间打开时的惰性对齐
// 把它钉到整格；旧档里残留的 expanded* 字段不再被读，也就不会带偏边框。
const kbNodes = [{
  id: 'e', position: { x: 60, y: 48 }, width: 61, height: 49,
  expandedWidth: 61, expandedHeight: 49, expanded: true,
}]
const kbAligned = rescaleNodesToGrid(kbNodes, DEFAULT_CANVAS_GRID_SIZE, DEFAULT_CANVAS_GRID_SIZE)[0]
assert.deepEqual({ width: kbAligned.width, height: kbAligned.height }, { width: 60, height: 48 },
  'KBNode 顶层尺寸对齐到整格')
assert.equal(kbAligned.expandedWidth, 61, '旧档残留的双尺寸字段不被换算也不被读回')

// 源码接线：格线 / 吸附 / 房间配置 / 惰性迁移 / 设置 UI 必须是同一条链。
const canvasSrc = await readSrc('src/features/graph/GraphCanvas/GraphCanvas.tsx')
const modelSrc = await readSrc('src/features/graph/GraphCanvas/model/useGraphCanvasModel.ts')
const roomLoaderSrc = await readSrc('src/hooks/useGraph/roomLoader.ts')
const roomHookSrc = await readSrc('src/hooks/useGraph/useGraphRoomLoader.ts')
const gridOpsSrc = await readSrc('src/hooks/useGraph/gridOperations.ts')
const settingsPanelSrc = await readSrc('src/features/graph/GraphPage/components/CanvasSettingsPanel.tsx')
const gridSettingsSrc = await readSrc('src/features/graph/GraphPage/components/CanvasGridSettings.tsx')
// P4 后右栏 NodeStylePanel / 左栏「当前画布节点」分区已整体下线，尺寸与排版入口合并到「选中节点」分区。
const selectedNodeSrc = await readSrc('src/features/graph/GraphPage/components/CanvasSelectedNodeSettings.tsx')
const cardModelSrc = await readSrc('src/features/graph/GraphCanvas/nodes/KnowledgeCard/model/useKnowledgeCardModel.ts')
const cardSrc = await readSrc('src/features/graph/GraphCanvas/nodes/KnowledgeCard/KnowledgeCard.tsx')
const containerSrc = await readSrc('src/features/graph/GraphCanvas/nodes/ContainerCard/ContainerCard.tsx')
const crudSrc = await readSrc('src/hooks/useGraph/nodeCrudOperations.ts')
const nodeChangeSrc = await readSrc('src/hooks/useGraph/nodeChangeOperations.ts')
const builderSrc = await readSrc('src/hooks/useGraph/graphBuilder.ts')
const storageSrc = await readSrc('src/core/storage/db.ts')
const mapperSrc = await readSrc('src/domain/graph/graphMapper.ts')

assert.match(canvasSrc, /snapToGrid=\{true\}/, 'React Flow 拖拽层开启格点吸附')
assert.match(canvasSrc, /snapGrid=\{snapGrid\}/, '拖拽吸附使用稳定引用')
assert.match(canvasSrc, /const snapGrid = useMemo/, '吸附数组按格子尺寸缓存，避免每帧回写 xyflow store')
assert.doesNotMatch(canvasSrc, /snapGrid=\{\[/, '吸附数组不得是渲染期字面量（会让 StoreUpdater 每帧广播全图）')
assert.match(canvasSrc, /\[grid\.width, grid\.height\]/, '拖拽吸附读房间格子')
const backgroundSrc = await readSrc('src/features/graph/GraphCanvas/components/CanvasGridBackground.tsx')
assert.match(canvasSrc, /<CanvasGridBackground\b/, '画布必须使用无 React 每帧重渲染的格线背景组件')
assert.match(canvasSrc, /gap=\{backgroundGap\}/, '格线间距使用稳定引用')
assert.match(canvasSrc, /const backgroundGap = useMemo/, '格线间距按格子尺寸缓存')
assert.match(canvasSrc, /const backgroundOffset = useMemo/, '格线偏移按格子尺寸缓存，中心线落在格点')
assert.match(canvasSrc, /\[grid\.width \/ 2, grid\.height \/ 2\]/, '格线间距读房间格子')
assert.match(canvasSrc, /roomGrids\[roomPath\]/, '画布格线从按房间索引的运行时镜像取值')
assert.match(canvasSrc, /lineWidth=\{CANVAS_GRID_LINE_WIDTH\}/, '格线宽度取自唯一真源')
assert.match(canvasSrc, /color="var\(--color-canvas-grid\)"/, '格线颜色引用设计 token，不写死色值')
assert.match(backgroundSrc, /className="react-flow__background"/, '背景组件必须保留 React Flow 背景类名契约')
assert.match(backgroundSrc, /react-flow__background-pattern lines/, '背景必须是格线而不是点阵')
assert.match(backgroundSrc, /subscribeVisualViewport\(/, '格线 pattern 必须直接订阅视觉视口通道直写 DOM，不走 React 每帧渲染')
assert.match(backgroundSrc, /patternTransform/, '格线 patternTransform 公式必须保留')
assert.doesNotMatch(canvasSrc, /<Background\b/, '画布不得再用每帧 React 重渲染的 xyflow Background')
// 【2026-12-12】自由画布下线：瞬时缩放比例（自由模式滚轮缩放的反馈）整体移除，
// 固定左上角的常驻比例尺由 FixedCanvasZoomControl 提供。
assert.doesNotMatch(canvasSrc, /CanvasZoomIndicator/, '自由画布的瞬时缩放读数不得再接线')
assert.doesNotMatch(canvasSrc, /variant=\{'dots'/, '点阵背景已下线')
assert.match(modelSrc, /applyCanvasGridSnap\(changes, getRoomGrid\(roomPath\)\)/, '落盘前按房间格子统一吸附')
assert.match(modelSrc, /from '\.\.\/\.\.\/\.\.\/\.\.\/domain\/graph\/canvasGrid'/, '模型层从唯一真源取吸附函数')
assert.doesNotMatch(modelSrc, /useSmartGuides|onNodesChangeIntercept|guideLines/, '旧智能参考线 / 对齐吸附链路已下线，格子是唯一对齐机制')

assert.match(roomLoaderSrc, /normalizeCanvasGridSize\(rawMeta\.grid\)/, '房间打开时从 _graph.json 读自己的格子')
assert.match(roomLoaderSrc, /alignMetaNodesToGrid/, '旧档惰性对齐只在打开房间时发生')
assert.match(roomHookSrc, /setRoomGrid\(dirPath, loaded\.grid\)/, '加载完成后写入运行时镜像')
assert.match(roomHookSrc, /gridAlignedSaveRef\.current\?\.\(dirPath\)/, '对齐结果走正规保存链路落盘')
assert.match(gridOpsSrc, /rescaleNodesToGrid\(store\.nodes, from, to\)/, '改格子尺寸按格数重算全部节点')
assert.match(gridOpsSrc, /setRoomGrid\(roomPath, to\)/, '改完先更新运行时镜像')
assert.match(gridOpsSrc, /await saveNow\(roomPath\)/, '格子设置即时落盘')
assert.match(storageSrc, /grid:/, '房间 meta 的 grid 字段透传到磁盘')
assert.match(mapperSrc, /grid:/, 'GraphMeta ↔ RoomGraph 双向透传 grid')
assert.doesNotMatch(builderSrc, />= 160/, '尺寸判定不能再用 160×96 像素阈值（格子可调后会误判）')
assert.doesNotMatch(builderSrc, /expandedWidth|expandedHeight|collapsedWidth|collapsedHeight|expanded:/,
  'graphBuilder 不得再读写展开 / 折叠双尺寸：节点只有一份尺寸')
assert.doesNotMatch(nodeChangeSrc, />= 160|>= 96/, 'resize 判定也不能再用 160×96 像素阈值')
assert.doesNotMatch(nodeChangeSrc, /resolveExpandedSizeBucket|expandedWidth|collapsedWidth/,
  'resize 不再做展开 / 折叠归属判定：写的就是唯一尺寸')
assert.match(builderSrc, /gridCellsToDimensions\(\s*STYLE_CONFIG_DEFAULTS\.defaultNodeSize/, '缺省节点尺寸按格数换算')

// 双尺寸必须从领域层、落盘格式与容器渲染器一起消失，否则旧链路会重新长回来。
assert.equal('resolveExpandedSizeBucket' in grid, false, '领域层不得再导出展开 / 折叠归属判定')
const canvasGridSrc = await readSrc('src/domain/graph/canvasGrid.ts')
assert.doesNotMatch(canvasGridSrc, /expandedWidth|expandedHeight|collapsedWidth|collapsedHeight/,
  'canvasGrid 不得再换算双尺寸字段')
assert.doesNotMatch(storageSrc, /expandedWidth|expandedHeight|expanded:/, '落盘格式不得再写双尺寸')
assert.doesNotMatch(mapperSrc, /expandedWidth|expandedHeight|expanded:/, 'GraphMeta ↔ RoomGraph 不得再透传双尺寸')
assert.doesNotMatch(containerSrc, /collapsedWidth|expandedWidth/,
  '容器卡片不得再双写两套尺寸：手动 resize 由 widthMode/heightMode 标记')
assert.match(containerSrc, /node\.data\.widthMode === 'manual' \|\| node\.data\.heightMode === 'manual'/,
  '容器「用户手动 resize 过」改由手动尺寸标记判定')

// 容器缺省尺寸必须按房间格子换算，不能写死 360×240 像素（只有缺省 30×24 格子下
// 才恰好是 12×10 整格，房间格子一改就落在两条格线之间）。
assert.deepEqual(grid.DEFAULT_CONTAINER_NODE_CELLS, { columns: 12, rows: 10 }, '容器缺省占 12 列 × 10 行')
const nodeActionsSrc = await readSrc('src/features/graph/GraphPage/model/useNodeActions.ts')
const workspaceApiSrc = await readSrc('src/application/workspace/workspaceApi.ts')
assert.doesNotMatch(nodeActionsSrc, /width: 360|height: 240|collapsedWidth: 360/,
  '右键新建容器不得写死 360×240 像素')
assert.match(nodeActionsSrc, /gridCellsToDimensions\(DEFAULT_CONTAINER_NODE_CELLS, grid\)/,
  '右键新建容器按房间格子换算整格尺寸')
assert.doesNotMatch(workspaceApiSrc, /width: 360|height: 240|collapsedWidth: 360/,
  'AgentPatch 新建容器不得写死 360×240 像素')
assert.match(workspaceApiSrc, /gridCellsToDimensions\(DEFAULT_CONTAINER_NODE_CELLS, grid\)/,
  'AgentPatch 新建容器按注入的房间格子换算整格尺寸')

assert.match(settingsPanelSrc, /<CanvasGridSettings \/>/, '左栏画布设置已挂格子分区')
assert.match(gridSettingsSrc, /graph\.updateRoomGridSize\(next\)/, '格子设置走唯一写入口')
assert.match(gridSettingsSrc, /data-tm-canvas-grid-current/, '当前格子尺寸暴露语义属性供回归直读')
assert.match(gridSettingsSrc, /格子宽/, '格子宽输入')
assert.match(gridSettingsSrc, /格子高/, '格子高输入')
assert.doesNotMatch(gridSettingsSrc, /unit="px"/, '格子输入不带 px 单位')

// P4 后尺寸 / 排版只由「选中节点」分区提供，且一律按格数（不是像素）输入。
assert.match(selectedNodeSrc, /data-tm-selected-node-columns/, '选中节点按列数输入（格数）')
assert.match(selectedNodeSrc, /data-tm-selected-node-rows/, '选中节点按行数输入（格数）')
assert.match(selectedNodeSrc, /min=\{CELLS_MIN\}/, '格数输入下限是 1 格，由唯一常量给出')
assert.match(selectedNodeSrc, /data-tm-selected-node-size-apply/, '尺寸应用按钮暴露语义选择器')
assert.doesNotMatch(selectedNodeSrc, /最小宽度|最大宽度|最小高度|最大高度|widthMode|heightMode/,
  'min/max 宽高与 auto/manual 双尺寸模式已下线')
assert.doesNotMatch(cardSrc, /maxWidth=|maxHeight=/, '知识卡片不再有尺寸上限')
assert.match(cardSrc, /minWidth=\{grid\.width\}/, '知识卡片唯一下限是 1 格')
assert.doesNotMatch(containerSrc, /maxWidth=|maxHeight=|CONTAINER_MAX_/, '容器节点也不再有尺寸上限')
assert.match(containerSrc, /minWidth=\{grid\.width\}/, '容器节点唯一下限是 1 格')
assert.doesNotMatch(cardModelSrc, /calculateKnowledgeCardAutoSize/, 'auto 自算尺寸已下线')
assert.doesNotMatch(cardModelSrc, /widthMode|heightMode/, '模型层不再区分 auto/manual 尺寸模式')
// 【2026-12-10】新建节点占格改为「每个画布可独立设置」：先读本房间 roomNewNodeSizes，
// 没有记录才回落全局 defaultNodeSize。断言跟着真源走，别再写死旧的单行表达式。
assert.match(crudSrc, /getRoomNewNodeCells\(roomPath\) \?\? useGraphUiStore\.getState\(\)\.defaultNodeSize/,
  '新建节点优先用本画布独立设置的占格，缺省回落全局默认')
assert.match(crudSrc, /gridCellsToDimensions\(cells, getRoomGrid\(roomPath\)\)/,
  '新建节点用目标房间的格子把格数换算成像素')
assert.match(crudSrc, /snapCanvasGridPosition\(position, getRoomGrid\(roomPath\)\)/, '新建节点左上角钉到格点')
assert.match(builderSrc, /snapCanvasGridPosition\(rawPosition, grid\)/, '默认排布的新建节点同样吸附格点')

// ---- 画布外观：格线淡化 / 瞬时比例 / 当前画布节点批量样式 ----
const tokensSrc = await readSrc('src/styles/tokens.css')
const gridColors = [...tokensSrc.matchAll(/--color-canvas-grid:\s*(#[0-9a-fA-F]{6})/g)].map((m) => m[1])
// 旧值 #c8cdd6 / #263447 / #d0d7de 仍是别的 token，不能全局禁；这里只锁格线自己这两行。
// Minimal / Swiss 主题格线收敛到中性灰 #e5e5e5 / #2a2a2a（:root 即浅色基准，深色覆盖块单独一份）。
assert.deepEqual(gridColors, ['#e5e5e5', '#2a2a2a'],
  '浅色基准与深色覆盖块的格线色已收敛为中性灰，顺序与 tokens.css 一致')

const controlsSrc = await readSrc('src/styles/controls.css')
const contractSrc = await readSrc('src/shared/ui/controlStyles.ts')
assert.doesNotMatch(controlsSrc, /\.tm-zoom-indicator/, '瞬时读数样式已随自由画布一起删除')
assert.ok(!contractSrc.includes('zoomIndicator:'), '控件契约不再登记瞬时读数类')

// P4 起节点外观只由模板管理，「当前画布节点」批量样式分区已整体下线。
assert.match(settingsPanelSrc, /<CanvasNodeTemplateSettings \/>/, '画布设置页已挂节点样式模板分区')
assert.match(settingsPanelSrc, /<CanvasSelectedNodeSettings \/>/, '画布设置页已挂选中节点分区')
assert.doesNotMatch(settingsPanelSrc, /<CanvasNodeStyleSettings \/>/, '旧「当前画布节点」分区不得回灌')
assert.match(selectedNodeSrc, /graph\.applyNodeTemplate\(selectedNodeIds, patch\)/,
  '模板 / 排版切换走唯一写入口 applyNodeTemplate，必然落盘')
assert.doesNotMatch(selectedNodeSrc, /updateNodesStyle|defaultNodeStyle/,
  '选中节点分区不得再写散装外观 / 全局默认外观')
assert.match(controlsSrc, /\.tm-color-input\s*\{/, '取色器样式已登记')
assert.match(contractSrc, /colorInput: 'tm-color-input'/, '取色器类已在控件契约登记')

// ---- 画布交互小优化（2026-12-06）：连线手柄开关 / 多选手柄 / 右键菜单 / resize 格数 ----
const configMod = await loadBundled('../src/core/storage/normalizeConfig.ts')
assert.equal(configMod.normalizeConfig({}).nodeConnectHandlesEnabled, true, '连线手柄缺省开启')
assert.equal(configMod.normalizeConfig({ nodeConnectHandlesEnabled: false }).nodeConnectHandlesEnabled, false,
  '关闭状态必须能写进 _config.json 并原样读回')
const configNormalizeSrc = await readSrc('src/core/storage/normalizeConfig.ts')
const configTypesSrc = await readSrc('src/core/storage/types.ts')
const configHydrateSrc = await readSrc('src/application/config/configService.ts')
const uiStoreSrc = await readSrc('src/stores/graphUiStore.ts')
const ctxMenuSrc = await readSrc('src/features/graph/GraphPage/components/GraphPageContextMenu.tsx')
const pageActionsSrc = await readSrc('src/features/graph/GraphPage/model/useGraphPageActions.ts')
assert.match(configTypesSrc, /nodeConnectHandlesEnabled\?: boolean/, 'VaultConfig 声明开关字段')
assert.match(configNormalizeSrc, /nodeConnectHandlesEnabled:/, '配置白名单不得漏列该字段')
assert.match(configHydrateSrc, /setNodeConnectHandlesEnabled\(config\.nodeConnectHandlesEnabled !== false\)/,
  'hydrate 时旧档回落开启')
assert.match(uiStoreSrc, /nodeConnectHandlesEnabled: true/, '运行时初始状态缺省开启')
assert.match(settingsPanelSrc, /data-tm-canvas-connect-handles-off/, '画布设置有「关闭」按钮')
assert.match(settingsPanelSrc, /storage\.writeConfig\(\{ nodeConnectHandlesEnabled: next \}\)/, '开关写工作区配置')
assert.match(canvasSrc, /nodesConnectable=\{!canvasReadOnly && connectHandlesEnabled\}/, '关闭后画布整体禁连')
assert.match(canvasSrc, /onConnect=\{connectHandlesEnabled \? graph\.onConnect : undefined\}/,
  '关闭后连 onConnect 入口都不挂，程序化拉线也不成立')
assert.match(cardSrc, /handleConnectable = connectHandlesEnabled && !canvasReadOnly && !isMultiSelected/,
  '隐藏手柄必须在语义层关闭可连接性，多选 / 只读 / 开关关闭都禁拉线')
assert.match(cardSrc, /isConnectable=\{handleConnectable\}[\s\S]*?isConnectableStart=\{handleConnectable\}[\s\S]*?isConnectableEnd=\{handleConnectable\}/,
  '三个可连接开关必须一起下发，不能留下透明十字靶区')
assert.match(cardSrc, /showConnectHandle = handleConnectable && showSelectionControls/,
  '多选 / 开关关闭时可见「+」手柄一并收起')
assert.match(containerSrc, /handleConnectable = connectHandlesEnabled && !canvasReadOnly && !isMultiSelected/,
  '容器节点同样遵守多选 / 只读 / 开关')
assert.match(containerSrc, /isConnectable=\{handleConnectable\}[\s\S]*?isConnectableStart=\{handleConnectable\}[\s\S]*?isConnectableEnd=\{handleConnectable\}/,
  '容器节点三个可连接开关同样一起下发')
assert.equal((containerSrc.match(/w-0 h-0 border-none invisible/g) ?? []).length, 2,
  '容器隐藏手柄同样用 invisible（visibility:hidden）而非 opacity-0，避免合成/绘制层开销')

assert.doesNotMatch(canvasSrc, /<SelectionMirrorMenu/, '画布顶部选中操作浮动菜单已整体下线')
assert.match(ctxMenuSrc, /MIRROR_MIN_SELECTED_NODES/, '镜像仍要求 >=2 个节点')
assert.match(ctxMenuSrc, /label: '水平镜像翻转'/, '右键菜单是镜像唯一入口')
assert.match(pageActionsSrc, /onFlipSelection: flipSelection/, '右键菜单动作接到 graph operation')
assert.match(ctxMenuSrc, /targetHasEdges/, '游离节点判定读真实连线')
assert.match(ctxMenuSrc, /\.\.\.\(targetHasEdges \? \[subtreeItem\] : \[\]\)/, '没有任何连线的节点不再展示选中子树')

assert.match(cardModelSrc, /resizeCells = \{/, 'resize tooltip 按格数计算')
assert.match(cardModelSrc, /Math\.round\(resizeDisplaySize\.width \/ grid\.width\)/, '宽度按房间格宽换算格数')
assert.match(cardModelSrc, /showResizeLabel = resizePreviewSize !== null/,
  '显示条件不再依赖 NodeProps.resizing（松手后卡 true 会让 tooltip 不消失）')
assert.match(cardModelSrc, /if \(!hasResizePreview\) return/, '松手兜底订阅只在预览显示时挂')
assert.match(cardModelSrc, /subscribeToResizePointerRelease/, 'pointerup / pointercancel 兜底隐藏')
assert.match(cardModelSrc, /resizeEndedRef\.current = true/, '迟到的 onResize 不能让 tooltip 复活')
assert.doesNotMatch(cardModelSrc, /showResizeLabel = resizing|if \(!resizing\) return/,
  'resizing 不再参与显示判定与松手兜底订阅')
assert.match(cardSrc, /data-tm-resize-columns=\{resizeCells\.columns\}/, 'tooltip 暴露格数供回归直读')
assert.match(cardSrc, /onResizeStart=\{\(_, params\) => startResizePreview\(params\)\}/, '每次 resize 重置结束闸门')

// ---- 节点边框 × 格线：居中描边单一真源（2026-12-07 由 outline 改为 box-shadow 合成）----
// 旧实现 `outline: W solid` + `outlineOffset: -W/2` 在 CSS 几何上同样居中，但 Chromium
// 光栅化会对 1px outline 做像素对齐：自由边（右侧留空）整条向左取整，接缝边（右侧紧邻
// 邻居）两条线反向取整后合并中心反而正确 —— 同一格线上的竖边因此在两种节点之间跳变。
// 换成 box-shadow 之后还要注意第二层坑：inset 那一半画在「背景之上、内容之下」，视觉壳
// 里的标题栏（默认 #f8fafc 不透明、无正文时铺满整张卡）/ 正文预览会整块盖掉它，只剩外扩
// 0.5px；接缝处这半边又被邻居底色盖掉，于是自由边与接缝边仍然差 1px。所以描边必须是
// 视觉壳的最后一个子节点、盖在内容之上。
const strokeSrc = await readSrc('src/features/graph/GraphCanvas/nodes/KnowledgeCard/utils/styles.ts')
const strokeMod = await loadBundled('../src/features/graph/GraphCanvas/nodes/KnowledgeCard/utils/styles.ts')
const stroke1 = strokeMod.buildCenteredNodeStroke(1)
assert.equal(stroke1.boxShadow,
  '0 0 0 0.5px var(--tm-card-border), inset 0 0 0 0.5px var(--tm-card-border)',
  '1px 描边 = 外扩 0.5px + inset 0.5px，合成后中心线恒为盒边界（=格线坐标）')
assert.equal(strokeMod.buildCenteredNodeStroke(2).boxShadow,
  '0 0 0 1px var(--tm-card-border), inset 0 0 0 1px var(--tm-card-border)',
  '线宽只由同一个 W 派生，外扩与内嵌各占一半')
assert.equal(strokeMod.buildCenteredNodeStroke(0).boxShadow, 'none', '0 线宽不出描边')
assert.equal(strokeMod.buildCenteredNodeStroke(Number.NaN).boxShadow, 'none', '脏线宽不出描边')
assert.equal('outlineWidth' in stroke1, false, '描边不得再回到 outline')
// 注释里要解释「为什么不是 outline」，所以先剥掉块注释再查实现。
assert.doesNotMatch(strokeSrc.replace(/\/\*[\s\S]*?\*\//g, ''), /outline/,
  '描边实现里不得残留 outline 字段')
assert.match(cardSrc, /buildCenteredNodeStroke\(isConnectTarget \? 2 : \(nodeStyle\.borderWidth \?\? 1\)\)/,
  '知识卡片仍走居中描边单一真源')
assert.match(cardSrc, /data-tm-node-stroke="true"/, '描边层有独立语义宿主')
assert.match(cardSrc, /className="pointer-events-none absolute inset-0"\s*\n\s*style=\{strokeLayerStyle\}/,
  '描边层铺满视觉壳且不拦指针')
assert.match(cardSrc, /const glyphLayerStyle = useMemo<CSSProperties>\(\(\) => \(\{ borderRadius: 0 \}\), \[\]\)/,
  '视觉壳自身不再挂描边：inset 那一半会被内容层盖掉')
assert.match(containerSrc, /data-tm-node-stroke="true"/, '容器卡片同样有独立描边层')
assert.match(containerSrc, /buildCenteredNodeStroke\(1\)/, '容器卡片同样走居中描边单一真源')
assert.doesNotMatch(cardSrc, /shadow-\[0_0_0_1px_var\(--color-accent\)\]|shadow-\[0_0_0_1px_var\(--color-success\)\]/,
  '选中 / 连线目标态不得再叠外扩环：描边是这一层唯一的 box-shadow，多一层就破坏重合契约')
assert.match(cardSrc, /\(visuallySelected \|\| isConnectTarget\) && "z-10"/, '选中 / 连线目标态仍抬层')
assert.match(cardSrc, /'--tm-card-border': isConnectTarget/, '选中 / 连线目标态只换描边颜色，中心线不动')

// ---- 相邻节点公共边重合融合：端点相同只渲染一条，后设置 / 选中抬层生效 ----
const fusionSrc = await readSrc('src/features/graph/GraphCanvas/model/nodeBorderFusion.ts')
assert.ok(fusionSrc.includes('computeHiddenNodeBorderSides')
  && fusionSrc.includes('SELECTED_PRIORITY')
  && fusionSrc.includes('endpointKey'),
  '节点边框融合必须按无序端点对分组，并遵循选中抬层 + 后设置节点优先')
const fusionMod = await loadBundled('../src/features/graph/GraphCanvas/model/nodeBorderFusion.ts')
const fuseNodes = [
  { id: 'a', position: { x: 0, y: 0 }, width: 60, height: 48, selected: false },
  { id: 'b', position: { x: 60, y: 0 }, width: 60, height: 48, selected: false },
]
const fuseRight = fusionMod.computeHiddenNodeBorderSides(fuseNodes)
assert.deepEqual([...fuseRight.entries()], [['a', 'right']],
  '右邻居后设置：左边节点裁掉公共右边，只由右边节点绘制一次')
const fuseSelected = fusionMod.computeHiddenNodeBorderSides([
  { id: 'a', position: { x: 0, y: 0 }, width: 60, height: 48, selected: true },
  { id: 'b', position: { x: 60, y: 0 }, width: 60, height: 48, selected: false },
])
assert.deepEqual([...fuseSelected.entries()], [['b', 'left']],
  '选中节点抬层优先：邻居裁掉公共左边，选中描边完整保留')
const clipRight = strokeMod.buildNodeBorderClipPath(60, 48, 1, 'right')
assert.ok(typeof clipRight === 'string' && clipRight.startsWith('path("'),
  '被融合裁掉的边必须以 clip-path 裁掉，保留其余方向完整居中描边')
assert.equal(strokeMod.buildNodeBorderClipPath(60, 48, 1, undefined), undefined,
  '无共享边时不得输出 clip-path，保持原描边路径零变化')
assert.equal(strokeMod.buildNodeBorderClipPath(60, 48, 1, 'top,right,bottom,left'), 'inset(50%)',
  '四边全被接管时隐藏整层描边')

console.log('CANVAS_GRID_VERIFIED  房间级可调格子 / 格数不变重算 / 惰性对齐 / 整格新建与 resize / 无 min-max 与 auto 尺寸 / 连线手柄开关 / 右键镜像 / 格数 tooltip / 居中描边 box-shadow 合成（盖在内容之上） / 节点公共边重合融合 / 画布外观接线齐全')
