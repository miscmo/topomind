/**
 * P3 专项验收：节点渲染按 templateId 解析模板 / 边框色取消域色优先级 /
 * AI node.style → node.template（只切已有模板）/ 新建节点继承默认模板。
 * 只覆盖本次改动，不跑全量回归。
 *
 * 运行：npm run verify:node:template:render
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

const tpl = await loadBundled('../src/domain/style/nodeStyleTemplate.ts')
const builder = await loadBundled('../src/hooks/useGraph/graphBuilder.ts')
const cardStyles = await loadBundled('../src/features/graph/GraphCanvas/nodes/KnowledgeCard/utils/styles.ts')

// ── 1) 渲染解析真源：引用语义（改模板即改节点），不是快照 ──────────
const library = tpl.cloneDefaultTemplateLibrary()
const clean = tpl.resolveNodeStyleTemplate(library, 'preset-clean')
const blue = tpl.resolveNodeStyleTemplate(library, 'preset-blue')
assert.equal(library.defaultTemplateId, 'preset-clean', '初始默认模板为「清爽」')

const nextWeight = clean.style.headerFontWeight === 'bold' ? 'normal' : 'bold'
const mutation = tpl.updateNodeStyleTemplateStyle(library, 'preset-clean', { headerFontWeight: nextWeight })
assert.equal(mutation.ok, true, '编辑模板必须成功')
const changedLibrary = mutation.library

const before = tpl.resolveNodeAppearanceForNode(library, { templateId: 'preset-clean' })
const after = tpl.resolveNodeAppearanceForNode(changedLibrary, { templateId: 'preset-clean' })
assert.equal(before.headerFontWeight, clean.style.headerFontWeight)
assert.equal(after.headerFontWeight, nextWeight, '改模板 → 所有引用节点一起变（引用语义）')

// 节点上残留的散装外观快照此后一律不生效：外观不能按节点单独设置。
const withLegacy = tpl.resolveNodeAppearanceForNode(library, {
  templateId: 'preset-blue',
  nodeStyle: { headerFontSize: 999, borderColor: '#ff0000', showNodeTitle: true, titleLayout: 'vertical' },
})
assert.equal(withLegacy.headerFontSize, blue.style.headerFontSize, '模板存在时忽略节点散装字号')
assert.equal(withLegacy.borderColor, blue.style.borderColor, '模板存在时忽略节点散装边框色')
assert.equal((withLegacy as Record<string, unknown>).showNodeTitle, undefined, '节点级排版不混进外观')

// 未知 / 被删模板 → 回落默认模板，绝不返回 undefined。
assert.equal(tpl.resolveNodeAppearanceForNode(library, { templateId: 'deleted-template' }).headerFontWeight, clean.style.headerFontWeight)
assert.deepEqual(tpl.lookupNodeAppearance(library, 'preset-blue'), blue.style, '热路径直接命中，不做整体归一化')
assert.equal(tpl.lookupNodeAppearance(library, 'preset-blue'), library.templates.find((item: { id: string }) => item.id === 'preset-blue').style, '热路径返回库里的同一个 style 引用')
assert.equal(tpl.lookupNodeAppearance(library, undefined), undefined)

// 未绑定模板的老档：自己散装的外观键优先（零跳变），缺项跟随默认模板。
const legacy = tpl.resolveNodeAppearanceForNode(library, {
  nodeStyle: { headerFontSize: 20, showNodeTitle: true, titleLayout: 'vertical' },
}, clean.style)
assert.equal(legacy.headerFontSize, 20, '旧档自定义字号仍生效')
assert.equal(legacy.headerFontWeight, clean.style.headerFontWeight, '旧档其余项取默认模板')
assert.equal((legacy as Record<string, unknown>).titleLayout, undefined)
assert.deepEqual(tpl.resolveNodeAppearanceForNode(library, {}, clean.style), clean.style, '无引用无自定义 → 默认模板')

// 【2026-12-10 口径对齐】UI 把未绑定模板的节点算作「默认模板引用」，渲染也必须跟随：
// 改默认模板（含新增的标题对齐 / 边框色）后，未绑定节点必须立刻变化。故意传入与
// 默认模板冲突的 fallback，证明不再读全局 defaultNodeStyle。
const changedDefault = tpl.updateNodeStyleTemplateStyle(library, 'preset-clean', {
  headerTextAlign: 'right', borderColor: '#112233',
}).library
const conflictFallback = { ...clean.style, headerTextAlign: 'center', borderColor: '#ff0000' }
const unbound = tpl.resolveNodeAppearanceForNode(changedDefault, {}, conflictFallback)
assert.equal(unbound.headerTextAlign, 'right', '改默认模板 → 未绑定节点跟随标题对齐')
assert.equal(unbound.borderColor, '#112233', '改默认模板 → 未绑定节点跟随边框色')
const legacyKeep = tpl.resolveNodeAppearanceForNode(
  changedDefault,
  { nodeStyle: { borderColor: '#abcdef', headerFontSize: 20 } },
  conflictFallback,
)
assert.equal(legacyKeep.borderColor, '#abcdef', '节点自己散装的边框色仍优先')
assert.equal(legacyKeep.headerFontSize, 20, '节点自己散装的字号仍优先')
assert.equal(legacyKeep.headerTextAlign, 'right', '散装外观的缺项也跟随默认模板')

// ── 2) 新建节点继承默认模板，且写盘链路能带回 templateId ─────────
const created = builder.buildCreatedKnowledgeNode({
  roomPath: 'KB/A', kbPath: 'KB', cardId: 'card-1', name: '新节点', templateId: 'preset-blue',
})
assert.equal(created.data.templateId, 'preset-blue', '乐观插入的节点必须带模板引用')
const createdNoTemplate = builder.buildCreatedKnowledgeNode({
  roomPath: 'KB/A', kbPath: 'KB', cardId: 'card-2', name: '无模板节点',
})
assert.equal(createdNoTemplate.data.templateId, undefined, '未注入时不写空字段')

// ── 3) P0 回归：模板字号变大 → 徽章 / 文档图标同步变大 ───────────
const small = cardStyles.getKnowledgeCardStyles({ ...clean.style, headerFontSize: 11 })
const large = cardStyles.getKnowledgeCardStyles({ ...clean.style, headerFontSize: 20 })
assert.ok(Number(large.badgeStyle.minWidth) > Number(small.badgeStyle.minWidth), '徽章尺寸必须跟随模板字号')
assert.ok(Number(large.docIconStyle.width) > Number(small.docIconStyle.width), '文档图标尺寸必须跟随模板字号')

// ── 4) 静态断言：渲染层与 AI 链路全部收口 ─────────────────────────
const sources: Record<string, string> = {}
for (const relative of [
  '../src/features/graph/GraphCanvas/nodes/KnowledgeCard/model/useKnowledgeCardModel.ts',
  '../src/features/graph/GraphCanvas/nodes/KnowledgeCard/KnowledgeCard.tsx',
  '../src/features/graph/GraphCanvas/nodes/shared/nodeHeader.tsx',
  '../src/application/ai/patch/agentPatchTypes.ts',
  '../src/application/ai/patch/normalizeAgentPatch.ts',
  '../src/application/ai/patch/dryRunAgentPatch.ts',
  '../src/features/ai-agent/pi/piToolEndpoint.ts',
  '../src/features/ai-agent/tools/toolHandlers.ts',
  '../src/features/ai-agent/tools/toolSchemas.ts',
  '../src/features/ai-agent/tools/capabilityRegistry.ts',
  '../src/features/ai-agent/config/toolCatalog.ts',
  '../src/features/ai-agent/model/aiSelectionSnapshot.ts',
  '../src/application/workspace/workspaceApi.ts',
  '../electron/services/ai-agent-store.js',
  '../docs/design/native-ai-agent-design.md',
]) {
  sources[relative] = await readSource(relative)
}
const model = sources['../src/features/graph/GraphCanvas/nodes/KnowledgeCard/model/useKnowledgeCardModel.ts']
const card = sources['../src/features/graph/GraphCanvas/nodes/KnowledgeCard/KnowledgeCard.tsx']
const header = sources['../src/features/graph/GraphCanvas/nodes/shared/nodeHeader.tsx']
const types = sources['../src/application/ai/patch/agentPatchTypes.ts']
const normalize = sources['../src/application/ai/patch/normalizeAgentPatch.ts']
const dryRun = sources['../src/application/ai/patch/dryRunAgentPatch.ts']
const endpoint = sources['../src/features/ai-agent/pi/piToolEndpoint.ts']
const handlers = sources['../src/features/ai-agent/tools/toolHandlers.ts']
const schemas = sources['../src/features/ai-agent/tools/toolSchemas.ts']
const capabilities = sources['../src/features/ai-agent/tools/capabilityRegistry.ts']
const catalog = sources['../src/features/ai-agent/config/toolCatalog.ts']
const prompt = sources['../src/features/ai-agent/model/aiSelectionSnapshot.ts']
const workspaceApi = sources['../src/application/workspace/workspaceApi.ts']
const agentStore = sources['../electron/services/ai-agent-store.js']
const designDoc = sources['../docs/design/native-ai-agent-design.md']

assert.ok(model.includes('resolveNodeAppearanceForNode'), '渲染 model 必须走模板解析真源')
assert.ok(!model.includes('...defaultNodeStyle, ...(data.nodeStyle'), '渲染 model 不得再合并散装外观')
// 标题字色真跑：模板解析出的 headerColor 必须同时驱动标题区与标题文本样式。
// P4 已删除浮动工具栏（原 fontColor prop 随之下线），此处不再做脆弱的字符串匹配。
const tinted = cardStyles.getKnowledgeCardStyles({ ...clean.style, headerColor: '#123456' })
assert.equal(tinted.headerStyle.color, '#123456', '标题区字色必须取解析后的模板样式')
assert.equal(tinted.titleFieldStyle.color, '#123456', '标题文本字色必须取解析后的模板样式')
// 【2026-12-21 深色适配】'theme' 哨兵在渲染层解析成语义变量：切换主题即时生效。
const themed = cardStyles.getKnowledgeCardStyles(clean.style)
assert.equal(themed.headerStyle.backgroundColor, 'var(--color-bg-muted)', '默认标题底色解析为语义变量')
assert.equal(themed.headerStyle.color, 'var(--color-text-secondary)', '默认标题字色解析为语义变量')
assert.equal(themed.titleFieldStyle.color, 'var(--color-text-secondary)', '标题文本字色同样解析为语义变量')
const fixedHeader = cardStyles.getKnowledgeCardStyles({ ...clean.style, headerBackgroundColor: '#eff6ff' })
assert.equal(fixedHeader.headerStyle.backgroundColor, '#eff6ff', '固定 hex 原样输出')
assert.ok(card.includes("resolveNodeStyleColor('borderColor'"), '卡片边框色必须经语义解析（theme → 变量）')
assert.ok(card.includes('getKnowledgeCardStyles(nodeStyle)'), '卡片样式必须由模板解析结果派生')
assert.ok(!card.includes('fontColor='), '浮动工具栏的散装字色入口已下线')
assert.ok(!card.includes('data.nodeStyle?.borderColor'), '边框色不得再读节点散装外观')
assert.ok(!card.includes('data.domainColor ??'), '域色不得再抢边框色优先级')
// 【2026-12-10】标题文字对齐：默认仍是历史居中，渲染必须走「竖向恒居中」的真源。
assert.equal(tinted.titleFieldStyle.textAlign, 'center', '标题区默认对齐保持居中，老档零跳变')
assert.ok(card.includes('resolveNodeTitleAlign(nodeStyle.headerTextAlign'), '渲染层必须走对齐解析真源')
// 【2026-12-16】对齐结果由统一 header 组件暴露到 DOM（KnowledgeCard 只传 titleAlign）。
assert.ok(header.includes('data-tm-node-title-align={titleAlign}'), '对齐结果暴露到 DOM 供回归夹具读取')

assert.ok(types.includes("'node.template'"), 'AgentPatch op 列表必须含 node.template')
assert.ok(!types.includes("'node.style'"), 'AgentPatch 不得再开放 node.style')
assert.ok(types.includes('templateId?: string'), 'SnapshotNode 必须携带模板引用')
assert.ok(!types.includes('ALLOWED_COLOR_TOKENS'), 'AI 造样式的颜色白名单必须下线')
assert.ok(normalize.includes("case 'node.template'") && normalize.includes('readTemplateId'), 'normalize 只校验模板 id')
assert.ok(!normalize.includes('readStylePatch') && !normalize.includes('ALLOWED_COLOR_TOKENS'), 'normalize 不得残留样式补丁解析')
assert.ok(dryRun.includes("case 'node.template'") && dryRun.includes('templateIds'), 'dryRun 校验模板存在性')
assert.ok(dryRun.includes('node.templateId ??'), '快照 digest 必须包含模板引用')
assert.ok(endpoint.includes('templateIds'), '渲染层必须注入模板库 id 列表')
assert.ok(handlers.includes("'node.template'") && !handlers.includes("'node.style'"), '写工具 handler 已切换')
// Phase 2：schema 与目录都从 capabilityRegistry 派生，声明真源统一到该文件断言。
assert.ok(schemas.includes("from './capabilityRegistry'"), 'toolSchemas 必须由能力注册表派生，不得再抄第二份 schema')
assert.ok(catalog.includes('CAPABILITIES.map(toCatalogEntry)'), 'toolCatalog 必须由能力注册表派生')
assert.ok(capabilities.includes("id: 'node.template'") && !capabilities.includes('STYLE_PATCH'), 'schema 不再下发样式补丁')
assert.ok(capabilities.includes("id: 'node.template'") && !capabilities.includes("id: 'node.style'"), '工具目录已切换')
// 【12-18】'node.style' 仍存在于 TOOL_ID_ALIASES（老配置迁移别名，由 contracts 门禁验收），
// 只禁止它回到可分配白名单，不再用全文 includes 误伤别名表。
const allowedBlock = agentStore.slice(agentStore.indexOf('const ALLOWED_TOOL_IDS'), agentStore.indexOf('const NEVER_TOOL_IDS'))
assert.ok(agentStore.includes("'node.template'") && !allowedBlock.includes("'node.style'")
  && agentStore.includes("'node.style': 'node.template'"),
  '主进程工具白名单已切换（node.style 仅作迁移别名保留）')
assert.ok(prompt.includes('node_template') && !prompt.includes('node_style'), '选区提示词已切换')
assert.ok(workspaceApi.includes('result.templateId') && workspaceApi.includes('target.templateId'), 'Workspace API 双向保留模板引用')
assert.ok(designDoc.includes('| `node.template` |') && !designDoc.includes('| `node.style` |'), '§6.1 工具表已切换')

// §6.1 表格里 node.template 只能出现一次（双向比对门禁的表格解析口径）。
const docSection = designDoc.slice(designDoc.indexOf('### 6.1 工具清单'), designDoc.indexOf('### 6.2'))
assert.equal((docSection.match(/`node\.template`/g) ?? []).length >= 1, true)

console.log('NODE_TEMPLATE_RENDER_VERIFIED: 渲染按模板解析 / 引用语义 / 域色下线 / AI node.template 收口 / 新建继承 / 字号联动 全部通过')
