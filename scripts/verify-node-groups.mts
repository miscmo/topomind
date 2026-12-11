/**
 * 节点编组验证（2026-12-10，二次修订为「框落盘 / 成员派生」模型）。
 *
 * 跑法：npm run verify:node:groups
 *
 * 契约：
 *  - 组的**矩形是落盘真源**；成员关系与嵌套层级全部由矩形几何派生；
 *  - 成员 = 节点格矩形**完全落在**组矩形内（蹭一角不算）；
 *  - 单父 = 同时落在多个框里取面积最小的那个；
 *  - 嵌套由「严格更大的矩形完全包含」推出，面积严格递减，结构上不可能成环；
 *  - 组不进 children（children 的 key 是磁盘目录名，组没有目录）；
 *  - 组表进 undo（矩形是用户能改的东西）；
 *  - 落盘放行点缺一即「画面生效、刷新即丢」；
 *  - 【2026-12-11 选择层级】组不靠瞄准边框选中：normal / scoped（Space）/ selected
 *    三级状态机，scoped 下任意落点由 resolveGroupAtPoint 解析所属最内层组，
 *    与内容密度、缩放、组外空白无关；组对内容布局和展示零影响。
 */
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'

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
  NODE_GROUP_ID_PREFIX,
  DEFAULT_NODE_GROUP_NAME,
  DEFAULT_NODE_GROUP_FRAME_STYLE,
  NODE_GROUP_FRAME_PADDING_CELLS,
  NODE_GROUP_FRAME_BAND,
  NODE_GROUP_FRAME_DOUBLE_GAP,
  NODE_GROUP_FRAME_OUTER_WIDTH,
  NODE_GROUP_FRAME_INNER_WIDTH,
  NODE_GROUP_FRAME_RADIUS_PX,
  normalizeNodeGroupFrameStyle,
  NODE_GROUP_FRAME_STYLES,
  NODE_GROUP_FRAME_STYLE_LABELS,
  resolveGroupAtPoint,
  isPointInsideGroup,
  normalizeNodeGroupId,
  normalizeGroupCellRect,
  normalizeNodeGroups,
  groupFramePixels,
  nodeCellRect,
  isCellRectInside,
  resolveGroupParentId,
  collectDirectChildGroupIds,
  buildGroupMemberIndex,
  collectGroupLineage,
  collectMoveTargets,
  canAssignGroupParent,
  planMinimumGroupFrame,
  clampGroupFrameToMinimum,
  resolveDropTargetGroup,
  planNodeOwnershipAfterDrag,
  planGroupFrameFromNodeRects,
  shiftGroupFrame,
  tightenGroupFramesToMembers,
} = await loadBundled('../src/domain/graph/nodeGroups.ts')

const GRID = { width: 30, height: 24 }

// ───────────────────────── 1. 归一化 / 脏数据自愈 ─────────────────────────

assert.equal(normalizeNodeGroupId('  grp-1  '), 'grp-1', '组 id 去空白')
assert.equal(normalizeNodeGroupId('   '), undefined, '全空白组 id 丢弃')
assert.equal(normalizeNodeGroupId(42), undefined, '非字符串组 id 丢弃')

assert.deepEqual(normalizeNodeGroups(undefined), {}, '老档无 groups 字段 = 空表，零迁移')
assert.deepEqual(normalizeNodeGroups([]), {}, '数组不是组表')
assert.deepEqual(normalizeNodeGroups(null), {}, 'null 不是组表')

assert.equal(normalizeGroupCellRect({ col: -3, row: 2.4, columns: 0, rows: 5 }), null, 'columns < 1 整条丢弃')
assert.deepEqual(normalizeGroupCellRect({ col: -3, row: 2.4, columns: 4, rows: 5 }),
  { col: 0, row: 2, columns: 4, rows: 5 }, 'col 钳到 0、row 取整')
assert.equal(normalizeGroupCellRect({ col: 'a', row: 0, columns: 1, rows: 1 }), null, '非数字整条丢弃')

const dirty = normalizeNodeGroups({
  'grp-a': { name: '  第一章  ', frame: { col: 0, row: 0, columns: 10, rows: 8 } },
  'grp-b': { name: '', frame: { col: 2, row: 2, columns: 4, rows: 3 } },
  'grp-c': { name: '矩形脏', frame: { col: 0, row: 0, columns: 0, rows: 3 } },
  'grp-d': { name: '无 frame' },
  '   ': { name: '脏 key', frame: { col: 0, row: 0, columns: 1, rows: 1 } },
})
assert.equal(dirty['grp-a'].name, '第一章', '组名去空白')
assert.equal(dirty['grp-a'].frameStyle, DEFAULT_NODE_GROUP_FRAME_STYLE, '缺省边框样式回落 double')
assert.equal(dirty['grp-b'].name, DEFAULT_NODE_GROUP_NAME, '空组名回落默认名')
assert.equal(dirty['grp-c'], undefined, '矩形脏的组整条丢弃（画不出框、也没有成员）')
assert.equal(dirty['grp-d'], undefined, '没有 frame 的组整条丢弃')
assert.equal(dirty['   '], undefined, '空白 key 整条丢弃')
assert.deepEqual(normalizeNodeGroups(dirty), dirty, '归一化幂等')

assert.equal(normalizeNodeGroupFrameStyle('double'), 'double', '已实现样式保留')
assert.equal(normalizeNodeGroupFrameStyle('  double '), 'double', '样式去空白')
assert.equal(normalizeNodeGroupFrameStyle('unknown-style'), DEFAULT_NODE_GROUP_FRAME_STYLE, '未知样式回落缺省')
assert.equal(normalizeNodeGroupFrameStyle(42), DEFAULT_NODE_GROUP_FRAME_STYLE, '非字符串样式回落缺省')
// 只有一种样式时「改边框样式」菜单点下去恒为空操作，等于功能没做。
assert.ok(NODE_GROUP_FRAME_STYLES.length >= 2, '边框样式必须至少实现两种，否则样式菜单点了没反应')
assert.equal(normalizeNodeGroupFrameStyle('solid'), 'solid', 'solid 样式必须是合法值')
assert.equal(NODE_GROUP_FRAME_STYLE_LABELS.solid, '单线', '新样式必须有中文标签')
assert.equal(NODE_GROUP_FRAME_RADIUS_PX, 0, '组框必须是直角：零留白下圆角会让四角脱离成员格线')

// ───────────────────────── 2. 几何：完全包含 / 单父 / 嵌套 ─────────────────────────

assert.deepEqual(groupFramePixels({ col: 2, row: 3, columns: 4, rows: 5 }, GRID),
  { x: 60, y: 72, width: 120, height: 120 }, '组矩形 → 像素矩形')

const node = (id: string, x: number, y: number, w = 120, h = 48) => ({
  id, position: { x, y }, width: w, height: h,
})
assert.deepEqual(nodeCellRect(node('n', 60, 72), GRID),
  { col: 2, row: 3, columns: 4, rows: 2 }, '节点像素 → 格矩形')

const outer = { col: 0, row: 0, columns: 20, rows: 10 }
const inner = { col: 2, row: 2, columns: 6, rows: 4 }
assert.equal(isCellRectInside(inner, outer), true, '完全包含')
assert.equal(isCellRectInside({ col: 18, row: 0, columns: 4, rows: 2 }, outer), false, '蹭一角不算')

