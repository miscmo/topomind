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
import { readGalaxyText } from './lib/source-galaxy.mjs'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'

const readSrc = (p: string) => readGalaxyText(new URL('../' + p, import.meta.url))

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
  isGroupHeaderPinned,
  planGroupHeaderMinRow,
  planGroupHeaderPlacement,
  planGroupHeaderBandRows,
  planGroupHeaderBandHeight,
  planGroupDisplayFrame,
  clampGroupShiftDelta,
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
assert.ok(!('frameStyle' in dirty['grp-a']),
  '缺省不得凭空写出 frameStyle：缺省 = 跟随全局「编组样式」模板（归一化补写会让「跟随模板」存不下来）')
const styleKept = normalizeNodeGroups({
  'grp-a': { name: '显式', frame: { col: 0, row: 0, columns: 2, rows: 2 }, frameStyle: ' solid ' },
  'grp-b': { name: '脏值', frame: { col: 0, row: 0, columns: 2, rows: 2 }, frameStyle: 'nope' },
  'grp-c': { name: '非字符串', frame: { col: 0, row: 0, columns: 2, rows: 2 }, frameStyle: 42 },
})
assert.equal(styleKept['grp-a'].frameStyle, 'solid', '显式合法边框样式必须原样落盘（组级覆盖模板）')
assert.ok(!('frameStyle' in styleKept['grp-b']), '未知边框样式不得落盘（等价于跟随模板）')
assert.ok(!('frameStyle' in styleKept['grp-c']), '非字符串边框样式不得落盘')
assert.equal(dirty['grp-b'].name, DEFAULT_NODE_GROUP_NAME, '空组名回落默认名')
assert.equal(dirty['grp-c'], undefined, '矩形脏的组整条丢弃（画不出框、也没有成员）')
assert.equal(dirty['grp-d'], undefined, '没有 frame 的组整条丢弃')
assert.equal(dirty['   '], undefined, '空白 key 整条丢弃')
assert.deepEqual(normalizeNodeGroups(dirty), dirty, '归一化幂等')

