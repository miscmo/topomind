/**
 * Phase 1 行为测试：运行下沉（WorkspacePort 主进程端口 + 工具执行 + 提案 / 审批 / 提交）。
 *
 * 无头真跑 SQLite（不启动 Electron、不挂载 AI 面板、无渲染层）：
 *  - 生成物 electron/agent-runtime.generated.js 与源真源逐字一致（不复制第二份工具 / Patch 语义）；
 *  - createPiWorkspacePort：snapshot 从 SQLite 图真源现读、getContext 注入工作区上下文；
 *  - executeTool：只读工具 / 写工具（只产 op 不落库）/ 越权拒绝 / 参数错误 / 文档缺失 /
 *    kb.ask（索引可用 / 不可用）/ plan.update / delegate 例外；
 *  - proposePatch：normalize + dryRun，ready / blocked / documentDigests / snapshotDigest；
 *  - commitPatch：批准后真正写入图与文档（保留白名单字段、未知扩展字段、房间级 zoom/pan/grid/groups、边），
 *    取消零写入，陈旧快照（snapshot_stale）与文档变化拒绝写入且零副作用；
 *  - 提交后 describeDocuments / readDocument 刷新（供渲染层广播）；
 *  - 两个房间 / 两个 run 并行独立执行；
 *  - buildAllowedToolIdSet 与过渡开关（topomind:ai-tool-runtime）真跑；
 *  - summarizeDocument 单一真源（生成物与渲染层共用，字符串 / 数组 / htmlcard 口径）；
 *  - 主进程宿主与渲染层过渡链路静态契约（delegate 例外、事件镜像、草稿闸门、runtime 模式提交）；
 *  - Phase 1.5 静态契约（委托下发 toolRuntime / 中止后不落事件 / 启动清理 pending 审批）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRepository } from '../electron/db/repository.js'
import { createDocumentRepository } from '../electron/db/documents.js'
import { closeAllDatabases } from '../electron/db/connection.js'
import { createPiWorkspacePort, buildAllowedToolIdSet } from '../electron/services/pi-workspace-port.js'
import { AGENT_PATCH_SCHEMA, AGENT_PATCH_VERSION, stableContentDigest, summarizeDocument } from '../electron/agent-runtime.generated.js'
import { buildGeneratedJs, GENERATED_PATH } from './gen-agent-runtime.mts'

let checks = 0
async function check(name, fn) {
  await fn()
  checks += 1
  console.log(`  ok  ${name}`)
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-runtime-p1-'))
const WORK = path.join(ROOT, 'workdir')
const ROOM = '研究'
const ROOM2 = '第二书房'

const storageStub = {
  driver: 'cos',
  async upload() { throw new Error('headless test: storage unavailable') },
  async download() { throw new Error('headless test: storage unavailable') },
  async remove() {},
  async exists() { return false },
  async getAccessUrl(key) { return `local-file://cache/${key}` },
  async list() { return [] },
  invalidate() {},
}

const core = createRepository({ getStorage: () => storageStub, shell: {}, showDialog: async () => [] })
const docs = createDocumentRepository(core)

/** 与 electron/db-service.js 的 dbService 同形（readGraphMeta / writeGraphMeta 等别名一致）。 */
const dbFacade = {
  readGraphMeta: core.getGraphMeta,
  writeGraphMeta: core.setGraphMeta,
  readAppConfig: core.readAppConfig,
  resolveDocumentById: core.resolveDocumentById,
  searchUnifiedDocuments: core.searchUnifiedDocuments,
  listRoomNodeTargets: core.listRoomNodeTargets,
  listDocumentRelations: core.listDocumentRelations,
  listDocumentBacklinks: core.listDocumentBacklinks,
  createTopoDocument: docs.createTopoDocument,
  readTopoDocument: docs.readTopoDocument,
  writeTopoDocument: docs.writeTopoDocument,
  renameTopoDocument: docs.renameTopoDocument,
  deleteTopoDocument: docs.deleteTopoDocument,
}

const logs = []
const indexState = { mode: 'empty', hits: [] }
const indexService = {
  async query() {
    if (indexState.mode === 'throw') throw new Error('index offline')
    return { ok: true, hits: indexState.hits, meta: {} }
  },
}

const port = createPiWorkspacePort({
  getWorkDir: () => WORK,
  getDbService: () => dbFacade,
  getIndexService: () => indexService,
  log: (actionId, detail) => logs.push({ actionId, detail }),
})
const readOnlyPort = createPiWorkspacePort({
  getWorkDir: () => WORK,
  getDbService: () => dbFacade,
  getIndexService: () => null,
})

const READ_ALLOWED = new Set([
  'workspace.getContext', 'document.read', 'document.search', 'graph.read', 'graph.relations',
  'kb.list', 'kb.ask', 'plan.update',
])
const WRITE_ALLOWED = new Set([...READ_ALLOWED, 'node.create', 'node.rename', 'node.template', 'document.draft'])

function functionName(toolId) {
  return toolId.replace(/\./g, '_')
}

const tools = {
  async run(runCtx, name, params, allowed = READ_ALLOWED, callId = `tc-${name}`) {
    return port.executeTool({
      runtime: runCtx.runtime,
      allowedIds: allowed,
      callId,
      name: functionName(name),
      params,
    })
  },
  async runWith(targetPort, runCtx, name, params, allowed = READ_ALLOWED, callId = `tc-${name}`) {
    return targetPort.executeTool({
      runtime: runCtx.runtime,
      allowedIds: allowed,
      callId,
      name: functionName(name),
      params,
    })
  },
}

function parseContent(result) {
  return JSON.parse(result.content)
}

