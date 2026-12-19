/**
 * P4 专项验收：旧样式入口下线 + 节点格式刷删除 + 旧外观快照惰性清理。
 * 只覆盖本次改动，不跑全量回归。
 *
 * 运行：npm run verify:node:template:cleanup
 */
import { readGalaxyText } from './lib/source-galaxy.mjs'
import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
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
const sourceExists = async (relative: string) => {
  try { await stat(new URL(relative, import.meta.url)); return true } catch { return false }
}

const tpl = await loadBundled('../src/domain/style/nodeStyleTemplate.ts')
const stripLegacyNodeAppearance = tpl.stripLegacyNodeAppearance as (
  style: Record<string, unknown> | null | undefined,
) => { showNodeTitle?: boolean; titleLayout?: string } | undefined
const planLegacyAppearanceCleanup = tpl.planLegacyAppearanceCleanup as (
  nodes: Array<{ id: string; templateId?: string | null; nodeStyle?: Record<string, unknown> | null }>,
) => { assignments: Record<string, { showNodeTitle?: boolean; titleLayout?: string } | null>; cleanedNodeCount: number }

const APPEARANCE = {
  headerFontSize: 18, bodyFontSize: 13, headerColor: '#123456',
  headerBackgroundColor: '#abcdef', headerFontWeight: 'bold', headerFontStyle: 'italic',
  borderColor: '#654321', borderWidth: 2, borderRadius: 6, headerTextAlign: 'right',
}

// ── 1) stripLegacyNodeAppearance：只留节点级排版两键 ──────────────
assert.deepEqual(stripLegacyNodeAppearance({ ...APPEARANCE }), undefined, '纯外观 → 整个字段可删')
assert.deepEqual(
  stripLegacyNodeAppearance({ ...APPEARANCE, showNodeTitle: true, titleLayout: 'vertical' }),
  { showNodeTitle: true, titleLayout: 'vertical' },
  '10 项外观全剥掉，排版两键原样保留',
)
assert.deepEqual(stripLegacyNodeAppearance({ titleLayout: 'horizontal' }), { titleLayout: 'horizontal' })
assert.deepEqual(stripLegacyNodeAppearance({ titleLayout: 'diagonal' }), undefined, '非法排版值不保留')
assert.equal(stripLegacyNodeAppearance(null), undefined)
assert.equal(stripLegacyNodeAppearance(undefined), undefined)

// ── 2) planLegacyAppearanceCleanup：必须已持有 templateId ─────────
const cleanupInput = [
  { id: 'a', templateId: 'preset-clean', nodeStyle: { ...APPEARANCE, showNodeTitle: true } },
  { id: 'b', templateId: 'preset-blue', nodeStyle: { ...APPEARANCE } },
  { id: 'c', templateId: 'preset-clean', nodeStyle: { titleLayout: 'vertical' } },
  { id: 'd', templateId: 'preset-clean' },
  // 没有 templateId 的老档一律跳过：删了会让 legacy 渲染外观跳变
  { id: 'e', nodeStyle: { ...APPEARANCE } },
  { id: 'f', templateId: '', nodeStyle: { ...APPEARANCE } },
  { id: 'g', templateId: 'preset-clean', nodeStyle: { borderWidth: 0 } },
]
const cleanup = planLegacyAppearanceCleanup(cleanupInput)
assert.equal(cleanup.cleanedNodeCount, 3, '只有 a / b / g 含外观键且已引用模板')
assert.deepEqual(cleanup.assignments.a, { showNodeTitle: true }, 'a 保留显示标题')
assert.equal(cleanup.assignments.b, null, 'b 整个 nodeStyle 字段可删')
assert.equal('c' in cleanup.assignments, false, '干净的排版节点不进 plan')
assert.equal('d' in cleanup.assignments, false)
assert.equal('e' in cleanup.assignments, false, '无 templateId 必须跳过')
assert.equal('f' in cleanup.assignments, false, '空 templateId 必须跳过')
assert.equal(cleanup.assignments.g, null, 'borderWidth:0 也算外观键，不能漏')