// 归属是落盘真源：组带 parentGroupId，节点带 groupId，与矩形几何互不派生。
const groups = {
  'grp-outer': { id: 'grp-outer', name: '外', frame: outer },
  'grp-inner': { id: 'grp-inner', name: '内', frame: inner, parentGroupId: 'grp-outer' },
}
const twins = {
  'grp-x': { id: 'grp-x', name: 'X', frame: { col: 0, row: 0, columns: 4, rows: 4 } },
  'grp-y': { id: 'grp-y', name: 'Y', frame: { col: 0, row: 0, columns: 4, rows: 4 } },
}
assert.equal(resolveGroupParentId(groups, 'grp-inner'), 'grp-outer', '父组读落盘 parentGroupId，不按矩形反推')
assert.equal(resolveGroupParentId(groups, 'grp-outer'), undefined, '顶层组无父')
assert.deepEqual(collectGroupLineage(groups, 'grp-outer'), ['grp-outer', 'grp-inner'], '显式父子链展开')
assert.deepEqual(collectGroupLineage(groups, 'grp-inner'), ['grp-inner'], '子组不含父组')
assert.deepEqual(collectGroupLineage(groups, 'grp-不存在'), [], '未知组返回空')
assert.deepEqual(collectDirectChildGroupIds(groups, 'grp-outer'), ['grp-inner'], '直接子组')

// 显式父子不再天然无环：归一化清理 + 写入前闸门都要真跑。
assert.equal(canAssignGroupParent(groups, 'grp-outer', 'grp-outer'), false, '不能挂到自己')
assert.equal(canAssignGroupParent(groups, 'grp-outer', 'grp-inner'), false, '不能挂到自己的后代（防环）')
assert.equal(canAssignGroupParent(groups, 'grp-inner', undefined), true, '解除父组恒合法')
const ring = normalizeNodeGroups({
  'grp-a': { name: 'A', frame: { col: 0, row: 0, columns: 4, rows: 4 }, parentGroupId: 'grp-b' },
  'grp-b': { name: 'B', frame: { col: 0, row: 0, columns: 4, rows: 4 }, parentGroupId: 'grp-a' },
})
assert.ok(!ring['grp-a'].parentGroupId || !ring['grp-b'].parentGroupId, '归一化必须打断父子环')
assert.deepEqual(normalizeNodeGroups(ring), ring, '环清理后归一化幂等')
assert.equal(normalizeNodeGroups({
  'grp-x': { name: 'X', frame: { col: 0, row: 0, columns: 4, rows: 4 }, parentGroupId: 'grp-不存在' },
})['grp-x'].parentGroupId, undefined, '悬挂父引用清掉')

const nodes = [
  { ...node('in-inner', 60, 48), groupId: 'grp-inner' },
  { ...node('in-outer', 300, 48), groupId: 'grp-outer' },
  node('outside', 900, 900),
  // 几何上完全落在 inner 内，但没有显式归属 → **不是**成员（核心契约）。
  node('geom-inside', 120, 96),
]
const index = buildGroupMemberIndex(groups, nodes)
assert.deepEqual(index.get('grp-inner'), ['in-inner'], '内组只认显式归属的节点')
assert.deepEqual(index.get('grp-outer'), ['in-outer'], '外组成员不含子组成员')
assert.equal(index.has('grp-outer'), true, '成员索引按归属建立')

// 拖组按显式归属递归展开，绝不把「只是几何落在框内」的节点带走。
const move = collectMoveTargets(groups, nodes, 'grp-outer')
assert.deepEqual(move.groupIds, ['grp-outer', 'grp-inner'], '搬运含后代组')
assert.deepEqual(move.nodeIds, ['in-inner', 'in-outer'], '搬运含后代组成员')
assert.ok(!move.nodeIds.includes('geom-inside'), '移动组不得吸入框内其它节点')

// resize 最小框 = 直接成员节点 + 直接子组矩形 的包围盒（零留白）。
const minOuter = planMinimumGroupFrame(groups, nodes, GRID, 'grp-outer')
assert.deepEqual(minOuter, { col: 2, row: 2, columns: 12, rows: 4 }, '外层最小框含成员与子组且不留白')
assert.deepEqual(planMinimumGroupFrame(groups, nodes, GRID, 'grp-inner'),
  { col: 2, row: 2, columns: 4, rows: 2 }, '内层最小框只含直接成员且不留白')
assert.deepEqual(clampGroupFrameToMinimum({ col: 4, row: 3, columns: 2, rows: 2 }, minOuter),
  minOuter, '继续缩小只会钳到最小框，成员绝不出框')

// 拖入目标组：完全包含的最内层；高亮与落盘共用这一个函数。
assert.equal(resolveDropTargetGroup({ col: 3, row: 3, columns: 2, rows: 2 }, groups), 'grp-inner',
  '落进嵌套区域取最内层')
assert.equal(resolveDropTargetGroup({ col: 3, row: 3, columns: 2, rows: 2 }, groups, new Set(['grp-inner'])),
  'grp-outer', '排除自身/后代后取外层')
assert.equal(resolveDropTargetGroup({ col: 10, row: 2, columns: 4, rows: 2 }, groups), 'grp-outer',
  '落在外层非嵌套区域')
assert.equal(resolveDropTargetGroup({ col: 18, row: 0, columns: 4, rows: 2 }, groups), undefined,
  '蹭出边界不算完整拖入')

// 一次拖动手势的归属规划：拖入 / 拖出 / 跨组 / 组内挪动。
const withPosition = (list: typeof nodes, id: string, x: number, y: number) =>
  list.map((n) => (n.id === id ? { ...n, position: { x, y } } : n))
assert.deepEqual(
  [...planNodeOwnershipAfterDrag(withPosition(nodes, 'outside', 60, 48), ['outside'], groups, GRID,
    new Map([['outside', undefined]]))],
  [['outside', 'grp-inner']], '从组外完整拖入 = 编入最内层组',
)
assert.deepEqual(
  [...planNodeOwnershipAfterDrag(withPosition(nodes, 'in-inner', 900, 900), ['in-inner'], groups, GRID,
    new Map([['in-inner', 'grp-inner']]))],
  [['in-inner', undefined]], '拖出组 = 自动解除',
)
assert.deepEqual(
  [...planNodeOwnershipAfterDrag(withPosition(nodes, 'in-inner', 300, 48), ['in-inner'], groups, GRID,
    new Map([['in-inner', 'grp-inner']]))],
  [['in-inner', 'grp-outer']], '跨组 = 一次手势直接改归属',
)
assert.equal(
  planNodeOwnershipAfterDrag(withPosition(nodes, 'in-inner', 66, 48), ['in-inner'], groups, GRID,
    new Map([['in-inner', 'grp-inner']])).size,
  0, '组内挪动不产生任何归属改写',
)
assert.equal(
  planNodeOwnershipAfterDrag(nodes, ['outside'], groups, GRID, new Map()).size,
  0, '未被拖动的节点（含几何在框内的）绝不隐式编入')