// header 显隐：只有显式 false 落盘，true / 脏值一律回落缺省（= 常驻）。
const headerToggle = normalizeNodeGroups({
  'grp-a': { name: '隐藏', frame: { col: 0, row: 0, columns: 2, rows: 2 }, showHeader: false },
  'grp-b': { name: '常驻', frame: { col: 0, row: 0, columns: 2, rows: 2 }, showHeader: true },
  'grp-c': { name: '脏值', frame: { col: 0, row: 0, columns: 2, rows: 2 }, showHeader: 'no' },
  'grp-d': { name: '缺省', frame: { col: 0, row: 0, columns: 2, rows: 2 } },
})
assert.equal(headerToggle['grp-a'].showHeader, false, '显式 false 必须落盘')
assert.ok(!('showHeader' in headerToggle['grp-b']), '显式 true 不得落盘（与缺省等价）')
assert.ok(!('showHeader' in headerToggle['grp-c']), '脏值不得落盘')
assert.ok(!('showHeader' in headerToggle['grp-d']), '缺省不得凭空多出字段')
assert.equal(isGroupHeaderPinned(headerToggle['grp-a']), false, '显式 false = 隐藏（浮出态）')
assert.equal(isGroupHeaderPinned(headerToggle['grp-b']), true, '显式 true = 常驻')
assert.equal(isGroupHeaderPinned(headerToggle['grp-d']), true, '缺省 = 常驻')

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
  readSrc('src/core/storage/db.ts'),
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
  ['core/storage/db.ts', fileSrc], ['graphBuilder.ts', builderSrc]] as const) {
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
assert.ok(/groups\?: Record<string, NodeGroup>/.test(fileSrc), 'DBGraphLike 必须声明 groups')
assert.ok(fileSrc.includes('groups: normalizeNodeGroups(raw.groups)'), 'convertDBToGraph 必须读出组表')
assert.ok(fileSrc.includes('groups: meta.groups'), 'convertGraphToDB 必须写出组表')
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
assert.equal(
  commitGraphHistorySnapshot(fakeStore({
    'grp-1': { ...baseGroup['grp-1'], showHeader: false },
  }), past),
  true,
  '只改 showHeader（隐藏标题栏）也必须进 undo 历史',
)
assert.equal(
  commitGraphHistorySnapshot(fakeStore({
    'grp-1': { ...baseGroup['grp-1'], showHeader: true },
  }), past),
  false,
  '显式 showHeader: true 与缺省等价，不得产生空历史（归一化本来就不写这个值）',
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
assert.ok(!groupOpsSrc.includes('frameStyle: DEFAULT_NODE_GROUP_FRAME_STYLE'),
  '新建组不得写死边框样式：缺省即跟随全局「编组样式」模板')
assert.ok(groupOpsSrc.includes('const clearGroupFrameStyle = async')
  && groupOpsSrc.includes('delete next.frameStyle')
  && groupOpsSrc.includes('const resetAllGroupFrameStyles = async'),
  '必须提供「跟随模板」写回入口：单个组删字段 + 全部组一次事务清掉显式边框样式')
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
assert.ok(framesSrc.includes('NODE_GROUP_FRAME_DOUBLE_GAP')
  && framesSrc.includes('resolveGroupAppearance'),
  '内线偏移必须由领域常量算（间隙），线宽 / 颜色必须由「编组样式」模板解析，不得在组件里另写魔法数字')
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
assert.equal((framesSrc.match(/borderRadius: NODE_GROUP_FRAME_RADIUS_PX/g) ?? []).length, 9,
  '九处组覆盖层圆角必须全部消费同一直角真源（外线、内线、蒙版、拖入高亮、角手柄、淡色面、header 外线、header 内线）')
assert.ok(framesSrc.includes("cursor: moving ? 'grabbing' : 'grab'") && framesSrc.includes('setMoving(true)'),
  '选中后光标恒 grab，真正拖动时切 grabbing')
assert.ok(framesSrc.includes('zIndex: 1') && framesSrc.includes('zIndex: 2'),
  '角手柄层级必须高于蒙版，否则拉框手势会被蒙版吃掉')
assert.ok(framesSrc.includes("GROUP_SCOPE_KEY_CODE = 'Space'")
  && framesSrc.includes("event.code !== GROUP_SCOPE_KEY_CODE"),
  '层级切换键必须是 Space，且只在键盘层监听（不与指针命中耦合）')
assert.ok(canvasSrc.includes('panActivationKeyCode={null}')
  && panModeVerifySrc.includes('panActivationKeyCode={null}'),
  '空格必须从 xyflow 临时平移激活键让出，否则拖组与平移视口同时触发')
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
  && framesSrc.includes("case 'click': onClickCapture(")
  && framesSrc.includes('subscribeInput('),
  '必须在输入总线上抑制「选组 / 组内按下」同一手势的 click，否则 xyflow NodeWrapper.onClick 会选中节点')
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
assert.ok(framesSrc.includes("case 'contextmenu': onContextMenu(")
  && !framesSrc.includes('onContextMenu={() => setSelectedGroupId(null)}'),
  '右键菜单必须由输入总线的手势订阅接管，且不得改变组选中状态')
assert.ok(framesSrc.includes('[data-tm-group-menu], [data-context-menu-item]'),
  '捕获分发必须放行菜单内点击，否则按钮 click / 输入框聚焦会被吞掉')
assert.ok(framesSrc.includes("case 'windowblur': cancelActiveSession()")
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
// 手势主监听：单独读 useGroupGesture.ts（framesSrc 是整个 group/ 目录的拼接，
// 别的模块有各自的依赖数组，不能拿来判断「主监听是否稳定」）。
const groupGestureMainSrc = await readSrc('src/features/graph/GraphCanvas/group/useGroupGesture.ts')
assert.ok(groupGestureMainSrc.includes('}, [dispatch, finishMove, grid, reactFlow, storeApi, openDragSession, closeDragSession])'),
  '手势主监听的依赖必须稳定：选组 / 切层级 / 拖组逐帧改组表都不该重建监听器')
assert.ok(/const openDragSession = useCallback\(\(\) => \{[\s\S]*?\}, \[\]\)/.test(groupGestureMainSrc)
  && /const closeDragSession = useCallback\(\(\) => \{[\s\S]*?\}, \[\]\)/.test(groupGestureMainSrc),
  '拖拽会话开关必须是 useCallback([]) 的稳定引用：否则会把组手势主监听拖进重建循环')
assert.ok(groupGestureMainSrc.includes('beginCanvasDragSession()') && groupGestureMainSrc.includes('endCanvasDragSession()')
  && groupGestureMainSrc.includes('openDragSession()') && groupGestureMainSrc.includes('closeDragSession()'),
  '组 move / resize 必须开关全局拖拽会话（贴边自动滚 + 拖拽期间包围盒不缩小）')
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

// ─────────────────── 8. 组 header：统一两段式（视觉 / 交互补齐，模型零改动） ───────────────────

const [headerSrc, pointerTargetSrc, gestureSrc, headerStateSrc, hoverTrackerSrc] = await Promise.all([
  readSrc('src/features/graph/GraphCanvas/group/GroupHeader.tsx'),
  readSrc('src/features/graph/GraphCanvas/group/pointerTarget.ts'),
  readSrc('src/features/graph/GraphCanvas/group/useGroupGesture.ts'),
  readSrc('src/features/graph/GraphCanvas/group/useGroupHeaderState.ts'),
  readSrc('src/features/graph/GraphCanvas/group/groupHoverTracker.ts'),
])
// 反向断言必须剥注释：注释里出现被禁的字面量不算违规。
const stripComments = (source: string) => source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\/\/.*$/gm, '')
const headerCode = stripComments(headerSrc)
const framesCode = stripComments(framesSrc)

assert.ok(headerSrc.includes("from '../nodes/shared/nodeHeader'") && headerSrc.includes('<NodeHeader'),
  '组 header 必须复用统一 NodeHeader：视觉与节点一致，不另起一套标题条')
assert.ok(/GROUP_HEADER_HEIGHT = NODE_TITLE_HEADER_HEIGHT/.test(headerSrc),
  '组 header 高度必须与节点 header 同源（不另立常量）')
assert.ok(headerSrc.includes('bandHeight') && headerSrc.includes('width: bandWidth')
  && !headerSrc.includes('frame.y - GROUP_HEADER_HEIGHT'),
  '【方案 3】组 header 必须画在**显示框内的顶部标题区**（bandHeight 整格高、宽度等于显示框宽）：不再占组外空间，组因此能贴到世界原点')
assert.ok(headerSrc.includes('const bandTop = above ? frame.y : frame.y + frame.height'),
  '标题区位置只有两个分支：above = 显示框顶部（框内），below = 落盘 frame 下方之外（row 不够时的兜底）')
assert.ok(headerSrc.includes('borderRadius: NODE_GROUP_FRAME_RADIUS_PX'),
  '组 header 的圆角必须走领域直角常量（零留白下与边框轮廓重合）')

// ── 8a. header 边框必须与组框是同一套（一眼看出 header 是组的一部分）──
assert.ok(framesSrc.includes('stroke={stroke}') && framesSrc.includes('lineWidth={lineWidth}')
  && framesSrc.includes('frameStyle={frameStyle}'),
  'header 的描边色 / 线宽 / 样式必须由编排层按组框同一份判定传入，header 自己不做状态判断')
assert.ok(headerSrc.includes('borderBottom: `${lineWidth}px solid ${stroke}`')
  && headerSrc.includes('borderLeft: `${lineWidth}px solid ${stroke}`')
  && headerSrc.includes('borderRight: `${lineWidth}px solid ${stroke}`'),
  'header 外线必须与组框外线同色同宽（above 画底边分界线；below 画下 / 左 / 右三边）')
assert.ok(headerSrc.includes("borderTop: 'none'"),
  'above 的标题区不得自己画上 / 左 / 右三边：它们就是显示框外线本身，再画一遍会双倍线宽并错位')
assert.ok(headerSrc.includes('background: above ? \'transparent\' : \'var(--color-surface)\''),
  'above 标题区必须透明：不能盖掉显示框自己的内外线；below 在框外才需要 surface 底色')
assert.ok(headerSrc.includes('innerWidth') && headerSrc.includes('NODE_GROUP_FRAME_DOUBLE_GAP')
  && headerSrc.includes('top: -NODE_GROUP_FRAME_DOUBLE_GAP'),
  '双线样式下 header 内线必须与组框内线同宽同 gap：线宽由编排层按模板解析传入，below 朝组框方向溢出一个 gap 相接，above 在分界线下方留 gap 再画横线')
assert.ok(headerSrc.includes("frameStyle === 'double' && ("),
  'header 内线只在 double 样式下画：切到 solid 后 header 必须与组框一起变成单线')
assert.ok(!/border[A-Za-z]*:\s*[`'"][^`'"]*--color-/.test(headerCode),
  'header 的任何 border 声明都不得自带颜色 token：描边色只能来自组框传入的 stroke（徽章底色不算）')
assert.ok(!/border[A-Za-z]*:\s*['"`]\d/.test(headerCode) && !headerCode.includes('1px solid'),
  'header 不得写死边框宽度：线宽只能来自组框传入的 lineWidth')
assert.ok(!/border(?:Top|Left|Right|Bottom)?:\s*['"]?(?:#|rgba?\()/.test(headerCode),
  'header 描边不得写死色值：必须跟随组框 stroke（主题 / 选中 / 拖入高亮一起变）')
assert.ok(headerCode.includes('data-tm-group-header-frame') && headerCode.includes('data-tm-group-header-frame-inner'),
  'header 的外线 / 内线必须是独立描边层（可被门禁单独断言几何与颜色）')
assert.ok(framesSrc.includes('visible={isGroupHeaderPinned(group) || isSelected || scopeActive || hoveredGroupId === group.id}'),
  '组 header 缺省常驻；只有组表显式 showHeader === false 才回到「指针进组 / 已选中 / 按住层级键才浮出」')
assert.ok(headerSrc.includes("visibility: visible ? 'visible' : 'hidden'")
  && headerSrc.includes("pointerEvents: visible ? 'auto' : 'none'"),
  '隐藏态必须 visibility:hidden + pointer-events:none：NodeHeader 内部带 pointer-events-auto 段，父级 none 挡不住')
assert.ok(!headerSrc.includes('data-tm-group-header-members')
  && !headerSrc.includes('data-tm-group-header-children')
  && !headerSrc.includes('data-tm-group-header-control')
  && !/memberCount|childGroupCount|badgeStyle/.test(headerCode),
  '【2026-12-17】组标题不渲染任何数字徽标（成员数 / 子组数徽章已按需求移除，header 只渲染组名）')
assert.ok(headerSrc.includes('onRename(group.id, next)') && !/graph\.(applyNodeTemplate|setGroups|updateGroup)/.test(headerCode),
  'header 只能通过既有 renameGroup 写组名，不得新增任何写回通道')

// 落点分发：角手柄 > header > 控件 > 层级几何。
const handleGuardAt = pointerTargetSrc.indexOf("closest?.('[data-tm-group-resize-handle]')")
const headerBranchAt = pointerTargetSrc.indexOf("closest?.('[data-tm-group-header]')")
const controlGuardAt = pointerTargetSrc.indexOf('if (isOverControl(target)) return PASSTHROUGH')
assert.ok(handleGuardAt > 0 && handleGuardAt < headerBranchAt && headerBranchAt < controlGuardAt,
  '角手柄必须先于 header 判定：nw / ne 手柄的上半格落在 header 带里，否则「拉框」会变成「拖整组」')
const headerBranch = pointerTargetSrc.slice(headerBranchAt, controlGuardAt)
assert.ok(headerBranch.includes("closest?.('input, textarea')")
  && headerBranch.includes("getAttribute('data-tm-group-header-editing')"),
  'header 分支必须放行编辑态输入框，否则 window 捕获阶段的 preventDefault 会让输入框拿不到焦点')
assert.ok(headerBranch.includes('isOverHandle(context.clientX, context.clientY)'),
  'header 浮出时会盖住上方邻居的连线手柄：看得见的手柄仍必须按几何优先放行')

// 手势层：header = 显式入口（单击选中、拖动移动），组内落点语义不变。
assert.ok(gestureSrc.includes('via: hit.via') && gestureSrc.includes("via: 'point' | 'header'"),
  '移动会话必须记录入口来源：header 与组内落点的收尾语义不同')
assert.ok(gestureSrc.includes("if (session.via === 'header') dispatch({ kind: 'select', groupId: session.groupId })")
  && gestureSrc.includes("else if (!scopeRef.current.scopeHeld) dispatch({ kind: 'exit' })"),
  '点 header = 选中组；点组内落点仍沿用「单击退出模态」')
assert.ok(gestureSrc.includes("if (hit.via === 'point' && hit.groupId !== snapshot.selectedGroupId)"),
  'header 入口不得当场切层级：拖动只移动、单击才选中（由 finishMove 决定）')
assert.ok(gestureSrc.indexOf('suppressClickRef.current = { x: event.clientX, y: event.clientY }')
  < gestureSrc.indexOf('via: hit.via'),
  '按 header 的这一下同样必须登记 click 抑制，否则节点会被顺手选中')
assert.ok(gestureSrc.includes("closest?.('[data-tm-group-header]')")
  && gestureSrc.includes('setMenu({ groupId: headerGroupId'),
  '右键 header 必须直接开组管理菜单（不需要先选中组、不改变选中态）')

// hover：单例 + rAF 节流，命中口径复用唯一几何真源。
assert.ok(headerStateSrc.includes('resolveGroupAtPoint') && headerStateSrc.includes('GROUP_HEADER_HEIGHT')
  && headerStateSrc.includes('planGroupHeaderBandRows')
  && headerStateSrc.includes('latest.groups, latest.grid, headerRows'),
  '【方案 3】header hover 命中必须复用 resolveGroupAtPoint 唯一几何真源，并按**显示框**（传 headerRows）一次探查覆盖「标题区 + 组内容」')
assert.ok(!stripComments(hoverTrackerSrc).includes('resolveGroupAtPoint'),
  '几何命中口径不得在 hover tracker 里出现第二份')
assert.ok(hoverTrackerSrc.includes('requestAnimationFrame') && hoverTrackerSrc.includes("id: 'group-hover-tracker'")
  && hoverTrackerSrc.includes("phase: 'observer'") && hoverTrackerSrc.includes("types: ['pointermove'"),
  'hover 监听必须单例 + rAF 节流 + 订阅输入总线 observer 档位：N 个组不各挂一套监听，pointermove 不逐帧 setState')
const subscribeAt = headerStateSrc.indexOf('subscribeGroupHover(')
const subscribeDepsAt = headerStateSrc.indexOf('), [])', subscribeAt)
assert.ok(headerStateSrc.includes('latestRef') && subscribeAt > 0 && subscribeDepsAt > subscribeAt
  && !headerStateSrc.slice(subscribeAt, subscribeDepsAt).includes('[groups'),
  'hover 订阅不得依赖组表：拖组逐帧改组表会重装监听器并丢掉 hover 状态（最新组表只走 ref）')

// ── 8b. 组 header 显隐：常驻为缺省，显式 false 才隐藏（与节点「隐藏标题栏」同语义）──

assert.ok(/showHeader\?: boolean/.test(nodeGroupsSrc),
  '组表必须声明 showHeader：header 显隐是用户可配置项（与节点 data.nodeStyle.showNodeTitle 同语义）')
assert.ok(nodeGroupsSrc.includes('export function isGroupHeaderPinned')
  && nodeGroupsSrc.includes('return group.showHeader !== false'),
  '显隐口径必须收敛成一个纯函数：缺省 / true = 常驻，只有显式 false 才隐藏')
assert.ok(nodeGroupsSrc.includes('...(record.showHeader === false ? { showHeader: false } : {})'),
  '归一化只在显式 false 时落盘 showHeader：缺省不写字段，重新常驻时也不留 showHeader: true 噪声')
assert.ok(!nodeGroupsSrc.includes('showHeader: true'),
  '不得把「常驻」也写成落盘值：否则老档迁移会凭空多出字段、撤销比较也会被噪声污染')
assert.ok(storeSrc.includes('isGroupHeaderPinned(ga) === isGroupHeaderPinned(gb)'),
  '组表 undo 比较必须覆盖 header 显隐：漏比会让「隐藏标题栏」被判成无变化、根本不进历史')
assert.ok(groupOpsSrc.includes('const setGroupHeaderVisible = async')
  && groupOpsSrc.includes("'header-visible'")
  && groupOpsSrc.includes('await commitOwnership({ ...store.groups, [groupId]: next }'),
  '显隐必须走既有 commitOwnership 事务（进 undo + 落盘），不得另开写回通道')
assert.ok(groupOpsSrc.includes('if (nextPinned) delete next.showHeader'),
  '重新常驻必须删掉字段回到缺省，而不是写 showHeader: true')
assert.ok(framesSrc.includes('data-tm-group-menu-header') && framesSrc.includes("info.headerPinned ? '隐藏标题栏' : '显示标题栏'"),
  '组右键菜单必须提供「隐藏 / 显示标题栏」入口（与节点右键菜单同一措辞）')
assert.ok(framesSrc.includes('onToggleHeader={() => { void graph.setGroupHeaderVisible(menu.groupId, !menuInfo.headerPinned) }}'),
  '菜单开关必须接到唯一写回动作 setGroupHeaderVisible')

// 反向：方案 A 的边界——组仍不是 xyflow 节点，模型零改动。
assert.ok(!framesCode.includes('extent:') && !framesCode.includes('parentId:'),
  '组仍不是 xyflow 节点：不得引入 extent / parentId 嵌套（那会推翻归属真源与三级选择状态机）')
assert.ok(!framesCode.includes('elementsFromPoint'),
  'hover 判定不得做 DOM 命中（跨源 iframe / 隐藏态都会死锁，且逐帧开销不可接受）')
assert.ok(!nodeGroupsSrc.includes('showGroupHeader') && !nodeGroupsSrc.includes('headerVisible'),
  'header 显隐只允许 showHeader 这一个字段：不得出现第二个同义字段')
assert.ok(!framesCode.includes('nodeStyle') && !headerCode.includes('nodeStyle'),
  '组的 header 显隐不得借用节点级 nodeStyle 通道：组不是节点，没有 data.nodeStyle')
assert.ok(!/shadow-/.test(headerCode),
  '组 header 不得新增阴影类：浮层样式走既有 token，不给设计系统加新债')
assert.ok(!headerCode.includes('useKnowledgeCardModel') && !headerCode.includes('useNodeHeaderEmoji'),
  '组表没有表情 / 文档字段：header 不得假装自己有节点外观模型')
assert.ok(!headerCode.includes('renderEmoji') && !headerCode.includes('<Link2'),
  '组 header 只渲染标题：不得引入节点专属装饰')

// ── 【2026-12-16】整组移动到房间 ────────────────────────────────────────────
// 组定义（rooms.groups_json）与节点归属（nodes.group_id）是两份落盘真源：
// 移动成员节点只改 room_id，group_id 原样保留 —— 组定义不同步迁移，目标房间就会
// 出现「节点归属指向不存在的组」。这条链路任何一环断了都表现为「移过去了但组没了」。
const [
  moveHookSrc, moveHistorySrc, dbDocumentsSrc, canvasModelSrc, graphPageSrc,
  moveDialogSrc, dbBackendSrc,
] = await Promise.all([
  readSrc('src/features/graph/GraphPage/model/useNodeMoveToRoom.ts'),
  readSrc('src/features/graph/GraphPage/model/nodeMoveHistoryStore.ts'),
  readSrc('electron/db/documents.js'),
  readSrc('src/features/graph/GraphCanvas/model/useGraphCanvasModel.ts'),
  readSrc('src/features/graph/GraphPage/GraphPage.tsx'),
  readSrc('src/features/graph/GraphPage/components/NodeMoveToRoomDialog.tsx'),
  readSrc('src/shared/ipc/db-types.ts'),
])
const dbDocumentsCode = stripComments(dbDocumentsSrc)

assert.ok(framesSrc.includes('data-tm-group-menu-move-room'),
  '组右键菜单必须提供「移动到房间…」入口')
assert.ok(framesSrc.includes('onMoveToRoom') && framesSrc.includes('onClose(); onMoveToRoom()'),
  '菜单项必须由编排层注入回调、先收菜单再开对话框，不得在菜单里直连 storage')
assert.ok(orchestratorSrc.includes('onGroupMoveToRoom')
  && orchestratorSrc.includes('onMoveToRoom={onGroupMoveToRoom'),
  '编排层必须把 onGroupMoveToRoom 透传给组菜单（缺省不传则菜单不渲染该项）')
assert.ok(canvasSrc.includes('<CanvasGroupFrames roomPath={roomPath} onGroupMoveToRoom={onGroupMoveToRoom} />'),
  '画布必须把组移动回调传给编组覆盖层')
assert.ok(/onGroupMoveToRoom\?: \(groupId: string\) => void/.test(canvasModelSrc),
  '画布 props 必须声明 onGroupMoveToRoom')
assert.ok(pageActionsSrc.includes('onGroupMoveToRoom: openGroupMoveToRoom'),
  'GraphPage 必须把 openGroupMoveToRoom 放进引用恒定的 canvasProps（否则 memo(GraphCanvas) 形同虚设）')

assert.ok(moveHookSrc.includes('const openGroupMoveToRoom = useCallback')
  && moveHookSrc.includes('collectMoveTargets(state.groups, toGroupNodes(state.nodes), groupId)'),
  '整组移动的搬运对象必须由**显式归属**递归展开（与拖整组同一真源），不得用矩形几何现算')
assert.ok(moveHookSrc.includes('groupSnapshots[id] = { ...definition, frame: { ...definition.frame } }'),
  '打开对话框时必须冻结组定义快照：撤销要靠它恢复被摘掉的 parentGroupId')
assert.ok(moveHookSrc.includes('groupIds: groupIds.length ? groupIds : undefined'),
  '移动时必须把 groupIds 传给后端（组定义与节点归属必须同一个事务迁移）')
assert.ok(moveHookSrc.includes('groupSnapshots: entry.groupSnapshots'),
  '撤销必须带上组定义快照，否则「移动子组」撤销后父指针回不来')
assert.ok(moveHistorySrc.includes('groupSnapshots?: Record<string, NodeGroup>'),
  '移动历史条目必须保存组定义快照')
assert.ok(moveHookSrc.includes('nodeIds.length === 0 && groupIds.length === 0'),
  '空组（没有成员节点）也要能移动：判定条件不能只看 nodeIds')

assert.ok(dbDocumentsSrc.includes('const groupIds = (Array.isArray(options?.groupIds)')
  && dbDocumentsSrc.includes('movedGroups'),
  '后端必须支持 options.groupIds 并返回 movedGroups')
assert.ok(dbDocumentsSrc.includes('!movingIds.has(parentId) && !targetGroups[parentId]'),
  '迁入的组若父组既不在迁移集合里、也不在目标房间里，悬空 parentGroupId 必须摘掉')
assert.ok(dbDocumentsSrc.includes("UPDATE rooms SET groups_json = ?, updated_at = ? WHERE id = ?")
  && dbDocumentsSrc.includes('resolveRoomId(workDir, targetRoomPath, true)'),
  'v3：目标房间由 resolveRoomIdByRef({create:true}) 物化，组定义按 rooms.id 两侧 UPDATE')
assert.ok(!dbDocumentsCode.includes('OR 1)'),
  '源房间连线删除不得再用恒真条件：旧实现 `... OR 1)` 会把与移动无关的边整片删掉')
assert.ok(dbDocumentsCode.includes('if (!sourceIn && !targetIn) continue'),
  '两端都与被移动集合无关的边必须原地保留')
assert.ok(dbBackendSrc.includes('groupIds?: string[]')
  && dbBackendSrc.includes('groupSnapshots?: Record<string, unknown>'),
  'DBNodeMoveOptions 必须声明 groupIds / groupSnapshots')

assert.ok(moveDialogSrc.includes('subjectLabel?: string')
  && graphPageSrc.includes('subjectLabel={moveDialogProps.subjectLabel}'),
  '对话框必须能按「组」措辞：空组没有成员节点，标题不能空着')

// ── 【2026-12-16】嵌套子组必须跟着父组一起走 ────────────────────────────────
// 搬运对象是「显式归属递归展开」的产物：父组 + 全部后代组 + 它们的全部成员。
// 只搬一层会出现「父组过去了、子组留在原地、成员归属指向不存在的组」。
const nestedGroups = {
  'nest-parent': { id: 'nest-parent', name: '父组', frame: { col: 0, row: 0, columns: 8, rows: 8 } },
  'nest-child': {
    id: 'nest-child', name: '子组', frame: { col: 4, row: 4, columns: 2, rows: 2 },
    parentGroupId: 'nest-parent',
  },
  'nest-grand': {
    id: 'nest-grand', name: '孙组', frame: { col: 5, row: 5, columns: 1, rows: 1 },
    parentGroupId: 'nest-child',
  },
}
const nestedNodes = [
  { id: 'p1', groupId: 'nest-parent' },
  { id: 'c1', groupId: 'nest-child' },
  { id: 'g1', groupId: 'nest-grand' },
  { id: 'o1' },
]
const nestedTargets = collectMoveTargets(nestedGroups, nestedNodes, 'nest-parent')
assert.deepEqual([...nestedTargets.groupIds].sort(), ['nest-child', 'nest-grand', 'nest-parent'],
  '移动父组必须带上全部后代子组（孙组也在内），不是只搬一层')
assert.deepEqual([...nestedTargets.nodeIds].sort(), ['c1', 'g1', 'p1'],
  '后代组成员必须一起走；组外节点（无显式归属）一个都不能带')
const nestedChildOnly = collectMoveTargets(nestedGroups, nestedNodes, 'nest-child')
assert.deepEqual([...nestedChildOnly.groupIds].sort(), ['nest-child', 'nest-grand'],
  '移动子组只带它自己的后代，父组留在源房间')

const nodeGroupsNestedSrc = await readSrc('src/domain/graph/nodeGroups.ts')
assert.ok(/const groupIds = collectGroupLineage\(groups, groupId\)/.test(nodeGroupsNestedSrc),
  'collectMoveTargets 必须用 collectGroupLineage（后代 BFS）展开组，不能只取直接子组')
assert.ok(dbDocumentsSrc.includes('const next = { ...definition, id: groupId }')
  && dbDocumentsSrc.includes('targetGroups[groupId] = next'),
  '后端必须逐个写入迁入的组定义：父组与子组一起移动时层级指针要原样保留')

// ── 【2026-12-16】组 header 永不覆盖本组内容（above / below 两种放置 + 位移钳制）──
// 用户报的缺陷：把 header 拖到第 2 行再往上拖，header 跳进框内盖住本组内容第一行，
// 且越界后整条手势被拒绝（连左右都拖不动）。两条根因分别由「放置」与「钳制」根治。

// 1) header 高度 → 组框 row 下限（领域层零 UI 依赖，高度由调用方注入）。
assert.equal(planGroupHeaderMinRow(28, GRID), 2, '缺省格 24px 高、header 28px ⇒ 至少 2 行')
assert.equal(planGroupHeaderMinRow(28, { width: 30, height: 28 }), 1, 'header 恰好一格高 ⇒ 1 行')
assert.equal(planGroupHeaderMinRow(28, { width: 30, height: 40 }), 1, '格子比 header 高 ⇒ 1 行')
assert.equal(planGroupHeaderMinRow(0, GRID), 0, 'header 高度为 0 ⇒ 不设下限')
assert.equal(planGroupHeaderMinRow(28, { width: 30, height: 0 }), 0, '脏格子尺寸 ⇒ 不设下限（不产生 Infinity）')
assert.equal(planGroupHeaderMinRow(Number.NaN, GRID), 0, '脏 header 高度 ⇒ 不设下限')

// 1b) 【方案 3】显示框 = 落盘 frame 向上扩标题行；**落盘语义一个字节都不变**。
// 标题区**恒占 1 行**（不再按 header 本体 28px 算成 2 行）：本体由渲染层 clamp 进标题区。
assert.equal(planGroupHeaderBandRows(GRID), 1, '缺省格 24px ⇒ 标题区恒占 1 行（不是 2 行）')
assert.equal(planGroupHeaderBandRows({ width: 30, height: 40 }), 1, '格子更高也仍是 1 行')
assert.equal(planGroupHeaderBandRows({ width: 30, height: 10 }), 1, '格子更矮也仍是 1 行')
assert.equal(planGroupHeaderBandRows({ width: 30, height: 0 }), 0, '脏格子尺寸 ⇒ 不扩行、不设下限')
assert.equal(planGroupHeaderBandHeight(GRID), 24, '标题区高度 = 1 行 × 格高')
assert.equal(planGroupHeaderBandHeight({ width: 30, height: 0 }), 0, '脏格子 ⇒ 标题区高度 0（不产生 NaN）')
assert.deepEqual(planGroupDisplayFrame({ col: 2, row: 5, columns: 4, rows: 3 }, 1),
  { col: 2, row: 4, columns: 4, rows: 4 }, '标题区 1 行：显示框向上扩 1 行')
assert.deepEqual(planGroupDisplayFrame({ col: 2, row: 5, columns: 4, rows: 3 }, 2),
  { col: 2, row: 3, columns: 4, rows: 5 }, '显示框向上扩 2 行：col / columns 不变，行数补上标题行')
assert.deepEqual(planGroupDisplayFrame({ col: 0, row: 0, columns: 4, rows: 3 }, 2),
  { col: 0, row: 0, columns: 4, rows: 3 }, '成员贴世界原点（row < headerRows）⇒ 退回落盘 frame，标题走 below 兜底，绝不产生负 row')
assert.deepEqual(planGroupDisplayFrame({ col: 0, row: 1, columns: 4, rows: 3 }, 2),
  { col: 0, row: 1, columns: 4, rows: 3 }, 'row 差一行也不够整条标题 ⇒ 同样不扩（不出现半行标题区）')
assert.deepEqual(planGroupDisplayFrame({ col: 0, row: 3, columns: 2, rows: 2 }, 0),
  { col: 0, row: 3, columns: 2, rows: 2 }, 'headerRows = 0 ⇒ 显示框恒等于落盘 frame（老调用点口径不变）')
assert.deepEqual(planGroupDisplayFrame({ col: 0, row: 3, columns: 2, rows: 2 }, Number.NaN),
  { col: 0, row: 3, columns: 2, rows: 2 }, '脏 headerRows ⇒ 不扩，不产生 NaN 矩形')
// 整格等价性：两个真源不会分叉（渲染层用「显示框是否扩行」，领域层另有 planGroupHeaderPlacement）。
// 标题区口径（调用点实际用的就是这一组）：恒 1 行、分界 = 标题区高度。
for (const grid of [GRID, { width: 30, height: 28 }, { width: 30, height: 40 }, { width: 30, height: 10 }]) {
  for (const row of [0, 1, 2, 5]) {
    const rows = planGroupHeaderBandRows(grid)
    const frame = { col: 0, row, columns: 2, rows: 2 }
    const extended = planGroupDisplayFrame(frame, rows)
    const placement = planGroupHeaderPlacement(
      groupFramePixels(frame, grid).y,
      planGroupHeaderBandHeight(grid),
    )
    assert.equal(extended.row !== frame.row, placement === 'above',
      `标题区口径下「显示框扩行」必须与 placement === above 恒等价（row=${row}, grid.height=${grid.height}）`)
  }
}
for (const [row, grid] of [[0, GRID], [1, GRID], [2, GRID], [5, GRID], [0, { width: 30, height: 28 }], [1, { width: 30, height: 28 }]]) {
  const rows = planGroupHeaderMinRow(28, grid)
  const frame = { col: 0, row, columns: 2, rows: 2 }
  const extended = planGroupDisplayFrame(frame, rows)
  const placement = planGroupHeaderPlacement(groupFramePixels(frame, grid).y, 28)
  assert.equal(extended.row !== frame.row, placement === 'above',
    `整格前提下「显示框扩行」必须与 planGroupHeaderPlacement === above 恒等价（row=${row}, grid.height=${grid.height}）`)
}
// 命中面：标题区算「组的一部分」；缺省 headerRows = 0 时口径与旧实现完全一致。
// 落盘 frame = row 4~5（y 96~144）；显示框（headerRows = 2）= row 2~5（y 48~144）。
// 取 y = 60：落在标题区内、落盘 frame 之外。
const hitGroups = { g: { id: 'g', name: 'G', frame: { col: 0, row: 4, columns: 4, rows: 2 } } }
assert.equal(resolveGroupAtPoint({ x: 10, y: 60 }, hitGroups, GRID), undefined,
  '缺省 headerRows = 0：标题区（row 2~3）不算组内')
assert.equal(resolveGroupAtPoint({ x: 10, y: 60 }, hitGroups, GRID, 2), 'g',
  '传 headerRows = 2：标题区算组内（scoped 落点 / hover / 选中模态都按显示框判定）')
assert.equal(isPointInsideGroup({ x: 10, y: 60 }, hitGroups.g, GRID, 2), true,
  '选中模态的命中面同样用显示框：标题区也在蒙版范围内')
assert.equal(isPointInsideGroup({ x: 10, y: 60 }, hitGroups.g, GRID), false,
  '缺省 headerRows = 0 时命中面仍是落盘 frame（老调用点不受影响）')
assert.ok(nodeGroupsSrc.includes('export function planGroupDisplayFrame'),
  '显示框派生必须是领域层纯函数：渲染 / 手势 / hover 不得各写一份')

// 2) 位移钳制：逐轴停住，另一轴照常跟手；尺寸一个都不改。
const shiftFrames = [{ col: 3, row: 4, columns: 16, rows: 6 }]
assert.deepEqual(clampGroupShiftDelta(shiftFrames, -10, 0), { dCol: -3, dRow: 0 },
  '向左越界只钳 col：组停在左边界，上下照常跟手（旧的「整条拒绝」会连上下都拖不动）')
assert.deepEqual(clampGroupShiftDelta(shiftFrames, 0, -10, 2, shiftFrames[0]), { dCol: 0, dRow: -2 },
  '被拖的组不得低于 header 下限：row 4 → 最低 row 2')
assert.deepEqual(clampGroupShiftDelta(shiftFrames, 0, 0, 2, shiftFrames[0]), { dCol: 0, dRow: 0 },
  '零位移必须原样返回：钳制只收不放，绝不能把组强行往下推')
assert.deepEqual(clampGroupShiftDelta([{ col: 0, row: 0, columns: 2, rows: 2 }], 0, -5, 2, { col: 0, row: 0, columns: 2, rows: 2 }),
  { dCol: 0, dRow: 0 },
  '已经低于下限的历史组（成员贴世界原点）不得被强行下推，只是不许继续往上')
assert.deepEqual(clampGroupShiftDelta([
  { col: 5, row: 6, columns: 2, rows: 2 },
  { col: 2, row: 3, columns: 2, rows: 2 },
], 0, -10, 2, { col: 5, row: 6, columns: 2, rows: 2 }), { dCol: 0, dRow: -3 },
  '后代子组也不得越过世界原点：钳到最靠上的那个后代')
assert.deepEqual(clampGroupShiftDelta(shiftFrames, 2.4, -1.6), { dCol: 2, dRow: -2 },
  '小数位移先取整再钳制（格数必须是整数）')
assert.deepEqual(clampGroupShiftDelta(shiftFrames, Number.NaN, Number.NaN), { dCol: 0, dRow: 0 },
  '脏位移按 0 处理，不产生 NaN 坐标')
assert.deepEqual(clampGroupShiftDelta([], 3, 4), { dCol: 3, dRow: 4 }, '空框集合不钳制')
assert.deepEqual(shiftGroupFrame({ col: 1, row: 2, columns: 3, rows: 4 }, -1, -2),
  { col: 0, row: 0, columns: 3, rows: 4 }, '钳制后的位移喂给 shiftGroupFrame 不得再返回 null')

// 3) 静态接线：放置在渲染层，钳制在手势层 + 写回层（写回层是权威）。
const groupHeaderSrc = await readSrc('src/features/graph/GraphCanvas/group/GroupHeader.tsx')
const groupGestureSrc = await readSrc('src/features/graph/GraphCanvas/group/useGroupGesture.ts')
const groupOpsSrc2 = await readSrc('src/hooks/useGraph/groupOperations.ts')
const groupHeaderStateSrc2 = await readSrc('src/features/graph/GraphCanvas/group/useGroupHeaderState.ts')
assert.ok(groupHeaderSrc.includes('placement: GroupHeaderPlacement')
  && !stripComments(groupHeaderSrc).includes('planGroupHeaderPlacement(')
  && groupHeaderSrc.includes('frame.y + frame.height'),
  '【方案 3】header 不再自己判定放置：placement 由编排层按显示框算好传入（唯一真源在渲染层 resolveDisplay）；下方兜底分支仍在')
assert.ok(groupHeaderSrc.includes('data-tm-group-header-placement={placement}'),
  'placement 必须打到 DOM 上：门禁与调试都要能断言 header 到底画在哪一侧')
assert.ok(!stripComments(groupHeaderSrc).includes('headerTop'),
  '旧的 headerTop 口径（框外上方 / 贴顶回退框内）必须彻底删除，不留第二份标题定位')
assert.ok(framesSrc.includes('planGroupDisplayFrame(')
  && framesSrc.includes('planGroupHeaderBandRows(grid)'),
  '边框 / 角手柄 / 拖入高亮 / header 必须统一用显示框（planGroupDisplayFrame），标题行数走 planGroupHeaderBandRows（恒 1 行）')
assert.ok(headerSrc.includes('const bodyHeight = above ? Math.min(GROUP_HEADER_HEIGHT, bandHeight) : GROUP_HEADER_HEIGHT'),
  'above 的 header 本体必须 clamp 到标题区高度：标题区只有 1 行，28px 本体溢出会压住成员第一行')
assert.ok(headerSrc.includes('height={bodyHeight}') && headerSrc.includes('height: bodyHeight,'),
  'NodeHeader 与其包裹层都用 clamp 后的 bodyHeight，不留第二份 28px 口径')
assert.ok(framesSrc.includes('onStartResize(event, group.id, corner, cells)'),
  '拉框手势必须继续喂**落盘 frame**：dRow / dCol 语义与写回层不变（显示框只存在于渲染 / 命中层）')
assert.ok(framesSrc.includes('resolveDisplay(') && framesSrc.includes('headerPlacements?.get('),
  '显示框派生必须收敛成渲染层唯一一处 resolveDisplay：边框 / header / 选中蒙版不各算各的')
assert.ok(pointerTargetSrc.split('context.headerRows ?? 0').length - 1 >= 2
  && pointerTargetSrc.includes('isPointInsideGroup(context.flowPoint, selected, context.grid, context.headerRows ?? 0)')
  && pointerTargetSrc.includes('resolveGroupAtPoint('),
  '落点分发必须按显示框判定（标题区也算「组的一部分」）：scoped 选组与 selected 模态两处命中面都要传 headerRows，才与视觉一致')
assert.ok(groupGestureSrc.includes('planGroupHeaderBandRows(grid)')
  && groupGestureSrc.includes('clampGroupShiftDelta('),
  '手势层必须用标题区行数（恒 1 行）+ 位移钳制：预览与落点高亮不能与写回层分叉')
assert.ok(groupGestureSrc.includes('resolveGroupRowFloor(base.row, grid)'),
  '拉框上边也不得越过标题区下限（否则拉框途中标题区会被推到世界原点之外）')
assert.ok(groupOpsSrc2.includes('planGroupHeaderBandRows(grid)')
  && groupOpsSrc2.includes('clampGroupShiftDelta('),
  '写回层必须是钳制的权威：手势层漏钳也由它兜住')
assert.ok(groupOpsSrc2.includes('const rowFloor = group.frame.row >= minRow ? minRow : 0'),
  '改组矩形同样要守住标题区下限（且历史组不强行下推）')
assert.ok(!groupOpsSrc2.includes('Math.round(dCol) * grid.width'),
  '节点位移必须用钳制后的格数：旧口径会让节点与组框错位')
assert.ok(groupHeaderStateSrc2.includes('flow.y - GROUP_HEADER_HEIGHT')
  && groupHeaderStateSrc2.includes('planGroupHeaderBandHeight(latest.grid)'),
  'hover 命中面必须覆盖框外下方的 header，但**只对真正下方放置的组**生效（否则指针在任意组下沿外一个 header 高度内都会把隐藏态 header 凭空浮出来）；判定与渲染层共用同一真源（分界 = 标题区高度）')

// 4) 【2026-12-16】成员节点也必须纳入位移钳制：归属是显式真源、与矩形互不派生，
//    「成员一定在框内」不是硬不变量（AI 写 groupId / 老档脏数据 / 跨房间迁移中间态都能打破它）。
assert.deepEqual(clampGroupShiftDelta([
  { col: 5, row: 6, columns: 2, rows: 2 },
  { col: 1, row: 1, columns: 1, rows: 1 },
], 0, -10, 2, { col: 5, row: 6, columns: 2, rows: 2 }), { dCol: 0, dRow: -1 },
  '成员节点比组框更靠左上时，节点才是真正的边界：只钳组框会把节点推到负坐标')
assert.ok(groupOpsSrc2.includes('baselineNodeCells') && groupOpsSrc2.includes('...session.baselineNodeCells'),
  '写回层必须把成员节点格矩形并入钳制参与框')
assert.ok(groupOpsSrc2.includes('baselineNodeCells.push(nodeCellRect({'),
  '成员节点格矩形必须在 beginGroupMove 冻结（与组框 baseline 同源）')
assert.ok(groupGestureSrc.includes('startShiftFrames') && groupGestureSrc.includes('nodeCellRect(node, grid)'),
  '手势层的预览钳制必须与写回层同源（组框 + 后代组 + 成员节点），否则高亮与落点会分叉')
assert.ok(groupOpsSrc2.includes('const baselineNodeCells: GroupCellRect[] = []'),
  '会话结构必须显式声明成员节点格矩形，不靠临时变量')

// 5) 【2026-12-16 P4】header 放置必须在拖拽 / 拉框会话期间冻结：历史组（header 在框外下方）
//    被往下拖到上方有空间的位置时，header 不会在拖拽途中从框外下方瞬移到框外上方
//    （跳变 = 框高 + header 高，用户看到的是「拖着拖着内容第一行突然消失」）。
assert.equal(planGroupHeaderPlacement(48, 28), 'above', '组框上方有画布空间 ⇒ header 画在框外上方')
assert.equal(planGroupHeaderPlacement(28, 28), 'above', '恰好一个 header 高度也算放得下（边界含等号，与旧口径一致）')
assert.equal(planGroupHeaderPlacement(24, 28), 'below', '缺省格 row 1 ⇒ 上方放不下 ⇒ 画在框外下方')
assert.equal(planGroupHeaderPlacement(0, 28), 'below', '组框贴世界原点 ⇒ 画在框外下方')
assert.equal(planGroupHeaderPlacement(Number.NaN, 28), 'below', '脏 frame.y 一律 below（与旧真值表一致）')
assert.equal(planGroupHeaderPlacement(48, Number.NaN), 'below', '脏 header 高度一律 below（与旧真值表一致）')
assert.ok(!stripComments(groupHeaderSrc).includes('placementOverride')
  && framesSrc.includes('headerPlacements?.get(group.id)')
  && framesSrc.includes('frozen ?? (extended.row !== cells.row'),
  '渲染层必须优先用会话冻结的放置，缺省才按显示框是否扩行现算；header 自己不接收第二份 override 口径')
assert.ok(groupGestureSrc.includes('freezeHeaderPlacements(')
  && groupGestureSrc.includes('planGroupHeaderPlacement(groupFramePixels(frame, grid).y, bandHeight)')
  && groupGestureSrc.includes('planGroupHeaderBandHeight(grid)'),
  '冻结值必须由唯一真源在会话开始时算一次（分界 = 标题区高度），不另写第二份判定')
assert.ok(groupGestureSrc.includes('startPlacements: freezeHeaderPlacements(lineageIds, startGroups, grid)'),
  '拖组必须在会话开始时冻结本组 + 全部后代组的放置（后代组同样会随父组移动）')
assert.ok(groupGestureSrc.includes('setHeaderPlacements(session.startPlacements)'),
  '真正开始拖动（越过阈值）时才把冻结值交给渲染层：单击不该产生任何额外渲染')
assert.ok(groupGestureSrc.includes('startPlacements: frozen') && groupGestureSrc.includes('setHeaderPlacements(frozen)'),
  '拉框同样要冻结：往上 / 往下改上边时 header 不会在途中翻转')
assert.ok(groupGestureSrc.split('setHeaderPlacements(null)').length - 1 >= 3,
  '会话收口必须清空冻结（finishSession / cancelActiveSession / 卸载兜底三处），否则松手后 header 永远停在旧放置')
assert.ok(groupHeaderStateSrc2.includes('latest.headerPlacements?.get(below)'),
  'hover 命中面必须尊重同一份冻结：否则会话期间 header 画在下方、hover 却按上方探')

// 6) 【2026-12-16 P5】写回层拒绝（脏 baseline 矩形 ⇒ shiftGroupFrame 返回 null）时整条手势作废：
//    旧实现忽略返回值继续拖，松手仍 endGroupMove() 提交一条「什么都没变」的撤销记录。
assert.ok(groupGestureSrc.includes('if (!graphRef.current.applyGroupMove(dCol, dRow)) {')
  && groupGestureSrc.includes('cancelActiveSession()'),
  'applyGroupMove 返回 false 时必须整条手势作废（cancelGroupMove 回到起点、不产生历史），不得继续拖到松手提交空历史')
assert.ok(!/graphRef\.current\.applyGroupMove\(dCol, dRow\)\s*\n\s*\}/.test(stripComments(groupGestureSrc)),
  'applyGroupMove 的返回值不得被丢弃')

// ───────────── 【2026-12-17】全局「编组样式」预设（单例模板，不可删除只能编辑） ─────────────

const [
  groupStyleSrc, normalizeConfigSrc2, storageServiceSrc, configServiceSrc,
  uiStoreSrc, settingsPanelSrc, groupStyleSettingsSrc, groupStyleHookSrc,
] = await Promise.all([
  readSrc('src/domain/style/groupStyleTemplate.ts'),
  readSrc('src/core/storage/normalizeConfig.ts'),
  readSrc('src/core/storage/service.ts'),
  readSrc('src/application/config/configService.ts'),
  readSrc('src/stores/graphUiStore.ts'),
  readSrc('src/features/graph/GraphPage/components/CanvasSettingsPanel.tsx'),
  readSrc('src/features/graph/GraphPage/components/CanvasGroupStyleSettings.tsx'),
  readSrc('src/features/graph/GraphPage/model/useGroupStyleTemplate.ts'),
])

const {
  GROUP_STYLE_TEMPLATE_ID,
  GROUP_STYLE_TEMPLATE_NAME,
  GROUP_STYLE_THEME_COLOR,
  GROUP_BORDER_THEME_VAR,
  GROUP_HEADER_THEME_VAR,
  DEFAULT_GROUP_STYLE,
  normalizeGroupStyle,
  normalizeGroupStyleTemplate,
  cloneDefaultGroupStyleTemplate,
  updateGroupStyleTemplate,
  resolveGroupAppearance,
  resolveGroupFrameLineWidths,
  resolveGroupColor,
} = await loadBundled('../src/domain/style/groupStyleTemplate.ts')

// 1) 单例预设：id / name / builtin 恒为内置值，落盘里写什么都改不了（不可删除、不可改名）。
const defaultTemplate = cloneDefaultGroupStyleTemplate()
assert.equal(defaultTemplate.id, GROUP_STYLE_TEMPLATE_ID, '模板 id 必须是固定单例 id')
assert.equal(defaultTemplate.name, '编组样式', '模板名称必须是「编组样式」')
assert.equal(defaultTemplate.builtin, true, '模板必须标记为内置预设（不可删除）')
const tampered = normalizeGroupStyleTemplate({ id: 'x', name: 'y', builtin: false, style: { borderWidth: 2 } })
assert.equal(tampered.id, GROUP_STYLE_TEMPLATE_ID, '落盘里的 id 一律被忽略：单例预设不可改名 / 换 id')
assert.equal(tampered.name, GROUP_STYLE_TEMPLATE_NAME, '落盘里的名称一律被忽略')
assert.equal(tampered.builtin, true, '落盘里的 builtin 一律被忽略')
assert.equal(tampered.style.borderWidth, 2, '只有 style 会被读回')
assert.ok(!groupStyleSrc.includes('deleteGroupStyleTemplate') && !groupStyleSrc.includes('renameGroupStyleTemplate'),
  '单例预设不得提供删除 / 改名入口：只能编辑与恢复默认')

// 2) 脏值一律回落默认（老档零跳变）。
const dirtyGroupStyle = normalizeGroupStyle({
  frameStyle: 'nope', borderColor: 'red', borderWidth: 99, headerFontSize: 'a',
  headerColor: 12, headerFontWeight: 'x', headerFontStyle: 'y', headerTextAlign: 'up',
})
assert.equal(dirtyGroupStyle.frameStyle, DEFAULT_GROUP_STYLE.frameStyle, '未知边框样式回落默认')
assert.equal(dirtyGroupStyle.borderColor, GROUP_STYLE_THEME_COLOR, '非法颜色回落「跟随主题」（不得写死色值）')
assert.equal(dirtyGroupStyle.headerColor, GROUP_STYLE_THEME_COLOR, '非法标题色回落「跟随主题」')
assert.equal(dirtyGroupStyle.headerFontSize, DEFAULT_GROUP_STYLE.headerFontSize, '非数字字号回落默认')
assert.equal(dirtyGroupStyle.headerFontWeight, 'normal', '非法字重回落默认')
assert.equal(dirtyGroupStyle.headerFontStyle, 'normal', '非法字形回落默认')
assert.equal(dirtyGroupStyle.headerTextAlign, 'left', '非法对齐回落默认（左对齐 = 改造前表现）')
assert.equal(dirtyGroupStyle.borderWidth, 4, '数值越界按上限钳制（不是回落默认）')
assert.equal(normalizeGroupStyle({ borderWidth: 0 }).borderWidth, 1, '边框宽钳到下限')
assert.equal(normalizeGroupStyle({ headerFontSize: 99 }).headerFontSize, 16, '标题字号钳到上限（标题区恒 1 行）')
assert.deepEqual(normalizeGroupStyleTemplate(normalizeGroupStyleTemplate(defaultTemplate)), defaultTemplate,
  '模板归一化幂等')

// 3) 颜色：默认跟随主题变量（与改造前逐像素一致），自定义色原样输出。
assert.equal(resolveGroupColor(GROUP_STYLE_THEME_COLOR, GROUP_BORDER_THEME_VAR), GROUP_BORDER_THEME_VAR,
  'theme 必须换回主题变量，否则深浅主题下组框会失配')
assert.equal(resolveGroupColor('#123456', GROUP_BORDER_THEME_VAR), '#123456', '自定义色原样输出')

// 4) 线宽：默认基准 1 ⇒ 与历史常量逐像素一致；任何取值都不得超出边框带（线宽全部向内）。
const doubleDefault = resolveGroupFrameLineWidths('double', 1)
assert.equal(doubleDefault.outer, NODE_GROUP_FRAME_OUTER_WIDTH, '双线外线默认必须等于历史常量')
assert.equal(doubleDefault.inner, NODE_GROUP_FRAME_INNER_WIDTH, '双线内线默认必须等于历史常量')
const solidDefault = resolveGroupFrameLineWidths('solid', 1)
assert.equal(solidDefault.outer, NODE_GROUP_FRAME_INNER_WIDTH, '单线默认必须等于历史常量（1.5）')
assert.equal(solidDefault.inner, 0, '单线不画内线')
for (const width of [1, 2, 3, 4]) {
  const double = resolveGroupFrameLineWidths('double', width)
  assert.ok(double.outer + NODE_GROUP_FRAME_DOUBLE_GAP + double.inner <= NODE_GROUP_FRAME_BAND,
    `双线总厚度（基准 ${width}）必须落在边框带内：线宽全部向内，超出就会压到成员第一行`)
  assert.ok(resolveGroupFrameLineWidths('solid', width).outer <= NODE_GROUP_FRAME_BAND,
    `单线厚度（基准 ${width}）必须落在边框带内`)
}

// 5) 解析：模板给默认，组表显式 frameStyle 覆盖。
const resolvedDefault = resolveGroupAppearance(defaultTemplate, null)
assert.equal(resolvedDefault.frameStyle, 'double', '缺省跟随模板边框样式')
assert.equal(resolvedDefault.frameStyleExplicit, false, '组表无显式值时必须标记为「跟随模板」')
assert.equal(resolvedDefault.borderColor, GROUP_BORDER_THEME_VAR, '默认边框色跟随主题')
assert.equal(resolvedDefault.headerColor, GROUP_HEADER_THEME_VAR, '默认标题色跟随主题')
assert.equal(resolvedDefault.headerFontSize, 10, '默认标题字号必须等于改造前的 --font-size-xs（10px）')
assert.equal(resolvedDefault.headerTextAlign, 'left', '默认标题左对齐（与改造前一致）')
const solidTemplate = updateGroupStyleTemplate(defaultTemplate, { frameStyle: 'solid' })
assert.equal(resolveGroupAppearance(solidTemplate, {}).frameStyle, 'solid', '组表缺省 ⇒ 跟随模板')
const overridden = resolveGroupAppearance(solidTemplate, { frameStyle: 'double' })
assert.equal(overridden.frameStyle, 'double', '组表显式值必须优先于模板（组级覆盖）')
assert.equal(overridden.frameStyleExplicit, true, '显式值必须标记为非跟随')

// 6) 落盘链路：字段白名单铁律 —— 漏一环就是「界面改了、刷新变回去」。
assert.ok(normalizeConfigSrc2.includes('groupStyleTemplate: normalizeGroupStyleTemplate(c.groupStyleTemplate)'),
  'normalizeConfig 必须显式重建 groupStyleTemplate（字段白名单铁律）')
assert.ok(storageServiceSrc.includes('nextConfig.groupStyleTemplate = config.groupStyleTemplate'),
  'writeConfig 必须显式透传 groupStyleTemplate（单例对象不能被浅合并吞掉）')
assert.ok(configServiceSrc.includes('graphUi.setGroupStyleTemplate(normalizeGroupStyleTemplate(config.groupStyleTemplate))'),
  'hydrate 必须把模板灌进 graphUiStore')
assert.ok(uiStoreSrc.includes('groupStyleTemplate: cloneDefaultGroupStyleTemplate()')
  && uiStoreSrc.includes('setGroupStyleTemplate'),
  '运行时镜像必须有初始值与 setter')
assert.ok(groupStyleHookSrc.includes('storage.writeConfig({ groupStyleTemplate: next })')
  && groupStyleHookSrc.includes('setGroupStyleTemplate(previous)'),
  'UI 写入口必须先改运行时再写盘，失败回滚')

// 7) 配置入口：只有编辑 / 恢复默认，没有删除。
assert.ok(settingsPanelSrc.includes('<CanvasGroupStyleSettings />') && settingsPanelSrc.includes('id="groupStyle"'),
  '画布设置必须挂出「编组样式」分区')
assert.ok(groupStyleSettingsSrc.includes('data-tm-group-style-settings')
  && groupStyleSettingsSrc.includes('data-tm-group-style-restore')
  && !/data-tm-group-style-delete/.test(groupStyleSettingsSrc),
  '面板只能编辑 / 恢复默认，不得出现删除入口')

// 8) 渲染层与菜单必须真的消费模板。
assert.ok(framesSrc.includes('resolveGroupAppearance(groupStyleTemplate, group)'),
  '组框外观必须走模板解析唯一入口，不得在组件里各算各的')
assert.ok(framesSrc.includes('headerFontSize={appearance.headerFontSize}')
  && framesSrc.includes('headerTextAlign={appearance.headerTextAlign}'),
  '标题外观必须由编排层解析后传入 header（header 自己不读 store）')
assert.ok(framesSrc.includes('data-tm-group-menu-style-follow') && framesSrc.includes('onFollowTemplate'),
  '组菜单必须提供「跟随模板」入口，否则显式覆盖无法撤销')

console.log('NODE_GROUPS_VERIFIED  矩形与归属双真源 / 显式单父 / 显式父子链与环检测 / 三种写入动作 / 拖出解除 / 最小框钳制 / 组不进 children / 组表进 undo / 六处白名单 / 落点→组选择层级 / 三级状态机真跑 / Space 让出 xyflow 平移 / 拖入高亮与落盘同源 / 浅主题色蒙版 / click 穿透根治 / 组 header 统一两段式（复用 NodeHeader·缺省常驻·showHeader 可隐藏·角手柄优先·几何 hover 单例）/ 模块拆分与性能契约 / 拖组事务真跑（取消零历史·松手一条·零位移可撤销）/ 整组移动到房间（显式归属展开·组定义同事务迁移·悬空父指针摘掉·撤销恢复）/ 嵌套子组随父组一起移动（后代 BFS 真跑·层级指针保留）/ header 永不覆盖本组内容（above·below 两种放置 + 逐轴位移钳制 + header 行下限）/ 【方案 3】标题进显示框（落盘 frame 语义零改动·显示框纯派生·整格等价性·命中面含标题区）/ header 放置会话期冻结（拖拽途中不翻转）+ 写回拒绝即整条手势作废（不提交空历史）/ 【编组样式】全局单例预设（不可删除只能编辑·默认零跳变·线宽不超边框带·组级显式覆盖优先·落盘白名单全链路）')
