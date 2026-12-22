/**
 * P2 专项验收：画布设置的模板管理 / 选中节点配置区，以及节点写入链路。
 * 只覆盖本次改动，不跑全量回归。
 *
 * 运行：npm run verify:node:template:settings
 */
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
const readSource = (relative: string) => readFile(new URL(relative, import.meta.url), 'utf-8')

const builder = await loadBundled('../src/hooks/useGraph/graphBuilder.ts')
const tpl = await loadBundled('../src/domain/style/nodeStyleTemplate.ts')
const applyNodeTemplatePatch = builder.applyNodeTemplatePatch as (
  nodes: any[], ids: string[], patch: Record<string, unknown>,
) => any[] | null

const legacyAppearance = { headerFontSize: 18, headerColor: '#123456', borderWidth: 2 }
const mkNode = (id: string, data: Record<string, unknown>) => ({
  id, type: 'knowledgeCard', position: { x: 0, y: 0 }, data: { label: id, ...data },
})
const nodes = [
  mkNode('n1', { templateId: 'preset-clean', nodeStyle: { ...legacyAppearance, showNodeTitle: true } }),
  mkNode('n2', { nodeStyle: { titleLayout: 'vertical' } }),
  mkNode('n3', {}),
]

// ── 1) 写入纯函数：切模板 / 排版，绝不写散装外观 ─────────────────
const switched = applyNodeTemplatePatch(nodes, ['n1', 'n2'], { templateId: 'preset-blue' })
assert.ok(switched, '有变化时必须返回新数组')
assert.equal(switched[0].data.templateId, 'preset-blue')
assert.equal(switched[1].data.templateId, 'preset-blue')
assert.equal(switched[2].data.templateId, undefined, '未选中节点不动')
assert.deepEqual(switched[0].data.nodeStyle, { ...legacyAppearance, showNodeTitle: true }, '旧档外观快照原样保留（P4 才清理）')
assert.equal(switched[1].data.nodeStyle.titleLayout, 'vertical', '节点级排版不丢')
assert.equal(nodes[0].data.templateId, 'preset-clean', '纯函数不修改入参')

assert.equal(applyNodeTemplatePatch(nodes, ['n1'], { templateId: 'preset-clean' }), null, '无实质变化返回 null，不发 setNodes')

const layout = applyNodeTemplatePatch(nodes, ['n1', 'n3'], { showNodeTitle: false, titleLayout: 'horizontal' })
assert.ok(layout)
assert.equal(layout[0].data.nodeStyle.showNodeTitle, false)
assert.equal(layout[0].data.nodeStyle.titleLayout, 'horizontal')
assert.equal(layout[0].data.nodeStyle.headerFontSize, 18, '排版写入不污染旧外观快照')
assert.equal(layout[2].data.nodeStyle.showNodeTitle, false, '无 nodeStyle 的节点也能写排版')
assert.equal(layout[2].data.nodeStyle.titleLayout, 'horizontal')
assert.ok(!('headerColor' in layout[2].data.nodeStyle), '不凭空造散装外观')

assert.equal(applyNodeTemplatePatch(nodes, [], { templateId: 'x' }), null, '空选中集合不写')
assert.equal(applyNodeTemplatePatch(nodes, ['ghost'], { templateId: 'x' }), null, '不存在的节点不写')

// ── 2) 模板库纯函数仍可供 UI 直接调用 ────────────────────────────
const library = tpl.cloneDefaultTemplateLibrary()
const created = tpl.createNodeStyleTemplate(library, { id: 'tpl-ui', name: '我的模板', style: { headerFontSize: 22 } })
assert.equal(created.ok, true)
assert.equal(created.library.templates.at(-1).style.headerFontSize, 22)
assert.equal(tpl.createNodeStyleTemplate(created.library, { id: 'tpl-ui2', name: '我的模板' }).ok, false, '禁止重名')

