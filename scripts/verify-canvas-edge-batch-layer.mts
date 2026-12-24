/**
 * 画布「连线批量绘制层」验证：源码接线契约 + 单根 svg / 可见性裁剪 / 事件契约。
 *
 * 跑法：npm run verify:canvas:edge-batch-layer
 *
 * 背景（2026-12-19）：xyflow 的 EdgeRenderer 为每条可见边各建一个
 * `<svg style={{zIndex}}><g class="react-flow__edge">`，5000 节点 / 30% 缩放下
 * 约 650 个独立 svg 就是 ~650 个绘制层，镜头每帧都要重算 —— 远景拖动掉帧余下
 * 的主成本。现改为 CanvasEdgesLayer：所有可见边共享**一个** `<svg>`（portal 到
 * `.react-flow__edges`），每条边只剩一个 `<g>` + 两个 `<path>`，几何 / 样式 /
 * 浮层仍由 FloatingEdge 负责（逐像素不变）。
 *
 * 本门禁锁住的契约：
 *  1) CanvasEdgesLayer 单根 svg（文件里只出现一次 `<svg`）、无 EdgeLabelRenderer；
 *  2) 可见性裁剪与 xyflow isEdgeVisible 同口径，订阅用 useStore(selector, shallow)
 *     且 selector 只回传数组（可见集合不变不重渲染），不得出现每帧新对象；
 *  3) `<g>` 复刻 EdgeWrapper 的 class / data-id / data-testid / aria 契约，三个
 *     鼠标事件直接转发给画布既有 handler；
 *  4) GraphCanvas 传模块级稳定空 edges（不从 xyflow EdgeRenderer 走边），
 *     传 edgeTypes 已移除，FloatingEdge 不再由 GraphCanvas 引用；
 *  5) 平移期显式关闭 `.react-flow__edge` 的描边命中（pointer-events:none）；
 *  6) 门禁登记在 package.json 与 verify-all.mjs。
 */
import { readGalaxyText } from './lib/source-galaxy.mjs'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const readSrc = (p: string) => readGalaxyText(new URL('../' + p, import.meta.url)).replace(/\r\n/g, '\n')

const layerSrc = await readSrc('src/features/graph/GraphCanvas/edges/CanvasEdgesLayer.tsx')
const canvasSrc = await readSrc('src/features/graph/GraphCanvas/GraphCanvas.tsx')
const portalsSrc = await readSrc('src/features/graph/GraphCanvas/components/CanvasLayerPortals.tsx')
const edgeSrc = await readSrc('src/features/graph/GraphCanvas/edges/FloatingEdge.tsx')
const baseCss = await readSrc('src/styles/base.css')

// ---- 1) 单根 svg + portal 宿主 ----
// 注释里解释了为什么不再逐边建 svg，数标签前先剥掉注释（门禁只看真实 JSX 标签）。
const layerCode = layerSrc
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1')
const svgOpenTags = layerCode.match(/<svg\b/g) ?? []
assert.equal(svgOpenTags.length, 1, 'CanvasEdgesLayer 必须只有一根 svg（所有可见边共享一个绘制层）')
assert.ok(layerSrc.includes('<svg className="tm-canvas-edges-svg">'), '根 svg 的类名契约必须保留')
assert.ok(layerSrc.includes("import { CanvasEdgesPortal } from '../components/CanvasLayerPortals'"),
  '批量层必须经 CanvasEdgesPortal 挂进 .react-flow__edges（节点层下方，层级不变）')
assert.ok(layerSrc.includes('<CanvasEdgesPortal>') && layerSrc.includes('</CanvasEdgesPortal>'),
  '必须用 CanvasEdgesPortal 包裹根 svg')
assert.ok(!layerSrc.includes('EdgeLabelRenderer'), '批量层不得回退到 xyflow 的 EdgeLabelRenderer')
assert.ok(!layerSrc.includes('ViewportPortal'), '批量层不得改挂 .react-flow__viewport-portal（会盖住节点）')

// ---- 2) 可见性裁剪与订阅契约 ----
assert.ok(layerSrc.includes("import { shallow } from 'zustand/shallow'"), '必须从 zustand/shallow 引浅比较')
assert.ok(layerSrc.includes('useStore(selector, shallow)'), '必须用单订阅 + 浅比较（可见集合不变不重渲染）')
assert.ok(layerSrc.includes('collectEdgeCandidates(state, edges, EDGE_VISIBILITY_OVERSCAN_RATIO)'),
  'selector 必须走纯候选收集函数并带 overscan 查询框')
