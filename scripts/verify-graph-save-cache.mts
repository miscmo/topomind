/**
 * 图保存热路径缓存无损验证：buildMetaFromNodesEdges → normalizeGraphMeta →
 * convertGraphToDB → planLayoutPatch 的引用级缓存不得改变任何落盘字段或差量结果。
 *
 * 跑法：npm run verify:graph:save-cache
 *
 * 覆盖：
 *  1) 同一 nodes/edges 数组重复构建输出与首次逐字段一致，对象引用可复用；
 *  2) 单节点变更（新节点对象 + 新数组）只产出该节点的 DB 子项差量，
 *     其余节点/边保持原引用，结果与全新对象构建逐字段一致；
 *  3) 快照不可被后续构建污染（旧快照仍能识别原载荷为无变化）；
 *  4) 单边样式变更只产出该边的 changedEdges 差量；
 *  5) 新增/删除节点与边仍按既有 delta 契约产出（removedChildren / removedEdgeIds）。
 */
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'

const { build } = await import('esbuild')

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

const builder = await loadBundled('../src/hooks/useGraph/graphBuilder.ts')
const normalizer = await loadBundled('../src/domain/graph/normalizeGraphMeta.ts')
const storage = await loadBundled('../src/core/storage/db.ts')
const layoutPatch = await loadBundled('../src/core/storage/layoutPatch.ts')

type AnyNode = Record<string, any>
type AnyEdge = Record<string, any>

function makeNode(i: number, extra: Record<string, unknown> = {}): AnyNode {
  return {
    id: `n${i}`,
    type: 'knowledgeCard',
    position: { x: i * 30, y: (i % 7) * 24 },
    width: 120,
    height: 72,
    data: {
      label: `节点 ${i}`,
      kind: 'knowledge',
      cardRef: `n${i}`,
      emojis: i % 3 === 0 ? ['😀'] : undefined,
      nodeStyle: { borderColor: '#cccccc', borderWidth: 1 },
    },
    ...extra,
  }
}

function makeEdge(i: number, source: string, target: string, extra: Record<string, unknown> = {}): AnyEdge {
  return {
    id: `e${i}`,
    source,
    target,
    data: {
      relation: 'related',
      weight: 'minor',
      lineMode: 'smoothstep',
      lineStyle: 'solid',
      color: '#888888',
      lineWidth: 1,
      arrow: true,
      arrowSize: 1,
      arrowShape: 'solid',
      arrowPosition: 'end',
      curveControl: null,
      sourceAnchor: null,
      targetAnchor: null,
      highlighted: false,
      faded: false,
    },
    ...extra,
  }
}

const N = 200
const nodes: AnyNode[] = Array.from({ length: N }, (_, i) => makeNode(i))
const edges: AnyEdge[] = Array.from({ length: N - 1 }, (_, i) => makeEdge(i, `n${i}`, `n${i + 1}`))
const grid = { width: 30, height: 24 }
const viewport = { zoom: 0.8, pan: { x: 12, y: 24 } }

const normalize = (meta: unknown) => normalizer.normalizeGraphMeta(meta)
const convert = (meta: unknown) => storage.convertGraphToDB(meta, 'room')
const snapshot = (payload: unknown) => layoutPatch.createLayoutSnapshot(payload)
const plan = (prev: unknown, next: unknown) => layoutPatch.planLayoutPatch(prev, next)
const plain = (value: unknown) => JSON.parse(JSON.stringify(value))

// 1) 重复构建同一数组：输出逐字段一致且节点对象引用复用（缓存命中）。
const metaA = builder.buildMetaFromNodesEdges(nodes, edges, viewport, grid, {})
const metaB = builder.buildMetaFromNodesEdges(nodes, edges, viewport, grid, {})
assert.deepEqual(plain(metaB), plain(metaA), '同输入重复构建必须逐字段一致')
assert.equal(metaB.nodes.n0, metaA.nodes.n0, '未变化节点应复用转换对象')
assert.equal(metaB.edges[0], metaA.edges[0], '未变化边应复用转换对象')

const normA = normalize(metaA)
const normB = normalize(metaB)
assert.deepEqual(plain(normB), plain(normA), '重复归一化必须逐字段一致')
assert.equal(normB.nodes.n0, normA.nodes.n0, '未变化归一化节点引用应复用')
assert.equal(normB.edges[0], normA.edges[0], '未变化归一化边引用应复用')

