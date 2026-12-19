/**
 * P1 专项验收：全局节点样式模板库（模型 / 预设 / CRUD / 存量迁移 / 落盘往返）。
 * 只覆盖本次改动，不跑全量回归。
 *
 * 运行：npm run verify:node:template
 */
import { readGalaxyText } from './lib/source-galaxy.mjs'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const loadBundled = async (relative: string) => {
  const entry = fileURLToPath(new URL(relative, import.meta.url))
  const bundle = await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
  })
  return import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as Promise<Record<string, any>>
}

const readSource = (relative: string) => readGalaxyText(new URL(relative, import.meta.url))

const tpl = await loadBundled('../src/domain/style/nodeStyleTemplate.ts')
const normalizeConfigMod = await loadBundled('../src/core/storage/normalizeConfig.ts')
const graphMetaMod = await loadBundled('../src/domain/graph/normalizeGraphMeta.ts')
const mapperMod = await loadBundled('../src/domain/graph/graphMapper.ts')
const builderMod = await loadBundled('../src/hooks/useGraph/graphBuilder.ts')
const gridMod = await loadBundled('../src/domain/graph/canvasGrid.ts')
const alignMod = await loadBundled('../src/domain/style/nodeTitleAlign.ts')

const {
  NODE_STYLE_TEMPLATE_PRESETS,
  NODE_APPEARANCE_KEYS,
  DEFAULT_NODE_STYLE_TEMPLATE_ID,
  cloneDefaultTemplateLibrary,
  normalizeNodeStyleTemplateLibrary,
  resolveNodeStyleTemplate,
  resolveNodeAppearance,
  createNodeStyleTemplate,
  renameNodeStyleTemplate,
  updateNodeStyleTemplateStyle,
  setDefaultNodeStyleTemplate,
  deleteNodeStyleTemplate,
  restoreNodeStyleTemplatePreset,
  planNodeStyleTemplateMigration,
  stripLegacyNodeAppearance,
  stableStyleHash,
} = tpl as Record<string, any>

const baseStyle = {
  headerFontSize: 11, bodyFontSize: 12,
  headerColor: '#475569', headerBackgroundColor: '#f8fafc',
  headerFontWeight: 'normal', headerFontStyle: 'normal',
  borderColor: '#e2e8f0', borderWidth: 1, borderRadius: 0, headerTextAlign: 'center',
}

// ── 1) 预设与默认库 ──────────────────────────────────────────────
assert.equal(NODE_STYLE_TEMPLATE_PRESETS.length, 5, '内置预设补足到 5 个')
assert.equal(NODE_APPEARANCE_KEYS.length, 10, '模板只管 10 项外观')
assert.equal(DEFAULT_NODE_STYLE_TEMPLATE_ID, 'preset-clean', '初始默认模板 = 清爽')
const defaultLibrary = cloneDefaultTemplateLibrary()
assert.equal(defaultLibrary.version, 1)
assert.equal(defaultLibrary.templates.length, 5)
assert.equal(new Set(defaultLibrary.templates.map((t: any) => t.id)).size, 5, '预设 id 唯一')
assert.equal(new Set(defaultLibrary.templates.map((t: any) => t.name)).size, 5, '预设名称唯一')
for (const preset of NODE_STYLE_TEMPLATE_PRESETS) {
  assert.equal(Object.keys(preset.style).length, 10, `${preset.name} 必须含完整 10 项外观快照`)
  assert.equal(preset.style.borderRadius, 0, '预设圆角归零，守住边框与格线重合契约')
  assert.equal(preset.builtinId, preset.id, '预设带 builtinId 以便恢复')
}
assert.equal(stableStyleHash('abc'), stableStyleHash('abc'), '签名哈希稳定')
assert.notEqual(stableStyleHash('abc'), stableStyleHash('abd'), '不同外观必须得到不同签名')