// 落点 → 所属组（选择层级的唯一几何真源）：整块组矩形都是选择面，不是一条边框线。
assert.equal(resolveGroupAtPoint({ x: 2, y: 2 }, groups, GRID), 'grp-outer', '组左上角仍解析成外框')
assert.equal(resolveGroupAtPoint({ x: 0, y: 0 }, groups, GRID), 'grp-outer', '矩形边界含端点')
assert.equal(resolveGroupAtPoint({ x: 300, y: 120 }, groups, GRID), 'grp-outer',
  '组内部深处也解析成组 —— 内容密集 / 无空白时选择面不退化，不再依赖边框命中带')
assert.equal(resolveGroupAtPoint({ x: 100, y: 100 }, groups, GRID), 'grp-inner',
  '嵌套区域取面积最小的最内层组（层级导航同口径）')
assert.equal(resolveGroupAtPoint({ x: 900, y: 900 }, groups, GRID), undefined, '组外落点不属于任何组')
assert.equal(resolveGroupAtPoint({ x: 10, y: 10 }, twins, GRID), 'grp-x', '等面积按 id 字典序取稳定值')
assert.equal(resolveGroupAtPoint({ x: NaN, y: 10 }, groups, GRID), undefined, '脏坐标不参与命中')
assert.equal(isPointInsideGroup({ x: 300, y: 120 }, groups['grp-outer'], GRID), true, '组内任意位置判定')
assert.equal(isPointInsideGroup({ x: 900, y: 900 }, groups['grp-outer'], GRID), false, '组外不算组内')
// 双线必须整体向内：外线 + 间隙 + 内线，不得超出渲染带（组外一像素都不占）。
const doubleThickness = NODE_GROUP_FRAME_OUTER_WIDTH + NODE_GROUP_FRAME_DOUBLE_GAP + NODE_GROUP_FRAME_INNER_WIDTH
assert.ok(doubleThickness <= NODE_GROUP_FRAME_BAND,
  '双线总厚度必须落在边框带内（全部向内，组外一像素都不占）')

// ─────────────────── 2b. 选择层级状态机（真跑，纯函数） ───────────────────
const {
  INITIAL_GROUP_SCOPE,
  resolveGroupScope,
  reduceGroupScope,
} = await loadBundled('../src/features/graph/GraphCanvas/group/scope.ts')
assert.equal(resolveGroupScope(INITIAL_GROUP_SCOPE), 'normal', '默认 normal：组对画布零影响')
const held = reduceGroupScope(INITIAL_GROUP_SCOPE, { kind: 'scopeDown' })
assert.equal(resolveGroupScope(held), 'scoped', '按住层级键进入 scoped')
assert.equal(reduceGroupScope(held, { kind: 'scopeDown' }), held, '重复 keydown 幂等，不触发重渲染')
const picked = reduceGroupScope(held, { kind: 'select', groupId: 'grp-outer' })
assert.equal(resolveGroupScope(picked), 'selected', 'scoped 下点击落点进入组选中模态')
assert.equal(picked.scopeHeld, true, '进入模态时仍记录空格按住状态')
const released = reduceGroupScope(picked, { kind: 'scopeUp' })
assert.equal(resolveGroupScope(released), 'selected', '松开空格不退出模态')
assert.equal(resolveGroupScope(reduceGroupScope(released, { kind: 'exit' })), 'normal', '模态单击退出回 normal')
assert.equal(resolveGroupScope(reduceGroupScope(held, { kind: 'exit' })), 'scoped',
  '空格仍按着时退出模态应回到 scoped，不跳回 normal')
assert.equal(reduceGroupScope(picked, { kind: 'blur' }).scopeHeld, false, '窗口失焦复位按住态')
assert.equal(resolveGroupScope(reduceGroupScope(picked, { kind: 'blur' })), 'selected',
  '窗口失焦不误退出已选中的组')

// ───────────────────────── 3. 编组 / 平移 ─────────────────────────

assert.equal(NODE_GROUP_FRAME_PADDING_CELLS, 0,
  '组框不得再外扩留白：组恰好等于成员占格的并集外廓，不多占一圈画布')
assert.deepEqual(
  planGroupFrameFromNodeRects([{ col: 2, row: 3, columns: 4, rows: 2 }], NODE_GROUP_FRAME_PADDING_CELLS),
  { col: 2, row: 3, columns: 4, rows: 2 },
  '编组矩形 = 成员包围盒（零留白，不把邻近节点圈进来）',
)
assert.deepEqual(
  planGroupFrameFromNodeRects([{ col: 0, row: 0, columns: 2, rows: 2 }], NODE_GROUP_FRAME_PADDING_CELLS),
  { col: 0, row: 0, columns: 2, rows: 2 },
  '贴世界原点的成员框也不得向右 / 下多扩一格',
)
assert.deepEqual(
  planGroupFrameFromNodeRects([{ col: 0, row: 0, columns: 2, rows: 2 }], 1),
  { col: 0, row: 0, columns: 3, rows: 3 },
  '显式 padding 仍可用（仅供领域层测试，生产口径恒 0）',
)
assert.equal(planGroupFrameFromNodeRects([]), null, '没有节点不建组')
assert.equal(planGroupFrameFromNodeRects([{ col: 0, row: 0, columns: 0, rows: 1 }]), null, '零尺寸成员不参与')

assert.deepEqual(shiftGroupFrame({ col: 2, row: 2, columns: 4, rows: 4 }, 3, -1),
  { col: 5, row: 1, columns: 4, rows: 4 }, '整格平移')
assert.equal(shiftGroupFrame({ col: 2, row: 2, columns: 4, rows: 4 }, -5, 0), null,
  '向左越界整条拒绝（不静默截断，避免组被压扁）')
assert.equal(shiftGroupFrame({ col: 2, row: 2, columns: 4, rows: 4 }, 0, -5), null, '向上越界整条拒绝')

// ─── 3b. 加载时收紧老档留白框（自底向上 / 零留白 / 幂等）───
const tightening = tightenGroupFramesToMembers(groups, nodes, GRID)
assert.deepEqual(tightening.groups['grp-inner'].frame, { col: 2, row: 2, columns: 4, rows: 2 },
  '子组先收紧到直接成员包围盒')
assert.deepEqual(tightening.groups['grp-outer'].frame, { col: 2, row: 2, columns: 12, rows: 2 },
  '父组按已收紧的子组框再算：嵌套不残留层层累加的留白')
assert.deepEqual([...tightening.changedIds].sort(), ['grp-inner', 'grp-outer'], '收紧顺序子组在父组之前')
assert.equal(tightening.groups['grp-inner'].parentGroupId, 'grp-outer', '收紧只改矩形，不动父子归属')
assert.deepEqual(groups['grp-outer'].frame, outer, '纯函数不得改入参')
assert.equal(tightening.groups['grp-outer'].frame.rows, 2,
  '只是几何落在框附近、没有显式归属的节点不得撑大组框')
const tightenedAgain = tightenGroupFramesToMembers(tightening.groups, nodes, GRID)
assert.deepEqual(tightenedAgain.changedIds, [], '幂等：已贴合的框不再进落盘集合')
const emptyFrame = { col: 7, row: 7, columns: 3, rows: 3 }
assert.deepEqual(
  tightenGroupFramesToMembers({ 'grp-empty': { id: 'grp-empty', name: '空', frame: emptyFrame } }, [], GRID).groups['grp-empty'].frame,
  emptyFrame, '没有成员的组没有包围盒，空框原样保留',
)

