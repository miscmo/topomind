/**
 * Phase 3 行为测试：上下文装配（前半）+ 统一资源模型（§5.5）。
 *
 * 无头真跑（不启动 Electron）：
 *  - 装配器逐字节兼容旧链：memory / tool hint / 空提示词任意组合与
 *    `withMemorySection(withToolSearchHint(...))` 完全一致；关闭各层时 manifest 如实记原因；
 *  - manifest 解释每轮来源与预算：8 层齐备、tokens 口径、总预算裁剪（agent_prompt 永不裁）、
 *    预算钳制与 createdAt；
 *  - retrieval 层复用 contextBuilder 的 L1/L2/L3 预算（buildContextEnvelope），kb.ask 信封不变；
 *  - run store：context_manifest 投影（最新一轮为准、不污染时间线、blank 为 null、删会话清理）；
 *  - 主进程接线：normalizeContextManifest + startPiRun 在 executeRun 前落宿主事件，
 *    且 context_manifest 不在 renderer 客户端事件白名单；
 *  - 渲染层：类型 / PiStartPayload / AiSessionView / 发问与检视链路 / hydrate 恢复 / 清空 /
 *    占用条与漂移条读取 manifest 的静态与真跑契约；
 *  - §5.5 统一资源模型：构造器 / 校验 / 外发信封 / 元数据投影（绝不含 dataUrl / 正文）、
 *    主进程 normalizeResourceRefs 同源校验、输入区与发问链路接线、turn_resources 记账。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readGalaxyText } from './lib/source-galaxy.mjs'
import { closeAllDatabases } from '../electron/db/connection.js'
import { createAiRunStore } from '../electron/services/ai-run-store.js'

const { build } = await import('esbuild')

const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')

async function loadBundle(relativePath) {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(relativePath, import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
  })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

let checks = 0
async function check(name, fn) {
  await fn()
  checks += 1
  console.log(`  ok  ${name}`)
}

const roots = []
function workDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tm-runtime-${prefix}-`))
  roots.push(dir)
  return dir
}

const LAYER_IDS = 'agent_prompt,workspace_instructions,skills_index,memory,session_summary,turn_resources,retrieval,tool_schemas'

try {
  const assembler = await loadBundle('../src/features/ai-agent/model/contextAssembler.ts')
  const memoryModule = await loadBundle('../src/features/ai-agent/model/agentMemory.ts')
  const hintModule = await loadBundle('../src/features/ai-agent/config/toolSearchHint.ts')
  const contextBuilder = await loadBundle('../src/features/ai-agent/model/contextBuilder.ts')
  const resourceRefs = await loadBundle('../src/features/ai-agent/model/resourceRefs.ts')
  const resourceInput = await loadBundle('../electron/services/pi-resource-input.js')
  const contextAssets = await loadBundle('../src/features/ai-agent/model/contextAssets.ts')
  const assetsModule = await loadBundle('../electron/services/pi-context-assets.js')
  const sdk = await import('@earendil-works/pi-coding-agent')
  const assembleContext = assembler.assembleContext
  const layerOf = (manifest, id) => manifest.layers.find((layer) => layer.id === id)

  await check('装配器逐字节兼容旧链：memory / tool hint / 空提示词任意组合', () => {
    const prompts = ['你是 TopoMind 内置的 AI 助手。', '']
    const memorySets = [[], [{ id: 'a', text: '用户偏好中文', createdAt: 1 }]]
    for (const base of prompts) {
      for (const defer of [false, true]) {
        for (const enabled of [false, true]) {
          for (const entries of memorySets) {
            const legacy = memoryModule.withMemorySection(
              hintModule.withToolSearchHint(base, defer),
              entries,
              enabled,
            )
            const assembled = assembleContext({
              turnId: 'turn-compat',
              agentPrompt: base,
              memory: { entries, enabled },
              toolSchemas: {
                definitions: [{ type: 'function', function: { name: 'document_read' } }],
                deferred: ['sketch_generate'],
                deferHeavyTools: defer,
              },
            })
            assert.equal(
              assembled.systemPrompt,
              legacy,
              `逐字节漂移：prompt=${JSON.stringify(base)} defer=${defer} memory=${enabled} entries=${entries.length}`,
            )
          }
        }
      }
    }
    // 关闭 / 空列表时提示词一个字节都不多，且 manifest 如实标记原因。
    const off = assembleContext({
      turnId: 'turn-off',
      agentPrompt: 'P',
      memory: { entries: [{ id: 'a', text: 'x' }], enabled: false },
    })
    assert.equal(off.systemPrompt, 'P')
    assert.equal(layerOf(off.manifest, 'memory').included, false)
    assert.equal(layerOf(off.manifest, 'memory').droppedReason, 'disabled')
    assert.equal(layerOf(off.manifest, 'memory').tokens, 0)
    const empty = assembleContext({ turnId: 'turn-empty', agentPrompt: 'P', memory: { entries: [], enabled: true } })
    assert.equal(empty.systemPrompt, 'P')
    assert.equal(layerOf(empty.manifest, 'memory').droppedReason, 'empty')
    const noTurn = assembleContext({ turnId: 'turn-none', agentPrompt: 'P' })
    assert.equal(layerOf(noTurn.manifest, 'memory').droppedReason, 'not_configured')
    assert.equal(layerOf(noTurn.manifest, 'turn_resources').droppedReason, 'not_requested')
    assert.equal(layerOf(noTurn.manifest, 'tool_schemas').droppedReason, 'not_configured')
  })

  await check('manifest 解释每轮来源与预算：8 层齐备、token 口径、agent_prompt 永不裁、预算钳制', () => {
    const full = assembleContext({
      turnId: 'turn-full',
      agentPrompt: '主提示词'.repeat(100),
      agentSource: 'agent:builtin',
      memory: { entries: [{ id: 'm1', text: '偏好中文', createdAt: 1 }], enabled: true, source: 'memory:global' },
      turnResources: {
        selectionEnvelope: '[ref:1] 文档A',
        selectionContent: '正文内容'.repeat(50),
        attachments: [{ name: 'a.png', mimeType: 'image/png', dataUrl: 'data:image/png;base64,xxx' }],
      },
      retrieval: {
        l1: '当前房间A',
        l2: [{ label: 'l2', text: '结构上下文' }],
        l3: [{ label: 'l3', text: '检索片段', score: 1 }],
        budget: 500,
      },
      toolSchemas: {
        definitions: [{ type: 'function', function: { name: 'document_read' } }],
        deferred: ['sketch_generate'],
        deferHeavyTools: true,
      },
      createdAt: 1700000000000,
    })
    assert.equal(full.manifest.turnId, 'turn-full')
    assert.equal(full.manifest.budget, assembler.DEFAULT_CONTEXT_MANIFEST_BUDGET)
    assert.equal(full.manifest.createdAt, 1700000000000)
    assert.equal(full.manifest.layers.map((layer) => layer.id).join(','), LAYER_IDS)
    assert.equal(full.manifest.layers.length, 8)
    const agentLayer = layerOf(full.manifest, 'agent_prompt')
    assert.equal(agentLayer.included, true)
    assert.equal(agentLayer.source, 'agent:builtin')
    assert.equal(agentLayer.tokens, Math.ceil(('主提示词'.repeat(100)).length / 2))
    assert.equal(layerOf(full.manifest, 'memory').included, true)
    assert.equal(layerOf(full.manifest, 'memory').source, 'memory:global')
    const turnLayer = layerOf(full.manifest, 'turn_resources')
    assert.equal(turnLayer.included, true)
    assert.equal(turnLayer.source, 'turn:selection+selection_content+attachments:1')
    assert.ok(turnLayer.tokens >= assembler.IMAGE_RESOURCE_TOKENS, '图片附件必须计入 turn_resources token')
    const retLayer = layerOf(full.manifest, 'retrieval')
    assert.equal(retLayer.included, true)
    assert.equal(retLayer.source, 'contextBuilder:L1/L2/L3')
    assert.equal(retLayer.tokens, full.retrieval.usedTokens)
    const toolLayer = layerOf(full.manifest, 'tool_schemas')
    assert.equal(toolLayer.included, true)
    assert.ok(toolLayer.source.includes('deferred:sketch_generate'), 'deferred 分组必须进来源说明')
    assert.ok(toolLayer.tokens > 0)
    assert.equal(
      full.manifest.totalTokens,
      full.manifest.layers.filter((layer) => layer.included).reduce((sum, layer) => sum + layer.tokens, 0),
      'totalTokens 只统计已注入层',
    )

    // 超预算：agent_prompt 永不裁（哪怕单项就超预算），其余层标 over_budget 并保留实际 tokens。
    const tight = assembleContext({
      turnId: 'turn-tight',
      agentPrompt: 'P'.repeat(5000),
      memory: { entries: [{ id: 'm', text: 'x'.repeat(300) }], enabled: true },
      turnResources: { selectionEnvelope: 'S'.repeat(200) },
      budget: 1024,
    })
    assert.equal(layerOf(tight.manifest, 'agent_prompt').included, true)
    assert.equal(layerOf(tight.manifest, 'agent_prompt').tokens, 2500)
    const tightMemory = layerOf(tight.manifest, 'memory')
    assert.equal(tightMemory.included, false)
    assert.equal(tightMemory.droppedReason, 'over_budget')
    assert.ok(tightMemory.tokens > 0, '被裁层保留实际 token 便于解释')
    assert.equal(layerOf(tight.manifest, 'turn_resources').droppedReason, 'over_budget')
    assert.equal(tight.manifest.totalTokens, 2500)
    assert.equal(tight.systemPrompt, 'P'.repeat(5000), '被裁层不得进入最终 systemPrompt')

    // 预算钳制。
    assert.equal(assembleContext({ turnId: 'c1', agentPrompt: 'x', budget: 1 }).manifest.budget, assembler.MIN_CONTEXT_MANIFEST_BUDGET)
    assert.equal(assembleContext({ turnId: 'c2', agentPrompt: 'x', budget: 999999 }).manifest.budget, assembler.MAX_CONTEXT_MANIFEST_BUDGET)
    assert.equal(assembleContext({ turnId: 'c3', agentPrompt: 'x', budget: 'nope' }).manifest.budget, assembler.DEFAULT_CONTEXT_MANIFEST_BUDGET)
    assert.equal(assembleContext({ turnId: 'c4', agentPrompt: 'x', budget: 3000 }).manifest.budget, 3000)
  })

  await check('retrieval 层并入 contextBuilder 的 L1/L2/L3 预算，kb.ask 信封保持原样', () => {
    const input = {
      l1: '当前房间A',
      l2: [{ label: 'a', text: '结构片段' }],
      l3: [{ label: 'b', text: '检索片段', score: 2 }],
      budget: 600,
    }
    const envelope = contextBuilder.buildContextEnvelope(input)
    const assembled = assembleContext({ turnId: 'turn-r', agentPrompt: 'P', retrieval: input })
    assert.ok(assembled.retrieval, '提供检索输入时必须回传 L1/L2/L3 信封')
    assert.equal(assembled.retrieval.text, envelope.text)
    assert.equal(assembled.retrieval.usedTokens, envelope.usedTokens)
    assert.equal(assembled.retrieval.budget, 600)
    const layer = layerOf(assembled.manifest, 'retrieval')
    assert.equal(layer.included, true)
    assert.equal(layer.tokens, envelope.usedTokens)
    assert.equal(layer.source, 'contextBuilder:L1/L2/L3')
    // 空输入（既无 l1 也无 l2/l3）→ empty，不注入空层。
    const emptyInput = assembleContext({ turnId: 'turn-re', agentPrompt: 'P', retrieval: { budget: 600 } })
    assert.equal(layerOf(emptyInput.manifest, 'retrieval').droppedReason, 'empty')
    // kb.ask 的 buildRetrievalEnvelope 仍然独立工作（空命中禁止编造）。
    const noHit = contextBuilder.buildRetrievalEnvelope('问题', [])
    assert.equal(noHit.noHit, true)
    assert.equal(noHit.references.length, 0)
    assert.ok(noHit.text.includes('未检索到'))
  })

  await check('RunEvent context_manifest 投影：最新一轮为准、不污染时间线、无库 / 删会话为 null', () => {
    const dir = workDir('manifest')
    const store = createAiRunStore({ getWorkDir: () => dir })
    assert.equal(store.sessionView('', []).contextManifest, null)
    assert.equal(store.sessionView('s-manifest', []).contextManifest, null)
    store.recordRunStart({ sessionId: 's-manifest', taskId: 'r1', userText: '第一问' })
    const manifest1 = {
      turnId: 'r1',
      layers: [
        { id: 'agent_prompt', source: 'agent:a', tokens: 100, included: true },
        { id: 'memory', source: 'memory:global', tokens: 0, included: false, droppedReason: 'disabled' },
      ],
      totalTokens: 100,
      budget: 48000,
    }
    store.appendEvents({
      taskId: 'r1',
      sessionId: 's-manifest',
      events: [{ type: 'context_manifest', payload: { manifest: manifest1 }, turnIndex: 0 }],
    })
    let view = store.sessionView('s-manifest', [])
    assert.deepEqual(view.contextManifest, manifest1)
    assert.equal(Object.values(view.timelines).flat().length, 0, 'context_manifest 不得进入过程时间线')
    store.appendEvents({
      taskId: 'r1',
      sessionId: 's-manifest',
      events: [{ type: 'context_manifest', payload: { manifest: { ...manifest1, turnId: 'r1b', totalTokens: 120 } } }],
    })
    view = store.sessionView('s-manifest', [])
    assert.equal(view.contextManifest.turnId, 'r1b', '多次写入以最新一轮为准')
    assert.equal(view.contextManifest.totalTokens, 120)
    store.deleteSession('s-manifest')
    assert.equal(store.sessionView('s-manifest', []).contextManifest, null)
  })

  await check('主进程接线：context_manifest 是宿主事件（renderer 不可伪造）且在 executeRun 前落库', () => {
    const hostSource = fs.readFileSync(new URL('../electron/services/pi-agent-host.js', import.meta.url), 'utf8')
    const runStoreSource = fs.readFileSync(new URL('../electron/services/ai-run-store.js', import.meta.url), 'utf8')
    assert.ok(hostSource.includes('function normalizeContextManifest(raw)'))
    assert.ok(hostSource.includes("const CONTEXT_MANIFEST_LAYER_IDS = new Set(["))
    const startAt = hostSource.indexOf('export async function startPiRun')
    const recordAt = hostSource.indexOf('host.runStore?.recordRunStart', startAt)
    const manifestAt = hostSource.indexOf("appendRunEvent(run, 'context_manifest', { manifest }, 0)", startAt)
    const executeAt = hostSource.indexOf('void executeRun(run, data)', startAt)
    assert.ok(startAt > 0 && recordAt > startAt && manifestAt > recordAt && executeAt > manifestAt, '顺序必须是 recordRunStart → context_manifest → executeRun')
    assert.ok(runStoreSource.includes('function collectContextManifest(events)'))
    const clientSet = /const CLIENT_EVENT_TYPES = new Set\(\[([\s\S]*?)\]\)/.exec(runStoreSource)
    assert.ok(clientSet, '必须能定位 renderer 客户端事件白名单')
    assert.ok(!clientSet[1].includes('context_manifest'), 'context_manifest 不得进 renderer 可上报白名单')
    // 收敛器只接受已知层 id，避免任意载荷写入事件表。
    for (const id of LAYER_IDS.split(',')) assert.ok(hostSource.includes(`'${id}'`), `主进程层白名单缺少 ${id}`)
  })

  await check('渲染层接线：类型 / 发问与检视链路 / hydrate 恢复 / 清空 / 面板读取 manifest', async () => {
    const piTypesSource = stripComments(fs.readFileSync(new URL('../src/shared/ipc/pi-types.ts', import.meta.url), 'utf8'))
    assert.ok(piTypesSource.includes('export type AiContextLayerId ='))
    assert.ok(piTypesSource.includes('export interface AiContextManifest {'))
    assert.ok(piTypesSource.includes('contextManifest?: AiContextManifest'))
    assert.ok(piTypesSource.includes('contextManifest?: AiContextManifest | null'))
    assert.ok(piTypesSource.includes('pendingProposal?: AiSessionPendingProposal | null'), '旧断言字面量不能丢')
    const piBackendSource = stripComments(fs.readFileSync(new URL('../src/core/pi-backend.ts', import.meta.url), 'utf8'))
    assert.ok(piBackendSource.includes('AiContextManifest,'))

    const panelGalaxy = stripComments(readGalaxyText(new URL('../src/features/ai-agent/AgentPanel.tsx', import.meta.url)))
    assert.ok(panelGalaxy.includes('assembleContext('), '发问 / 检视组装点必须走上下文装配器')
    assert.ok(panelGalaxy.includes('turnId: baseTaskId'))
    assert.ok(panelGalaxy.includes('setContextManifest(assembled.manifest)'))
    assert.ok(panelGalaxy.includes('contextManifest: assembled.manifest'))
    assert.ok(panelGalaxy.includes('state.contextManifest'), '漂移条必须直接读 manifest')
    assert.ok(panelGalaxy.includes('data-tm-ai-context-drift-turn'))
    assert.ok(panelGalaxy.includes('data-tm-ai-context-drift-layers'))

    const meterSource = stripComments(fs.readFileSync(new URL('../src/features/ai-agent/components/AgentContextMeter.tsx', import.meta.url), 'utf8'))
    assert.ok(meterSource.includes('state.contextManifest'), '占用条必须直接读 manifest')
    assert.ok(meterSource.includes('data-tm-ai-context-manifest=""'))
    assert.ok(meterSource.includes('data-tm-ai-context-layer='))
    assert.ok(meterSource.includes('data-tm-ai-context-manifest-total='))
    assert.ok(meterSource.includes('data-tm-ai-context-manifest-budget='))
    assert.ok(meterSource.includes('data-tm-ai-context-meter="empty"'), '未发问时的空态口径保持')

    const sessionStore = await loadBundle('../src/features/ai-agent/model/agentSessionStore.ts')
    const store = sessionStore.useAgentSessionStore
    const manifest = {
      turnId: 'r-restore',
      layers: [{ id: 'agent_prompt', source: 'agent:a', tokens: 10, included: true }],
      totalTokens: 10,
      budget: 48000,
    }
    store.getState().hydrate([], {
      sessionId: 's-restore',
      runs: [],
      timelines: {},
      approvals: [],
      pendingApprovals: [],
      pendingProposal: null,
      contextManifest: manifest,
      references: [],
      activeRun: null,
    })
    assert.deepEqual(store.getState().contextManifest, manifest, 'hydrate 必须恢复投影里的 manifest')
    store.getState().hydrate([], null)
    assert.equal(store.getState().contextManifest, null, '无投影时必须清空，不能带旧会话清单')
    store.getState().setContextManifest(manifest)
    store.getState().startAssistant('task-next')
    assert.deepEqual(store.getState().contextManifest, manifest, '新一轮开始保留上一份清单直到写入新清单')
    store.getState().clearSession()
    assert.equal(store.getState().contextManifest, null, '新建 / 切换会话必须清空 manifest')
  })

  await check('统一资源模型真跑：构造器 / 校验 / 外发信封 / 元数据投影不含正文', () => {
    // 纯文本文件识别与校验（Phase 3 只支持文本类；图片 / 二进制 / PDF 拒收）。
    assert.equal(resourceRefs.isTextFile('notes.md', ''), true)
    assert.equal(resourceRefs.isTextFile('data.CSV', ''), true)
    assert.equal(resourceRefs.isTextFile('config.json', 'application/json'), true)
    assert.equal(resourceRefs.isTextFile('plain', 'text/plain'), true)
    assert.equal(resourceRefs.isTextFile('a.png', 'image/png'), false)
    assert.equal(resourceRefs.isTextFile('a.svg', 'image/svg+xml'), false)
    assert.equal(resourceRefs.isTextFile('book.pdf', 'application/pdf'), false)
    assert.equal(resourceRefs.isTextFile('app.exe', 'application/octet-stream'), false)
    assert.equal(resourceRefs.validateTextFile({ name: 'a.md', type: 'text/markdown', size: 100 }), null)
    assert.ok(resourceRefs.validateTextFile({ name: 'a.pdf', type: 'application/pdf', size: 100 }))
    assert.ok(resourceRefs.validateTextFile({ name: 'a.md', type: 'text/markdown', size: 0 }))
    assert.ok(resourceRefs.validateTextFile({ name: 'a.md', type: 'text/markdown', size: resourceRefs.MAX_TEXT_FILE_BYTES + 1 }))
    assert.equal(resourceRefs.validateFileResourceCount(3, 1), null)
    assert.ok(resourceRefs.validateFileResourceCount(resourceRefs.MAX_FILE_RESOURCES, 1))

    // 图片资源：memory / image，bytes 由 dataUrl 计算（与 imageAttachments 同源）。
    const image = resourceRefs.resourceFromImageAttachment({
      id: 'img-1', name: 'shot.png', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AAAA',
    })
    assert.equal(image.kind, 'image')
    assert.equal(image.injection, 'image')
    assert.equal(image.storage, 'memory')
    assert.equal(image.bytes, 3)
    assert.equal(image.label, 'shot.png')
    assert.equal(image.dataUrl, 'data:image/png;base64,AAAA')

    // 纯文本文件资源：inline_text，超长截断到 MAX_INLINE_FILE_CHARS。
    const file = resourceRefs.resourceFromTextFile({ id: 'file-1', name: 'notes.md', text: '# 标题\n正文' })
    assert.equal(file.kind, 'file')
    assert.equal(file.injection, 'inline_text')
    assert.equal(file.storage, 'memory')
    assert.equal(file.mime, 'text/markdown')
    assert.equal(file.text, '# 标题\n正文')
    const longText = resourceRefs.resourceFromTextFile({ name: 'long.txt', text: 'x'.repeat(resourceRefs.MAX_INLINE_FILE_CHARS + 500) })
    assert.equal(longText.text.length, resourceRefs.MAX_INLINE_FILE_CHARS)
    assert.ok(longText.bytes > longText.text.length)

    // pinned 引用 → ref_only：只带定位字段，绝不携带正文。
    const doc = resourceRefs.resourceFromSelectionTarget({ kind: 'document', id: 'doc_1', label: '设计稿', docId: 'doc_1' })
    assert.equal(doc.kind, 'document')
    assert.equal(doc.refId, 'doc_1')
    assert.equal(doc.injection, 'ref_only')
    assert.equal(doc.storage, 'workspace')
    assert.equal(doc.text, undefined)
    const node = resourceRefs.resourceFromSelectionTarget({ kind: 'node', id: 'n1', label: '节点', nodeIds: ['n1'] })
    assert.equal(node.kind, 'node')
    const block = resourceRefs.resourceFromSelectionTarget({ kind: 'block', id: 'blocks:doc_1:b1', label: '1 个块', docId: 'doc_1', blockIds: ['b1'] })
    assert.equal(block.kind, 'block')

    // 外发信封：文件内联 + 截断标注 + ref_only 只给定位 + excludeRefIds 去重 + 图片不进文本信封。
    const envelope = resourceRefs.buildResourceEnvelope(
      [image, file, doc, node, block],
      { excludeRefIds: [doc.refId] },
    )
    assert.ok(envelope.includes('[附加文件'))
    assert.ok(envelope.includes('--- 文件：notes.md（text/markdown） ---'))
    assert.ok(envelope.includes('# 标题\n正文'))
    assert.ok(envelope.includes('[附加引用'))
    assert.ok(envelope.includes('节点「节点」'))
    assert.ok(envelope.includes('内容块「1 个块」'))
    assert.ok(!envelope.includes('文档「设计稿」'), '已由选中信封给出的引用不得重复注入')
    assert.ok(!envelope.includes('data:image/'), '图片不进文本信封（走 ImageContent）')
    assert.equal(resourceRefs.buildResourceEnvelope([]), '')
    assert.equal(resourceRefs.buildResourceEnvelope(undefined), '')
    const clipped = resourceRefs.buildResourceEnvelope([
      resourceRefs.resourceFromTextFile({ name: 'a.txt', text: 'a'.repeat(50) }),
      resourceRefs.resourceFromTextFile({ name: 'b.txt', text: 'b'.repeat(50) }),
    ], { maxInlineChars: 30 })
    assert.ok(clipped.includes('（内容过长，已截断）'))
    assert.ok(clipped.includes('未展开：本轮内联额度已用完'))
    assert.ok(!clipped.includes('b'.repeat(10)), '超额文件不得展开正文')

    // 元数据投影：白名单字段，dataUrl / 文件正文绝不进主进程载荷（C10）。
    const projected = resourceRefs.toPiResources([image, file, doc])
    assert.equal(projected.length, 3)
    const projectedJson = JSON.stringify(projected)
    assert.ok(!projectedJson.includes('data:image/'), '图片 dataUrl 不得进 PiResourceRef')
    assert.ok(!projectedJson.includes('# 标题'), '文件正文不得进 PiResourceRef')
    assert.ok(projectedJson.includes('"kind":"document"'))
    assert.ok(!('dataUrl' in projected[0]) && !('text' in projected[1]))
    // 非法输入剔除；非 image / file 资源即使夹带正文也会被剥离。
    assert.equal(resourceRefs.normalizeResourceRef({ kind: 'unknown', storage: 'memory', refId: 'x' }), null)
    assert.equal(resourceRefs.normalizeResourceRef({ kind: 'document', storage: 'nope', refId: 'x' }), null)
    assert.equal(resourceRefs.normalizeResourceRef({ kind: 'document', storage: 'workspace', refId: '' }), null)
    const stripped = resourceRefs.normalizeResourceRef({
      kind: 'document', storage: 'workspace', refId: 'doc_9', dataUrl: 'data:image/png;base64,AA', text: 'secret',
    })
    assert.ok(stripped && !('dataUrl' in stripped) && !('text' in stripped))

    // 主进程校验器：常量与渲染层同源；拒绝非法 / 超限；依次剥离 dataUrl / text。
    assert.equal(resourceInput.MAX_RESOURCES, resourceRefs.MAX_RESOURCES)
    assert.deepEqual(resourceInput.normalizeResourceRefs(undefined), { ok: true, resources: [] })
    assert.equal(resourceInput.normalizeResourceRefs({ kind: 'document' }).ok, false)
    assert.equal(resourceInput.normalizeResourceRefs([{ id: 'x', kind: 'nope', refId: 'r', label: 'l', storage: 'memory' }]).ok, false)
    assert.equal(resourceInput.normalizeResourceRefs([{ id: 'x', kind: 'document', refId: '', label: 'l', storage: 'workspace' }]).ok, false)
    assert.equal(
      resourceInput.normalizeResourceRefs(Array.from(
        { length: resourceRefs.MAX_RESOURCES + 1 },
        (_, index) => ({ id: `r${index}`, kind: 'url', refId: `u${index}`, label: 'u', storage: 'memory' }),
      )).ok,
      false,
    )
    const mainParsed = resourceInput.normalizeResourceRefs([
      { ...projected[0], dataUrl: 'data:image/png;base64,AAAA' },
      { ...projected[1], text: 'SECRET_BODY' },
    ])
    assert.equal(mainParsed.ok, true)
    assert.ok(!JSON.stringify(mainParsed).includes('data:image/'))
    assert.ok(!JSON.stringify(mainParsed).includes('SECRET_BODY'))
    assert.deepEqual(
      Object.keys(mainParsed.resources[0]).sort(),
      ['bytes', 'id', 'injection', 'kind', 'label', 'mime', 'refId', 'storage'],
    )
  })

  await check('资源模型接线：输入区 / 发问链路 / 装配器记账 / 主进程校验（静态 + 真跑）', () => {
    const piTypesSource = stripComments(fs.readFileSync(new URL('../src/shared/ipc/pi-types.ts', import.meta.url), 'utf8'))
    assert.ok(piTypesSource.includes('export type PiResourceKind ='))
    for (const kind of ['image', 'file', 'document', 'node', 'block', 'room', 'url', 'selection', 'skill']) {
      assert.ok(piTypesSource.includes(`'${kind}'`), `PiResourceKind 缺少 ${kind}`)
    }
    assert.ok(piTypesSource.includes('export interface PiResourceRef {'))
    assert.ok(piTypesSource.includes('resources?: PiResourceRef[]'))
    const piBackendSource = stripComments(fs.readFileSync(new URL('../src/core/pi-backend.ts', import.meta.url), 'utf8'))
    assert.ok(piBackendSource.includes('PiResourceRef,'))

    const composerSource = stripComments(fs.readFileSync(new URL('../src/features/ai-agent/components/AgentComposer.tsx', import.meta.url), 'utf8'))
    assert.ok(composerSource.includes('.map(resourceFromImageAttachment)'), '图片附件必须归一到 ResourceRef')
    assert.ok(composerSource.includes('resourceFromTextFile('), '纯文本文件必须归一到 ResourceRef')
    assert.ok(composerSource.includes('data-tm-ai-file-resources'), '文本文件资源 chips 必须可见')
    assert.ok(composerSource.includes('onSend(text, resources.length > 0 ? resources : undefined)'))
    assert.ok(composerSource.includes('data-tm-ai-attachment-add='), '「+」菜单入口保持不变')
    assert.ok(composerSource.includes('isTextFile('))
    assert.ok(composerSource.includes('TEXT_FILE_ACCEPT'))

    const panelGalaxy = stripComments(readGalaxyText(new URL('../src/features/ai-agent/AgentPanel.tsx', import.meta.url)))
    assert.ok(panelGalaxy.includes('sendText(text, resources)'), '发问与插话必须透传 ResourceRef[]')
    const actionsSource = stripComments(fs.readFileSync(new URL('../src/features/ai-agent/AgentPanel.parts/useAgentPanelActions.ts', import.meta.url), 'utf8'))
    assert.ok(actionsSource.includes('buildResourceEnvelope('))
    assert.ok(actionsSource.includes('.map(resourceFromSelectionTarget)'))
    assert.ok(actionsSource.includes('toPiResources([...inputResources, ...pinnedResources])'))
    assert.ok(actionsSource.includes('pinnedCount: pinnedResources.length'))
    assert.ok(actionsSource.includes('turnId: baseTaskId'))
    assert.ok(actionsSource.includes('contextManifest: assembled.manifest'))

    const hostSource = fs.readFileSync(new URL('../electron/services/pi-agent-host.js', import.meta.url), 'utf8')
    assert.ok(hostSource.includes("import { normalizeResourceRefs } from './pi-resource-input.js'"))
    const startAt = hostSource.indexOf('export async function startPiRun')
    const parseAt = hostSource.indexOf('normalizeResourceRefs(data.resources)', startAt)
    const createAt = hostSource.indexOf("const run = createRun(taskId, data, 'main')", startAt)
    assert.ok(parseAt > startAt && createAt > parseAt, '资源校验必须在建 run 之前（与图片附件一致）')
    assert.ok(hostSource.includes('resources: Array.isArray(data.resources) ? data.resources : [],'))

    // 装配器 turn_resources 记账：resources / pinned 只计计数与 token，正文绝不进 manifest。
    const secret = 'SPECIAL_RESOURCE_BODY_9F3A'
    const assembled = assembleContext({
      turnId: 'turn-res',
      agentPrompt: 'P',
      turnResources: {
        selectionEnvelope: '[ref:1] 文档A',
        pinnedCount: 2,
        resources: [
          { kind: 'file', injection: 'inline_text', label: 'notes.md', text: secret.repeat(20) },
          { kind: 'document', injection: 'ref_only', label: '设计稿' },
        ],
      },
    })
    const layer = layerOf(assembled.manifest, 'turn_resources')
    assert.equal(layer.included, true)
    assert.equal(layer.source, 'turn:selection+resources:2+pinned:2')
    assert.ok(layer.tokens > 0)
    assert.ok(!JSON.stringify(assembled.manifest).includes(secret), '文件正文绝不得进入 manifest（C10）')
    // 不传 resources / pinnedCount 时口径与 Phase 3 前半完全一致。
    const legacy = assembleContext({
      turnId: 'turn-res-legacy',
      agentPrompt: 'P',
      turnResources: { selectionEnvelope: '[ref:1] 文档A' },
    })
    assert.equal(layerOf(legacy.manifest, 'turn_resources').source, 'turn:selection')
  })

  await check('§5.6 指令资产真跑（官方 loadProjectContextFiles 复用）：直属过滤、优先级、截断、指纹', () => {
    const { loadInstructions, fingerprintText, resolveAssetDirs, ASSET_LIMITS } = assetsModule
    assert.equal(ASSET_LIMITS.maxInstructionChars, 8000)
    assert.equal(fingerprintText(''), '811c9dc5')
    assert.equal(fingerprintText('abc'), fingerprintText('abc'))
    assert.notEqual(fingerprintText('abc'), fingerprintText('abd'))

    const base = workDir('assets-instr')
    const ws = path.join(base, 'ws')
    const agent = path.join(base, 'agent')
    fs.mkdirSync(ws, { recursive: true })
    fs.mkdirSync(agent, { recursive: true })
    // 祖先目录指令：官方 loader 会发现，但受控边界必须过滤掉（只认 workDir / agentDir 直属）。
    fs.writeFileSync(path.join(base, 'AGENTS.md'), 'ANCESTOR_RULE_SHOULD_NOT_LOAD', 'utf8')
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# 低优先级工作区指令\nWORKSPACE_LOW', 'utf8')
    fs.writeFileSync(path.join(ws, 'AGENTS.override.md'), '# 高优先级工作区指令\nWORKSPACE_OVERRIDE', 'utf8')
    fs.writeFileSync(path.join(agent, 'AGENTS.md'), 'USER_GLOBAL_RULE', 'utf8')

    const dirs = resolveAssetDirs(ws, agent)
    assert.equal(dirs.workspaceSkillsDir, path.join(ws, '.topomind', 'ai', 'skills'))
    assert.equal(dirs.userSkillsDir, path.join(agent, 'skills'))
    assert.equal(dirs.userInstructionsPath, path.join(agent, 'AGENTS.md'))

    const loaded = loadInstructions(sdk, { workDir: ws, agentDir: agent })
    assert.equal(loaded.truncated, false)
    assert.deepEqual(loaded.files.map((f) => `${f.scope}:${f.fileName}`), ['workspace:AGENTS.override.md', 'user:AGENTS.md'])
    assert.equal(loaded.workspaceText, '# 高优先级工作区指令\nWORKSPACE_OVERRIDE')
    assert.equal(loaded.userText, 'USER_GLOBAL_RULE')
    assert.ok(loaded.text.includes('## 工作区指令（AGENTS.override.md）'))
    assert.ok(loaded.text.includes('## 用户全局指令'))
    assert.ok(loaded.text.indexOf('WORKSPACE_OVERRIDE') < loaded.text.indexOf('USER_GLOBAL_RULE'), '工作区指令排在用户级之前')
    assert.ok(!loaded.text.includes('ANCESTOR_RULE_SHOULD_NOT_LOAD'), '不得继承祖先目录指令')
    assert.ok(!loaded.text.includes('WORKSPACE_LOW'), '同目录候选中 override 优先于 AGENTS.md')
    assert.match(loaded.hash, /^[0-9a-f]{8}$/)
    assert.equal(loadInstructions(sdk, { workDir: ws, agentDir: agent }).hash, loaded.hash, '相同内容哈希稳定')
    fs.writeFileSync(path.join(ws, 'AGENTS.override.md'), '# 改了\nWORKSPACE_V2', 'utf8')
    assert.notEqual(loadInstructions(sdk, { workDir: ws, agentDir: agent }).hash, loaded.hash, '内容变化必须换哈希')

    // 无指令文件 → 空快照，不报错。
    const emptyDir = path.join(base, 'empty-ws')
    const emptyAgent = path.join(base, 'empty-agent')
    fs.mkdirSync(emptyDir, { recursive: true })
    fs.mkdirSync(emptyAgent, { recursive: true })
    const none = loadInstructions(sdk, { workDir: emptyDir, agentDir: emptyAgent })
    assert.equal(none.text, '')
    assert.equal(none.files.length, 0)
    assert.equal(none.workspaceText, '')
    assert.equal(none.userText, '')
    assert.equal(none.truncated, false)

    // 超长截断：超过 8000 字符加截断标记，hash 仍按原文。
    fs.writeFileSync(path.join(agent, 'AGENTS.md'), '长'.repeat(8200), 'utf8')
    const clipped = loadInstructions(sdk, { workDir: emptyDir, agentDir: agent })
    assert.equal(clipped.truncated, true)
    assert.ok(clipped.text.length <= ASSET_LIMITS.maxInstructionChars + 20)
    assert.ok(clipped.text.endsWith('…（指令过长，已截断）'))
    assert.equal(clipped.files[0].chars, 8200)
  })

  await check('§5.6 技能注册表真跑（官方 loadSkills 复用）：工作区覆盖用户级、frontmatter 扩展字段、诊断', () => {
    const { loadSkillRegistry, resolveAssetDirs } = assetsModule
    const base = workDir('assets-skills')
    const ws = path.join(base, 'ws')
    const agent = path.join(base, 'agent')
    const wsSkills = resolveAssetDirs(ws, agent).workspaceSkillsDir
    const userSkills = resolveAssetDirs(ws, agent).userSkillsDir
    const writeSkill = (dir, id, content) => {
      fs.mkdirSync(path.join(dir, id), { recursive: true })
      fs.writeFileSync(path.join(dir, id, 'SKILL.md'), content, 'utf8')
    }
    writeSkill(wsSkills, 'shared', [
      '---',
      'name: shared',
      'description: 工作区共享技能',
      'trigger: [导出, 总结]',
      'allowed-tools: document.read, kb.ask',
      '---',
      '',
      '# 工作区正文',
      'WORKSPACE_SHARED_BODY',
      '',
    ].join('\n'))
    writeSkill(userSkills, 'shared', '---\nname: shared\ndescription: 用户共享技能\n---\n用户级正文\n')
    writeSkill(wsSkills, 'work-only', '---\ndescription: 工作区独有技能\n---\n仅工作区\n')
    writeSkill(userSkills, 'hidden', '---\nname: hidden\ndescription: 隐藏技能\ndisable-model-invocation: true\n---\n不暴露给模型\n')
    writeSkill(wsSkills, 'broken', '---\nname: broken\n---\n缺描述应被丢弃\n')

    const registry = loadSkillRegistry(sdk, { workDir: ws, agentDir: agent })
    const byName = new Map(registry.skills.map((item) => [item.name, item]))
    assert.equal(byName.get('shared')?.scope, 'workspace', '同名技能工作区级覆盖用户级')
    assert.equal(byName.get('shared')?.description, '工作区共享技能')
    assert.equal(byName.get('shared')?.trigger, '导出、总结')
    assert.deepEqual(byName.get('shared')?.allowedTools, ['document.read', 'kb.ask'])
    assert.equal(byName.get('work-only')?.name, 'work-only', 'frontmatter 未写 name 时取父目录名')
    assert.equal(byName.get('work-only')?.scope, 'workspace')
    assert.equal(byName.get('hidden')?.disableModelInvocation, true)
    assert.equal(byName.get('hidden')?.scope, 'user')
    assert.ok(!byName.has('broken'), '缺 description 的技能必须被官方 loader 丢弃')
    assert.ok(registry.diagnostics.some((item) => item.message.includes('description')), '诊断应保留 description 缺失原因')
    assert.ok(registry.diagnostics.length <= 40)
  })

  await check('§5.6 技能读取真跑：正文去 frontmatter、相对资源、越界 / 二进制 / 超大 / 截断拒绝', () => {
    const { loadSkillRegistry, readSkillAsset } = assetsModule
    const base = workDir('assets-read')
    const ws = path.join(base, 'ws')
    const agent = path.join(base, 'agent')
    const skillsDir = path.join(ws, '.topomind', 'ai', 'skills')
    const sharedDir = path.join(skillsDir, 'shared')
    fs.mkdirSync(path.join(sharedDir, 'references'), { recursive: true })
    fs.writeFileSync(path.join(sharedDir, 'SKILL.md'), [
      '---',
      'name: shared',
      'description: 工作区共享技能',
      'allowed-tools: document.read kb.ask',
      '---',
      '',
      '# 技能正文',
      'READ_BODY_OK',
      '',
    ].join('\n'), 'utf8')
    fs.writeFileSync(path.join(sharedDir, 'references', 'guide.md'), '# 指南\nGUIDE_BODY_42', 'utf8')
    fs.writeFileSync(path.join(sharedDir, 'references', 'blob.bin'), Buffer.from([0x41, 0x00, 0x42]))
    fs.writeFileSync(path.join(sharedDir, 'references', 'huge.txt'), Buffer.alloc(256 * 1024 + 16, 0x41))
    fs.writeFileSync(path.join(base, 'outside-secret.txt'), 'SECRET_OUTSIDE', 'utf8')
    let symlinkCreated = false
    try {
      fs.symlinkSync(path.join(base, 'outside-secret.txt'), path.join(sharedDir, 'references', 'link.md'), 'file')
      symlinkCreated = fs.existsSync(path.join(sharedDir, 'references', 'link.md'))
    } catch {
      symlinkCreated = false
    }
    const longDir = path.join(skillsDir, 'long-skill')
    fs.mkdirSync(longDir, { recursive: true })
    fs.writeFileSync(path.join(longDir, 'SKILL.md'), `---\nname: long-skill\ndescription: 超长正文\n---\n${'L'.repeat(9005)}`, 'utf8')
    fs.mkdirSync(path.join(agent, 'skills'), { recursive: true })

    const registry = loadSkillRegistry(sdk, { workDir: ws, agentDir: agent })
    const skills = registry.skills

    const body = readSkillAsset(sdk, skills, 'shared')
    assert.equal(body.ok, true)
    assert.equal(body.name, 'shared')
    assert.equal(body.scope, 'workspace')
    assert.deepEqual(body.allowedTools, ['document.read', 'kb.ask'])
    assert.ok(body.content.includes('READ_BODY_OK'))
    assert.ok(!body.content.includes('name: shared'), '正文必须去掉 frontmatter')
    assert.ok(!body.content.includes('---'))
    assert.equal(body.truncated, false)
    assert.ok(body.resources.includes('references/guide.md'))
    assert.ok(!body.resources.includes('SKILL.md'), '资源列表不含 SKILL.md 本身')

    const resource = readSkillAsset(sdk, skills, 'shared', 'references/guide.md')
    assert.equal(resource.ok, true)
    assert.equal(resource.path, 'references/guide.md')
    assert.equal(resource.content, '# 指南\nGUIDE_BODY_42')

    assert.equal(readSkillAsset(sdk, skills, 'Bad Name').code, 'skill_invalid_name')
    assert.equal(readSkillAsset(sdk, skills, '../shared').code, 'skill_invalid_name')
    assert.equal(readSkillAsset(sdk, skills, 'missing-skill').code, 'skill_not_found')
    assert.equal(readSkillAsset(sdk, skills, 'shared', '/etc/passwd').code, 'skill_resource_invalid')
    assert.equal(readSkillAsset(sdk, skills, 'shared', 'C:\\Windows\\win.ini').code, 'skill_resource_invalid')
    assert.equal(readSkillAsset(sdk, skills, 'shared', '../outside-secret.txt').code, 'skill_resource_invalid')
    assert.equal(readSkillAsset(sdk, skills, 'shared', 'references/../../outside-secret.txt').code, 'skill_resource_invalid')
    assert.equal(readSkillAsset(sdk, skills, 'shared', 'references/missing.md').code, 'skill_resource_not_found')
    assert.equal(readSkillAsset(sdk, skills, 'shared', 'references/blob.bin').code, 'skill_resource_invalid')
    assert.equal(readSkillAsset(sdk, skills, 'shared', 'references/huge.txt').code, 'skill_resource_too_large')
    if (symlinkCreated) {
      assert.equal(readSkillAsset(sdk, skills, 'shared', 'references/link.md').code, 'skill_resource_invalid', 'symlink 逃逸必须被拦截')
    }
    const longBody = readSkillAsset(sdk, skills, 'long-skill')
    assert.equal(longBody.ok, true)
    assert.equal(longBody.truncated, true)
    assert.ok(longBody.content.endsWith('…（内容过长，已截断）'))

    // 受控根校验：外部目录里的技能即使自身目录合法，也不得越出 workspace / user 两个技能根。
    const outsideDir = path.join(base, 'outside-skill')
    fs.mkdirSync(outsideDir, { recursive: true })
    fs.writeFileSync(path.join(outsideDir, 'SKILL.md'), '---\nname: outside\ndescription: 外部技能\n---\nOUTSIDE_BODY', 'utf8')
    const outsideSkill = [{ name: 'outside', scope: 'user', description: '外部技能', filePath: path.join(outsideDir, 'SKILL.md'), baseDir: outsideDir }]
    assert.equal(readSkillAsset(sdk, outsideSkill, 'outside').ok, true, '未传受控根时保持兼容')
    const blocked = readSkillAsset(sdk, outsideSkill, 'outside', undefined, [skillsDir])
    assert.equal(blocked.code, 'skill_resource_invalid', '技能文件必须落在受控技能目录内')
    if (symlinkCreated) {
      const linkSkill = [{ name: 'linked', scope: 'workspace', description: 'symlink 技能', filePath: path.join(sharedDir, 'references', 'link.md'), baseDir: path.join(sharedDir, 'references') }]
      assert.equal(readSkillAsset(sdk, linkSkill, 'linked').code, 'skill_resource_invalid', 'SKILL.md symlink 逃逸必须被拦截')
    }
  })

  await check('§5.6 用户级指令原子写与回读（writeUserInstructions）', () => {
    const { writeUserInstructions, loadInstructions } = assetsModule
    const base = workDir('assets-write')
    const ws = path.join(base, 'ws')
    const agent = path.join(base, 'agent')
    fs.mkdirSync(ws, { recursive: true })
    fs.mkdirSync(agent, { recursive: true })

    const written = writeUserInstructions(agent, '第一行\r\n第二行')
    assert.equal(written.ok, true)
    assert.equal(written.chars, '第一行\n第二行'.length)
    assert.equal(written.truncated, false)
    assert.deepEqual(fs.readdirSync(agent), ['AGENTS.md'], '原子写不得残留临时文件')
    assert.equal(fs.readFileSync(path.join(agent, 'AGENTS.md'), 'utf8'), '第一行\n第二行')
    const readBack = loadInstructions(sdk, { workDir: ws, agentDir: agent })
    assert.equal(readBack.userText, '第一行\n第二行')
    assert.equal(readBack.files[0].scope, 'user')

    const clipped = writeUserInstructions(agent, 'x'.repeat(8100))
    assert.equal(clipped.ok, true)
    assert.equal(clipped.truncated, true)
    assert.equal(clipped.chars, 8000)
    assert.equal(fs.readFileSync(path.join(agent, 'AGENTS.md'), 'utf8').length, 8000)

    const cleared = writeUserInstructions(agent, '')
    assert.equal(cleared.ok, true)
    assert.equal(cleared.chars, 0)
    assert.equal(loadInstructions(sdk, { workDir: ws, agentDir: agent }).userText, '')

    const unavailable = writeUserInstructions('', 'x')
    assert.equal(unavailable.ok, false)
    assert.equal(unavailable.code, 'instructions_dir_unavailable')
  })

  await check('§5.6 装配器与投影真跑：资产字段映射、会话摘要只记账不重复注入、空 / 未配置口径', () => {
    const { assembleAssetFields } = contextAssets
    assert.deepEqual(assembleAssetFields(null), {})
    assert.deepEqual(assembleAssetFields({}), {})
    assert.deepEqual(assembleAssetFields({ ok: false, instructions: { text: 'X', hash: 'abc' } }), {})

    const fields = assembleAssetFields({
      ok: true,
      instructions: { text: 'INSTR_TEXT', hash: 'abcd1234', workspaceText: '', userText: 'U', files: [], truncated: false },
      skills: [
        { name: 'alpha', description: '描述A', trigger: '导出', scope: 'workspace', disableModelInvocation: false },
        { name: 'hidden', description: '隐藏技能', scope: 'user', disableModelInvocation: true },
        { name: '   ', description: '空名', scope: 'user', disableModelInvocation: false },
      ],
      sessionSummary: { text: 'COMPACT_SUMMARY_TEXT', hash: 'ff001122', tokensBefore: 120 },
    })
    assert.equal(fields.workspaceInstructions, 'INSTR_TEXT')
    assert.equal(fields.workspaceInstructionsSource, 'workspace:instructions@abcd1234')
    assert.deepEqual(fields.skillsIndex, [{ name: 'alpha', description: '描述A', trigger: '导出' }], 'disableModelInvocation 技能必须从索引剔除')
    assert.equal(fields.skillsSource, undefined, '缺省不覆盖旧 source 口径')
    assert.equal(fields.sessionSummary, 'COMPACT_SUMMARY_TEXT')
    assert.equal(fields.sessionSummarySource, 'session:compaction@ff001122')
    assert.equal(fields.sessionSummaryInPrompt, false)

    const assembled = assembleContext({ turnId: 'turn-assets', agentPrompt: 'P', ...fields })
    const wsLayer = layerOf(assembled.manifest, 'workspace_instructions')
    assert.equal(wsLayer.included, true)
    assert.equal(wsLayer.source, 'workspace:instructions@abcd1234')
    const skillsLayer = layerOf(assembled.manifest, 'skills_index')
    assert.equal(skillsLayer.included, true)
    assert.equal(skillsLayer.source, 'skills:index')
    assert.ok(skillsLayer.tokens > 0)
    assert.ok(assembled.systemPrompt.includes('INSTR_TEXT'))
    assert.ok(assembled.systemPrompt.includes('以下技能只在任务匹配时启用'))
    assert.ok(assembled.systemPrompt.includes('skill.read'))
    assert.ok(assembled.systemPrompt.includes('- alpha：描述A（触发：导出）'))
    assert.ok(!assembled.systemPrompt.includes('hidden'), '隐藏技能不得进索引进提示词')
    assert.ok(!assembled.systemPrompt.includes('COMPACT_SUMMARY_TEXT'), 'pi 已投影压缩摘要，不得重复拼进 systemPrompt')
    const summaryLayer = layerOf(assembled.manifest, 'session_summary')
    assert.equal(summaryLayer.included, true, '会话摘要层仍记账进 manifest')
    assert.equal(summaryLayer.source, 'session:compaction@ff001122')
    assert.ok(summaryLayer.tokens > 0)

    // 空列表 → empty；不传 → not_configured（旧口径不变）。
    const emptySkills = assembleContext({ turnId: 't-empty-sk', agentPrompt: 'P', skillsIndex: [] })
    assert.equal(layerOf(emptySkills.manifest, 'skills_index').droppedReason, 'empty')
    const legacy = assembleContext({ turnId: 't-legacy', agentPrompt: 'P' })
    assert.equal(layerOf(legacy.manifest, 'skills_index').droppedReason, 'not_configured')
    assert.equal(layerOf(legacy.manifest, 'workspace_instructions').source, 'workspace:instructions')
    assert.equal(layerOf(legacy.manifest, 'workspace_instructions').droppedReason, 'not_configured')
    assert.equal(layerOf(legacy.manifest, 'session_summary').source, 'session:summary')
    const emptyInstr = assembleContext({
      turnId: 't-empty-instr',
      agentPrompt: 'P',
      workspaceInstructions: '',
      workspaceInstructionsSource: 'workspace:instructions@00000000',
    })
    assert.equal(layerOf(emptyInstr.manifest, 'workspace_instructions').droppedReason, 'empty')
    // 不传 sessionSummaryInPrompt 时保持旧行为（摘要会拼入 systemPrompt）。
    const legacySummary = assembleContext({ turnId: 't-sum', agentPrompt: 'P', sessionSummary: 'S_TXT' })
    assert.ok(legacySummary.systemPrompt.includes('S_TXT'))
    assert.equal(layerOf(legacySummary.manifest, 'session_summary').source, 'session:summary')
  })

  await check('§5.6 接线：IPC / 宿主 / 能力与工具集 v2 / 设置页 / 发问与检视两处装配点（静态）', () => {
    const contractSource = stripComments(fs.readFileSync(new URL('../src/shared/ipc/contract.ts', import.meta.url), 'utf8'))
    assert.ok(contractSource.includes("'pi:context:assets'"))
    assert.ok(contractSource.includes("'pi:context:user-instructions:set'"))
    const ipcSource = stripComments(fs.readFileSync(new URL('../electron/ipc/pi.js', import.meta.url), 'utf8'))
    assert.ok(ipcSource.includes("ipcMain.handle('pi:context:assets'"))
    assert.ok(ipcSource.includes("ipcMain.handle('pi:context:user-instructions:set'"))
    const piBackendSource = stripComments(fs.readFileSync(new URL('../src/core/pi-backend.ts', import.meta.url), 'utf8'))
    assert.ok(piBackendSource.includes('export function getPiContextAssets'))
    assert.ok(piBackendSource.includes('export function setPiUserInstructions'))
    const piTypesSource = stripComments(fs.readFileSync(new URL('../src/shared/ipc/pi-types.ts', import.meta.url), 'utf8'))
    for (const token of [
      'export interface PiContextAssetsResult',
      'export interface PiContextInstructionsSnapshot',
      'export interface PiContextSkillItem',
      'export interface PiContextSessionSummary',
      'export interface PiContextUserInstructionsResult',
    ]) assert.ok(piTypesSource.includes(token), `pi-types 缺少 ${token}`)

    const hostSource = stripComments(fs.readFileSync(new URL('../electron/services/pi-agent-host.js', import.meta.url), 'utf8'))
    assert.ok(hostSource.includes('noSkills: true'), '官方自动技能发现必须保持关闭')
    assert.ok(hostSource.includes('noContextFiles: true'), '官方自动指令发现必须保持关闭')
    assert.ok(hostSource.includes('additionalSkillPaths: [assetDirs.workspaceSkillsDir, assetDirs.userSkillsDir]'))
    assert.ok(hostSource.includes('loadInstructions('))
    assert.ok(hostSource.includes('readSkillForRun'))
    assert.ok(hostSource.includes('readSkillAsset(sdk, registry.skills, name, resourcePath, [assetDirs.workspaceSkillsDir, assetDirs.userSkillsDir])'), '宿主必须把两个受控技能根传下去')
    assert.ok(hostSource.includes('export async function getPiContextAssets'))
    assert.ok(hostSource.includes('export async function setPiUserInstructions'))
    assert.ok(hostSource.includes('getLatestCompactionEntry'))
    assert.ok(hostSource.includes("from './pi-context-assets.js'"))

    const assetsSource = stripComments(fs.readFileSync(new URL('../electron/services/pi-context-assets.js', import.meta.url), 'utf8'))
    for (const token of ['loadProjectContextFiles(', 'loadSkills(', 'parseFrontmatter(', 'stripFrontmatter(', 'includeDefaults: false', 'realpathSync']) {
      assert.ok(assetsSource.includes(token), `资产服务应复用官方组件：缺少 ${token}`)
    }
    assert.ok(assetsSource.includes('const skillPaths = [dirs.workspaceSkillsDir, dirs.userSkillsDir]'), '受控技能目录只有工作区与用户级两处')

    const capabilitySource = stripComments(fs.readFileSync(new URL('../src/features/ai-agent/tools/capabilityRegistry.ts', import.meta.url), 'utf8'))
    assert.ok(capabilitySource.includes("id: 'skill.read'"))
    const handlersSource = stripComments(fs.readFileSync(new URL('../src/features/ai-agent/tools/toolHandlers.ts', import.meta.url), 'utf8'))
    assert.ok(handlersSource.includes("'skill.read': async (args, runtime) =>"))
    assert.ok(handlersSource.includes('runtime.skills'))
    const toolTypesSource = stripComments(fs.readFileSync(new URL('../src/features/ai-agent/tools/toolTypes.ts', import.meta.url), 'utf8'))
    assert.ok(toolTypesSource.includes('export interface ToolSkillPort'))
    const storeSource = stripComments(fs.readFileSync(new URL('../electron/services/ai-agent-store.js', import.meta.url), 'utf8'))
    assert.ok(storeSource.includes('const TOOL_SET_VERSION = 2'))
    assert.ok(storeSource.includes("2: ['skill.read']"))
    const workspacePortSource = stripComments(fs.readFileSync(new URL('../electron/services/pi-workspace-port.js', import.meta.url), 'utf8'))
    assert.ok(workspacePortSource.includes('readSkill'))

    const actionsSource = stripComments(fs.readFileSync(new URL('../src/features/ai-agent/AgentPanel.parts/useAgentPanelActions.ts', import.meta.url), 'utf8'))
    assert.equal((actionsSource.match(/getPiContextAssets\(sessionId\)/g) || []).length, 2, '发问与检视两处都必须读取上下文资产')
    assert.equal((actionsSource.match(/assembleAssetFields\(contextAssets\)/g) || []).length, 2)
    assert.equal((actionsSource.match(/\.\.\.assetFields,/g) || []).length, 2)
    const assetsModelSource = stripComments(fs.readFileSync(new URL('../src/features/ai-agent/model/contextAssets.ts', import.meta.url), 'utf8'))
    assert.ok(assetsModelSource.includes('sessionSummaryInPrompt = false'))
    const assemblerSource = stripComments(readGalaxyText(new URL('../src/features/ai-agent/model/contextAssembler.ts', import.meta.url)))
    assert.ok(assemblerSource.includes('sessionSummaryInPrompt !== false'))
    const settingsSource = stripComments(fs.readFileSync(new URL('../src/features/settings/AiSettingsSection.tsx', import.meta.url), 'utf8'))
    for (const attr of [
      'data-tm-ai-user-instructions=',
      'data-tm-ai-user-instructions-input=',
      'data-tm-ai-user-instructions-save=',
      'data-tm-ai-user-instructions-count=',
    ]) assert.ok(settingsSource.includes(attr), `设置页缺少 ${attr}`)
    assert.ok(settingsSource.includes('setPiUserInstructions('))
    assert.ok(settingsSource.includes('getPiContextAssets('))
  })

  console.log(`\nAI_RUNTIME_PHASE3_VERIFIED (${checks} checks)`)
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  closeAllDatabases()
  for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true })
}
