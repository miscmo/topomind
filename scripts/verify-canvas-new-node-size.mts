/**
 * 「新建节点默认占格按画布独立设置」验证（2026-12-10）。
 *
 * 跑法：npm run verify:canvas:new-node-size
 *
 * 契约：
 *  - 规则真源是零 import 的纯领域层，房间键与 roomProfiles / roomCanvasPanModes /
 *    roomCanvasRulers 严格同源；脏值丢弃该房间记录并回落全局默认，绝不写 0 格；
 *  - 单位恒为格数（columns / rows），像素由目标房间自己的格子换算；
 *  - `_config.json` 字段白名单五处（types / normalizeConfig / writeConfig /
 *    hydrate / store）一处都不能漏，漏一处就是「改了刷新又变回去」；
 *  - 新建节点唯一入口必须先读房间级再回落全局；左栏设置必须真写盘。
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
  NEW_NODE_CELLS_MIN, NEW_NODE_CELLS_MAX,
  normalizeNewNodeCells, normalizeRoomNewNodeSizes, resolveRoomNewNodeCells,
} = await loadBundled('../src/domain/graph/roomNodeSize.ts')
const { gridCellsToDimensions } = await loadBundled('../src/domain/graph/canvasGrid.ts')

// ---- 1) 纯函数：单条记录归一化 ----
assert.deepEqual([NEW_NODE_CELLS_MIN, NEW_NODE_CELLS_MAX], [1, 32], '占格区间与全局默认同口径')
assert.deepEqual(normalizeNewNodeCells({ columns: 6, rows: 4 }), { columns: 6, rows: 4 })
assert.deepEqual(normalizeNewNodeCells({ width: 6, height: 4 }), { columns: 6, rows: 4 },
  '兼容全局 DefaultNodeSize 的历史字段名')
assert.deepEqual(normalizeNewNodeCells({ columns: 2.4, rows: 3.6 }), { columns: 2, rows: 4 }, '就近取整')
assert.deepEqual(normalizeNewNodeCells({ columns: 0, rows: -5 }), { columns: 1, rows: 1 }, '越界夹到 1 格')
assert.deepEqual(normalizeNewNodeCells({ columns: 999, rows: 999 }), { columns: 32, rows: 32 }, '上限 32 格')
for (const raw of [null, undefined, [], 'x', 42, {}, { columns: 3 }, { rows: 3 },
  { columns: Number.NaN, rows: 3 }, { columns: '4', rows: 3 }]) {
  assert.equal(normalizeNewNodeCells(raw), null, `脏值 ${JSON.stringify(raw)} 整条丢弃`)
}

// ---- 2) 房间映射：丢空键 / 丢脏记录 / 幂等 ----
for (const raw of [null, undefined, [], 'x', 42]) {
  assert.deepEqual(normalizeRoomNewNodeSizes(raw), {}, `脏值 ${String(raw)} 归一化为空`)
}
assert.deepEqual(
  normalizeRoomNewNodeSizes({ 'room-a': { columns: 6, rows: 4 }, 'room-b': { columns: 1, rows: 1 },
    'room-c': { columns: 'x', rows: 2 }, '': { columns: 2, rows: 2 } }),
  { 'room-a': { columns: 6, rows: 4 }, 'room-b': { columns: 1, rows: 1 } },
  '只保留合法记录与非空房间键',
)
const once = normalizeRoomNewNodeSizes({ 'room-a': { columns: 6, rows: 4 } })
assert.deepEqual(normalizeRoomNewNodeSizes(once), once, '归一化幂等')

// ---- 3) 房间之间不串味；没有记录回落全局（返回 null）----
assert.deepEqual(resolveRoomNewNodeCells({ 'room-a': { columns: 6, rows: 4 } }, 'room-a'), { columns: 6, rows: 4 })
assert.equal(resolveRoomNewNodeCells({ 'room-a': { columns: 6, rows: 4 } }, 'room-b'), null,
  '别的画布不受影响')
assert.equal(resolveRoomNewNodeCells(undefined, 'room-a'), null, '旧档没有该字段 → 回落全局默认')
assert.equal(resolveRoomNewNodeCells({ 'room-a': { columns: 6, rows: 4 } }, ''), null, '空 roomKey 保守回落')

// ---- 4) 单位恒为格数：像素由目标房间自己的格子换算 ----
const bigGrid = { width: 40, height: 32 }
assert.deepEqual(gridCellsToDimensions({ columns: 6, rows: 4 }), { width: 180, height: 96 })
assert.deepEqual(gridCellsToDimensions({ columns: 6, rows: 4 }, bigGrid), { width: 240, height: 128 },
  '换格子尺寸后新节点自动跟着变，且仍是整数格')

// ---- 5) 源码接线契约 ----
const [sizeSrc, hookSrc, crudSrc, cardModelSrc, uiStoreSrc, typesSrc, normalizeSrc,
  serviceSrc, configSrc, panelSrc, settingsSrc, verifyAllSrc] = await Promise.all([
    readSrc('src/domain/graph/roomNodeSize.ts'),
    readSrc('src/hooks/useActiveRoomNewNodeCells.ts'),
    readSrc('src/hooks/useGraph/nodeCrudOperations.ts'),
    readSrc('src/features/graph/GraphCanvas/nodes/KnowledgeCard/model/useKnowledgeCardModel.ts'),
    readSrc('src/stores/graphUiStore.ts'),
    readSrc('src/core/storage/types.ts'),
    readSrc('src/core/storage/normalizeConfig.ts'),
    readSrc('src/core/storage/service.ts'),
    readSrc('src/application/config/configService.ts'),
    readSrc('src/features/graph/GraphPage/components/CanvasSettingsPanel.tsx'),
    readSrc('src/features/graph/GraphPage/components/CanvasNewNodeSizeSettings.tsx'),
    readSrc('scripts/verify-all.mjs'),
  ])

assert.ok(!/^import /m.test(sizeSrc), 'roomNodeSize.ts 必须是零 import 的纯领域层')

// 字段白名单铁律：漏一处就会让「每个画布独立设置」写进 _config.json 后读不回来。
for (const [name, src] of [
  ['graphUiStore', uiStoreSrc], ['VaultConfig', typesSrc], ['normalizeConfig', normalizeSrc],
  ['writeConfig', serviceSrc], ['hydrate', configSrc],
] as const) {
  assert.ok(src.includes('roomNewNodeSizes'), `${name} 必须显式透传 roomNewNodeSizes`)
}
assert.ok(uiStoreSrc.includes('normalizeRoomNewNodeSizes(roomNewNodeSizes)'), 'store setter 归一化')
assert.ok(uiStoreSrc.includes('roomNewNodeSizes: {}'), 'store 初始值为空映射')
assert.ok(normalizeSrc.includes('normalizeRoomNewNodeSizes(c.roomNewNodeSizes)'), '归一化读盘')
assert.ok(configSrc.includes('normalizeRoomNewNodeSizes(config.roomNewNodeSizes)'), 'hydrate')
assert.ok(serviceSrc.includes('if (config.roomNewNodeSizes !== undefined)')
  && serviceSrc.includes('nextConfig.roomNewNodeSizes = config.roomNewNodeSizes'),
  'writeConfig 必须显式透传字段')

// 新建节点唯一入口：本画布优先，全局兜底。
assert.ok(crudSrc.includes('getRoomNewNodeCells(roomPath) ?? useGraphUiStore.getState().defaultNodeSize'),
  '新建节点必须先读本画布独立设置，缺省回落全局默认')
assert.ok(crudSrc.includes('gridCellsToDimensions(cells, getRoomGrid(roomPath))'),
  '像素必须用目标房间自己的格子换算')
// 未测量节点的兜底尺寸同源，避免「设置生效但新节点先按旧尺寸闪一下」。
assert.ok(cardModelSrc.includes('useActiveRoomNewNodeCells()')
  && cardModelSrc.includes('gridCellsToDimensions(roomNewNodeCells ?? defaultNodeSize, grid)'),
  '卡片兜底尺寸必须与新建入口同源')
assert.ok(hookSrc.includes('resolveRoomNewNodeCells(map, roomPath)') && hookSrc.includes('useMemo('),
  'React 侧读取入口必须稳住引用')

// 左栏设置：真写盘 + 语义宿主 + 可恢复默认。
assert.ok(panelSrc.includes('<CanvasNewNodeSizeSettings tabId={tabId} />'), '画布设置页已挂新建节点分区')
assert.ok(settingsSrc.includes('data-tm-canvas-new-node-size-settings')
  && settingsSrc.includes('data-tm-canvas-new-node-columns')
  && settingsSrc.includes('data-tm-canvas-new-node-rows')
  && settingsSrc.includes('data-tm-canvas-new-node-size-apply')
  && settingsSrc.includes('data-tm-canvas-new-node-size-reset'),
  '设置分区必须暴露稳定语义选择器')
assert.ok(settingsSrc.includes('storage.writeConfig({ roomNewNodeSizes: next })'), '设置必须真写盘')
assert.ok(settingsSrc.includes('const roomKey = roomPath || tabId'), '房间键必须与其它房间级设置同源')
assert.ok(settingsSrc.includes('setRoomNewNodeSizes(previous)'), '写盘失败必须回滚运行时')
assert.ok(settingsSrc.includes('delete next[roomKey]'), '恢复默认必须删掉本房间记录而不是写 0')

assert.ok(verifyAllSrc.includes('verify:canvas:new-node-size'), '新门禁必须接入 npm run verify 全量链')

console.log('CANVAS_NEW_NODE_SIZE_VERIFIED  每个画布独立设置新建节点占格 / 脏值回落全局默认 / 配置白名单五处齐全 / 新建与兜底尺寸同源')