// 幂等：按 assignments 改写后再跑一次，命中数必须为 0
const afterCleanup = cleanupInput.map((node) => {
  if (!Object.prototype.hasOwnProperty.call(cleanup.assignments, node.id)) return node
  const stripped = cleanup.assignments[node.id]
  const nextNode = { ...node }
  if (stripped) nextNode.nodeStyle = stripped
  else delete nextNode.nodeStyle
  return nextNode
})
assert.equal(planLegacyAppearanceCleanup(afterCleanup).cleanedNodeCount, 0, '清理后天然幂等')
assert.equal(planLegacyAppearanceCleanup([]).cleanedNodeCount, 0, '空房间不写盘')

// ── 3) 下线文件确实从磁盘移除 ────────────────────────────────────
for (const relative of [
  '../src/features/graph/GraphCanvas/nodes/KnowledgeCard/QuickNodeToolbar.tsx',
  '../src/features/graph/GraphPage/components/CanvasNodeStyleSettings.tsx',
  '../src/features/right-panel/components/StyleTab/NodeStylePanel.tsx',
  '../src/features/right-panel/model/styleSectionModel.ts',
]) {
  assert.equal(await sourceExists(relative), false, `${relative} 必须已删除`)
}

// ── 4) 静态契约：散装外观写入链路已彻底移除 ───────────────────────
const forbiddenOps = /updateNodeStyle|updateNodesStyle|clearNodesStyle|applyNodeStylePatch|clearNodeStyles|normalizeNodeStylePatch|NodeStylePatch/
for (const relative of [
  '../src/contexts/GraphContext.tsx',
  '../src/hooks/useGraph.ts',
  '../src/hooks/useGraph/nodeCrudOperations.ts',
  '../src/hooks/useGraph/graphBuilder.ts',
  '../src/types/index.ts',
  '../src/types/graph.ts',
]) {
  const source = await readSource(relative)
  // nodeCrudOperations 里的注释提到旧名是允许的，只校验没有实际代码引用
  const code = source.split('\n').filter((line) => !line.trim().startsWith('*') && !line.trim().startsWith('//')).join('\n')
  assert.ok(!forbiddenOps.test(code), `${relative} 不得再声明/调用散装外观写入口`)
}

const crud = await readSource('../src/hooks/useGraph/nodeCrudOperations.ts')
assert.ok(crud.includes('applyNodeTemplate'), '节点级写入只剩 applyNodeTemplate')

// ── 5) 浮动工具栏与节点格式刷已下线，连线格式刷保留 ────────────────
const card = await readSource('../src/features/graph/GraphCanvas/nodes/KnowledgeCard/KnowledgeCard.tsx')
const cardModel = await readSource('../src/features/graph/GraphCanvas/nodes/KnowledgeCard/model/useKnowledgeCardModel.ts')
assert.ok(!card.includes('QuickNodeToolbar'), '卡片不再挂载浮动工具栏')
assert.ok(!card.includes('showQuickToolbar'), '卡片不再有工具栏显示条件')
assert.ok(!cardModel.includes('showQuickToolbar'), '模型不再产出工具栏状态')
assert.ok(!cardModel.includes('toggleFormatPainter'), '模型不再有节点格式刷 action')
assert.ok(card.includes('data-tm-node-layout'), '卡片仍暴露排布方向（GUI 契约保留）')
assert.ok(card.includes('data-tm-node-title-visible'), '卡片仍暴露标题显隐（GUI 契约保留）')