/** 把 Vite/TS 模块用 esbuild 打成 data URL 后在 Node 里真跑（与 verify-ai-agent-contracts 同口径）。 */
async function loadBundle(relativePath) {
  const { build } = await import('esbuild')
  const result = await build({
    entryPoints: [path.resolve(import.meta.dirname, relativePath)],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
  })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

const rootDir = path.resolve(import.meta.dirname, '..')
const readSource = (rel) => fs.readFileSync(path.join(rootDir, rel), 'utf8')

let seedDoc = null
let runCtx = null
let runCtx2 = null
const seedMeta = {
  children: {
    'card-a': {
      name: '量子笔记', kind: 'knowledge', x: 10, y: 20, width: 4, height: 3,
      widthMode: 'manual', templateId: 'preset-clean', groupId: 'grp-1', treeOrder: 0,
      style: { fill: '#eef2ff' }, legacyFlag: 'keep-me',
    },
    'card-b': {
      name: '引力卡片', kind: 'knowledge', x: 260, y: 140,
      emojis: ['book'], container: { kind: 'cardspec', type: 'cardspec', documentId: 'doc_placeholder' },
    },
  },
  edges: [{ id: 'edge-1', source: 'card-a', target: 'card-b', relation: 'subordinate', weight: 'main', lineMode: 'curve' }],
  zoom: 1.25, pan: { x: -100, y: -50 }, grid: { width: 32, height: 32 },
  groups: { 'grp-1': { id: 'grp-1', x: 0, y: 0, width: 4, height: 3 } },
}

try {
  await check('生成物与真源逐字一致：主进程复用渲染层工具 / Patch 纯逻辑，不复制第二份语义', async () => {
    const built = await buildGeneratedJs()
    const onDisk = fs.readFileSync(GENERATED_PATH, 'utf8')
    assert.equal(onDisk, built, 'electron/agent-runtime.generated.js 已过期，请跑 npm run gen:agent-runtime')
    assert.ok(onDisk.includes('// @ts-nocheck'), '生成物必须豁免服务层 checkJs（主进程边界）')
    assert.ok(!/from\s+["']react["']|from\s+["']react-dom/.test(onDisk), '生成物不得包含 React')
    for (const symbol of ['executeToolCall', 'dryRunAgentPatch', 'normalizeAgentPatch', 'commitAgentPatch', 'createWorkspaceApi', 'toWorkspaceSnapshot', 'summarizeDocument']) {
      assert.ok(onDisk.includes(symbol), `生成物缺少 ${symbol}`)
    }
    const portSource = readSource('electron/services/pi-workspace-port.js')
    assert.ok(portSource.includes("from '../agent-runtime.generated.js'"), '工作区端口必须消费生成物')
    assert.ok(!/from\s+['"][^'"]*\/src\//.test(portSource), '主进程代码不得 import src/**')
    // 文档摘要单一真源：主进程端口不再手写副本，渲染层与生成物共用 summarizeDocument.ts。
    assert.ok(portSource.includes('  summarizeDocument,'), '工作区端口必须从生成物消费 summarizeDocument')
    assert.ok(!portSource.includes('function summarizeDocument('), '主进程不得再保留 summarizeDocument 副本')
    assert.ok(!portSource.includes('MAX_HTMLCARD_SOURCE'), '摘要常量属于共享模块，不应留在端口')
    const summarizeSource = readSource('src/features/ai-agent/tools/summarizeDocument.ts')
    assert.ok(summarizeSource.includes("cardKind: 'htmlcard'"), '共享摘要模块必须保留 htmlcard 只读口径')
  })

  await check('summarizeDocument 单一真源行为：字符串 / 数组 / 旧字段正文、htmlcard 截断、imported 只读', () => {
    const smart = summarizeDocument({
      title: '测试文档',
      blocks: [
        { type: 'paragraph', content: '字符串正文块' },
        { type: 'paragraph', content: [{ type: 'text', text: '数组正文块' }] },
        { type: 'paragraph', text: '旧字段正文块' },
        { type: 'paragraph' },
      ],
    })
    assert.equal(smart.blockCount, 4)
    assert.equal(smart.blocks.length, 4)
    assert.equal(smart.blocks[0].text, '字符串正文块')
    assert.equal(smart.blocks[1].text, '数组正文块')
    assert.equal(smart.blocks[2].text, '旧字段正文块')
    assert.equal(smart.blocks[3].text, '')
    assert.equal(smart.content, '字符串正文块\n数组正文块\n旧字段正文块')
    assert.ok(smart.blocks.every((block) => typeof block.id === 'string' && block.id.length > 0), '缺 id 的块必须确定性补齐')
    const htmlCard = summarizeDocument({
      schema: 'topomind.htmlcard-document',
      title: 'HTML',
      html: `<div>${'x'.repeat(30000)}</div>`,
      summary: '摘要',
    })
    assert.equal(htmlCard.cardKind, 'htmlcard')
    assert.equal(htmlCard.readOnly, true)
    assert.equal(htmlCard.html.length, 24000)
    assert.equal(htmlCard.truncated, true)
    const imported = summarizeDocument({ schema: 'topomind.imported-document', title: '导入' })
    assert.equal(imported.imported, true)
    assert.equal(imported.readOnly, true)
    assert.equal(imported.blockCount, 0)
    const raw = summarizeDocument('x'.repeat(8100))
    assert.equal(raw.content.length, 8000)
    assert.equal(raw.truncated, true)
    assert.deepEqual(summarizeDocument(null), { content: '', blockCount: 0, blocks: [] })
  })

  await check('种子夹具：SQLite 知识库 + 图 + 文档可读写；snapshot / getContext 从真源现读且字段保真', async () => {
    assert.equal(core.createWorkDir(WORK).valid, true)
    core.createKbsDir(WORK, ROOM)
    // v3 文档按 node_id 归属：先落图（节点存在）再建文档，与渲染层真实顺序一致。
    core.setGraphMeta(WORK, ROOM, seedMeta)
    seedDoc = await docs.createTopoDocument(WORK, `${ROOM}/card-a`, { type: 'smart', title: '量子笔记' })
    await docs.writeTopoDocument(WORK, `${ROOM}/card-a`, seedDoc.id, {
      schema: 'topomind.smart-document', version: 1, title: '量子笔记',
      blocks: [
        { id: 'b1', type: 'paragraph', content: [{ type: 'text', text: '量子纠缠与拓扑序的笔记正文' }] },
        { id: 'b2', type: 'paragraph', content: [{ type: 'text', text: '第二段用于插入锚点' }] },
      ],
    })
    seedMeta.children['card-a'].primaryDocumentId = seedDoc.id
    core.setGraphMeta(WORK, ROOM, seedMeta)

    runCtx = port.createRuntime({
      roomPath: ROOM,
      workspaceContext: {
        activeTabId: 'tab-research',
        roomPath: ROOM,
        selectedNodeIds: ['card-a'],
        activeDocumentId: seedDoc.id,
        viewport: { x: 12, y: 34, zoom: 1.1 },
      },
    })
    assert.equal(runCtx.roomPath, ROOM)
    assert.equal(runCtx.runtime.delegate, undefined, '主进程工具运行时不含 delegate（S3 委托仍在渲染层）')

    const snap = runCtx.runtime.snapshot()
    assert.equal(snap.roomPath, ROOM)
    assert.equal(snap.nodes.length, 2)
    assert.equal(snap.edges.length, 1)
    const nodeA = snap.nodes.find((node) => node.id === 'card-a')
    assert.equal(nodeA.label, '量子笔记')
    assert.deepEqual(nodeA.position, { x: 10, y: 20 })
    assert.equal(nodeA.templateId, 'preset-clean')
    assert.equal(nodeA.treeOrder, 0)
    assert.deepEqual(nodeA.style, { fill: '#eef2ff' })
    const nodeB = snap.nodes.find((node) => node.id === 'card-b')
    assert.equal(nodeB.containerType, 'cardspec')
    assert.equal(snap.edges[0].id, 'edge-1')
    assert.equal(snap.edges[0].relation, 'subordinate')
    assert.equal(snap.edges[0].weight, 'main')

    const ctx = runCtx.runtime.getContext()
    assert.equal(ctx.activeTabId, 'tab-research')
    assert.equal(ctx.roomPath, ROOM)
    assert.equal(ctx.workDir, WORK)
    assert.deepEqual(ctx.selectedNodeIds, ['card-a'])
    assert.equal(ctx.activeDocumentId, seedDoc.id)
    assert.deepEqual(ctx.viewport, { x: 12, y: 34, zoom: 1.1 })
  })

  await check('无头执行只读工具：getContext / graph.read / document.read / search / kb.list / graph.relations', async () => {
    const ctxResult = await tools.run(runCtx, 'workspace.getContext', {})
    assert.equal(ctxResult.outcomeKind, 'result')
    assert.equal(ctxResult.isError, false)
    const ctxPayload = parseContent(ctxResult)
    assert.equal(ctxPayload.activeTabId, 'tab-research')
    assert.equal(ctxPayload.roomPath, ROOM)
    assert.equal(ctxPayload.nodeCount, 2)
    assert.equal(ctxPayload.edgeCount, 1)

    const graphResult = await tools.run(runCtx, 'graph.read', {})
    assert.equal(graphResult.outcomeKind, 'result')
    const graphPayload = parseContent(graphResult)
    assert.equal(graphPayload.roomPath, ROOM)
    assert.equal(graphPayload.totalNodes, 2)
    assert.equal(graphPayload.totalEdges, 1)
    assert.ok(graphPayload.nodes.some((node) => node.id === 'card-a' && node.label === '量子笔记'))

    const docResult = await tools.run(runCtx, 'document.read', { docId: seedDoc.id })
    assert.equal(docResult.outcomeKind, 'result')
    const docPayload = parseContent(docResult)
    assert.equal(docPayload.blockCount, 2)
    assert.ok(docPayload.content.includes('量子纠缠与拓扑序'))
    assert.equal(docPayload.blocks[0].id, 'b1')
    assert.equal(docPayload.blocks[1].id, 'b2')

    const searchResult = await tools.run(runCtx, 'document.search', { query: '量子' })
    assert.equal(searchResult.outcomeKind, 'result')
    const searchPayload = parseContent(searchResult)
    assert.ok(searchPayload.count >= 1, '统一文档检索应命中种子文档')
    assert.ok(searchPayload.hits.some((hit) => hit.docId === seedDoc.id))

    const kbResult = await tools.run(runCtx, 'kb.list', {})
    assert.equal(kbResult.outcomeKind, 'result')
    assert.ok(parseContent(kbResult).count >= 1)

    const relationsResult = await tools.run(runCtx, 'graph.relations', { nodeId: 'card-a' })
    assert.equal(relationsResult.outcomeKind, 'result')
    const relationsPayload = parseContent(relationsResult)
    assert.equal(relationsPayload.graphEdges.length, 1)
    assert.equal(relationsPayload.graphEdges[0].id, 'edge-1')
  })

  await check('只读工具异常 / 越权拒绝 / 文档缺失 / kb.ask（索引命中与外发不泄漏 docId）', async () => {
    // 越权：白名单里没有 node.create → 工具层直接拒绝，不进入 handler。
    const denied = await tools.run(runCtx, 'node.create', { roomPath: ROOM, title: '越权', position: { x: 0, y: 0 } }, READ_ALLOWED, 'tc-deny')
    assert.equal(denied.outcomeKind, 'error')
    assert.equal(denied.isError, true)
    assert.ok(denied.content.includes('不在当前智能体允许范围内'))

    // 参数错误：由 handler 归一成 error outcome，不抛穿。
    const badArgs = await tools.run(runCtx, 'document.read', {}, READ_ALLOWED, 'tc-bad')
    assert.equal(badArgs.outcomeKind, 'error')
    assert.ok(badArgs.content.includes('缺少参数 docId'))

    // 缺失文档：读工具返回 empty 标记而不是抛错。
    const missing = await tools.run(runCtx, 'document.read', { docId: 'doc_missing' }, READ_ALLOWED, 'tc-miss')
    assert.equal(missing.outcomeKind, 'result')
    const missingPayload = parseContent(missing)
    assert.equal(missingPayload.empty, true)
    assert.equal(missingPayload.reason, '文档未解析到所在卡片')

    // kb.ask 有命中：references 字段随结果返回，外发文本只含 [ref:i] 不含 docId。
    indexState.mode = 'ok'
    indexState.hits = [{
      ref: 1,
      docId: seedDoc.id,
      cardPath: `${ROOM}/card-a`,
      title: '量子笔记',
      breadcrumb: '研究 / card-a',
      text: '量子纠缠与拓扑序',
      charRange: [0, 8],
      score: 0.9,
    }]
    const asked = await tools.run(runCtx, 'kb.ask', { question: '量子笔记讲了什么', topK: 3 }, READ_ALLOWED, 'tc-ask')
    assert.equal(asked.outcomeKind, 'result')
    assert.equal(asked.references.length, 1)
    assert.equal(asked.references[0].docId, seedDoc.id)
    assert.ok(asked.content.includes('[ref:1]'))
    assert.ok(!asked.content.includes(seedDoc.id), '外发文本不得包含 docId')

    // kb.ask 索引异常：降级成 kb_index_unavailable 错误，不抛穿。
    indexState.mode = 'throw'
    const indexDown = await tools.run(runCtx, 'kb.ask', { question: '任意问题' }, READ_ALLOWED, 'tc-ask-down')
    assert.equal(indexDown.outcomeKind, 'error', indexDown.content)
    assert.ok(indexDown.content.includes('kb_index_unavailable'), indexDown.content)
    indexState.mode = 'empty'
    indexState.hits = []

    // 端口未注入索引服务：直接返回结构化降级结果。
    const noIndexCtx = readOnlyPort.createRuntime({
      roomPath: ROOM,
      workspaceContext: { roomPath: ROOM, activeTabId: 'tab-research', selectedNodeIds: [], activeDocumentId: null },
    })
    const noIndexResult = await readOnlyPort.executeTool({
      runtime: noIndexCtx.runtime,
      allowedIds: READ_ALLOWED,
      callId: 'tc-no-index',
      name: 'kb_ask',
      params: { question: '任意问题' },
    })
    assert.equal(noIndexResult.outcomeKind, 'error')
    assert.ok(noIndexResult.content.includes('kb_index_unavailable'))
  })

  await check('plan.update 返回计划；agent.delegate 在主进程端口不可用（S3 委托例外仍在渲染层）', async () => {
    const plan = await tools.run(runCtx, 'plan.update', {
      steps: [
        { id: 's1', title: '读取文档', status: 'done' },
        { title: '整理变更建议', status: 'in_progress' },
      ],
    }, READ_ALLOWED, 'tc-plan')
    assert.equal(plan.outcomeKind, 'result')
    assert.ok(Array.isArray(plan.plan) && plan.plan.length === 2)
    assert.equal(plan.plan[0].id, 's1')
    assert.ok(plan.plan[1].id, '缺省步骤 id 应自动补齐')

    const delegate = await tools.run(runCtx, 'agent.delegate', { subAgentId: 'researcher', task: '调研' }, new Set([...READ_ALLOWED, 'agent.delegate']), 'tc-delegate')
    assert.equal(delegate.outcomeKind, 'error')
    assert.ok(delegate.content.includes('delegate_unavailable'))
  })

  await check('写工具只产 op 不落库（写闸门）：node.create / node.rename / node.template / document.draft', async () => {
    const beforeMeta = JSON.stringify(core.getGraphMeta(WORK, ROOM))
    const beforeDoc = JSON.stringify(await docs.readTopoDocument(WORK, `${ROOM}/card-a`, seedDoc.id))

    const rename = await tools.run(runCtx, 'node.rename', { nodeId: 'card-a', title: '量子笔记 · 改名' }, WRITE_ALLOWED, 'tc-w-rename')
    assert.equal(rename.outcomeKind, 'patch')
    assert.equal(rename.ops.length, 1)
    assert.equal(rename.ops[0].op, 'node.rename')
    assert.equal(rename.ops[0].nodeId, 'card-a')

    const create = await tools.run(runCtx, 'node.create', {
      roomPath: ROOM, title: 'AI 新节点', position: { x: 320, y: 480 },
    }, WRITE_ALLOWED, 'tc-w-create')
    assert.equal(create.outcomeKind, 'patch')
    assert.equal(create.ops[0].op, 'node.create')
    assert.equal(create.ops[0].title, 'AI 新节点')

    const template = await tools.run(runCtx, 'node.template', { nodeIds: ['card-b'], templateId: 'preset-blue' }, WRITE_ALLOWED, 'tc-w-template')
    assert.equal(template.outcomeKind, 'patch')
    assert.equal(template.ops[0].op, 'node.template')

    const draft = await tools.run(runCtx, 'document.draft', {
      documentId: seedDoc.id,
      afterBlockId: 'b1',
      blocks: [{ type: 'paragraph', text: 'AI 追加段落' }],
    }, WRITE_ALLOWED, 'tc-w-draft')
    assert.equal(draft.outcomeKind, 'patch')
    assert.equal(draft.ops[0].op, 'document.insert_blocks')
    assert.equal(draft.ops[0].documentId, seedDoc.id)

    assert.equal(JSON.stringify(core.getGraphMeta(WORK, ROOM)), beforeMeta, '写工具执行不得改动图数据')
    assert.equal(JSON.stringify(await docs.readTopoDocument(WORK, `${ROOM}/card-a`, seedDoc.id)), beforeDoc, '写工具执行不得改动文档')
  })

  let proposal = null
  await check('proposePatch：主进程 normalize + dryRun，ready / blocked / digest 齐备且不写库', async () => {
    const ops = [
      ...(await tools.run(runCtx, 'node.rename', { nodeId: 'card-a', title: '量子笔记 · 改名' }, WRITE_ALLOWED, 'tc-p-rename')).ops,
      ...(await tools.run(runCtx, 'node.create', { roomPath: ROOM, title: 'AI 新节点', position: { x: 320, y: 480 } }, WRITE_ALLOWED, 'tc-p-create')).ops,
      ...(await tools.run(runCtx, 'node.template', { nodeIds: ['card-b'], templateId: 'preset-blue' }, WRITE_ALLOWED, 'tc-p-template')).ops,
      ...(await tools.run(runCtx, 'document.draft', {
        documentId: seedDoc.id, afterBlockId: 'b1',
        blocks: [{ type: 'paragraph', text: 'AI 追加段落' }],
      }, WRITE_ALLOWED, 'tc-p-draft')).ops,
    ]
    assert.equal(ops.length, 4)

    proposal = await port.proposePatch(runCtx, { taskId: 'task-p1', ops })
    assert.equal(proposal.patch.schema, AGENT_PATCH_SCHEMA)
    assert.equal(proposal.patch.version, AGENT_PATCH_VERSION)
    assert.equal(proposal.patch.taskId, 'task-p1')
    assert.equal(proposal.patch.ops.length, 4)
    assert.equal(proposal.plan.taskId, 'task-p1')
    assert.equal(proposal.plan.readyCount, 4)
    assert.equal(proposal.plan.blockedCount, 0)
    assert.deepEqual(proposal.plan.items.map((item) => item.opId), [
      '0:node.rename', '1:node.create', '2:node.template', '3:document.insert_blocks',
    ])
    assert.equal(typeof proposal.plan.snapshotDigest, 'string')
    assert.ok(proposal.plan.snapshotDigest.length > 0)
    const seedContent = await docs.readTopoDocument(WORK, `${ROOM}/card-a`, seedDoc.id)
    assert.equal(proposal.plan.documentDigests[seedDoc.id], stableContentDigest(seedContent))
    assert.equal(proposal.plan.requiresConfirmation, true)

    // 提案阶段零写入。
    const metaAfterPropose = core.getGraphMeta(WORK, ROOM)
    assert.equal(metaAfterPropose.children['card-a'].name, '量子笔记')
    assert.equal(Object.keys(metaAfterPropose.children).length, 2)
    assert.equal(metaAfterPropose.children['card-b'].templateId, undefined)
    const docAfterPropose = await docs.readTopoDocument(WORK, `${ROOM}/card-a`, seedDoc.id)
    assert.equal(docAfterPropose.blocks.length, 2)

    // 不可执行的 op 只标 blocked，不进 ready。
    const blockedProposal = await port.proposePatch(runCtx, {
      taskId: 'task-blocked',
      ops: [
        { op: 'node.rename', nodeId: 'missing-node', title: '不存在' },
        { op: 'node.template', nodeIds: ['card-b'], templateId: 'no-such-template' },
      ],
    })
    assert.equal(blockedProposal.plan.readyCount, 0)
    assert.equal(blockedProposal.plan.blockedCount, 2)
    assert.equal(blockedProposal.plan.items[0].status, 'blocked')
    assert.equal(blockedProposal.plan.items[0].blockedReason, 'target_not_found')
    assert.equal(blockedProposal.plan.items[1].status, 'blocked')
  })

  await check('commitPatch：批准后图 + 文档真正落库，白名单字段 / 未知字段 / 房间级字段 / 边全部保留', async () => {
    logs.length = 0
    const selectedOpIds = proposal.plan.items.filter((item) => item.status === 'ready').map((item) => item.opId)
    const result = await port.commitPatch(runCtx, {
      patch: proposal.patch,
      plan: proposal.plan,
      selectedOpIds,
    })
    assert.equal(result.ok, true)
    assert.deepEqual(result.appliedOpIds, selectedOpIds)
    assert.deepEqual(result.skippedOpIds, [])
    assert.deepEqual(result.issues, [])
    assert.equal(result.undoSteps, 1, '一次任务图变更合并为 1 步撤销')

    const meta = core.getGraphMeta(WORK, ROOM)
    const childA = meta.children['card-a']
    assert.equal(childA.name, '量子笔记 · 改名')
    assert.equal(childA.primaryDocumentId, seedDoc.id)
    assert.equal(childA.templateId, 'preset-clean')
    assert.equal(childA.groupId, 'grp-1')
    assert.equal(childA.widthMode, 'manual')
    assert.equal(childA.treeOrder, 0)
    assert.equal(childA.x, 10)
    assert.equal(childA.y, 20)
    assert.equal(childA.width, 4)
    assert.equal(childA.height, 3)
    assert.equal(childA.legacyFlag, 'keep-me', '未知扩展字段必须原样带回')
    assert.deepEqual(childA.style, { fill: '#eef2ff' })
    assert.equal(meta.children['card-b'].templateId, 'preset-blue')

    const createdEntries = Object.entries(meta.children).filter(([, child]) => child.name === 'AI 新节点')
    assert.equal(createdEntries.length, 1)
    const created = createdEntries[0][1]
    assert.equal(created.x, 320)
    assert.equal(created.y, 480)

    assert.equal(meta.zoom, 1.25)
    assert.deepEqual(meta.pan, { x: -100, y: -50 })
    assert.deepEqual(meta.grid, { width: 32, height: 32 })
    assert.deepEqual(meta.groups['grp-1'], { id: 'grp-1', x: 0, y: 0, width: 4, height: 3 })
    assert.equal(meta.edges.length, 1)
    assert.equal(meta.edges[0].id, 'edge-1')
    assert.equal(meta.edges[0].source, 'card-a')
    assert.equal(meta.edges[0].target, 'card-b')
    assert.equal(meta.edges[0].relation, 'subordinate')
    assert.equal(meta.edges[0].weight, 'main')
    assert.equal(meta.edges[0].lineMode, 'curve')

    const docAfter = await docs.readTopoDocument(WORK, `${ROOM}/card-a`, seedDoc.id)
    assert.equal(docAfter.blocks.length, 3)
    const insertedIndex = docAfter.blocks.findIndex((block) => JSON.stringify(block).includes('AI 追加段落'))
    assert.equal(insertedIndex, 1, 'insert_blocks 必须插在 afterBlockId 之后')
    assert.equal(docAfter.blocks[0].id, 'b1')
    assert.equal(docAfter.blocks[2].id, 'b2')

    assert.equal(logs.length, 1, '一次提交只记一条 ai.patch_commit')
    assert.equal(logs[0].actionId, 'ai.patch_commit')
    assert.equal(logs[0].detail.taskId, 'task-p1')
    assert.equal(logs[0].detail.applied, 4)
    assert.equal(logs[0].detail.undoSteps, 1)
    assert.equal(typeof logs[0].detail.affected, 'number')
  })

  await check('提交后 describeDocuments / readDocument 刷新（摘要与块列表反映最新落盘内容）', async () => {
    const preDigest = proposal.plan.documentDigests[seedDoc.id]
    const described = await port.describeDocuments([seedDoc.id, 'doc_missing'])
    const state = described[seedDoc.id]
    assert.ok(state, '已提交文档必须可被 describeDocuments 解析')
    const resolution = core.resolveDocumentById(WORK, seedDoc.id)
    assert.equal(state.cardPath, resolution.cardPath)
    assert.equal(state.documentId, seedDoc.id)
    assert.equal(state.title, '量子笔记')
    assert.equal(state.blockCount, 3)
    assert.equal(state.dirty, false)
    assert.ok(state.blockIds.includes('b1'))
    assert.notEqual(state.digest, preDigest, '文档摘要必须随落盘内容变化')
    assert.equal(state.digest, stableContentDigest(state.content))
    assert.equal('doc_missing' in described, false)

    const reread = await runCtx.runtime.read.readDocument(seedDoc.id)
    assert.equal(reread.blockCount, 3)
    assert.ok(reread.content.includes('AI 追加段落'))
    const missing = await runCtx.runtime.read.readDocument('doc_missing')
    assert.equal(missing.empty, true)
  })

  await check('陈旧快照拒绝：预览后图 / 文档被改 → snapshot_stale，零写入', async () => {
    const preState = await docs.readTopoDocument(WORK, `${ROOM}/card-a`, seedDoc.id)
    const staleProposal = await port.proposePatch(runCtx, {
      taskId: 'task-stale',
      ops: [
        { op: 'node.rename', nodeId: 'card-b', title: 'AI 不该写入的标题' },
        { op: 'document.insert_blocks', documentId: seedDoc.id, blocks: [{ type: 'paragraph', text: 'AI 不该写入的段落' }] },
      ],
    })
    assert.equal(staleProposal.plan.readyCount, 2)

    // 预览后模拟用户在画布上修改房间（例如新增一个节点）→ 快照 digest 变化。
    const externalMeta = core.getGraphMeta(WORK, ROOM)
    externalMeta.children['card-external'] = { name: '外部新增节点', kind: 'knowledge', x: 500, y: 500 }
    core.setGraphMeta(WORK, ROOM, externalMeta)

    const staleCommit = await port.commitPatch(runCtx, {
      patch: staleProposal.patch,
      plan: staleProposal.plan,
      selectedOpIds: staleProposal.plan.items.map((item) => item.opId),
    })
    assert.equal(staleCommit.ok, false)
    assert.equal(staleCommit.appliedOpIds.length, 0)
    assert.ok(staleCommit.issues.length >= 1)
    assert.equal(staleCommit.issues[0].code, 'snapshot_stale')
    assert.ok(staleCommit.issues[0].message.includes('预览后工作区已变化'))
    assert.equal(staleCommit.undoSteps, 0)

    const meta = core.getGraphMeta(WORK, ROOM)
    assert.equal(meta.children['card-b'].name, '引力卡片', '陈旧提交不得写入节点改名')
    assert.equal(meta.children['card-external'].name, '外部新增节点')
    const docNow = await docs.readTopoDocument(WORK, `${ROOM}/card-a`, seedDoc.id)
    assert.equal(docNow.blocks.length, 3, '图摘要失配时文档也零写入')
    assert.equal(JSON.stringify(docNow), JSON.stringify(preState))

    // 文档在预览后被改动（图未变）→ document_revision_mismatch，同样零写入。
    const nextProposal = await port.proposePatch(runCtx, {
      taskId: 'task-stale-doc',
      ops: [{ op: 'document.insert_blocks', documentId: seedDoc.id, blocks: [{ type: 'paragraph', text: '第二段 AI 追加' }] }],
    })
    assert.equal(nextProposal.plan.readyCount, 1)
    await docs.writeTopoDocument(WORK, `${ROOM}/card-a`, seedDoc.id, {
      ...docNow,
      blocks: [...docNow.blocks, { id: 'b-user', type: 'paragraph', content: [{ type: 'text', text: '用户手工追加' }] }],
    })
    const staleDocCommit = await port.commitPatch(runCtx, {
      patch: nextProposal.patch,
      plan: nextProposal.plan,
      selectedOpIds: nextProposal.plan.items.map((item) => item.opId),
    })
    assert.equal(staleDocCommit.ok, false)
    assert.ok(staleDocCommit.issues.some((issue) => issue.code === 'document_revision_mismatch'))
    const docAfterStale = await docs.readTopoDocument(WORK, `${ROOM}/card-a`, seedDoc.id)
    assert.equal(docAfterStale.blocks.length, 4, '文档写入失败必须零写入')
    assert.ok(!JSON.stringify(docAfterStale).includes('第二段 AI 追加'))
  })

  await check('取消 / 防御分支：空勾选零写入，缺 patch、缺房间均返回结构化失败', async () => {
    const proposal2 = await port.proposePatch(runCtx, {
      taskId: 'task-cancel',
      ops: [{ op: 'node.rename', nodeId: 'card-b', title: '不应生效' }],
    })
    const metaBefore = JSON.stringify(core.getGraphMeta(WORK, ROOM))
    const cancelled = await port.commitPatch(runCtx, {
      patch: proposal2.patch,
      plan: proposal2.plan,
      selectedOpIds: [],
    })
    assert.equal(cancelled.ok, true)
    assert.deepEqual(cancelled.appliedOpIds, [])
    assert.deepEqual(cancelled.skippedOpIds, ['0:node.rename'])
    assert.equal(cancelled.undoSteps, 0)
    assert.equal(JSON.stringify(core.getGraphMeta(WORK, ROOM)), metaBefore)

    const noPatch = await port.commitPatch(runCtx, { patch: null, plan: null, selectedOpIds: ['0:node.rename'] })
    assert.equal(noPatch.ok, false)
    assert.equal(noPatch.issues[0].code, 'proposal_missing')

    const emptyCtx = port.createRuntime({ roomPath: '' })
    const noRoom = await port.commitPatch(emptyCtx, {
      patch: proposal2.patch,
      plan: proposal2.plan,
      selectedOpIds: ['0:node.rename'],
    })
    assert.equal(noRoom.ok, false)
    assert.equal(noRoom.issues[0].code, 'workspace_unavailable')
  })

  await check('两个房间 / 两个 run 并行执行互不干扰（会话级 runtime 相互独立）', async () => {
    core.createKbsDir(WORK, ROOM2)
    core.setGraphMeta(WORK, ROOM2, {
      children: { 's-card': { name: '第二房间节点', kind: 'knowledge', x: 40, y: 60 } },
      edges: [],
    })
    runCtx2 = port.createRuntime({ roomPath: ROOM2, workspaceContext: { roomPath: ROOM2 } })
    assert.equal(runCtx2.runtime.snapshot().nodes.length, 1)

    const [readA, readB] = await Promise.all([
      tools.run(runCtx, 'graph.read', {}, READ_ALLOWED, 'tc-par-a'),
      tools.run(runCtx2, 'graph.read', {}, READ_ALLOWED, 'tc-par-b'),
    ])
    assert.equal(parseContent(readA).roomPath, ROOM)
    assert.equal(parseContent(readB).roomPath, ROOM2)
    assert.equal(parseContent(readA).totalNodes >= 3, true)
    assert.equal(parseContent(readB).totalNodes, 1)

    const [propA, propB] = await Promise.all([
      port.proposePatch(runCtx, { taskId: 'task-par-a', ops: [{ op: 'node.rename', nodeId: 'card-b', title: '并行改名甲' }] }),
      port.proposePatch(runCtx2, { taskId: 'task-par-b', ops: [{ op: 'node.rename', nodeId: 's-card', title: '并行改名乙' }] }),
    ])
    assert.equal(propA.plan.readyCount, 1)
    assert.equal(propB.plan.readyCount, 1)
    const [commitA, commitB] = await Promise.all([
      port.commitPatch(runCtx, { patch: propA.patch, plan: propA.plan, selectedOpIds: ['0:node.rename'] }),
      port.commitPatch(runCtx2, { patch: propB.patch, plan: propB.plan, selectedOpIds: ['0:node.rename'] }),
    ])
    assert.equal(commitA.ok, true)
    assert.equal(commitB.ok, true)
    assert.equal(core.getGraphMeta(WORK, ROOM).children['card-b'].name, '并行改名甲')
    assert.equal(core.getGraphMeta(WORK, ROOM2).children['s-card'].name, '并行改名乙')
    assert.equal(core.getGraphMeta(WORK, ROOM2).children['card-b'], undefined, '第二房间不得混入第一房间节点')
  })

  await check('buildAllowedToolIdSet 与过渡开关（topomind:ai-tool-runtime）真跑', async () => {
    assert.deepEqual([...buildAllowedToolIdSet({ allowedToolIds: ['document.read', 'node.create'] })], ['document.read', 'node.create'])
    assert.deepEqual([...buildAllowedToolIdSet({
      toolDefinitions: [
        { function: { name: 'document_read' } },
        { function: { name: 'node_create' } },
      ],
    })], ['document.read', 'node.create'])
    assert.equal(buildAllowedToolIdSet({ allowedToolIds: [], toolDefinitions: [{ function: { name: 'graph_read' } }] }).has('graph.read'), true)
    assert.equal(buildAllowedToolIdSet(null).size, 0)
    assert.equal(buildAllowedToolIdSet({ allowedToolIds: [''] }).size, 0)

    const flag = await loadBundle('../src/features/ai-agent/model/toolRuntimeFlag.ts')
    const readMode = flag.readAgentToolRuntimeMode
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    try {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: undefined })
      assert.equal(readMode(), 'main', 'localStorage 不可用时默认主进程执行')
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: { getItem: (key) => (key === 'topomind:ai-tool-runtime' ? 'renderer' : null) },
      })
      assert.equal(readMode(), 'renderer', '显式 renderer 开关回退旧反向链路')
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: { getItem: () => null },
      })
      assert.equal(readMode(), 'main')
    } finally {
      if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
      else delete globalThis.localStorage
    }
  })

  await check('主进程宿主接线静态契约：工具主进程执行 / 提案冻结 / commit 走唯一写点 / 事件镜像 / 委托例外', () => {
    const host = readSource('electron/services/pi-agent-host.js')
    const portSource = readSource('electron/services/pi-workspace-port.js')
    const ipcPi = readSource('electron/ipc/pi.js')
    const ipcAi = readSource('electron/ipc/ai.js')
    const contract = readSource('src/shared/ipc/contract.ts')
    const piBackend = readSource('src/core/pi-backend.ts')
    const piTypes = readSource('src/shared/ipc/pi-types.ts')

    // 1) 委托元工具与显式 renderer 开关仍走旧反向通道；其余工具在主进程直接执行。
    assert.ok(host.includes("DELEGATE_TOOL_NAMES = new Set(['agent_delegate'])"))
    const gateIndex = host.indexOf('if (run.toolRuntimeCtx && !DELEGATE_TOOL_NAMES.has(name))')
    const timeoutIndex = host.indexOf('const timer = setTimeout(')
    assert.ok(gateIndex > 0 && timeoutIndex > gateIndex, '主进程工具路径必须早于 30s renderer 反向通道')
    assert.ok(host.includes('return executeMainTool(run, name, params, toolCallId)'))
    assert.ok(host.includes('TOOL_REQUEST_TIMEOUT_MS = 30000'), '旧链路超时仅作为回退路径保留')
    assert.ok(host.includes('result = await host.workspacePort.executeTool({'))
    assert.ok(host.includes('runtime: run.toolRuntimeCtx.runtime'), '主进程执行必须使用 run 级 runtime')
    assert.ok(host.includes('allowedIds: run.allowedToolIds'))

    // 2) 主进程执行后的事件镜像与写闸门累计（与渲染层旧上报同字段）。
    for (const eventType of ['tool_call', 'tool_result', 'references', 'plan_update']) {
      assert.ok(host.includes(`appendRunEvent(run, '${eventType}'`), `主进程必须把 ${eventType} 写入事件表`)
    }
    assert.ok(host.includes("emit(run, { type: 'tool_call', callId, toolId: name, args })"))
    assert.ok(host.includes("emit(run, {") && host.includes("type: 'tool_result',") && host.includes('result: content,'))
    assert.ok(host.includes('durationMs: Number(result.durationMs) || 0'))
    assert.ok(host.includes('run.writeGateHit = true') && host.includes('run.pendingOps.push(...ops)'))
    assert.ok(host.includes('run.contextChars += content.length'))

    // 3) run 装配：默认主进程、renderer 可回退；委托缺省仍渲染层；workspacePort 缺失自动退回。
    assert.ok(host.includes("data.toolRuntime === 'renderer' ? 'renderer' : 'main'"))
    assert.ok(host.includes("mode === 'delegate'") && host.includes("data.toolRuntime === 'main' ? 'main' : 'renderer'"))
    assert.ok(host.includes('function attachToolRuntime(run, data)'))
    assert.ok(host.includes("if (run.toolRuntimeMode !== 'main' || !host?.workspacePort?.createRuntime) return"))
    assert.ok(host.includes('run.toolRuntimeCtx = host.workspacePort.createRuntime({'))
    assert.ok(host.includes('toolRuntimeCtx: null'))
    assert.ok(host.includes('allowedToolIds: buildAllowedToolIdSet(data)'))
    const startAttach = host.indexOf('const run = createRun(taskId, data, \'main\')')
    assert.ok(startAttach > 0 && host.indexOf('attachToolRuntime(run, data)', startAttach) > startAttach, 'startPiRun 必须在 runs.set 前装配 runtime')

    // 4) 提案由主进程 normalize + dryRun 并冻结在 pendingPatches，run dispose 后仍可审批。
    assert.ok(host.includes('const proposal = await host.workspacePort.proposePatch(run.toolRuntimeCtx, {'))
    assert.ok(host.includes('pendingPatches.set(requestId, {'))
    assert.ok(host.includes('patch: proposal.patch') && host.includes('plan: proposal.plan'))
    assert.ok(host.includes("appendRunEvent(run, 'proposal_created'"))
    assert.ok(host.includes('payload = { ...payload, patch: proposal.patch, plan: proposal.plan }'))
    assert.ok(host.includes('async function pushPatchRequest(run)') && host.includes('await pushPatchRequest(run)'))
    assert.ok(host.includes('import { buildAllowedToolIdSet } from \'./pi-workspace-port.js\''))
    assert.ok(host.includes('for (const [requestId, pending] of pendingPatches)') && host.includes('if (pending.sessionId === id) pendingPatches.delete(requestId)'))
    assert.ok(host.includes('export async function deletePiRunSession(sessionId)'), '删除会话必须先中止该会话的后台 run')
    assert.ok(host.includes('try { await abortPiRun(run.taskId) } catch'), '删除会话必须中止 sessionId 匹配的在途 run')
    assert.ok(ipcPi.includes('await deletePiRunSession(id)'), 'delete IPC 必须等待 run 中止与 DB 清理后再删文件')

    // 5) 唯一写执行点仍是 commitAgentPatch（经 workspacePort.commitPatch），并写 approval_resolved 留痕。
    assert.ok(host.includes('export async function commitPiPatch(payload)'))
    assert.ok(host.includes('result = await host.workspacePort.commitPatch(pending.runCtx, {'))
    assert.ok(host.includes("code: 'request_not_found'"))
    assert.ok(host.includes("decision: 'discarded', selectedOpIds: [], requestId"))
    assert.ok(host.includes("decision: 'approved', selectedOpIds, requestId"))
    assert.ok(host.includes("decision: 'failed', selectedOpIds, requestId"))
    assert.ok(host.includes('appendPendingEvent(pending, \'approval_resolved\'') && host.includes('async function collectWrittenDocuments(pending, appliedOpIds)'))
    assert.ok(host.includes('const documents = await collectWrittenDocuments(pending, appliedOpIds)'))
    assert.ok(portSource.includes('commitAgentPatch('), '主进程提交必须走 commitAgentPatch 唯一写点')
    assert.ok(portSource.includes('deleteTopoDocument: async')
      && portSource.includes('db.deleteTopoDocument(workDir(), cardPath, documentId)'),
    '文档端口必须绑定回滚删除能力（§9 D5-B 整批快照回滚）')
    assert.ok(!portSource.includes('../src/'), '主进程端口不得引用 src/**')

    // 6) IPC 与契约：pi:patch:commit 三处登记（contract / backend / handler），依赖注入在 ai.js。
    assert.ok(contract.includes("'pi:patch:commit'"))
    assert.ok(piTypes.includes('interface PiPatchCommitPayload') && piTypes.includes('interface PiPatchCommitResult'))
    assert.ok(piTypes.includes("toolRuntime?: 'main' | 'renderer'"), '启动载荷必须带过渡开关')
    assert.ok(piTypes.includes('workspaceContext?: PiWorkspaceContextPayload'))
    assert.ok(piBackend.includes("export function respondPiPatchCommit(payload: PiPatchCommitPayload): Promise<PiPatchCommitResult>"))
    assert.ok(piBackend.includes("invoke('pi:patch:commit', payload)"))
    assert.ok(ipcPi.includes("ipcMain.handle('pi:patch:commit', function(e, payload) { return commitPiPatch(payload); })"))
    assert.ok(ipcAi.includes('createPiWorkspacePort({') && ipcAi.includes('workspacePort }'))
    assert.ok(ipcAi.includes('initPiHost({ keyStore: aiKeyStore, getWorkDir: currentAiWorkDir, send: piSend, log: mainLog, workspacePort })'))
  })

  await check('渲染层过渡链路静态契约：审批走 runtime 分支 / 草稿闸门 / 外部写入广播 / 实时镜像', () => {
    const patchActions = readSource('src/features/ai-agent/model/patchActions.ts')
    const endpoint = readSource('src/features/ai-agent/pi/piToolEndpoint.ts')
    const adapter = readSource('src/features/ai-agent/pi/piEventAdapter.ts')
    const actions = readSource('src/features/ai-agent/AgentPanel.parts/useAgentPanelActions.ts')
    const sessionStore = readSource('src/features/ai-agent/model/agentSessionStore.ts')

    // patchActions：runtime 模式提交主进程、文档草稿闸门、外部写入广播、失败零写入提示。
    assert.ok(patchActions.includes("state.pendingPatchMeta?.mode === 'runtime'"))
    assert.ok(patchActions.includes('respondPiPatchCommit({ requestId, approved: true, selectedOpIds: [...selectedOpIds] })'))
    assert.ok(patchActions.includes('isDocumentDirty(documentId)'), '主进程读不到渲染层草稿，必须由渲染层拦下')
    assert.ok(patchActions.includes('文档存在未保存草稿，请先保存后再让 AI 写入'))
    assert.ok(patchActions.includes('respondPiPatchCommit({ requestId, approved: false })'), '草稿闸门命中要清理主进程待审批记录')
    assert.ok(patchActions.includes('publishDocumentExternalWrite({'))
    assert.ok(patchActions.includes('return { applied }'))
    assert.ok(patchActions.includes("void respondPiPatchCommit({ requestId: meta.requestId, approved: false })"), '放弃也要通知主进程清理')

    // piToolEndpoint：主进程下发 patch / plan 时不再重复 dryRun，也不重复上报 proposal_created。
    assert.ok(endpoint.includes('const runtimeProvided = Boolean(request?.patch && request?.plan)'))
    assert.ok(endpoint.includes("...(runtimeProvided ? { mode: 'runtime' as const } : {})"))
    const runtimeGateIndex = endpoint.indexOf('if (!runtimeProvided) {')
    const proposalReportIndex = endpoint.indexOf("type: 'proposal_created'")
    assert.ok(runtimeGateIndex > 0 && proposalReportIndex > runtimeGateIndex, '主进程路径不得重复写 proposal_created（会多插一条 ai_approvals）')
    assert.ok(endpoint.includes('patch = request.patch as AgentPatch') && endpoint.includes('plan = request.plan as PatchPlan'))

    // piEventAdapter：主进程工具事件镜像驱动时间线 / 引用 / 计划。
    for (const branch of ["case 'tool_call':", "case 'tool_result':", "case 'references':", "case 'plan_update':"]) {
      assert.ok(adapter.includes(branch), `piEventAdapter 缺少 ${branch}`)
    }
    assert.ok(adapter.includes('store.startToolCall({') && adapter.includes('store.finishToolCall(event.callId'))
    assert.ok(adapter.includes('store.recordReferences(') && adapter.includes('store.setTaskPlan('))

    // 动作层：随 run 下发工作区上下文与过渡开关；提交成功后原地刷新当前房间。
    assert.ok(actions.includes('toolRuntime: readAgentToolRuntimeMode()'))
    assert.ok(actions.includes('workspaceContext: workspacePayload'))
    assert.ok(actions.includes('await graph?.refreshCurrentRoom()'))
    assert.ok(sessionStore.includes("mode?: 'runtime' | 'ui'"))
  })

  await check('Phase 1.5 静态契约：委托下送 toolRuntime / 中止后不落事件 / 启动清理 pending 审批', () => {
    const host = readSource('electron/services/pi-agent-host.js')
    const delegation = readSource('src/features/ai-agent/model/agentDelegation.ts')
    const runStore = readSource('electron/services/ai-run-store.js')
    const piTypes = readSource('src/shared/ipc/pi-types.ts')

    // 1) 委托子 Agent：载荷显式下发过渡开关与工作区上下文，默认走主进程只读端口。
    assert.ok(delegation.includes('toolRuntime: readAgentToolRuntimeMode()'), '委托必须随载荷下发 toolRuntime')
    assert.ok(delegation.includes('workspaceContext: {'), '委托必须随载荷下发 workspaceContext')
    assert.ok(delegation.includes('activeTabId: delegateContext.activeTabId'))
    assert.ok(delegation.includes('roomPath: delegateContext.roomPath'))
    assert.ok(delegation.includes('registerPiToolOverride(taskId, subRuntime, allowedIds)'), 'renderer 回退的只读 override 安全网必须保留')
    assert.ok(piTypes.includes('workspaceContext?: PiWorkspaceContextPayload'))
    const delegateStart = host.indexOf('export async function runPiDelegate(payload)')
    assert.ok(delegateStart > 0 && host.indexOf('attachToolRuntime(run, data)', delegateStart) > delegateStart, 'runPiDelegate 必须在 executeRun 前装配主进程 runtime')
    assert.ok(host.includes("createRun(taskId, { ...data, maxToolRounds: data.maxToolRounds || 2 }, 'delegate')"))

    // 2) 中止语义对齐：disposed 后迟到工具结果不写事件表、不进写闸门、不补工具事件。
    assert.ok(host.includes("if (!host?.runStore || run.disposed || run.mode === 'delegate' || !run.sessionId) return"))
    const mainToolStart = host.indexOf('async function executeMainTool(')
    const mainToolEnd = host.indexOf('function emitTool(', mainToolStart)
    assert.ok(mainToolStart > 0 && mainToolEnd > mainToolStart)
    const mainToolBody = host.slice(mainToolStart, mainToolEnd)
    const disposedGuard = mainToolBody.indexOf("if (run.disposed) return { isError: true, content: '任务已结束', ops: [] }")
    assert.ok(disposedGuard > 0, 'executeMainTool 工具返回后必须有 disposed 守卫')
    assert.ok(mainToolBody.indexOf('await host.workspacePort.executeTool(') < disposedGuard)
    assert.ok(mainToolBody.indexOf("appendRunEvent(run, 'tool_result'") > disposedGuard, '守卫必须早于 tool_result 落库')

    // 3) 启动清理：遗留 pending 审批转 discarded 并补 approval_resolved，不留在 sessionView.pendingApprovals。
    const markStart = runStore.indexOf('function markInterruptedRuns()')
    const markEnd = runStore.indexOf('function mapRun(', markStart)
    assert.ok(markStart > 0 && markEnd > markStart)
    const markBody = runStore.slice(markStart, markEnd)
    assert.ok(markBody.includes("FROM ai_approvals WHERE status = 'pending'"))
    assert.ok(markBody.includes("type: 'approval_resolved'") && markBody.includes("decision: 'discarded'"))
    assert.ok(markBody.includes("reason: 'interrupted'"))
    assert.ok(markBody.includes('expiredApprovals'))
  })

  console.log(`\nAI_RUNTIME_PHASE1_VERIFIED (${checks} checks)`)
} finally {
  closeAllDatabases()
  fs.rmSync(ROOT, { recursive: true, force: true })
}