// ───────────────────────── 4. 落盘放行点（缺一即「刷新即丢」） ─────────────────────────

const [
  modelSrc, typesSrc, normalizeSrc, mapperSrc, fileSrc, builderSrc,
  storeSrc, loaderSrc, roomLoaderSrc, groupOpsSrc, canvasSrc, orchestratorSrc,
  menuSrc, pageActionsSrc, pkgSrc, verifyAllSrc, nodeGroupsSrc,
  useGraphSrc, perfSrc, opsIndexSrc, baseCssSrc, tokensCssSrc, panModeVerifySrc,
  crudSrc, nodeChangeSrc, adapterSrc, dropRuntimeSrc,
] = await Promise.all([
  readSrc('src/domain/graph/model.ts'),
  readSrc('src/types/graph.ts'),
  readSrc('src/domain/graph/normalizeGraphMeta.ts'),
  readSrc('src/domain/graph/graphMapper.ts'),
  readSrc('src/core/storage/file.ts'),
  readSrc('src/hooks/useGraph/graphBuilder.ts'),
  readSrc('src/stores/graphStore.tsx'),
  readSrc('src/hooks/useGraph/roomLoader.ts'),
  readSrc('src/hooks/useGraph/useGraphRoomLoader.ts'),
  readSrc('src/hooks/useGraph/groupOperations.ts'),
  readSrc('src/features/graph/GraphCanvas/GraphCanvas.tsx'),
  readSrc('src/features/graph/GraphCanvas/components/CanvasGroupFrames.tsx'),
  readSrc('src/features/graph/GraphPage/components/GraphPageContextMenu.tsx'),
  readSrc('src/features/graph/GraphPage/model/useGraphPageActions.ts'),
  readSrc('package.json'),
  readSrc('scripts/verify-all.mjs'),
  readSrc('src/domain/graph/nodeGroups.ts'),
  readSrc('src/hooks/useGraph.ts'),
  readSrc('src/shared/observability/performanceContract.ts'),
  readSrc('src/hooks/useGraph/graphOperations.ts'),
  readSrc('src/styles/base.css'),
  readSrc('src/styles/tokens.css'),
  readSrc('scripts/verify-canvas-pan-mode.mts'),
  readSrc('src/hooks/useGraph/nodeCrudOperations.ts'),
  readSrc('src/hooks/useGraph/nodeChangeOperations.ts'),
  readSrc('src/domain/graph/nodeGroupMembers.ts'),
  readSrc('src/domain/graph/groupDropTargetRuntime.ts'),
])

// 组层已按职责拆成 group/ 下多个模块 + 一个薄编排组件：门禁按目录聚合读取，
// 新增 / 拆分模块自动纳入契约检查，不再把断言绑死在单一文件上。
const groupDir = new URL('../src/features/graph/GraphCanvas/group/', import.meta.url)
const groupModules = (await readdir(groupDir)).filter((name) => /\.(ts|tsx)$/.test(name)).sort()
const framesSrc = [
  orchestratorSrc,
  ...(await Promise.all(groupModules.map((name) => readSrc('src/features/graph/GraphCanvas/group/' + name)))),
].join('\n')

// 【2026-12-11】归属是显式落盘真源：六处读写白名单缺一即「画面生效、刷新即丢」。
for (const [name, src] of [['model.ts', modelSrc], ['types/graph.ts', typesSrc],
  ['normalizeGraphMeta.ts', normalizeSrc], ['graphMapper.ts', mapperSrc],
  ['core/storage/file.ts', fileSrc], ['graphBuilder.ts', builderSrc]] as const) {
  assert.ok(src.includes('groupId'), `${name} 必须放行显式归属字段 groupId`)
}
assert.ok(nodeGroupsSrc.includes('parentGroupId') && nodeGroupsSrc.includes('parentChainHasCycle'),
  '组的 parentGroupId 必须在领域层归一化并做环检测')
assert.ok(crudSrc.includes('resolveCreatedNodeOwner') && crudSrc.includes('resolveDropTargetGroup'),
  '「在组内新建」必须按最终落点用同一个纯函数判定归属')
assert.ok(nodeChangeSrc.includes('planNodeOwnershipAfterDrag')
  && nodeChangeSrc.includes('setGroupDropTargets'),
  '节点拖动收口必须规划归属改写并发布拖入高亮')

assert.ok(/groups\?: Record<string, NodeGroup>/.test(modelSrc), 'model.ts 必须声明房间级 groups 表')
assert.ok(normalizeSrc.includes('normalizeNodeGroups(raw.groups)'), 'normalizeGraphMeta 必须归一化组表')
assert.ok(normalizeSrc.includes('    groups,'), 'normalizeGraphMeta 返回值必须带 groups')
assert.ok(mapperSrc.includes('groups: meta.groups') && mapperSrc.includes('groups: graph.groups'),
  'graphMapper 读 / 写两侧都必须带 groups')