assert.ok(layerSrc.includes('candidateIntersects(candidate, viewRect)'),
  '缓存命中时只对候选集做当前视口判定')
assert.ok(layerSrc.includes('const cacheRef = useRef<EdgeVisibilityCache | null>(null)')
  && layerSrc.includes('cache.nodeLookup === state.nodeLookup'),
  '可见边候选必须按 edges / nodeLookup 引用缓存，避免平移每帧 O(E) 扫描')
assert.ok(layerSrc.includes('const selector = useCallback(') && layerSrc.includes('[edges]'),
  'selector 必须按 edges 引用缓存，避免每次渲染换函数导致每帧重跑')
assert.ok(layerSrc.includes('EMPTY_VISIBLE_EDGES'), '空可见集合必须是稳定空数组（浅比较相等不重渲染）')
assert.ok(layerSrc.includes('if (!state.width || !state.height) return null'),
  '视口未测量时不得把全部边挂上去')
assert.ok(layerSrc.includes('state.nodeLookup.get(edge.source)') && layerSrc.includes('state.nodeLookup.get(edge.target)'),
  '可见性裁剪必须查两端节点盒（与 xyflow isEdgeVisible 同口径）')
assert.ok(layerSrc.includes('if (edge.hidden) continue'), 'hidden 边不得挂载')
assert.ok(layerSrc.includes('if (left === right) right += 1') && layerSrc.includes('if (top === bottom) bottom += 1'),
  '退化成一个点的盒子必须补 1 单位（与 xyflow getBoundsOfBoxes 后处理同口径）')
assert.ok(layerSrc.includes('Math.ceil(overlapX * overlapY) > 0'),
  '可见判定必须是重叠面积向上取整 > 0（与 xyflow isEdgeVisible 同口径）')
assert.ok(layerSrc.includes('node.measured?.width ?? node.width ?? node.initialWidth ?? 0'),
  '节点盒尺寸口径必须同 xyflow nodeToBox（measured → width → initialWidth）')
assert.ok(layerSrc.includes("`react-flow__edge-${edge.type ?? 'default'}`"),
  '<g> 必须带 react-flow__edge-<type> 类（CSS / 门禁按类型选边）')
assert.ok(layerSrc.includes("'react-flow__edge'") && layerSrc.includes("'nopan'") && layerSrc.includes("'selectable'"),
  '<g> 必须带 react-flow__edge / nopan / selectable 类（平移手势与命中契约）')
assert.ok(layerSrc.includes("if (edge.data?.selected === true) classes.push('selected')"),
  '选中态必须体现在 .selected 类上（沿用 xyflow CSS 契约）')
assert.ok(layerSrc.includes("if (edge.animated) classes.push('animated')"), '动画边必须保留 .animated 类')

// ---- 3) DOM / 事件契约 ----
assert.ok(layerSrc.includes('data-id={edge.id}') && layerSrc.includes('data-testid={`rf__edge-${edge.id}`}'),
  '<g> 必须有 data-id / data-testid（GUI 门禁按它定位边）')
assert.ok(layerSrc.includes('role="img"') && layerSrc.includes('aria-roledescription="edge"')
  && layerSrc.includes('aria-label={`Edge from ${edge.source} to ${edge.target}`}'),
  '<g> 必须保留可访问性语义属性')
assert.ok(layerSrc.includes('onClick={(event) => onEdgeClick(event, reactFlowEdge)}')
  && layerSrc.includes('onDoubleClick={(event) => onEdgeDoubleClick(event, reactFlowEdge)}')
  && layerSrc.includes('onContextMenu={(event) => onEdgeContextMenu(event, reactFlowEdge)}'),
  '点击 / 双击 / 右键必须直连画布既有三个 handler')
assert.ok(layerSrc.includes('onEdgeClick: (event: React.MouseEvent, edge: Edge) => void')
  && layerSrc.includes('onEdgeDoubleClick: (event: React.MouseEvent, edge: Edge) => void')
  && layerSrc.includes('onEdgeContextMenu: (event: React.MouseEvent, edge: Edge) => void'),
  '三个事件入口签名的契约不变（沿用 Edge 类型）')
assert.ok(layerSrc.includes('id={edge.id}') && layerSrc.includes('source={edge.source}')
  && layerSrc.includes('target={edge.target}') && layerSrc.includes('style={edge.style}')
  && layerSrc.includes('data={edge.data}'),
  'FloatingEdge 必须只收窄后的五个 props（几何 / 样式 / 浮层逻辑不变）')
assert.ok(layerSrc.includes('memo(function CanvasEdgesLayer'), '批量层本身必须 memo')