// ── 2) 归一化：字段白名单、去重、默认回落 ────────────────────────
assert.deepEqual(
  normalizeNodeStyleTemplateLibrary(undefined).templates.map((t: any) => t.id),
  NODE_STYLE_TEMPLATE_PRESETS.map((p: any) => p.id),
  '空配置首次启用自动补齐 5 个预设',
)
const dirty = normalizeNodeStyleTemplateLibrary({
  version: 99,
  defaultTemplateId: 'not-exist',
  templates: [
    { id: 'x', name: '甲', style: { headerFontSize: 20 } },
    { id: 'x', name: '甲', style: {} },
    { id: 'y', name: '甲', style: { borderWidth: 9999 } },
    null,
    { id: '', name: '空 id' },
  ],
})
assert.equal(dirty.version, 1, 'version 恒为 1')
assert.equal(dirty.templates.length, 2, '重复 / 非法 id 被丢弃')
assert.equal(dirty.defaultTemplateId, 'x', '无效默认 id 回落首个模板')
assert.notEqual(dirty.templates[0].name, dirty.templates[1].name, '重名自动加序号')
assert.equal(dirty.templates[0].style.bodyFontSize, baseStyle.bodyFontSize, 'style 缺项补齐到 10 项')
assert.equal(Object.keys(dirty.templates[0].style).length, 10)
assert.ok(dirty.templates[1].style.borderWidth <= 8, '越界数值被 clamp')
const userDeletedPreset = normalizeNodeStyleTemplateLibrary({
  templates: [{ id: 'custom', name: '我的模板', style: baseStyle }],
  defaultTemplateId: 'custom',
})
assert.equal(userDeletedPreset.templates.length, 1, '用户删掉的预设不会被归一化悄悄补回')

// ── 3) 解析：一律回落到有效模板 ──────────────────────────────────
assert.equal(resolveNodeStyleTemplate(defaultLibrary, 'preset-blue').name, '蓝调')
assert.equal(resolveNodeStyleTemplate(defaultLibrary, undefined).id, 'preset-clean', '缺省回落默认模板')
assert.equal(resolveNodeStyleTemplate(defaultLibrary, 'ghost').id, 'preset-clean', '未知 id 回落默认模板')
assert.equal(resolveNodeAppearance(defaultLibrary, 'preset-contrast').borderWidth, 2)
const customDefault = setDefaultNodeStyleTemplate(defaultLibrary, 'preset-warm')
assert.equal(customDefault.ok, true)
assert.equal(resolveNodeStyleTemplate(customDefault.library, undefined).id, 'preset-warm', '默认模板可切换')

// ── 4) CRUD 纯函数 ──────────────────────────────────────────────
const created = createNodeStyleTemplate(defaultLibrary, {
  id: 'tpl-a', name: '我的模板', style: { headerColor: '#ff0000' },
})
assert.equal(created.ok, true)
assert.equal(created.library.templates.length, 6)
assert.equal(created.library.templates.at(-1).style.headerColor, '#ff0000')
assert.equal(created.library.templates.at(-1).style.headerFontSize, 11, '新建模板补齐 10 项')
assert.equal(
  createNodeStyleTemplate(created.library, { id: 'tpl-b', name: '我的模板' }).ok,
  false,
  '禁止重名',
)
assert.equal(
  createNodeStyleTemplate(created.library, { id: 'tpl-a', name: '另一个' }).ok,
  false,
  '禁止重复 id',
)
const renamed = renameNodeStyleTemplate(created.library, 'tpl-a', '改名后')
assert.equal(renamed.ok, true)
assert.equal(renamed.library.templates.at(-1).name, '改名后')
assert.equal(renameNodeStyleTemplate(renamed.library, 'tpl-a', '蓝调').ok, false, '改成已有名称被拒')
const updated = updateNodeStyleTemplateStyle(renamed.library, 'tpl-a', { headerFontSize: 28 })
assert.equal(updated.ok, true)
assert.equal(updated.library.templates.at(-1).style.headerFontSize, 28)
assert.equal(updateNodeStyleTemplateStyle(updated.library, 'ghost', {}).ok, false, '不存在的模板不可编辑')
assert.equal(deleteNodeStyleTemplate(updated.library, defaultLibrary.defaultTemplateId).ok, false, '禁止删默认模板')
const deleted = deleteNodeStyleTemplate(updated.library, 'tpl-a')
assert.equal(deleted.ok, true)
assert.equal(deleted.library.templates.length, 5)
assert.equal(resolveNodeStyleTemplate(deleted.library, 'tpl-a').id, defaultLibrary.defaultTemplateId, '被删引用回落默认')
const restored = restoreNodeStyleTemplatePreset(deleted.library, 'preset-blue')
assert.equal(restored.ok, true, '已存在的预设可还原样式')
const removedPresetLibrary = deleteNodeStyleTemplate(
  { ...defaultLibrary, defaultTemplateId: 'preset-warm' },
  'preset-blue',
).library
assert.ok(!removedPresetLibrary.templates.some((t: any) => t.id === 'preset-blue'))
const restored2 = restoreNodeStyleTemplatePreset(removedPresetLibrary, 'preset-blue')
assert.equal(restored2.ok, true, '被删的预设可找回')
assert.ok(restored2.library.templates.some((t: any) => t.builtinId === 'preset-blue'))
assert.equal(restoreNodeStyleTemplatePreset(defaultLibrary, 'ghost').ok, false, '未知预设不可恢复')

