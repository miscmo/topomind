/**
 * LOD 每帧热路径回归（esbuild 打包真跑纯函数，不查源码字面量）。
 *
 * 场景：1469 节点 / 2938 边（与 2026-11-15 真实标定样本同规模），连续 60 帧拖动：
 * 每帧只改 3 个节点的 position（store 走 slice + 引用替换），LOD 可见性计划
 * 必须命中签名缓存，因此每帧真正的成本只有
 *   buildLodHierarchyKey + applyLodNodeHidden + applyLodEdgeHidden。
 * 旧实现在这条路径上每帧会拼一条 O(N+E) 大字符串，并为 4000+ 个对象各构造
 * 4~5 个临时对象（含 new Set / Object.keys），是拖动时 GC 抖动的主要来源。
 *
 * 判据说明：process.memoryUsage().heapUsed 的增量受 V8 分配区与 GC 时机主导，
 * 不能用来量单帧分配。这里改用两类可靠判据：
 *   1. 确定性：结构签名必须是固定长度哈希，长度不随节点/边数增长；
 *   2. 相对性能：与脚本内置的「修复前旧行为」在同一进程、同一份数据上对照，
 *      与机器快慢无关；当前实现必须明显更快。
 */
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'

const { build } = await import('esbuild')
const { fileURLToPath } = await import('node:url')

const loadBundled = async (relative: string) => {
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL(relative, import.meta.url))],
    bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent',
  })
  return await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`) as Record<string, any>
}

const { buildLodHierarchyKey, applyLodNodeHidden, applyLodEdgeHidden } =
  await loadBundled('../src/domain/graph/lod.ts')

const NODE_COUNT = 1469
const EDGE_COUNT = 2938
const FRAMES = 60
const HIDDEN_NODE_RANGE = [500, 800] as const
const HIDDEN_EDGE_RANGE = [500, 1100] as const

const nodeStyle = { width: 220, height: 120, backgroundColor: '#fff' }
const edgeStyle = { strokeWidth: 2, stroke: '#889' }

const baseNodes = Array.from({ length: NODE_COUNT }, (_, i) => ({
  id: `n${i}`,
  position: { x: (i % 40) * 260, y: Math.floor(i / 40) * 180 },
  hidden: i >= HIDDEN_NODE_RANGE[0] && i < HIDDEN_NODE_RANGE[1],
  selected: false,
  style: { ...nodeStyle },
}))
const baseEdges = Array.from({ length: EDGE_COUNT }, (_, i) => ({
  id: `e${i}`,
  source: `n${i % NODE_COUNT}`,
  target: `n${(i * 7 + 1) % NODE_COUNT}`,
  relation: i % 3 === 0 ? 'subordinate' : 'related',
  hidden: i >= HIDDEN_EDGE_RANGE[0] && i < HIDDEN_EDGE_RANGE[1],
  style: { ...edgeStyle },
}))

const hiddenNodeIds = new Set(baseNodes.filter((node) => node.hidden).map((node) => node.id))
const hiddenEdgeIds = new Set(baseEdges.filter((edge) => edge.hidden).map((edge) => edge.id))
const visibility = { hiddenNodeIds, hiddenEdgeIds }
const emptyFade = { out: new Set<string>(), in: new Set<string>() }

// ---- 1) 语义不变：签名只认结构，hidden 只改渲染副本 ----
const key0 = buildLodHierarchyKey(baseNodes, baseEdges)
const moved = baseNodes.slice()
moved[0] = { ...moved[0], position: { x: 99999, y: -1 }, selected: true }
assert.equal(buildLodHierarchyKey(moved, baseEdges), key0, '拖动 / 选中不得让结构签名失效')
const relationChanged = baseEdges.map((edge, i) => i === 0 ? { ...edge, relation: 'related' } : edge)
assert.notEqual(buildLodHierarchyKey(baseNodes, relationChanged), key0, '关系变化必须让签名失效')
assert.notEqual(buildLodHierarchyKey(baseNodes.slice(1), baseEdges), key0, '增删节点必须让签名失效')
assert.equal(applyLodNodeHidden(baseNodes, visibility, emptyFade), baseNodes, '状态不变时节点零拷贝')
assert.equal(applyLodEdgeHidden(baseEdges, visibility, emptyFade), baseEdges, '状态不变时边零拷贝')
{
  const faded = applyLodNodeHidden(baseNodes, visibility, {
    out: new Set(['n500']), in: new Set(['n0']),
  })
  assert.equal(faded.find((node: any) => node.id === 'n500').hidden, false, '淡出中必须保持挂载')
  assert.equal(faded.find((node: any) => node.id === 'n500').style.opacity, 0)
  assert.ok(String(faded.find((node: any) => node.id === 'n0').style.animation).includes('tm-lod-enter'))
  const settled = applyLodNodeHidden(faded, visibility, emptyFade)
  assert.equal(settled.find((node: any) => node.id === 'n500').hidden, true, '淡出结束必须真正隐藏')
  assert.equal(settled.find((node: any) => node.id === 'n0').style.animation, undefined,
    '淡入结束不得残留过渡样式')
}
{
  // 旧实现把全量 id / 从属边拼成字符串，长度随规模线性增长；哈希必须恒为固定长度。
  assert.ok(key0.length > 0 && key0.length <= 32, '结构签名必须是固定长度哈希')
  const doubledNodes = [...baseNodes, ...baseNodes.map((node) => ({ ...node, id: `${node.id}-x` }))]
  const doubledEdges = [...baseEdges, ...baseEdges.map((edge) => ({ ...edge, id: `${edge.id}-x` }))]
  const doubledKey = buildLodHierarchyKey(doubledNodes, doubledEdges)
  assert.equal(doubledKey.length, key0.length, '签名长度不得随节点 / 边数增长')
  assert.notEqual(doubledKey, key0, '规模变化仍必须让签名失效')
}

// ---- 2) 修复前的旧行为（仅作同进程性能对照，不参与产品逻辑） ----
const LEGACY_FADE_KEYS = ['opacity', 'pointerEvents', 'transition', 'animation']
function legacyKey(nodes: any[], edges: any[]): string {
  const nodePart = nodes.map((node) => node.id).join('|')
  const subordinatePart = edges
    .map((edge) => ({
      id: String(edge.id ?? ''),
      source: String(edge.source ?? ''),
      target: String(edge.target ?? ''),
      relation: String(edge.relation ?? edge.data?.relation ?? '').trim(),
    }))
    .filter((edge) => edge.relation === 'subordinate' || edge.relation === '从属')
    .map((edge) => `${edge.id}>${edge.source}>${edge.target}`)
    .join('|')
  return `${nodePart}#${subordinatePart}`
}
function legacyApplyHidden(items: any[], hiddenIds: Set<string>, fade: any): any[] {
  let changed = false
  const next = items.map((item) => {
    const shouldHide = hiddenIds.has(item.id)
    const fadingOut = shouldHide && fade.out.has(item.id)
    const fadingIn = !shouldHide && fade.in.has(item.id)
    const desiredHidden = shouldHide && !fadingOut
    const clean: Record<string, unknown> = { ...(item.style ?? {}) }
    for (const key of LEGACY_FADE_KEYS) delete clean[key]
    const style = fadingOut
      ? { ...clean, opacity: 0, pointerEvents: 'none', animation: 'tm-lod-exit' }
      : fadingIn
        ? { ...clean, animation: 'tm-lod-enter' }
        : Object.keys(clean).length > 0 ? clean : undefined
    const a = (item.style ?? {}) as Record<string, unknown>
    const b = style ?? {}
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    let same = true
    for (const key of keys) if (a[key] !== b[key]) same = false
    if (desiredHidden === !!item.hidden && same) return item
    changed = true
    return { ...item, hidden: desiredHidden, style }
  })
  return changed ? next : items
}