// ---- 4) GraphCanvas 切边路径 ----
assert.ok(canvasSrc.includes("import CanvasEdgesLayer from './edges/CanvasEdgesLayer'"),
  'GraphCanvas 必须引 CanvasEdgesLayer')
assert.ok(!canvasSrc.includes("import FloatingEdge from './edges/FloatingEdge'"),
  'GraphCanvas 不得再直接引用 FloatingEdge（边只在批量层里渲染）')
assert.ok(!canvasSrc.includes('edgeTypes'), 'GraphCanvas 不得再给 xyflow 传 edgeTypes')
assert.ok(canvasSrc.includes('const NO_FLOW_EDGES: Edge[] = []'),
  '空的 xyflow edges 必须是模块级稳定数组（避免每帧 StoreUpdater setEdges）')
assert.ok(canvasSrc.includes('edges={NO_FLOW_EDGES}'), 'ReactFlow 的 edges 必须传稳定空数组')
assert.ok(!canvasSrc.includes('edges={edges as Edge[]}') && !canvasSrc.includes('edges={edges as Node[]}'),
  'ReactFlow 不得再把真实边数组作为 edges 传入（xyflow EdgeRenderer 必须无活可干）')
assert.ok(!canvasSrc.includes('onEdgesChange={'), 'ReactFlow 不得再接 onEdgesChange（边不进 xyflow store）')
assert.ok(canvasSrc.includes('<CanvasEdgesLayer')
  && canvasSrc.includes('edges={edges}')
  && canvasSrc.includes('onEdgeClick={handleEdgeClick}')
  && canvasSrc.includes('onEdgeDoubleClick={handleEdgeDoubleClick}')
  && canvasSrc.includes('onEdgeContextMenu={handleEdgeContextMenu}'),
  '批量层必须接真实 edges 与三个既有 handler')
assert.ok(canvasSrc.includes('<EdgeArrowMarkerDefs edges={edges}'),
  '箭头 marker 定义仍必须用真实 edges（跨 svg 的 url(#id) 依赖）')
assert.ok(canvasSrc.includes('nodeTypes={nodeTypes as NodeTypes}') && canvasSrc.includes('onNodesChange={handleNodesChange}'),
  '节点渲染与拖拽路径不得受影响')

// ---- 5) portal 宿主与 CSS 命中 ----
assert.ok(portalsSrc.includes('export function CanvasEdgesPortal'), '必须导出 CanvasEdgesPortal')
assert.ok(portalsSrc.includes("domNode.querySelector<HTMLElement>('.react-flow__edges')"),
  '边层宿主必须是 .react-flow__edges')
assert.ok(portalsSrc.includes('if (containers?.edges)') || portalsSrc.includes('!containers?.edges'),
  '宿主缺失时必须返回 null')
assert.ok(portalsSrc.includes('edges: resolved.edges'), 'context 必须同时下发 edges 宿主')
assert.ok(baseCss.includes(".tm-canvas-scroll-host[data-tm-canvas-pan-dragging='true'] .react-flow__edge{pointer-events:none}"),
  '平移期必须显式关闭 .react-flow__edge 的描边命中（否则父层 pointer-events:none 会被子级 visibleStroke 压过）')

// ---- 6) FloatingEdge 仍保留中点浮层与业务逻辑 ----
assert.ok(!edgeSrc.includes('EdgeLabelRenderer') && edgeSrc.includes('CanvasEdgeLabelPortal'),
  'FloatingEdge 的中点浮层仍走自建 CanvasEdgeLabelPortal')
assert.ok(edgeSrc.includes('<BaseEdge') && edgeSrc.includes('resolveEdgeMarkerSpec'),
  '边本体与箭头仍走 BaseEdge + resolveEdgeMarkerSpec')

// ---- 7) 门禁登记 ----
const verifyAllSrc = await readFile(new URL('./verify-all.mjs', import.meta.url), 'utf-8')
assert.ok(verifyAllSrc.includes("'verify:canvas:edge-batch-layer'"),
  'verify:canvas:edge-batch-layer 必须登记进 verify-all STEPS')
const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf-8'))
assert.ok(typeof pkg.scripts['verify:canvas:edge-batch-layer'] === 'string',
  'package.json 必须登记 verify:canvas:edge-batch-layer')
assert.ok(typeof pkg.scripts['verify:canvas:edge-batch-layer:gui'] === 'string',
  'package.json 必须登记 verify:canvas:edge-batch-layer:gui')

console.log('CANVAS_EDGE_BATCH_LAYER_VERIFIED: 单 svg 批量绘制 · 可见性裁剪同口径 · 事件/class 契约保留 · 平移期禁边命中')