const uiStore = await readSource('../src/stores/graphUiStore.ts')
assert.ok(!uiStore.includes('formatPainterStyle'), '节点格式刷状态已删')
assert.ok(uiStore.includes('edgeFormatPainterStyle'), '连线格式刷状态保留')
const canvas = await readSource('../src/features/graph/GraphCanvas/GraphCanvas.tsx')
assert.ok(!canvas.includes('isFormatPainterActive'), '画布不再读节点格式刷')
assert.ok(canvas.includes('isEdgeFormatPainterActive'), '画布仍读连线格式刷')
assert.ok(canvas.includes('format-painter-active'), '连线格式刷光标仍生效')
const canvasModel = await readSource('../src/features/graph/GraphCanvas/model/useGraphCanvasModel.ts')
assert.ok(!canvasModel.includes('setFormatPainterStyle'), 'Esc / 空白点击不再清节点格式刷')
assert.ok(canvasModel.includes('setEdgeFormatPainterStyle'), 'Esc / 空白点击仍清连线格式刷')
const floatingEdge = await readSource('../src/features/graph/GraphCanvas/edges/FloatingEdge.tsx')
assert.ok(!floatingEdge.includes('isNodeFormatPainterActive'), '连线渲染不再读节点格式刷')
assert.ok(floatingEdge.includes('isEdgeFormatPainterActive'), '连线渲染仍读连线格式刷')
const eventHandlers = await readSource('../src/hooks/useGraph/graphEventHandlers.ts')
assert.ok(eventHandlers.includes('edgeFormatPainterStyle'), '连线格式刷点击应用链路保留')

// ── 6) 入口收敛：画布设置只剩模板 + 选中节点 + 连线 ─────────────────
const settingsPanel = await readSource('../src/features/graph/GraphPage/components/CanvasSettingsPanel.tsx')
assert.ok(!settingsPanel.includes('CanvasNodeStyleSettings'), '「当前画布节点」分区已删')
assert.ok(!settingsPanel.includes("id=\"nodes\""), 'nodes 分区 id 已删')
assert.ok(settingsPanel.includes('连线样式与关系'), '分区改名，连线入口保持原位')
assert.ok(settingsPanel.includes('data-tm-canvas-settings-style'), '样式分区稳定选择器保留')
assert.ok(settingsPanel.includes('CanvasNodeTemplateSettings'), '模板管理分区保留')
assert.ok(settingsPanel.includes('CanvasSelectedNodeSettings'), '选中节点分区保留')
const styleSection = await readSource('../src/features/right-panel/components/StyleTab/StyleSection.tsx')
assert.ok(!styleSection.includes("label: '节点卡片'"), '「节点卡片」Tab 已删')
assert.ok(!styleSection.includes('NodeStylePanel'), '节点样式面板不再渲染')
assert.ok(styleSection.includes("value: 'edges'"), '连线样式 Tab 保留')
assert.ok(styleSection.includes("value: 'relations'"), '连线关系 Tab 保留')
const styleModel = await readSource('../src/features/right-panel/model/useStyleSettingsModel.ts')
assert.ok(!styleModel.includes('updateNodesStyle') && !styleModel.includes('clearNodesStyle'), '样式模型不再写节点外观')
assert.ok(styleModel.includes('updateEdgeStyle'), '样式模型仍写连线样式')
const rightPanelStore = await readSource('../src/stores/rightPanelStore.ts')
assert.ok(!rightPanelStore.includes("'nodes'"), 'stylePanelTab 不再含 nodes')
const presets = await readSource('../src/features/right-panel/model/stylePresets.ts')
assert.ok(!presets.includes('NODE_STYLE_PRESETS'), '旧节点预设已删')
assert.ok(presets.includes('EDGE_STYLE_PRESETS'), '连线预设保留')

// ── 7) 房间首载清理已接线，且与保存链路同源 ───────────────────────
const loader = await readSource('../src/hooks/useGraph/useGraphRoomLoader.ts')
assert.ok(loader.includes('planLegacyAppearanceCleanup'), '首载调用清理 plan')
assert.ok(loader.includes('nodesNeedSave'), '清理与迁移共用同一次 saveLater')
assert.ok(loader.includes('phase: \'appearance_cleanup\''), '清理事件已登记埋点')
assert.ok(loader.includes('gridAlignedSaveRef.current?.(dirPath)'), '仍走正规 debounced 保存')

console.log('NODE_TEMPLATE_CLEANUP_VERIFIED')