// ── 5) 存量迁移：去重、外观等价、幂等、节点级排版保留 ────────────
const legacyA = { headerFontSize: 18, headerColor: '#123456', borderWidth: 2, showNodeTitle: true, titleLayout: 'vertical' }
const legacyB = { headerFontSize: 18, headerColor: '#123456', borderWidth: 2, showNodeTitle: false }
const legacyC = { headerFontSize: 14, headerColor: '#abcdef' }
const plan = planNodeStyleTemplateMigration(defaultLibrary, [
  { id: 'n1', nodeStyle: legacyA },
  { id: 'n2', nodeStyle: legacyB },
  { id: 'n3', nodeStyle: legacyC },
  { id: 'n4' },
  { id: 'n5', templateId: 'preset-blue', nodeStyle: legacyC },
], baseStyle)
assert.equal(plan.migratedNodeCount, 3, '无外观 / 已有引用 / 缺省节点不写盘')
assert.equal(plan.addedTemplateCount, 2, '相同外观组合去重成一套迁移模板')
assert.equal(plan.assignments.n1.templateId, plan.assignments.n2.templateId, '同款外观共用模板')
assert.notEqual(plan.assignments.n1.templateId, plan.assignments.n3.templateId, '不同外观生成不同模板')
assert.ok(!plan.assignments.n4 && !plan.assignments.n5, '跳过节点不产生 assignment')
assert.deepEqual(plan.assignments.n1.strippedStyle, { showNodeTitle: true, titleLayout: 'vertical' }, '节点级排版不进模板')
assert.deepEqual(plan.assignments.n2.strippedStyle, { showNodeTitle: false })
assert.equal(plan.assignments.n3.strippedStyle, undefined, '只含外观的节点级字段可整个删除')
const migratedTemplate = plan.library.templates.find((t: any) => t.id === plan.assignments.n1.templateId)
assert.equal(migratedTemplate.style.headerFontSize, 18, '迁移模板保留自定义字号')
assert.equal(migratedTemplate.style.headerColor, '#123456')
assert.equal(migratedTemplate.style.borderWidth, 2)
assert.equal(migratedTemplate.style.bodyFontSize, baseStyle.bodyFontSize, '缺项按当前 defaultNodeStyle 补齐，外观不变')
assert.equal(migratedTemplate.style.headerFontWeight, 'normal')
assert.equal(Object.keys(migratedTemplate.style).length, 10)
assert.equal(migratedTemplate.name, '迁移样式 1')

// 幂等：把 plan 结果写回后，再次规划应零迁移、库不变。
const migratedNodes = [
  { id: 'n1', templateId: plan.assignments.n1.templateId, nodeStyle: legacyA },
  { id: 'n2', templateId: plan.assignments.n2.templateId, nodeStyle: legacyB },
  { id: 'n3', templateId: plan.assignments.n3.templateId, nodeStyle: legacyC },
]
const again = planNodeStyleTemplateMigration(plan.library, migratedNodes, baseStyle)
assert.equal(again.migratedNodeCount, 0, '迁移后天然幂等')
assert.equal(again.addedTemplateCount, 0)
assert.equal(again.library.templates.length, plan.library.templates.length)