const dbA = convert(normA)
const snapA = snapshot(dbA)
const dbB = convert(normB)
assert.deepEqual(plain(dbB), plain(dbA), '重复 DB 转换必须逐字段一致')
assert.equal(dbB.children.n0, dbA.children.n0, '未变化节点 DB 子项引用应复用')
assert.equal(dbB.edges[0], dbA.edges[0], '未变化边 DB 项引用应复用')

// 2) 单节点变更：新节点对象 + 新数组。其余节点引用保持复用，差量只包含该节点。
const moved = { ...nodes[0], position: { x: 999, y: 888 } }
const movedNodes = [moved, ...nodes.slice(1)]
const metaMoved = builder.buildMetaFromNodesEdges(movedNodes, edges, viewport, grid, {})
assert.notEqual(metaMoved.nodes.n0, metaA.nodes.n0, '变更节点不得复用旧转换对象')
assert.equal(metaMoved.nodes.n1, metaA.nodes.n1, '未变更节点应复用旧转换对象')
// 与绕过缓存的全新对象构建逐字段对齐。
const freshNodes = movedNodes.map((n) => ({ ...n, data: { ...n.data, nodeStyle: n.data.nodeStyle ? { ...n.data.nodeStyle } : undefined } }))
const freshEdges = edges.map((e) => ({ ...e, data: { ...e.data } }))
const freshMeta = builder.buildMetaFromNodesEdges(freshNodes, freshEdges, viewport, grid, {})
const freshDb = convert(normalize(freshMeta))
const normMoved = normalize(metaMoved)
const dbMoved = convert(normMoved)
assert.deepEqual(plain(dbMoved.children), plain(freshDb.children), '缓存路径的节点 DB 载荷必须与全新构建一致')
assert.deepEqual(plain(dbMoved.edges), plain(freshDb.edges), '缓存路径的边 DB 载荷必须与全新构建一致')
const planMoved = plan(snapA, dbMoved)
assert.ok(planMoved, '单节点变更必须产生增量计划')
assert.deepEqual(Object.keys(planMoved.children || {}), ['n0'], '增量 children 只允许包含变更节点')
assert.equal(planMoved.removedChildren.length, 0)
assert.equal(planMoved.removedEdgeIds.length, 0)
assert.equal(planMoved.changedEdges, undefined, '节点移动不得把边标记为变更')
assert.equal(planMoved.childCount, N)
assert.equal(dbMoved.children.n0.x, 999)
assert.equal(dbMoved.children.n1.x, nodes[1].position.x)

// 3) 旧快照不可被污染：原 payload 与快照比较仍是无变化。
assert.equal(plan(snapA, dbA).children, undefined)
assert.equal(plan(snapA, dbA).changedEdges, undefined)
assert.notEqual(dbMoved.children.n0, dbA.children.n0, '新差量对象不得原地改写旧快照')

// 4) 单边样式变更：新边对象 + 新数组，只产出该边 changedEdges。
const snapMoved = snapshot(dbMoved)
const changedEdge = { ...edges[5], data: { ...edges[5].data, color: '#ffffff' } }
const changedEdges = edges.map((e, i) => (i === 5 ? changedEdge : e))
const dbEdgeChanged = convert(normalize(builder.buildMetaFromNodesEdges(movedNodes, changedEdges, viewport, grid, {})))
const planEdge = plan(snapMoved, dbEdgeChanged)
assert.ok(planEdge, '单边变更必须产生增量计划')
assert.equal(planEdge.children, undefined, '只改边不得重传节点')
assert.deepEqual(planEdge.changedEdges.map((e: AnyEdge) => e.id), ['e5'])
assert.deepEqual(planEdge.removedEdgeIds, [])
assert.equal(planEdge.childCount, N)
assert.equal(planEdge.baseEdgeCount, N - 1)

// 5) 删除节点与边：removedChildren / removedEdgeIds 正常产出。
const removedNodeId = `n${N - 1}`
const keptNodes = movedNodes.slice(0, N - 1)
const keptEdges = changedEdges.slice(0, N - 2)
const dbRemoved = convert(normalize(builder.buildMetaFromNodesEdges(keptNodes, keptEdges, viewport, grid, {})))
const planRemoved = plan(snapshot(dbEdgeChanged), dbRemoved)
assert.ok(planRemoved, '删除节点/边必须产生增量计划')
assert.deepEqual(planRemoved.removedChildren, [removedNodeId])
assert.deepEqual(planRemoved.removedEdgeIds, [`e${N - 2}`])
assert.equal(planRemoved.childCount, N - 1)