// ---- 3) 相对性能对照：同进程同数据，3 轮取平均 ----
type KeyFn = (nodes: any[], edges: any[]) => unknown
type ApplyFn = (items: any[], hiddenIds: Set<string>, fade: any) => unknown
const runFrames = (keyFn: KeyFn, nodeFn: ApplyFn, edgeFn: ApplyFn) => {
  let nodes = baseNodes
  for (let frame = 0; frame < FRAMES; frame += 1) {
    const next = nodes.slice()
    for (let d = 0; d < 3; d += 1) {
      const index = (frame * 3 + d) % NODE_COUNT
      next[index] = { ...next[index], position: { x: frame * 10 + d, y: frame * 7 } }
    }
    nodes = next
    keyFn(nodes, baseEdges)
    nodeFn(nodes, hiddenNodeIds, emptyFade)
    edgeFn(baseEdges, hiddenEdgeIds, emptyFade)
  }
  // 当前实现必须每帧都命中零拷贝，顺带在计时路径上验证。
  assert.equal(buildLodHierarchyKey(nodes, baseEdges), key0, '第 60 帧签名必须仍命中缓存')
  assert.equal(applyLodNodeHidden(nodes, visibility, emptyFade), nodes, '第 60 帧节点必须零拷贝')
  assert.equal(applyLodEdgeHidden(baseEdges, visibility, emptyFade), baseEdges, '第 60 帧边必须零拷贝')
}
const currentKey: KeyFn = (nodes, edges) => buildLodHierarchyKey(nodes, edges)
const currentNode: ApplyFn = (items, hiddenIds, fade) =>
  applyLodNodeHidden(items, { hiddenNodeIds: hiddenIds } as any, fade)
const currentEdge: ApplyFn = (items, hiddenIds, fade) =>
  applyLodEdgeHidden(items, { hiddenEdgeIds: hiddenIds } as any, fade)
const measure = (keyFn: KeyFn, nodeFn: ApplyFn, edgeFn: ApplyFn): number => {
  const started = performance.now()
  for (let round = 0; round < 3; round += 1) runFrames(keyFn, nodeFn, edgeFn)
  return (performance.now() - started) / 3
}
// 预热，让两边的 JIT 都稳定。
measure(legacyKey, legacyApplyHidden, legacyApplyHidden)
measure(currentKey, currentNode, currentEdge)
const legacyMs = measure(legacyKey, legacyApplyHidden, legacyApplyHidden)
const currentMs = measure(currentKey, currentNode, currentEdge)
console.log(`[lod-hotpath] ${FRAMES} 帧 / ${NODE_COUNT} 节点 / ${EDGE_COUNT} 边: `
  + `旧行为 ${legacyMs.toFixed(1)}ms → 当前 ${currentMs.toFixed(1)}ms (${(legacyMs / currentMs).toFixed(2)}x)`)

assert.ok(currentMs < legacyMs * 0.75,
  `LOD 每帧热路径 ${currentMs.toFixed(1)}ms，未比旧行为 ${legacyMs.toFixed(1)}ms 快出 25%`)

console.log('LOD hotpath verified')