// 跨房间：另一房间同款外观应复用同一模板，不新增。
const otherRoom = planNodeStyleTemplateMigration(plan.library, [
  { id: 'm1', nodeStyle: { borderWidth: 2, headerColor: '#123456', headerFontSize: 18 } },
], baseStyle)
assert.equal(otherRoom.addedTemplateCount, 0, '外观签名与字段顺序无关，跨房间共用')
assert.equal(otherRoom.assignments.m1.templateId, plan.assignments.n1.templateId)

// 自定义全局默认样式作为补齐基底，保证迁移前后渲染逐字段一致。
const customBase = { ...baseStyle, bodyFontSize: 20, borderColor: '#000000' }
const customPlan = planNodeStyleTemplateMigration(defaultLibrary, [
  { id: 'c1', nodeStyle: { headerFontSize: 16 } },
], customBase)
const customTpl = customPlan.library.templates.find((t: any) => t.id === customPlan.assignments.c1.templateId)
assert.equal(customTpl.style.bodyFontSize, 20, '补齐跟随当前全局默认，不是硬编码常量')
assert.equal(customTpl.style.borderColor, '#000000')

assert.deepEqual(stripLegacyNodeAppearance(legacyA), { showNodeTitle: true, titleLayout: 'vertical' })
assert.equal(stripLegacyNodeAppearance({ headerFontSize: 16 }), undefined)
assert.equal(stripLegacyNodeAppearance(null), undefined)

// ── 5b) 标题文字对齐：模板级外观，只对横向生效，竖向恒居中 ──────────
const align = alignMod as Record<string, any>
assert.deepEqual(align.NODE_TITLE_ALIGN_VALUES, ['left', 'center', 'right'])
assert.equal(align.DEFAULT_NODE_TITLE_ALIGN, 'center', '默认居中 = 历史表现，老档零跳变')
assert.equal(align.normalizeNodeTitleAlign('right'), 'right')
assert.equal(align.normalizeNodeTitleAlign('justify'), 'center', '脏值回落居中')
assert.equal(align.normalizeNodeTitleAlign(undefined), 'center', '缺省回落居中')
assert.equal(align.resolveNodeTitleAlign('left', 'horizontal'), 'left', '横向读模板配置')
assert.equal(align.resolveNodeTitleAlign('right', 'horizontal'), 'right')
assert.equal(align.resolveNodeTitleAlign('left', 'vertical'), 'center', '竖向保持现状（不读模板配置）')
assert.equal(align.resolveNodeTitleAlign('right', 'vertical'), 'center', '竖向保持现状（不读模板配置）')
assert.equal(align.resolveNodeTitleAlign('left', undefined), 'left', '无 titleLayout 按横向处理')
const alignUpdated = updateNodeStyleTemplateStyle(defaultLibrary, 'preset-clean', { headerTextAlign: 'right' })
assert.equal(alignUpdated.library.templates[0].style.headerTextAlign, 'right', '改模板对齐即时写库')
const alignDirty = normalizeNodeStyleTemplateLibrary({
  templates: [{ id: 'align-x', name: '脏值', style: { headerTextAlign: 'justify' } }],
  defaultTemplateId: 'align-x',
})
assert.equal(alignDirty.templates[0].style.headerTextAlign, 'center', '脏值读回回落居中')
assert.deepEqual(
  stripLegacyNodeAppearance({ headerTextAlign: 'right', showNodeTitle: true }),
  { showNodeTitle: true },
  '对齐属于外观键，老档清理时一并剥掉',
)