// 6) 静态契约：缓存必须基于 WeakMap（弱引用不驻留旧版本对象）且无额外持久化状态。
const builderSrc = await readFile(new URL('../src/hooks/useGraph/graphBuilder.ts', import.meta.url), 'utf-8')
const mapperSrc = await readFile(new URL('../src/domain/graph/graphMapper.ts', import.meta.url), 'utf-8')
const normalizeSrc = await readFile(new URL('../src/domain/graph/normalizeGraphMeta.ts', import.meta.url), 'utf-8')
const dbSrc = await readFile(new URL('../src/core/storage/db.ts', import.meta.url), 'utf-8')
for (const [name, src] of [['graphBuilder', builderSrc], ['graphMapper', mapperSrc], ['normalizeGraphMeta', normalizeSrc], ['storage/db', dbSrc]] as const) {
  assert.ok(/new WeakMap</.test(src), `${name} 的保存缓存必须是 WeakMap`)
}
assert.ok(builderSrc.includes('roomNodesByInput') && builderSrc.includes('roomEdgesByInput'), 'graphBuilder 需要整数组缓存')
assert.ok(dbSrc.includes('dbChildrenByMetaNodes') && dbSrc.includes('dbEdgesByMetaEdges'), 'db 转换需要整容器缓存')
const layoutPatchSrc = await readFile(new URL('../src/core/storage/layoutPatch.ts', import.meta.url), 'utf-8')
const projectionSrc = await readFile(new URL('../src/hooks/useGraph/graphSaveProjection.ts', import.meta.url), 'utf-8')
assert.ok(layoutPatchSrc.includes('new WeakMap<object, LayoutProjectionHint>'), '差量 hint 必须弱引用挂在载荷上')
assert.ok(projectionSrc.includes('attachLayoutProjectionHint') && projectionSrc.includes('new Map('), '增量投影必须复用不可变 Map 快照并附差量 hint')

