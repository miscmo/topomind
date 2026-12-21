/**
 * 「面向用户不暴露内部 id，改用业务内容」门禁。
 *
 * 锁住三层，防止以后又退回把 docId / nodeId 原样展示：
 *  1. 数据层：学习会话 context 随盘落业务标题（documentTitle），DTO 同步声明；
 *  2. 算法层真跑：文档分布用业务标题做 label，旧无标题数据只给可读兜底，
 *     绝不再出现 `#截短 id`；
 *  3. 展示层：学习统计卡、agent 工具详情 / 回答 / 变更预览统一走
 *     humanizeDisplayText，发问信封带「工具用 id、给用户用业务名」输出规范。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const readSrc = (p: string) => readFile(new URL('../' + p, import.meta.url), 'utf-8')

let checks = 0
async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn()
  } catch (error) {
    console.error(`  FAIL ${name}`)
    throw error
  }
  checks += 1
  console.log(`  ok  ${name}`)
}

const { classifyInternalId, humanizeDisplayText, INTERNAL_ID_KIND_LABEL } = await import(
  new URL('../src/features/ai-agent/model/displayLabels.ts', import.meta.url).href
) as Record<string, any>
const { computeContextAnalyticsFromSessions, UNNAMED_DOCUMENT_LABEL } = await import(
  new URL('../src/shared/utils/learningAnalytics.ts', import.meta.url).href
) as Record<string, any>

const [
  labelsSrc,
  analyticsSrc,
  contextStoreSrc,
  pluginApiSrc,
  partsSrc,
  timelineSrc,
  markdownSrc,
  previewSrc,
  planCardSrc,
  delegationSrc,
  composerSrc,
  actionsSrc,
  patchSrc,
  pkgSrc,
  verifyAllSrc,
] = await Promise.all([
  readSrc('src/features/ai-agent/model/displayLabels.ts'),
  readSrc('src/shared/utils/learningAnalytics.ts'),
  readSrc('src/features/learning-tracker/model/learningTrackerContextStore.ts'),
  readSrc('src/plugins/public/api.ts'),
  readSrc('src/plugins/builtin/learning-statistics/LearningStatisticsParts.tsx'),
  readSrc('src/features/ai-agent/components/AgentTimelineView.tsx'),
  readSrc('src/features/ai-agent/AiMarkdown.tsx'),
  readSrc('src/features/ai-agent/components/PatchPreview.tsx'),
  readSrc('src/features/ai-agent/components/AgentPlanCard.tsx'),
  readSrc('src/features/ai-agent/components/DelegationCard.tsx'),
  readSrc('src/features/ai-agent/components/AgentComposer.tsx'),
  readSrc('src/features/ai-agent/AgentPanel.parts/useAgentPanelActions.ts'),
  readSrc('src/application/ai/patch/dryRunAgentPatch.ts'),
  readSrc('package.json'),
  readSrc('scripts/verify-all.mjs'),
])

// ───────────────────── 1. 展示层纯函数真跑 ─────────────────────

await check('内部 id 分类覆盖 card / doc_ / grp / e- / ref- / nodes: / ai- 形态', () => {
  assert.equal(classifyInternalId('card-550e8400-e29b-41d4-a716-446655440000'), 'node')
  assert.equal(classifyInternalId('doc_0123456789abcdef0123456789abcdef'), 'document')
  assert.equal(classifyInternalId('grp-550e8400-e29b-41d4-a716-446655440000'), 'group')
  assert.equal(classifyInternalId('e-550e8400-e29b-41d4-a716-446655440000'), 'edge')
  assert.equal(classifyInternalId('ref-document-doc_0123456789abcdef0123456789abcdef'), 'reference')
  assert.equal(classifyInternalId('nodes:card-550e8400-e29b-41d4-a716-446655440000'), 'reference')
  assert.equal(classifyInternalId('ai-mcm2f4k-3x9abc'), 'task')
  for (const word of ['知识图谱', 'documentId', 'card-relevant', 'card', 'doc_short', 'ai-generated-code']) {
    assert.equal(classifyInternalId(word), null, `业务文本 ${word} 不得被误判为内部 id`)
  }
})

await check('humanizeDisplayText：命中业务名 / 未命中类别兜底 / 不误伤正文', () => {
  const docId = 'doc_0123456789abcdef0123456789abcdef'
  const nodeId = 'card-550e8400-e29b-41d4-a716-446655440000'
  const lookup = (id: string) => (id === docId ? '项目周报' : id === nodeId ? '根节点' : undefined)
  const raw = `{"docId":"${docId}","nodeIds":["${nodeId}"],"title":"知识图谱"}`
  const out = humanizeDisplayText(raw, lookup)
  assert.ok(out.includes('「项目周报」') && out.includes('「根节点」'), '命中映射要换成业务名')
  assert.ok(out.includes('"title":"知识图谱"'), '业务正文与 JSON 键名不得改写')
  assert.ok(!out.includes(docId) && !out.includes(nodeId), '输出里不得残留任何内部 id')

  const fallback = humanizeDisplayText(`读取 ${docId} 下的 ${nodeId} 完成`)
  assert.equal(fallback, `读取 ${INTERNAL_ID_KIND_LABEL.document} 下的 ${INTERNAL_ID_KIND_LABEL.node} 完成`)
  assert.ok(!fallback.includes(docId) && !fallback.includes(nodeId))
  assert.equal(humanizeDisplayText(''), '')
})

// ───────────────────── 2. 学习统计：数据层 + 算法层 ─────────────────────

await check('学习会话 context 落业务标题，插件 DTO 同步声明', () => {
  assert.ok(contextStoreSrc.includes('documentTitle?: string'), '采集层类型需声明 documentTitle')
  assert.ok(contextStoreSrc.includes('resolveDocumentTitle'), '采集层需把 documentId 解析成业务标题')
  assert.ok(contextStoreSrc.includes('...(documentTitle ? { documentTitle } : {})'), '业务标题需随会话落盘')
  assert.ok(pluginApiSrc.includes('documentTitle?: string'), '插件 DTO 需同步声明 documentTitle')
})

await check('文档分布用业务标题做 label，旧数据只给可读兜底', () => {
  const docA = 'doc_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const docB = 'doc_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
  const session = (id: string, context: Record<string, unknown>) => ({
    id, startTime: 0, endTime: 60, duration: 60, context,
  })
  const analytics = computeContextAnalyticsFromSessions([
    session('s1', { pageType: 'document', documentId: docA, documentTitle: '项目周报' }),
    session('s2', { pageType: 'document', documentId: docA, documentTitle: '项目周报（改）' }),
    session('s3', { pageType: 'document', documentId: docB }),
  ])
  const distribution = analytics.documentDistribution as Array<{ key: string; label: string; duration: number }>
  assert.equal(distribution.length, 2, '按 documentId 聚合，业务名只用于展示')
  const byKey = new Map(distribution.map(item => [item.key, item]))
  assert.equal(byKey.get(docA)?.label, '项目周报（改）', '文档改名后展示最新业务名')
  assert.equal(byKey.get(docA)?.duration, 120)
  assert.equal(byKey.get(docB)?.label, `${UNNAMED_DOCUMENT_LABEL} 1`, '旧数据无标题时用可读序号兜底')
  for (const item of distribution) {
    assert.ok(!item.label.includes('#'), '不得再出现 #截短 id')
    assert.ok(!item.label.includes(docA) && !item.label.includes(docB), 'label 不得含内部 id')
  }
  assert.ok(analytics.kbDistribution.every((item: { label: string }) => item.label.length > 0))
})

await check('学习统计分布卡 tooltip 用业务名，不再挂内部 key', () => {
  assert.ok(partsSrc.includes('title={item.label}'), 'title 需展示业务名')
  assert.ok(!partsSrc.includes('title={item.key}'), 'tooltip 不得再挂内部 key')
  assert.ok(!analyticsSrc.includes('key.slice(0, 8)'), '算法层不得再截短 id 当标签')
})

// ───────────────────── 3. Agent 对话：展示层 + 输出规范 ─────────────────────

await check('工具详情 / 回答 / 变更预览统一走 humanizeDisplayText', () => {
  assert.ok(timelineSrc.includes("humanizeDisplayText(entry.args, labelOf)"))
  assert.ok(timelineSrc.includes("humanizeDisplayText(entry.result, labelOf)"))
  assert.ok(timelineSrc.includes("humanizeDisplayText(opsText, labelOf)"))
  assert.ok(markdownSrc.includes('humanizeDisplayText(content, labelOf)'), '回答正文需渲染层兜底')
  assert.ok(markdownSrc.includes('labelOf?: DisplayLabelLookup'))
  assert.ok(previewSrc.includes('humanizeDisplayText(item.summary, labelOf)'))
  assert.ok(previewSrc.includes('humanizeDisplayText(compact(item.before), labelOf)'))
  assert.ok(previewSrc.includes('humanizeDisplayText(compact(item.after), labelOf)'))
  assert.ok(planCardSrc.includes('humanizeDisplayText(step.title, labelOf)'), '任务计划标题也需业务化')
  assert.ok(labelsSrc.includes('export function humanizeDisplayText'), '真源需在纯函数模块')
})

await check('委托卡 / 引用条 / 连线摘要不再出现裸 id', () => {
  assert.ok(!delegationSrc.includes('任务 ${record.taskId}'), '委托卡不得展示 taskId')
  assert.ok(!composerSrc.includes('${target.kind}: ${target.id}'), '引用条 tooltip 不得展示内部 id')
  assert.ok(!composerSrc.includes('附加当前文档 ${documentId}'), '当前文档 tooltip 不得展示 documentId')
  assert.ok(composerSrc.includes("documentTitle || '未命名文档'"))
  assert.ok(patchSrc.includes('${source.label}'), '变更摘要连线端点需用节点业务名')
  assert.ok(!patchSrc.includes('新增连线 ${op.source} → ${op.target}'))
  assert.ok(!patchSrc.includes('删除连线 ${edge.source} → ${edge.target}'))
})

await check('发问信封带「工具用 id、给用户用业务名」输出规范', () => {
  assert.ok(actionsSrc.includes('const USER_FACING_NAMING_RULE'), '需要显式输出规范常量')
  assert.ok(actionsSrc.includes('USER_FACING_NAMING_RULE]'), '规范需加入本轮外发信封')
  assert.ok(actionsSrc.includes('不要输出任何内部标识'), '规范需禁止向用户输出内部标识')
  assert.ok(actionsSrc.includes('定位实体与调用工具时必须使用随附的 id'), '不能把工具定位也一起禁掉')
})

await check('门禁已登记 verify-all 与 package.json', () => {
  const pkg = JSON.parse(pkgSrc)
  assert.ok(pkg.scripts['verify:display:labels'], 'package.json 需登记 verify:display:labels')
  assert.ok(verifyAllSrc.includes(`'verify:display:labels'`), 'verify-all.mjs STEPS 需登记该门禁')
})

console.log(`\nDISPLAY_LABELS_VERIFIED (${checks} checks)`)