// ── 6) _config.json 白名单：模板库读写往返不丢字段 ────────────────
const normalizedConfig = normalizeConfigMod.normalizeConfig({
  nodeStyleTemplates: plan.library,
  defaultNodeStyle: { headerFontSize: 15 },
  roomCanvasRulers: { 'kb/room': false },
})
assert.equal(normalizedConfig.nodeStyleTemplates.templates.length, plan.library.templates.length, '模板库经 normalizeConfig 不丢')
assert.equal(
  normalizedConfig.nodeStyleTemplates.templates.find((t: any) => t.id === 'preset-clean').style.headerFontSize,
  11,
  '模板 style 不会被全局 defaultNodeStyle 覆盖',
)
assert.equal(normalizedConfig.defaultNodeStyle.headerFontSize, 15)
assert.equal(normalizedConfig.roomCanvasRulers['kb/room'], false, '既有房间配置白名单不受影响')

// ── 7) templateId 落盘往返：_graph.json → GraphMeta → RoomGraph → GraphMeta ──
const rawMeta = {
  nodes: {
    n1: {
      id: 'n1', card: { ref: 'card-1', name: '甲' },
      width: 120, height: 72,
      style: { headerFontSize: 16 },
      templateId: 'preset-blue',
    },
    n2: { id: 'n2', card: { ref: 'card-2', name: '乙' } },
  },
  edges: [],
  viewport: { zoom: 1, pan: { x: 0, y: 0 } },
}
const meta = graphMetaMod.normalizeGraphMeta(rawMeta)
assert.equal(meta.nodes.n1.templateId, 'preset-blue', 'normalizeGraphMeta 显式放行 templateId')
assert.equal(meta.nodes.n2.templateId, undefined, '老档无该字段保持 undefined')
assert.equal(meta.nodes.n1.style.headerFontSize, 16, '旧 nodeStyle 兼容读取仍在')
const roomGraph = mapperMod.graphMetaToRoomGraph('kb/room', meta)
assert.equal(roomGraph.nodes.n1.templateId, 'preset-blue', 'GraphMeta → RoomGraph 保留引用')
const backMeta = mapperMod.roomGraphToGraphMeta(roomGraph)
assert.equal(backMeta.nodes.n1.templateId, 'preset-blue', 'RoomGraph → GraphMeta 保留引用')

// 真实房间加载链路：惰性对齐 → buildNodes → buildMetaFromNodesEdges 写回。
const grid = gridMod.normalizeCanvasGridSize(undefined)
const alignedNodes = gridMod.rescaleNodesToGrid(Object.values(meta.nodes), grid, grid)
const alignedMeta = {
  ...meta,
  grid,
  nodes: Object.fromEntries(Object.keys(meta.nodes).map((key, index) => [key, alignedNodes[index]])),
}
const loadedRoomGraph = mapperMod.graphMetaToRoomGraph('kb/room', alignedMeta)
const builtNodes = builderMod.buildNodes('kb/room', alignedMeta, {}, 'kb', loadedRoomGraph)
assert.equal(
  builtNodes.find((node: any) => node.id === 'n1')?.data.templateId,
  'preset-blue',
  '惰性对齐 + buildNodes 后 templateId 到达运行时节点',
)
const writtenMeta = builderMod.buildMetaFromNodesEdges(
  builtNodes, [], { zoom: 1, pan: { x: 0, y: 0 } }, grid,
)
assert.equal(writtenMeta.nodes.n1.templateId, 'preset-blue', '节点写回 _graph.json 时保留 templateId')