// 7) 增量保存管线真跑：proj.update → store.writeLayout → mock IPC 差量应用，
//    每步都必须与完整 build→normalize→convert 链路的最终落盘状态逐字段一致。
const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const combinedBuild = await build({
  stdin: {
    contents: `
export { createGraphSaveProjection } from './src/hooks/useGraph/graphSaveProjection.ts'
export { createDbStorageBackend } from './src/core/storage/db.ts'
export { createStore } from './src/core/storage/service.ts'
export { buildMetaFromNodesEdges } from './src/hooks/useGraph/graphBuilder.ts'
export { normalizeGraphMeta } from './src/domain/graph/normalizeGraphMeta.ts'
export { convertGraphToDB } from './src/core/storage/db.ts'
export { getLayoutProjectionHint } from './src/core/storage/layoutPatch.ts'
`,
    resolveDir: repoRoot,
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  logLevel: 'silent',
  alias: { '@': `${repoRoot}/src` },
})
const inc = await import(`data:text/javascript;base64,${Buffer.from(combinedBuild.outputFiles[0].text).toString('base64')}`) as Record<string, any>

const incCalls: AnyNode[] = []
const incRoomState: {
  children: Record<string, any>
  edges: any[]
  zoom: number
  pan: { x: number; y: number }
  grid?: unknown
  groups?: unknown
} = { children: {}, edges: [], zoom: 1, pan: { x: 0, y: 0 } }
let rejectNextPatch = false
const applyIncPayload = (payload: AnyNode) => {
  if (payload.patch === true) {
    if (payload.children) Object.assign(incRoomState.children, payload.children)
    if (Array.isArray(payload.removedChildren)) {
      for (const id of payload.removedChildren) delete incRoomState.children[id]
    }
    if (Array.isArray(payload.edges)) {
      incRoomState.edges = payload.edges.slice()
    } else {
      if (Array.isArray(payload.removedEdgeIds)) {
        incRoomState.edges = incRoomState.edges.filter((edge) => !payload.removedEdgeIds.includes(edge.id))
      }
      if (Array.isArray(payload.changedEdges)) {
        for (const edge of payload.changedEdges) {
          const index = incRoomState.edges.findIndex((item) => item.id === edge.id)
          if (index >= 0) incRoomState.edges[index] = edge
          else incRoomState.edges.push(edge)
        }
      }
    }
  } else {
    incRoomState.children = { ...(payload.children ?? {}) }
    incRoomState.edges = Array.isArray(payload.edges) ? payload.edges.slice() : []
  }
  if (payload.zoom !== undefined) incRoomState.zoom = payload.zoom
  if (payload.pan !== undefined) incRoomState.pan = payload.pan
  if (payload.grid !== undefined) incRoomState.grid = payload.grid
  if (payload.groups !== undefined) incRoomState.groups = payload.groups
}
const gWindow = globalThis as unknown as { window?: unknown }
gWindow.window = {
  electronAPI: {
    invoke: async (channel: string, ...args: unknown[]) => {
      if (channel !== 'db:writeGraphMeta') throw new Error(`unexpected channel ${channel}`)
      const payload = args[2] as AnyNode
      incCalls.push(payload)
      if (payload?.patch === true && rejectNextPatch) {
        rejectNextPatch = false
        throw new Error('injected incremental baseline mismatch')
      }
      applyIncPayload(payload)
      return undefined
    },
  },
}
const incBackend = inc.createDbStorageBackend(() => 'ROOT')
const incStore = inc.createStore(incBackend)
const incProjection = inc.createGraphSaveProjection()
let incNodes: AnyNode[] = Array.from({ length: 40 }, (_, i) => makeNode(i))
let incEdges: AnyNode[] = Array.from({ length: 35 }, (_, i) => makeEdge(i, `n${i}`, `n${(i + 1) % 40}`))
let incViewport = { zoom: 0.9, pan: { x: 3, y: 7 } }
let incGrid = { width: 30, height: 24 }
let incGroups: Record<string, unknown> = {}
const incSnapshotPlain = (value: AnyNode) => JSON.parse(JSON.stringify(value))
const assertIncMatchesFull = (label: string) => {
  const fullPayload = inc.convertGraphToDB(
    inc.normalizeGraphMeta(inc.buildMetaFromNodesEdges(incNodes, incEdges, incViewport, incGrid, incGroups)),
    'room',
  )
  assert.deepEqual(
    incSnapshotPlain({
      children: incRoomState.children,
      edges: incRoomState.edges,
      zoom: incRoomState.zoom,
      pan: incRoomState.pan,
      grid: incRoomState.grid,
      groups: incRoomState.groups,
    }),
    incSnapshotPlain({
      children: fullPayload.children,
      edges: fullPayload.edges,
      zoom: fullPayload.zoom,
      pan: fullPayload.pan,
      grid: fullPayload.grid,
      groups: fullPayload.groups,
    }),
    `增量落盘状态必须与完整链路一致: ${label}`,
  )
}
const writeInc = async () => {
  const meta = incProjection.update({
    nodes: incNodes,
    edges: incEdges,
    viewport: incViewport,
    grid: incGrid,
    groups: incGroups,
  })
  const start = incCalls.length
  await incStore.writeLayout('room', meta)
  return { meta, payloads: incCalls.slice(start) }
}

const firstWrite = await writeInc()
assert.equal(firstWrite.payloads.length, 1, '首次保存应为一次全量写')
assert.notEqual(firstWrite.payloads[0].patch, true, '首次保存必须走全量载荷')
assertIncMatchesFull('首次全量写')

// 旧快照/旧载荷不可被后续更新污染（nodes / children 都是不可变 Map 快照上的懒物化结果）。
const oldNodesRecord = firstWrite.meta.nodes
const oldPayload = inc.convertGraphToDB(firstWrite.meta, 'room')
const oldChildrenRecord = oldPayload.children
const oldN0Position = { ...firstWrite.meta.nodes.n0.position }
const oldN0X = oldPayload.children.n0.x

incNodes = [{ ...incNodes[0], position: { x: 500, y: 400 } }, ...incNodes.slice(1)]
const movedWrite = await writeInc()
assert.equal(movedWrite.payloads.length, 1)
assert.equal(movedWrite.payloads[0].patch, true, '单节点移动必须走增量补丁')
assert.deepEqual(Object.keys(movedWrite.payloads[0].children || {}), ['n0'], '单节点移动只允许传该节点')
assert.equal(movedWrite.payloads[0].edges, undefined, '单节点移动不得重传边表')
assert.equal(movedWrite.payloads[0].changedEdges, undefined, '单节点移动不得标记边变化')
assert.equal(movedWrite.payloads[0].baseChildCount, 40)
assert.equal(movedWrite.payloads[0].childCount, 40)
assertIncMatchesFull('单节点移动')
assert.equal(firstWrite.meta.nodes, oldNodesRecord, '旧 meta.nodes 引用应稳定')
assert.equal(firstWrite.meta.nodes.n0.position.x, oldN0Position.x, '旧 meta 节点不得被新投影改写')
assert.equal(oldPayload.children, oldChildrenRecord)
assert.equal(oldPayload.children.n0.x, oldN0X, '旧 payload 节点不得被新投影改写')

// 单边样式变更：只传该边 changedEdges。
incEdges = incEdges.map((edge, index) => index === 5
  ? { ...edge, data: { ...edge.data, color: '#ffffff' } }
  : edge)
const edgeWrite = await writeInc()
assert.equal(edgeWrite.payloads.length, 1)
assert.equal(edgeWrite.payloads[0].patch, true)
assert.equal(edgeWrite.payloads[0].children, undefined, '只改边不得重传节点')
assert.deepEqual(edgeWrite.payloads[0].changedEdges.map((edge: AnyNode) => edge.id), ['e5'])
assert.equal(edgeWrite.payloads[0].edges, undefined)
assertIncMatchesFull('单边样式变更')

// 尾部新增边：changedEdges 只带新边。
incEdges = [...incEdges, makeEdge(35, 'n10', 'n20')]
const addEdgeWrite = await writeInc()
assert.deepEqual(addEdgeWrite.payloads[0].changedEdges.map((edge: AnyNode) => edge.id), ['e35'])
assert.equal(addEdgeWrite.payloads[0].edges, undefined)
assertIncMatchesFull('尾部新增边')

// 删除边：removedEdgeIds 精确命中。
const removedEdgeId = incEdges[7].id
incEdges = incEdges.filter((edge) => edge.id !== removedEdgeId)
const removeEdgeWrite = await writeInc()
assert.deepEqual(removeEdgeWrite.payloads[0].removedEdgeIds, [removedEdgeId])
assert.equal(removeEdgeWrite.payloads[0].changedEdges, undefined)
assert.equal(removeEdgeWrite.payloads[0].edges, undefined)
assertIncMatchesFull('删除边')

// 非尾部插入 / 重排：顺序契约不满足，必须整表 edges 回退。
const movedEdge = incEdges[10]
incEdges = [movedEdge, ...incEdges.slice(0, 10), ...incEdges.slice(11)]
const reorderEdgeWrite = await writeInc()
assert.ok(Array.isArray(reorderEdgeWrite.payloads[0].edges), '重排后必须整表替换边')
assert.equal(reorderEdgeWrite.payloads[0].edges.length, incEdges.length)
assert.equal(reorderEdgeWrite.payloads[0].changedEdges, undefined)
assertIncMatchesFull('边重排整表替换')

// 同数量替换节点 id（等价删旧 + 增新）：必须识别旧键删除与新键新增。
const tailNode = incNodes[incNodes.length - 1]
incNodes = [
  ...incNodes.slice(0, -1),
  { ...tailNode, id: 'n-replaced', data: { ...tailNode.data, label: '替换节点', cardRef: 'n-replaced' } },
]
const replaceNodeWrite = await writeInc()
assert.ok(replaceNodeWrite.payloads[0].children?.['n-replaced'], '替换节点必须写入新子项')
assert.deepEqual(replaceNodeWrite.payloads[0].removedChildren, [tailNode.id], '替换节点必须软删旧 id')
assertIncMatchesFull('同数量替换节点 id')

// 删除普通节点。
const poppedNode = incNodes.pop() as AnyNode
incNodes = incNodes.slice()
const removeNodeWrite = await writeInc()
assert.deepEqual(removeNodeWrite.payloads[0].removedChildren, [poppedNode.id])
assert.equal(removeNodeWrite.payloads[0].children, undefined)
assertIncMatchesFull('删除节点')

// 仅视口变化：不发 children / edges，但仍更新 zoom/pan。
incViewport = { zoom: 1.4, pan: { x: 12, y: 34 } }
const viewportWrite = await writeInc()
assert.equal(viewportWrite.payloads[0].patch, true)
assert.equal(viewportWrite.payloads[0].children, undefined, '仅视口变化不得重传节点')
assert.equal(viewportWrite.payloads[0].edges, undefined, '仅视口变化不得重传边')
assert.equal(viewportWrite.payloads[0].zoom, 1.4)
assertIncMatchesFull('仅视口变化')

// 组表变化：只带 groups 顶层字段。
incGroups = {
  'grp-1': {
    id: 'grp-1',
    name: '测试组',
    frame: { col: 0, row: 0, columns: 2, rows: 2 },
    showHeader: false,
  },
}
const groupWrite = await writeInc()
assert.equal(groupWrite.payloads[0].children, undefined)
assert.deepEqual(groupWrite.payloads[0].groups, incGroups)
assertIncMatchesFull('组表变化')

// 格子尺寸变化：单条完整链路回退，全量写成功后下次又能恢复增量。
incGrid = { width: 40, height: 32 }
const gridWrite = await writeInc()
assert.equal(gridWrite.payloads.length, 1)
assert.notEqual(gridWrite.payloads[0].patch, true, '格子变化应回退完整链路全量写')
assertIncMatchesFull('格子尺寸变化')

// 注入一次主进程基线拒绝：必须自动重试全量并接管新基线。
incNodes = [{ ...incNodes[0], position: { x: 321, y: 456 } }, ...incNodes.slice(1)]
rejectNextPatch = true
const retryWrite = await writeInc()
assert.equal(retryWrite.payloads.length, 2, '增量失败必须重试一次全量')
assert.equal(retryWrite.payloads[0].patch, true)
assert.notEqual(retryWrite.payloads[1].patch, true)
assert.ok(Object.keys(retryWrite.payloads[1].children || {}).length > 0, '重试载荷必须是可序列化的完整普通对象')
assertIncMatchesFull('基线拒绝后全量重试')

// 重试后基线已接管：下一次单节点移动恢复增量补丁。
incNodes = [{ ...incNodes[0], position: { x: 322, y: 457 } }, ...incNodes.slice(1)]
const afterRetryWrite = await writeInc()
assert.equal(afterRetryWrite.payloads.length, 1, '回退成功后应恢复增量路径')
assert.equal(afterRetryWrite.payloads[0].patch, true)
assert.deepEqual(Object.keys(afterRetryWrite.payloads[0].children || {}), [incNodes[0].id])
assertIncMatchesFull('回退后恢复增量')

// 大批量变更（> 阈值）回退完整链路，之后继续恢复增量。
let largeNodes: AnyNode[] = Array.from({ length: 520 }, (_, i) => ({
  id: `large-${i}`,
  type: 'knowledgeCard',
  position: { x: (i % 20) * 40, y: Math.floor(i / 20) * 30 },
  width: 120,
  height: 72,
  data: { label: `Large ${i}`, kind: 'knowledge', cardRef: `large-${i}` },
}))
incNodes = largeNodes
incEdges = []
incViewport = { zoom: 1, pan: { x: 0, y: 0 } }
await writeInc()
largeNodes = largeNodes.map((node, index) => ({ ...node, position: { x: index, y: index % 17 } }))
incNodes = largeNodes
const largeWrite = await writeInc()
assert.equal(largeWrite.payloads.length, 1)
assert.notEqual(largeWrite.payloads[0].patch, true, '超过阈值的大批量替换应回退全量')
assertIncMatchesFull('大批量回退')
largeNodes = [{ ...largeNodes[0], position: { x: 999, y: 999 } }, ...largeNodes.slice(1)]
incNodes = largeNodes
const afterLargeWrite = await writeInc()
assert.equal(afterLargeWrite.payloads.length, 1)
assert.equal(afterLargeWrite.payloads[0].patch, true, '大批量回退后应恢复增量')
assertIncMatchesFull('大批量后恢复增量')

delete gWindow.window

console.log('GRAPH_SAVE_CACHE_VERIFIED: 引用复用 · 单节点/单边差量 · 快照隔离 · 删除差量 · 弱引用契约 · 增量链路与完整链路等价')