// ── 3) 静态断言：UI 接线与稳定选择器 ─────────────────────────────
const checks: Array<[string, string]> = [
  // 写入链路：纯函数 → operation → useGraph 只读闸门 → GraphContext
  ['../src/hooks/useGraph/nodeCrudOperations.ts', 'applyNodeTemplate = async'],
  ['../src/hooks/useGraph/nodeCrudOperations.ts', 'if (currentRoomPath) await saveLater(currentRoomPath)'],
  ['../src/hooks/useGraph.ts', 'applyNodeTemplate: edit(ops.applyNodeTemplate, noAsync)'],
  ['../src/contexts/GraphContext.tsx', 'applyNodeTemplate: graph.applyNodeTemplate'],
  // 画布设置挂载两个新分区
  ['../src/features/graph/GraphPage/components/CanvasSettingsPanel.tsx', "id=\"templates\""],
  ['../src/features/graph/GraphPage/components/CanvasSettingsPanel.tsx', "id=\"selectedNodes\""],
  ['../src/features/graph/GraphPage/components/CanvasSettingsPanel.tsx', '<CanvasNodeTemplateSettings />'],
  ['../src/features/graph/GraphPage/components/CanvasSettingsPanel.tsx', '<CanvasSelectedNodeSettings />'],
  // 模板管理稳定选择器
  ['../src/features/graph/GraphPage/components/CanvasNodeTemplateSettings.tsx', 'data-tm-node-template-settings'],
  ['../src/features/graph/GraphPage/components/CanvasNodeTemplateSettings.tsx', 'data-tm-node-template-list'],
  ['../src/features/graph/GraphPage/components/CanvasNodeTemplateSettings.tsx', 'data-tm-node-template-item'],
  ['../src/features/graph/GraphPage/components/CanvasNodeTemplateSettings.tsx', 'data-tm-node-template-name'],
  ['../src/features/graph/GraphPage/components/CanvasNodeTemplateSettings.tsx', 'data-tm-node-template-create'],
  ['../src/features/graph/GraphPage/components/CanvasNodeTemplateSettings.tsx', 'data-tm-node-template-duplicate'],
  ['../src/features/graph/GraphPage/components/CanvasNodeTemplateSettings.tsx', 'data-tm-node-template-delete-confirm'],
  ['../src/features/graph/GraphPage/components/CanvasNodeTemplateSettings.tsx', 'data-tm-node-template-set-default'],
  ['../src/features/graph/GraphPage/components/CanvasNodeTemplateSettings.tsx', 'data-tm-node-template-restore'],
  ['../src/features/graph/GraphPage/components/CanvasNodeTemplateSettings.tsx', 'data-tm-node-template-preview'],
  ['../src/features/graph/GraphPage/components/CanvasNodeTemplateSettings.tsx', 'data-tm-node-template-impact'],
  ['../src/features/graph/GraphPage/components/CanvasNodeTemplateSettings.tsx', 'data-tm-node-template-field'],
  // 【2026-12-21】颜色字段「跟随主题」开关与预览同源解析。
  ['../src/features/graph/GraphPage/components/CanvasNodeTemplateSettings.tsx', 'data-tm-node-template-theme'],
  ['../src/features/graph/GraphPage/components/CanvasNodeTemplateSettings.tsx', 'isNodeThemeColor'],
  ['../src/features/graph/GraphPage/components/CanvasNodeTemplateSettings.tsx', 'resolveNodeStyleColor'],
  // 选中节点稳定选择器
  ['../src/features/graph/GraphPage/components/CanvasSelectedNodeSettings.tsx', 'data-tm-selected-node-settings'],
  ['../src/features/graph/GraphPage/components/CanvasSelectedNodeSettings.tsx', 'data-tm-selected-node-count'],
  ['../src/features/graph/GraphPage/components/CanvasSelectedNodeSettings.tsx', 'data-tm-selected-node-template'],
  ['../src/features/graph/GraphPage/components/CanvasSelectedNodeSettings.tsx', 'data-tm-selected-node-duplicate-apply'],
  ['../src/features/graph/GraphPage/components/CanvasSelectedNodeSettings.tsx', 'data-tm-selected-node-columns'],
  ['../src/features/graph/GraphPage/components/CanvasSelectedNodeSettings.tsx', 'data-tm-selected-node-rows'],
  ['../src/features/graph/GraphPage/components/CanvasSelectedNodeSettings.tsx', 'data-tm-selected-node-layout-horizontal'],
  ['../src/features/graph/GraphPage/components/CanvasSelectedNodeSettings.tsx', 'data-tm-selected-node-layout-vertical'],
  ['../src/features/graph/GraphPage/components/CanvasSelectedNodeSettings.tsx', 'data-tm-selected-node-show-title-on'],
  ['../src/features/graph/GraphPage/components/CanvasSelectedNodeSettings.tsx', 'data-tm-selected-node-show-title-off'],
  // 尺寸走既有 dimensions change 链路（守住格子契约 / manual 标记）
  ['../src/features/graph/GraphPage/components/CanvasSelectedNodeSettings.tsx', "type: 'dimensions'"],
  ['../src/features/graph/GraphPage/components/CanvasSelectedNodeSettings.tsx', 'graph.onNodesChange(changes)'],
  ['../src/features/graph/GraphPage/components/CanvasSelectedNodeSettings.tsx', 'gridCellsToDimensions'],
  // 模板编辑走纯函数 + 统一写盘 hook
  ['../src/features/graph/GraphPage/components/CanvasNodeTemplateSettings.tsx', 'updateNodeStyleTemplateStyle'],
  ['../src/features/graph/GraphPage/components/CanvasNodeTemplateSettings.tsx', 'deriveNodeDecorationScale'],
  ['../src/features/graph/GraphPage/model/useNodeTemplateLibrary.ts', 'writeConfig({ nodeStyleTemplates: next })'],
  ['../src/features/graph/GraphPage/model/useNodeTemplateLibrary.ts', 'setNodeStyleTemplates(previous)'],
]
for (const [file, needle] of checks) {
  const source = await readSource(file)
  assert.ok(source.includes(needle), `${file} 缺少 ${needle}`)
}