// ── 8) 静态断言：链路各层都已接线 ────────────────────────────────
const checks: Array<[string, string]> = [
  ['../src/core/storage/types.ts', 'nodeStyleTemplates?: NodeStyleTemplateLibrary'],
  ['../src/core/storage/normalizeConfig.ts', 'nodeStyleTemplates: normalizeNodeStyleTemplateLibrary'],
  ['../src/core/storage/service.ts', 'config.nodeStyleTemplates !== undefined'],
  ['../src/application/config/configService.ts', 'setNodeStyleTemplates'],
  ['../src/stores/graphUiStore.ts', 'nodeStyleTemplates: NodeStyleTemplateLibrary'],
  ['../src/types/graph.ts', 'templateId?: string'],
  ['../src/domain/graph/model.ts', 'templateId?: string'],
  ['../src/domain/graph/normalizeGraphMeta.ts', 'rawNode.templateId'],
  // file.ts 的 DB ↔ GraphMeta 双向转换都是显式字段白名单，漏一处就「画面生效、刷新即丢」。
  ['../src/core/storage/db.ts', 'templateId?: string'],
  ['../src/core/storage/db.ts', 'child.templateId === \'string\''],
  ['../src/core/storage/db.ts', 'templateId: node.templateId'],
  ['../src/domain/graph/graphMapper.ts', 'templateId: node.templateId'],
  ['../src/hooks/useGraph/graphBuilder.ts', 'templateId: node.data.templateId'],
  ['../src/hooks/useGraph/graphBuilder.ts', 'templateId: roomNode.templateId'],
  ['../src/hooks/useGraph/useGraphRoomLoader.ts', 'planNodeStyleTemplateMigration'],
  // P4 起迁移 / 清理共用 nodesNeedSave；这里校验真实迁移条件与「先写模板库再改节点」顺序。
  ['../src/hooks/useGraph/useGraphRoomLoader.ts', 'templatePlan.migratedNodeCount > 0'],
  ['../src/hooks/useGraph/useGraphRoomLoader.ts', 'storage.writeConfig({ nodeStyleTemplates: templatePlan.library })'],
  ['../src/hooks/useGraph/useGraphRoomLoader.ts', 'nodesNeedSave'],
  ['../src/shared/observability/logContract.ts', 'room.node_template_migrate'],
  // 【2026-12-10】headerTextAlign 全链路：真源 → 类型 / 默认 / 归一化 → 模板键
  // → 配置白名单 → 老档放行 → 渲染（仅横向）→ 设置 UI。漏一处就会刷新即丢或竖向被误改。
  ['../src/domain/style/nodeTitleAlign.ts', "titleLayout === 'vertical'"],
  ['../src/domain/style/styleTypes.ts', 'headerTextAlign: NodeTitleAlign'],
  ['../src/domain/style/styleDefaults.ts', "headerTextAlign: 'center'"],
  ['../src/domain/style/normalizeStyleConfig.ts', 'normalizeNodeTitleAlign(style.headerTextAlign'],
  ['../src/domain/style/nodeStyleTemplate.ts', "'headerTextAlign',"],
  ['../src/core/storage/types.ts', "headerTextAlign?: 'left' | 'center' | 'right'"],
  ['../src/types/graph.ts', "headerTextAlign?: 'left' | 'center' | 'right'"],
  ['../src/domain/graph/normalizeGraphMeta.ts', 'style.headerTextAlign = value.headerTextAlign'],
  ['../src/features/graph/GraphCanvas/nodes/KnowledgeCard/KnowledgeCard.tsx', 'resolveNodeTitleAlign(nodeStyle.headerTextAlign'],
  ['../src/features/graph/GraphPage/components/CanvasNodeTemplateSettings.tsx', 'data-tm-node-template-align={option.value}'],
  // 【2026-12-10】「未绑定模板」两处口径必须一致：UI 按 `templateId ?? 默认模板`
  // 显示 / 统计，渲染也必须回落默认模板（否则面板显示清爽、改清爽却不生效）。
  ['../src/domain/style/nodeStyleTemplate.ts', 'lookupNodeAppearance(library, library.defaultTemplateId)'],
  ['../src/features/graph/GraphPage/components/CanvasSelectedNodeSettings.tsx', 'node.data.templateId ?? library.defaultTemplateId'],
  ['../src/features/graph/GraphPage/components/CanvasNodeTemplateSettings.tsx', '(node.data.templateId ?? fallbackId)'],
]
for (const [file, needle] of checks) {
  const source = await readSource(file)
  assert.ok(source.includes(needle), `${file} 缺少 ${needle}`)
}

console.log('NODE_STYLE_TEMPLATE_VERIFIED: 预设 5 / CRUD / 迁移去重幂等 / 落盘往返 / 链路接线 全部通过')