assert.ok(/groups\?: Record<string, NodeGroup>/.test(fileSrc), 'FSBGraphLike 必须声明 groups')
assert.ok(fileSrc.includes('groups: normalizeNodeGroups(raw.groups)'), 'convertFSBToGraph 必须读出组表')
assert.ok(fileSrc.includes('groups: meta.groups'), 'convertGraphToFSB 必须写出组表')
assert.ok(/buildMetaFromNodesEdges\([\s\S]{0,400}groups\?: Record<string, NodeGroup>/.test(builderSrc),
  'buildMetaFromNodesEdges 必须接受组表参数')
assert.ok(loaderSrc.includes('groups: meta.groups ?? {}'), 'roomLoader 必须返回组表')
assert.ok(roomLoaderSrc.includes('loaded.groups'), 'useGraphRoomLoader 必须把组表交给 replaceGraphSession')

// 领域层必须零 import：磁盘读写链路不能把它拉进依赖。
assert.ok(!/^import /m.test(nodeGroupsSrc), 'nodeGroups 必须保持零 import 纯领域层')

// ───────────────────────── 5. store：组表进 undo ─────────────────────────

assert.ok(storeSrc.includes('groups: Record<string, NodeGroup>'), 'graphStore 必须持有组表')
assert.ok(storeSrc.includes('setGroups'), 'graphStore 必须提供组表写入口')
assert.ok(/partialize: \(state\) => \(\{[\s\S]{0,200}groups: state\.groups/.test(storeSrc),
  '组表必须进 partialize（矩形是用户能改的东西，必须能撤销）')
assert.ok(storeSrc.includes('areGroupsEqual'), '撤销比较必须覆盖组表')
assert.ok(/frameStyle[\s\S]{0,160}DEFAULT_NODE_GROUP_FRAME_STYLE/.test(storeSrc),
  '撤销比较必须覆盖 frameStyle：漏比会让「改边框样式」被判成无变化、根本不进历史')

// 真跑 graphStore 的历史比较：只改样式 / 只改名字都必须产生一条 undo。
const { commitGraphHistorySnapshot } = await loadBundled('../src/stores/graphStore.tsx')
const noNodes: any[] = []
const noEdges: any[] = []
const fakeStore = (groups: Record<string, any>): any => ({
  getState: () => ({ nodes: noNodes, edges: noEdges, groups, historyRevision: 0 }),
  temporal: {
    setState: (updater: (s: { pastStates: unknown[]; futureStates: unknown[] }) => unknown) =>
      updater({ pastStates: [], futureStates: [] }),
  },
})
const baseGroup = {
  'grp-1': { id: 'grp-1', name: 'A', frame: { col: 0, row: 0, columns: 4, rows: 4 }, frameStyle: 'double' },
}
const past = { nodes: noNodes, edges: noEdges, groups: baseGroup, historyRevision: 0 }
assert.equal(
  commitGraphHistorySnapshot(fakeStore({
    'grp-1': { ...baseGroup['grp-1'], frameStyle: 'solid' },
  }), past),
  true,
  '只改 frameStyle 也必须进 undo 历史',
)
assert.equal(
  commitGraphHistorySnapshot(fakeStore({
    'grp-1': { ...baseGroup['grp-1'], name: 'B' },
  }), past),
  true,
  '只改组名也必须进 undo 历史',
)
assert.equal(
  commitGraphHistorySnapshot(fakeStore(baseGroup), past),
  false,
  '组表完全没变时不应产生空历史',
)
const groupsEqualBody = storeSrc.slice(
  storeSrc.indexOf('function areGroupsEqual'),
  storeSrc.indexOf('function areGraphHistorySnapshotsEqual'),
)
assert.ok(groupsEqualBody.includes('parentGroupId'),
  '撤销比较必须覆盖 parentGroupId：归属是落盘真源，漏比会吞掉编入 / 解除的撤销')
assert.equal(
  commitGraphHistorySnapshot(fakeStore({
    'grp-1': { ...baseGroup['grp-1'], parentGroupId: 'grp-outer' },
  }), past),
  true,
  '只改 parentGroupId 也必须进 undo 历史',
)

// ─────────── 5b. 拖组事务真跑（取消零历史 / 松手一条历史） ───────────
// graphStore 与 groupOperations 必须在同一次 bundle 里共享实例，否则
// createGraphStore 的 temporal 与写回层拿到的不是同一份 zundo 状态。
async function loadGroupRuntime(): Promise<Record<string, any>> {
  const bundled = await build({
    stdin: {
      contents: [
        "export * from './src/stores/graphStore'",
        "export * as groupOps from './src/hooks/useGraph/groupOperations'",
        "export { getRoomGrid } from './src/stores/graphUiStore'",
      ].join('\n'),
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
      sourcefile: 'group-runtime-entry.ts',
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
    jsx: 'automatic',
    alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) },
  })
  return await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`) as Record<string, any>
}

const runtime = await loadGroupRuntime()
const grid = runtime.getRoomGrid('room-A')
const NODE_W = grid.width * 2
const NODE_H = grid.height * 2
const runtimeNode = (id: string, col: number, row: number, groupId: string) => ({
  id,
  position: { x: col * grid.width, y: row * grid.height },
  width: NODE_W,
  height: NODE_H,
  data: { label: id, groupId },
  selected: false,
})
const outerGroup = { id: 'H', name: 'H', frame: { col: 0, row: 0, columns: 20, rows: 20 }, frameStyle: 'solid' }
const innerGroup = { id: 'G', name: 'G', frame: { col: 2, row: 2, columns: 6, rows: 6 }, frameStyle: 'solid' }
const runtimeGroups = { H: outerGroup, G: innerGroup }

function freshRuntimeStore(): any {
  const store = runtime.createGraphStore()
  store.temporal.getState().pause()
  store.getState().replaceGraph(
    [runtimeNode('n1', 3, 3, 'G'), runtimeNode('n2', 5, 3, 'G')], [], undefined, runtimeGroups,
  )
  store.temporal.getState().clear()
  store.temporal.getState().resume()
  return store
}
const runtimeOps = (store: any) => runtime.groupOps.buildGroupOperations({
  getActiveGraphSession: () => ({ kbPath: '', roomPath: 'room-A', roomName: 'A' }),
  saveLater: async () => {},
  storeApi: store,
})
const runtimePositions = (store: any) => store.getState().nodes.map((n: any) => `${n.position.x},${n.position.y}`).join('|')
const runtimeFrame = (store: any) => JSON.stringify(store.getState().groups.G.frame)
const historyCount = (store: any) => store.temporal.getState().pastStates.length

// Esc / blur / pointercancel 取消：位置与组框回起点，且一条撤销都不留。
{
  const store = freshRuntimeStore()
  const startPositions = runtimePositions(store)
  const startFrame = runtimeFrame(store)
  const ops = runtimeOps(store)
  assert.equal(ops.beginGroupMove('G'), true, '拖组事务必须能启动')
  assert.equal(ops.applyGroupMove(2, 2), true, '逐帧位移必须生效')
  assert.notEqual(runtimePositions(store), startPositions, '前置条件：拖动确实改了位置')
  assert.equal(ops.cancelGroupMove(), true)
  assert.equal(runtimePositions(store), startPositions, '取消后节点必须回到拖动起点')
  assert.equal(runtimeFrame(store), startFrame, '取消后组框必须回到拖动起点')
  assert.equal(historyCount(store), 0, '取消拖组不得产生任何撤销记录（写回期间必须保持 pause）')
}

// 松手：归属改写与位移合并成一条历史，undo 一次全恢复。
{
  const store = freshRuntimeStore()
  const startPositions = runtimePositions(store)
  const startFrame = runtimeFrame(store)
  const ops = runtimeOps(store)
  ops.beginGroupMove('G')
  ops.applyGroupMove(2, 2)
  await ops.endGroupMove()
  assert.equal(store.getState().groups.G.parentGroupId, 'H', '拖组结束必须按最终矩形改写父组归属')
  assert.equal(historyCount(store), 1, '一次拖组只能产生一条撤销记录（归属改写并入同一 baseline）')
  store.temporal.getState().undo()
  assert.equal(store.getState().groups.G.parentGroupId, undefined, 'undo 必须恢复父组归属')
  assert.equal(runtimeFrame(store), startFrame, 'undo 必须恢复组框')
  assert.equal(runtimePositions(store), startPositions, 'undo 必须恢复成员位置')
}

// 零净位移但归属被改写：不能落盘了却不可撤销。
{
  const store = freshRuntimeStore()
  const ops = runtimeOps(store)
  ops.beginGroupMove('G')
  ops.applyGroupMove(0, 0)
  await ops.endGroupMove()
  assert.equal(store.getState().groups.G.parentGroupId, 'H', '零净位移也会按最终矩形改写归属')
  assert.equal(historyCount(store), 1, '零净位移的归属改写也必须有一条撤销记录')
  store.temporal.getState().undo()
  assert.equal(store.getState().groups.G.parentGroupId, undefined, '零净位移归属改写必须可撤销')
}

// ───────────────────────── 6. 写回层契约 ─────────────────────────

assert.ok(groupOpsSrc.includes('captureGraphHistorySnapshot') && groupOpsSrc.includes('temporalState.pause()')
  && groupOpsSrc.includes('commitGraphHistorySnapshot'),
  '组变更必须走「暂停历史 → 写 → 恢复 → 手动提交一条历史」')
assert.ok(groupOpsSrc.includes('await saveLater(roomPath)'), '组变更必须落盘')
assert.ok(groupOpsSrc.includes('NODE_GROUP_ID_PREFIX'), '组 id 必须用 grp- 前缀，与 card- 隔离')
assert.ok(groupOpsSrc.includes('updateGroupFrameStyle') && groupOpsSrc.includes('normalizeNodeGroupFrameStyle'),
  '必须提供改边框样式入口，且未知样式回落缺省')
assert.ok(groupOpsSrc.includes('collectMoveTargets') && groupOpsSrc.includes('toGroupNodes'),
  '拖整组必须按显式归属递归展开搬运对象，不再按矩形现场算')
assert.ok(groupOpsSrc.includes('commitOwnership') && groupOpsSrc.includes('computeIncrementalNodes'),
  '组表与节点归属必须同进一次事务（跨组不拆成两条撤销记录）')
// 三种写入动作之一：显式编组。漏了它就会出现「选中节点编组却谁都不属于组」。
assert.ok(groupOpsSrc.includes('new Map(ids.map((id) => [id, groupId]))'),
  '显式编组动作必须把这批节点直接挂到新组（勿退化成几何派生）')
assert.ok(groupOpsSrc.includes("new Map(), 'frame', 1"),
  '拉框 / 改组矩形必须只改组表、不写任何节点归属')
assert.ok(groupOpsSrc.includes('canAssignGroupParent') && groupOpsSrc.includes('resolveDropTargetGroup'),
  '组当节点：拖组结束要校验归属并挡住成环')
assert.ok(groupOpsSrc.includes('planMinimumGroupFrame') && groupOpsSrc.includes('clampGroupFrameToMinimum'),
  '拉框必须钳到包含所有直接成员与子组的最小框')
assert.ok(!/addNodesToGroup|removeNodesFromGroup|pruneEmptyGroups|collectNodeIdsInsideGroup|collectGroupIdsInsideGroup/.test(groupOpsSrc),
  '写回层不得再有任何几何派生成员 / 旧成员动作')
assert.ok(groupOpsSrc.includes('duplicate'),
  '同一批节点反复编组会生成完全重合的框，必须拦截')
assert.ok(groupOpsSrc.includes('frameStyle: DEFAULT_NODE_GROUP_FRAME_STYLE'),
  '新建组必须显式写缺省边框样式，避免 undefined 与缺省值在撤销比较里来回跳')
assert.ok(groupOpsSrc.includes('CANVAS_OPERATIONS.groupCreate')
  && groupOpsSrc.includes('CANVAS_OPERATIONS.groupDissolve')
  && groupOpsSrc.includes('CANVAS_OPERATIONS.groupAssign'),
  '三个编组性能 operation 都必须真的被写回层使用')
const cancelBody = groupOpsSrc.slice(
  groupOpsSrc.indexOf('const cancelGroupMove'),
  groupOpsSrc.indexOf('\n  return {', groupOpsSrc.indexOf('const cancelGroupMove')),
)
assert.ok(cancelBody.includes('finally')
  && cancelBody.indexOf('temporalState.resume()') > cancelBody.lastIndexOf('setGroups(nextGroups)'),
  'cancelGroupMove 必须在写回完成后才 resume：先 resume 会让取消操作被 zundo 记成两条撤销')
assert.ok(!groupOpsSrc.includes("new Map(), 'assign', 1"),
  'endGroupMove 不得再走 commitOwnership 提交第二条历史：拖整组是一次事务')
assert.ok(/endGroupMove[\s\S]{0,1400}commitGraphHistorySnapshot\(graphStoreApi, session\.historyBaseline\)/.test(groupOpsSrc),
  'endGroupMove 必须只用拖组起点的 baseline 提交一次历史')

// ───────────────────────── 7. 组框覆盖层契约 ─────────────────────────

assert.ok(framesSrc.includes('ViewportPortal'), '组框必须画在世界坐标里（ViewportPortal）')
assert.ok(framesSrc.includes('pointer-events-none'), '组框整层不得拦截指针事件（命中靠 window 捕获分发）')
assert.ok(framesSrc.includes('groupFramePixels'), '框必须画落盘矩形，不得由成员反推')
assert.ok(!framesSrc.includes('data-tm-group-label'),
  '不得有标题条：组不占用画布空间，也不覆盖节点内容（选择靠层级而非可点部位）')
assert.ok(framesSrc.includes('data-tm-group-frame-inner'), '必须渲染双线的内线')
assert.ok(/boxSizing: 'border-box'/.test(framesSrc),
  '边框必须 box-sizing: border-box：线宽全部向内，组外一像素都不占')
assert.ok(framesSrc.includes('NODE_GROUP_FRAME_DOUBLE_GAP') && framesSrc.includes('NODE_GROUP_FRAME_INNER_WIDTH'),
  '内线必须由领域常量算（间隙 + 线宽），不得在组件里另写魔法数字')
assert.ok(framesSrc.includes('.react-flow__handle'), '连线手柄在任何层级都必须优先放行')
assert.ok(framesSrc.includes('isOverHandle') && framesSrc.includes('getBoundingClientRect'),
  'scoped 下看得见的连线手柄必须按几何优先放行（pointer-events:none 时 target 祖先链命中不到）')
assert.ok(framesSrc.includes('resolveGroupPointerTarget') && framesSrc.includes('resolveGroupAtPoint'),
  '落点分发必须收敛到唯一真源，由领域层按面积最小解析所属组（不瞄准边框）')
assert.ok(framesSrc.includes('DRAG_THRESHOLD_PX'),
  '必须区分「拖动 = 移动整组」与「只点击 = 退出组模态」')
assert.ok(framesSrc.includes('data-tm-group-menu') && framesSrc.includes('data-tm-group-menu-dissolve'),
  '组选中后任意位置右键必须出组管理菜单（解散 / 改边框样式）')
assert.ok(framesSrc.includes('data-tm-group-resize-handle'), '必须提供调边框大小的角手柄')
assert.ok(framesSrc.includes('graphRef.current.beginGroupMove')
  && framesSrc.includes('graphRef.current.applyGroupMove')
  && framesSrc.includes('actions.endGroupMove'),
  '拖整组必须走「开始 / 逐帧 / 结束」一次事务')
assert.ok(canvasSrc.includes('<CanvasGroupFrames'), '画布必须挂组框覆盖层')
assert.ok(framesSrc.includes('data-tm-group-menu-rename') && framesSrc.includes('graph.renameGroup'),
  '组菜单必须提供改名入口（renameGroup 不能只挂在 API 上）')
assert.ok(framesSrc.includes('data-tm-group-menu-info')
  && framesSrc.includes('buildGroupMemberIndex')
  && framesSrc.includes('collectGroupLineage')
  && framesSrc.includes('resolveGroupParentId'),
  '成员数 / 子组 / 父组必须作为纯派生量在 UI 可见（成员概念要有消费方）')
assert.ok(framesSrc.includes("frameStyle === 'double' && ("), 'solid 样式不得再画内线')
assert.ok(framesSrc.includes('NODE_GROUP_FRAME_STYLE_LABELS'), '样式菜单必须复用领域层中文标签')
assert.ok(!nodeGroupsSrc.includes('hitTestGroupBorder') && !nodeGroupsSrc.includes('NODE_GROUP_FRAME_HIT_BAND')
  && !framesSrc.includes('hitTestGroupBorder') && !framesSrc.includes('nodeIdAt'),
  '已下线的边框命中带 / 节点一刀切判定必须彻底删干净，不留死代码与半套旧语义')

// ─────────────────── 7b. 组选中模态（浅主题色蒙版）/ 光标反馈 / click 穿透根治 ───────────────────

assert.ok(framesSrc.includes('data-tm-group-selection-overlay'),
  '组选中必须挂逻辑蒙版，盖住整个组矩形')
assert.ok(framesSrc.includes("pointerEvents: 'auto'") && framesSrc.includes("background: 'var(--color-accent-soft)'"),
  '蒙版必须接指针事件，并铺一层极浅的主题色底色（与格选区矩形同一 token）')
assert.ok(!/background:\s*['"](?:#|rgba?\()/.test(framesSrc),
  '蒙版底色不得写死色值：必须走 --color-accent-soft，才能真正跟随主题基色 / 深浅主题')
assert.ok(framesSrc.includes('NODE_GROUP_FRAME_RADIUS_PX')
  && !/borderRadius:\s*(?:[1-9]|['"])/.test(framesSrc)
  && framesSrc.includes('zIndex: 2'),
  '外线 / 内线 / 蒙版 / 拖入高亮 / 淡色面 / 角手柄必须统一走领域直角常量（不得留任何圆角字面量），且边框线画在蒙版之上保持主题色清晰')
assert.equal((framesSrc.match(/borderRadius: NODE_GROUP_FRAME_RADIUS_PX/g) ?? []).length, 6,
  '六处组覆盖层圆角必须全部消费同一直角真源（外线、内线、蒙版、拖入高亮、角手柄、淡色面）')
assert.ok(framesSrc.includes("cursor: moving ? 'grabbing' : 'grab'") && framesSrc.includes('setMoving(true)'),
  '选中后光标恒 grab，真正拖动时切 grabbing')
assert.ok(framesSrc.includes('zIndex: 1') && framesSrc.includes('zIndex: 2'),
  '角手柄层级必须高于蒙版，否则拉框手势会被蒙版吃掉')
assert.ok(framesSrc.includes("GROUP_SCOPE_KEY_CODE = 'Space'")
  && framesSrc.includes("event.code !== GROUP_SCOPE_KEY_CODE"),
  '层级切换键必须是 Space，且只在键盘层监听（不与指针命中耦合）')
assert.ok(canvasSrc.includes('panActivationKeyCode={null}')
  && panModeVerifySrc.includes('panActivationKeyCode={null}'),
  '空格必须从 xyflow 临时平移激活键让出，两种平移模式统一，否则拖组与平移视口同时触发')
assert.ok(framesSrc.includes('event.stopPropagation()') && framesSrc.includes('elementSelectionKeys'),
  '层级键必须在 window 捕获阶段停传播：xyflow 的 elementSelectionKeys 含空格，会顺手选中节点')
assert.ok(framesSrc.includes('data-tm-group-scope')
  && baseCssSrc.includes(".react-flow[data-tm-group-scope='true']")
  && baseCssSrc.includes('cursor:grab!important'),
  'scoped 层级必须给出全局 grab 光标反馈：此刻按下作用于组而不是节点')
assert.ok(framesSrc.includes('data-tm-group-scope-tint')
  && framesSrc.includes('pointer-events-none')
  && framesSrc.includes("zIndex: 'var(--z-group-scope-tint)'"),
  '组感知态淡色面必须是独立 portal 且不接指针事件')
assert.ok(/--z-group-scope-tint:\s*-1/.test(tokensCssSrc),
  '淡色面层级必须为负值，稳定落在节点层之下，不受 portal DOM 顺序影响')
assert.ok(!baseCssSrc.includes('data-tm-group-border-hover'),
  '不得保留旧「瞄准边框线」的 hover 标记：反馈与命中必须同为新层级口径')
assert.ok(framesSrc.includes('data-tm-group-menu-parent'),
  '组菜单必须提供「选择上级组」：层级导航要有可见出口')
assert.ok(framesSrc.includes('suppressClickRef')
  && framesSrc.includes("addEventListener('click', onClickCapture, true)"),
  '必须在捕获阶段抑制「选组 / 组内按下」同一手势的 click，否则 xyflow NodeWrapper.onClick 会选中节点')
assert.ok(!framesSrc.includes('graph.selectNode'),
  '组件不得再主动选中组内节点：组内单击只退出模态，回到正常模式')

// ───────────────────────── 8. 菜单入口 ─────────────────────────

assert.ok(menuSrc.includes('onGroupSelection'), '右键菜单必须提供编组入口')
assert.ok(!/onRemoveSelectionFromGroup|onDissolveGroup/.test(menuSrc),
  '菜单不得再有「移出 / 解散」—— 拖出框即脱离，解散在组右键菜单里')
assert.ok(menuSrc.includes('nodeGroupItem') && /nodeItems[\s\S]*nodeGroupEntry/.test(menuSrc),
  '节点右键菜单必须有编组入口，否则「编组此节点」文案不可达')
assert.ok(menuSrc.includes('resolveContextMenuGroupScope(selectedCount, targetInSelection)'),
  '节点菜单必须走「编组作用域」唯一真源，不得内联判断把整批退化成右键单节点')
assert.ok(menuSrc.includes('onGroupSelection(targetId ? [targetId] : undefined)'),
  '单选节点编组必须显式传 targetId，不能依赖实时选中态')
assert.ok(/await onGroupSelection\(\)/.test(menuSrc),
  '整批编组必须读打开菜单时冻结的 selectedIds，不得传右键单节点')

const { resolveContextMenuGroupScope } = await loadBundled('../src/hooks/useGraph/contextMenuSelection.ts')
assert.equal(resolveContextMenuGroupScope(3, true), 'selection',
  '多选后右键集合内节点：编组必须覆盖整批（用户痛点回归）')
assert.equal(resolveContextMenuGroupScope(1, true), 'node', '单选节点仍走 targetId 分支')
assert.equal(resolveContextMenuGroupScope(3, false), 'node', '右键集合外节点仍走 targetId 分支')
assert.equal(resolveContextMenuGroupScope(0, true), 'node', '空选区不得误走整批分支')
assert.ok(pageActionsSrc.includes('graph.createGroup'), '编组动作必须走 graph operation（过写闸门）')
assert.ok(pageActionsSrc.includes('矩形重合'), '编组失败的提示必须覆盖「重复编组」而不只是只读')

// ───────────────── 8b. 零留白 + 老档加载收紧（用户痛点：框多占一圈把邻居圈进来） ─────────────────
assert.ok(/NODE_GROUP_FRAME_PADDING_CELLS = 0/.test(nodeGroupsSrc),
  '编组 / resize 下限一律零留白：组框恰好等于成员占格的并集外廓')
assert.ok(nodeGroupsSrc.includes('planGroupFrameFromNodeRects(rects, 0)'),
  '加载收紧必须显式传 0 留白，不依赖缺省常量漂移')
assert.ok(nodeGroupsSrc.includes('depthOf(b) - depthOf(a)'),
  '收紧必须自底向上：子组先收紧，父组再按新子组框算')
assert.ok(roomLoaderSrc.includes('tightenGroupFramesToMembers(loaded.groups, toGroupNodes(finalNodes), loaded.grid)'),
  '加载链路必须用本次真正应用的节点布局收紧老档组框')
assert.ok(roomLoaderSrc.includes('tightened.groups') && roomLoaderSrc.includes('groupsTightened'),
  '收紧结果必须写进 store 会话，而不是只算不用')
assert.ok(roomLoaderSrc.includes('|| groupsTightened) gridAlignedSaveRef.current?.(dirPath)'),
  '收紧后必须走正规 debounced saveLater 落盘，否则刷新又变回留白框')

// ───────────────────────── 9. 门禁接线 ─────────────────────────

assert.ok(pkgSrc.includes('verify:node:groups'), '门禁必须进 package.json')
assert.ok(verifyAllSrc.includes('verify:node:groups'), '门禁必须接入 npm run verify 全量链')

// ───────────────────────── 10. 交互状态机回归（上一轮 review 抓到的真 bug） ─────────────────────────

const pointerDownAt = framesSrc.indexOf('const onPointerDown =')
const pointerMoveAt = framesSrc.indexOf('const onPointerMove =')
const finishSessionAt = framesSrc.indexOf('const finishSession =')
assert.ok(pointerDownAt > 0 && pointerMoveAt > pointerDownAt && finishSessionAt > pointerMoveAt,
  '组框组件必须保留 pointerdown / pointermove / finishSession 三段手势')
const pointerDownBody = framesSrc.slice(pointerDownAt, pointerMoveAt)
const pointerMoveBody = framesSrc.slice(pointerMoveAt, finishSessionAt)
assert.ok(!pointerDownBody.includes('beginGroupMove'),
  'pointerdown 里不得开启拖组事务：单击会永久暂停 undo 并卡死会话')
assert.ok(pointerMoveBody.includes('DRAG_THRESHOLD_PX')
  && pointerMoveBody.includes('graphRef.current.beginGroupMove'),
  '拖组事务必须推迟到超过拖动阈值才开启')
assert.ok(pointerDownBody.includes('resolveGroupPointerTarget') && pointerDownBody.includes("if (hit.kind === 'exit')"),
  'pointerdown 必须走统一落点分发：正常放行 / scoped 解析组 / 模态内或组外由真源决定')
assert.ok(pointerDownBody.includes('suppressClickRef.current = {') && pointerDownBody.includes('snapshot'),
  '接管的手势要登记 click 抑制，且层级与组表都在事件发生时读最新值')
assert.ok(framesSrc.includes("addEventListener('contextmenu', onContextMenu, true)")
  && !framesSrc.includes('onContextMenu={() => setSelectedGroupId(null)}'),
  '右键菜单必须由 window 捕获分发接管，且不得改变组选中状态')
assert.ok(framesSrc.includes('[data-tm-group-menu], [data-context-menu-item]'),
  '捕获分发必须放行菜单内点击，否则按钮 click / 输入框聚焦会被吞掉')
assert.ok(framesSrc.includes("addEventListener('blur', cancelActiveSession)")
  && framesSrc.includes("event.key !== 'Escape'")
  && framesSrc.includes('actions.cancelGroupMove()'),
  '必须有 blur / Esc / 卸载兜底，不能把 temporal.pause() 悬挂在写回层')
assert.ok(useGraphSrc.includes('applyGroupMove: edit(ops.applyGroupMove, noBool)')
  && useGraphSrc.includes('noEndGroupMove'),
  '逐帧位移要过写闸门；结束被闸门拦下时必须 cancel 以恢复暂停的历史')

// ───────────────── 11. 架构拆分与性能契约（2026-12-11） ─────────────────

assert.ok(groupModules.length >= 6,
  '组层必须按职责拆成单一职责模块（状态机 / 落点分发 / 键盘 / 手势 / 渲染 / 菜单），不得塞回巨型组件')
assert.ok(orchestratorSrc.split('\n').length < 140,
  '编排组件必须保持薄：只做组装，不重新长成 700 行的上帝组件')
assert.ok(framesSrc.includes('}, [dispatch, finishMove, grid, reactFlow, storeApi])'),
  '手势主监听的依赖必须稳定：选组 / 切层级 / 拖组逐帧改组表都不该重建监听器')
assert.ok(framesSrc.includes('scopeRef.current = { scopeHeld, selectedGroupId }'),
  '最新层级通过 ref 在 effect 里同步，监听不依赖层级状态')
assert.ok(!framesSrc.includes('onHoverMove') && !framesSrc.includes('document.elementsFromPoint'),
  'pointermove 不得做 DOM 命中：感知态视觉由层级切换渲染一次，无高频逐帧开销')
assert.ok(framesSrc.includes('if (!active) return null'),
  'scoped 淡色面只在按住层级键时存在，默认零视觉占用、不影响内容展示')
assert.ok(framesSrc.includes('data-tm-group-drop-target')
  && framesSrc.includes('useSyncExternalStore')
  && framesSrc.includes('getGroupDropTargets'),
  '拖入提示必须给出组边框 + 蒙版高亮，并订阅轻量运行时避免逐帧重渲染')
assert.ok(dropRuntimeSrc.includes('current.every') && dropRuntimeSrc.includes('listeners'),
  '高亮运行时只在目标组集合变化时通知订阅者')
assert.ok(nodeChangeSrc.includes('planNodeOwnershipAfterDrag'),
  '节点拖动收口必须显式规划拖入 / 拖出 / 跨组归属改写')
// 落盘快照是「调用瞬间」从 store.nodesMap 构建的：写回 store 必须排在 saveLater 之前，
// 否则每次落盘的都滞后一次手势（拖入不落盘、下一次才落下旧归属）。
const writeBackAt = nodeChangeSrc.indexOf('store.setNodesPreservingSelection(result.nextNodes')
const saveLaterAt = nodeChangeSrc.indexOf('await saveLater(currentRoomPath)', writeBackAt)
assert.ok(writeBackAt > 0 && saveLaterAt > writeBackAt,
  '位置 + 归属必须先写回 store 再抓落盘快照（captureSaveSnapshot 读的是调用瞬间的 store）')
assert.ok(framesSrc.includes('clampGroupFrameToMinimum') && framesSrc.includes('minimumFrame'),
  '拉框预览与落盘共用最小框，且最小框只在手势开始时算一次（pointermove 不扫全图）')
assert.ok(!framesSrc.includes('collectNodeIdsInsideGroup')
  && !framesSrc.includes('collectGroupIdsInsideGroup')
  && !nodeChangeSrc.includes('resolveNodeGroupId'),
  '旧几何派生成员链路必须彻底下线，不留死代码')

console.log('NODE_GROUPS_VERIFIED  矩形与归属双真源 / 显式单父 / 显式父子链与环检测 / 三种写入动作 / 拖出解除 / 最小框钳制 / 组不进 children / 组表进 undo / 六处白名单 / 落点→组选择层级 / 三级状态机真跑 / Space 让出 xyflow 平移 / 拖入高亮与落盘同源 / 浅主题色蒙版 / click 穿透根治 / 模块拆分与性能契约 / 拖组事务真跑（取消零历史·松手一条·零位移可撤销）')