// ── 4) 约束：选中节点区不得再出现任何散装外观控件 ────────────────
const selectedSource = await readSource('../src/features/graph/GraphPage/components/CanvasSelectedNodeSettings.tsx')
for (const banned of [
  'headerColor', 'headerBackgroundColor', 'borderColor', 'borderWidth',
  'borderRadius', 'headerFontSize', 'bodyFontSize', 'headerFontWeight', 'headerFontStyle',
  'headerTextAlign',
]) {
  assert.ok(!selectedSource.includes(banned), `选中节点区不得出现外观控件 ${banned}`)
}
assert.ok(selectedSource.includes('applyNodeTemplate'), '选中节点区只能经模板 operation 改外观')

const templateSource = await readSource('../src/features/graph/GraphPage/components/CanvasNodeTemplateSettings.tsx')
for (const key of tpl.NODE_APPEARANCE_KEYS as string[]) {
  assert.ok(templateSource.includes(key), `模板编辑区必须覆盖外观项 ${key}`)
}

// 【2026-12-10】格式刷是「在画布上点节点」的模式：左栏只是浮层，不收起会挡住左侧节点。
// 激活必须走唯一入口 collapseLeftDock；折叠导致的组件卸载不能把格式刷状态清掉，
// 否则刚收起就失效。真正离开画布设置页（collapsed=false）仍要清状态。
assert.ok(templateSource.includes('useNodeTreePanelStore')
  && templateSource.includes('collapseLeftDock()')
  && templateSource.includes('if (!useNodeTreePanelStore.getState().collapsed) {')
  && templateSource.includes('setNodeTemplatePainterId(null)'),
  '节点模板格式刷：激活时自动折叠左栏，折叠态卸载不得退出格式刷')

console.log('NODE_TEMPLATE_SETTINGS_VERIFIED: 写入纯函数 / 模板 CRUD / UI 接线 / 外观入口收敛 全部通过')
