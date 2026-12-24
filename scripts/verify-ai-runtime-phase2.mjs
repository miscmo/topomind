/**
 * Phase 2 行为测试：能力契约单一真源（CapabilityRegistry）+ 写入权限策略（PolicyEngine）
 * + 审批记忆（ai_policy_grants 落 SQLite 与设置页撤销）+ Patch 提案持久化（ai_patch_proposals 跨重启恢复）。
 *
 * 无头真跑（不启动 Electron）：
 *  - 生成物 electron/agent-runtime.generated.js 与源真源逐字一致，且导出能力注册表 / 策略引擎符号；
 *  - CAPABILITIES 声明完整（23 项、字段合法、risk / reversible / disclosure / defaultPermission 自洽）；
 *  - toolCatalog / toolSchemas / toolRegistry / toolHandlers 全部由注册表派生且运行时形状不变；
 *  - 合成「新增一项能力」只给声明，派生集合自动包含它（目录 / schema / 写集合 / 子 Agent 子集 / deferred）；
 *  - 静态契约：派生视图不再抄 id 字面量，写工具集合不再手写字面量；
 *  - PolicyEngine 行为矩阵（plan / ask / accept_edits / full_auto × 读 / 低可逆写 / 中高写 / never / 未知 / 授权）；
 *  - 提案聚合（任一 deny 优先、任一 ask 则 ask、全 auto 才 auto、空列表保守询问）；
 *  - 审批记忆：ai_policy_grants 自愈建表 + 授权 upsert / 列表 / 撤销 / 缺库降级；
 *    isGrantableApprovalKey 行为矩阵（仅非 never 写能力的工具键可授予）；
 *  - 主进程写闸门策略接线 / 提交成功按交集记住授权 / 列表与撤销 IPC 通道；
 *  - 渲染层自动应用链路、记住授权勾选与设置页撤销 UI 静态契约；
 *  - 提案持久化：ai_patch_proposals 自愈建表 + 存读解析（长正文不截断）+ 重启保留待审提案 /
 *    清理无提案旧审批与孤儿提案 + deleteSession 清理；主进程落库顺序 / 恢复强制人工确认 /
 *    终态同步 / request_not_found 保留；渲染层 hydrate 按投影恢复预览（runtime 模式、无 auto）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CAPABILITIES,
  CAPABILITY_IDS,
  DEFAULT_PERMISSION_MODE,
  DEFERRED_CAPABILITY_IDS,
  NEVER_CAPABILITY_IDS,
  PERMISSION_MODES,
  SUB_AGENT_TOOL_IDS as REGISTRY_SUB_AGENT_IDS,
  WRITE_CAPABILITY_IDS,
  buildApprovalKey,
  createWorkspaceApi,
  decideCapabilityPolicy,
  decideProposalPolicy,
  getCapability,
  isGrantableApprovalKey,
  normalizePermissionMode,
  selectAssignableIds,
  selectDeferredIds,
  selectNeverIds,
  selectSubAgentIds,
  selectWriteIds,
  stableContentDigest,
  toCatalogEntry,
} from '../electron/agent-runtime.generated.js'
import { createSchema, SCHEMA_VERSION } from '../electron/db/schema.js'
import { closeAllDatabases, openDatabase } from '../electron/db/connection.js'
import { createAiRunStore } from '../electron/services/ai-run-store.js'
import { buildGeneratedJs, GENERATED_PATH } from './gen-agent-runtime.mts'

const { build } = await import('esbuild')
const { readFile } = await import('node:fs/promises')

/** 与 verify-ai-agent-contracts.mts 同口径：注释里的字样不算代码。 */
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

try {
  await check('生成物与真源逐字一致，且导出能力注册表符号', async () => {
    const expected = await buildGeneratedJs()
    const actual = await readFile(GENERATED_PATH, 'utf8')
    assert.equal(actual, expected, '生成物已过期：请重跑 npm run gen:agent-runtime')
    assert.equal(CAPABILITIES.length, 24)
    assert.equal(CAPABILITY_IDS.length, 24)
    assert.equal(getCapability('card.html')?.id, 'card.html')
    assert.equal(getCapability('not.a.tool'), undefined)
    assert.equal(REGISTRY_SUB_AGENT_IDS.length, 8)
  })

  await check('CAPABILITIES 声明字段完整且自洽', () => {
    const ids = CAPABILITIES.map((entry) => entry.id)
    assert.equal(new Set(ids).size, ids.length, '能力 id 不得重复')
    const kinds = new Set(['read', 'propose_write'])
    const risks = new Set(['low', 'medium', 'high'])
    const executions = new Set(['runtime', 'ui_prompt'])
    const disclosures = new Set(['always', 'deferred'])
    const permissions = new Set(['allow', 'ask', 'never'])
    for (const entry of CAPABILITIES) {
      assert.ok(/^[a-z][a-zA-Z0-9._]*$/.test(entry.id), `非法 id: ${entry.id}`)
      assert.ok(typeof entry.description === 'string' && entry.description.length > 0, `${entry.id} 缺少描述`)
      assert.equal(entry.parameters.type, 'object', `${entry.id} parameters 必须是 JSON Schema object`)
      assert.ok(kinds.has(entry.kind), `${entry.id} kind 非法`)
      assert.ok(risks.has(entry.risk), `${entry.id} risk 非法`)
      assert.equal(typeof entry.reversible, 'boolean', `${entry.id} reversible 必须是布尔`)
      assert.ok(executions.has(entry.execution), `${entry.id} execution 非法`)
      assert.ok(disclosures.has(entry.disclosure), `${entry.id} disclosure 非法`)
      assert.ok(permissions.has(entry.defaultPermission), `${entry.id} defaultPermission 非法`)
      assert.ok(Array.isArray(entry.catalog.params), `${entry.id} catalog.params 必须是数组`)
      assert.ok(typeof entry.catalog.output === 'string' && entry.catalog.output.length > 0, `${entry.id} 缺少输出说明`)
      if (Array.isArray(entry.requires)) {
        for (const dep of entry.requires) assert.ok(typeof dep === 'string' && dep.length > 0, `${entry.id} requires 含空项`)
      }
      if (entry.defaultPermission === 'never') {
        assert.equal(entry.kind, 'propose_write', `${entry.id} never 工具必须是写能力`)
        assert.equal(entry.risk, 'high', `${entry.id} never 工具必须是 high risk`)
      }
      if (entry.defaultPermission === 'ask') assert.equal(entry.kind, 'propose_write', `${entry.id} 只有写提案需要询问`)
      if (entry.kind === 'read') assert.equal(entry.reversible, false, `${entry.id} 读工具不应声明可逆`)
    }
    // 能力分级：低风险可逆白名单与高风险清单锁定，PolicyEngine 依赖这份元数据。
    const lowReversible = CAPABILITIES
      .filter((entry) => entry.kind === 'propose_write' && entry.risk === 'low' && entry.reversible)
      .map((entry) => entry.id).sort()
    assert.deepEqual(lowReversible, ['document.draft', 'document.outline', 'document.polish'])
    const highRisk = CAPABILITIES.filter((entry) => entry.risk === 'high').map((entry) => entry.id).sort()
    assert.deepEqual(highRisk, ['card.html', 'document.clear', 'node.delete', 'node.move_room', 'sketch.generate'])
    assert.deepEqual([...DEFERRED_CAPABILITY_IDS].sort(), ['card.html', 'cardspec.generate', 'sketch.generate'])
    assert.deepEqual([...NEVER_CAPABILITY_IDS].sort(), ['document.clear', 'node.delete', 'node.move_room'])
    assert.equal(WRITE_CAPABILITY_IDS.length, 11)
    assert.equal(getCapability('kb.ask')?.requires?.[0], 'kb.index')
  })

  const catalogModule = await loadBundle('../src/features/ai-agent/config/toolCatalog.ts')
  const schemasModule = await loadBundle('../src/features/ai-agent/tools/toolSchemas.ts')
  const registryModule = await loadBundle('../src/features/ai-agent/tools/toolRegistry.ts')
  const handlersModule = await loadBundle('../src/features/ai-agent/tools/toolHandlers.ts')

  await check('toolCatalog 由注册表派生：24 条、字段与 toCatalogEntry 完全一致', () => {
    const catalog = catalogModule.TOOL_CATALOG
    assert.deepEqual(catalog.map((entry) => entry.id), CAPABILITY_IDS)
    for (const entry of catalog) {
      const capability = getCapability(entry.id)
      assert.ok(capability, `目录项 ${entry.id} 在注册表不存在`)
      assert.deepEqual(entry, toCatalogEntry(capability), `${entry.id} 目录字段与派生结果不一致`)
    }
    assert.equal(catalog.filter((entry) => entry.status === 'wired').length, 21)
    assert.equal(catalog.filter((entry) => entry.status === 'never').length, 3)
    assert.equal(catalog.filter((entry) => entry.permission === 'never').length, 3)
    assert.deepEqual(catalogModule.NEVER_TOOL_IDS, [...NEVER_CAPABILITY_IDS])
    const isAssignable = catalogModule.isAssignableToolId
    assert.equal(isAssignable('node.delete'), false)
    assert.equal(isAssignable('document.read'), true)
    assert.equal(isAssignable('not.a.tool'), false)
  })

  await check('toolSchemas 由注册表派生：21 条 wired schema 与声明逐字段一致', () => {
    const wiredSorted = CAPABILITIES
      .filter((entry) => entry.defaultPermission !== 'never')
      .map((entry) => entry.id)
      .sort()
    assert.deepEqual(schemasModule.TOOL_SCHEMA_IDS, wiredSorted)
    assert.deepEqual(Object.keys(schemasModule.TOOL_SCHEMAS).sort(), wiredSorted)
    for (const id of wiredSorted) {
      const capability = getCapability(id)
      const entry = schemasModule.TOOL_SCHEMAS[id]
      assert.equal(entry.description, capability.description, `${id} schema 描述与声明不一致`)
      assert.deepEqual(entry.parameters, capability.parameters, `${id} schema 参数与声明不一致`)
    }
    for (const id of NEVER_CAPABILITY_IDS) {
      assert.ok(!schemasModule.TOOL_SCHEMA_IDS.includes(id), `${id} 永不开放，不得下发 schema`)
    }
  })

  await check('注册表 / 写工具集合 / 子 Agent 子集 / deferred 分组全部同源', () => {
    const wiredSorted = CAPABILITIES
      .filter((entry) => entry.defaultPermission !== 'never')
      .map((entry) => entry.id)
      .sort()
    assert.deepEqual([...registryModule.WIRED_TOOL_IDS].sort(), wiredSorted)
    assert.equal(registryModule.REGISTERED_TOOLS.length, 21)
    for (const id of ['node.delete', 'node.move_room', 'document.clear']) {
      assert.ok(!registryModule.WIRED_TOOL_IDS.includes(id), `${id} 不应出现在注册表`)
    }
    for (const id of WRITE_CAPABILITY_IDS) {
      assert.equal(handlersModule.isWriteToolId(id), true, `${id} 应被识别为写工具`)
    }
    assert.equal(handlersModule.isWriteToolId('document.read'), false)
    assert.equal(handlersModule.isWriteToolId('node.delete'), false)
    assert.deepEqual(catalogModule.SUB_AGENT_TOOL_IDS, [...REGISTRY_SUB_AGENT_IDS])
    assert.equal(REGISTRY_SUB_AGENT_IDS.length, 8)
    for (const id of REGISTRY_SUB_AGENT_IDS) {
      const entry = getCapability(id)
      assert.equal(entry.kind, 'read', `${id} 子 Agent 只允许只读能力`)
      assert.equal(entry.defaultPermission, 'allow')
    }
    assert.ok(!REGISTRY_SUB_AGENT_IDS.includes('agent.delegate'))
    assert.ok(!REGISTRY_SUB_AGENT_IDS.includes('plan.update'))
  })

  await check('合成新能力：只给一条声明即可派生目录 / 写集合 / 子 Agent 子集 / deferred', () => {
    const base = CAPABILITIES
    const syntheticWrite = {
      id: 'demo.write',
      description: '示例写能力',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
      kind: 'propose_write', risk: 'low', reversible: true, execution: 'runtime',
      disclosure: 'deferred', defaultPermission: 'ask',
      catalog: { params: [], output: 'demo Patch' },
    }
    const syntheticRead = {
      ...syntheticWrite, id: 'demo.read', kind: 'read', reversible: false, disclosure: 'always', defaultPermission: 'allow',
    }
    const next = [...base, syntheticWrite, syntheticRead]
    const catalogEntry = toCatalogEntry(syntheticWrite)
    assert.deepEqual(catalogEntry, {
      id: 'demo.write', kind: 'write', permission: 'suggest', params: [], output: 'demo Patch', source: 'builtin', status: 'wired',
    })
    assert.equal('note' in catalogEntry, false, '无 note 的声明不得产出 note 字段')
    assert.equal(selectAssignableIds(next).includes('demo.write'), true)
    assert.equal(selectAssignableIds(next).includes('demo.read'), true)
    assert.equal(selectNeverIds(next).includes('demo.write'), false)
    assert.equal(selectWriteIds(next).includes('demo.write'), true)
    assert.equal(selectWriteIds(next).includes('demo.read'), false)
    assert.equal(selectSubAgentIds(next).includes('demo.read'), true, '可分配只读能力应自动进入子 Agent 子集')
    assert.equal(selectSubAgentIds(next).includes('demo.write'), false)
    assert.equal(selectDeferredIds(next).includes('demo.write'), true)
    assert.equal(selectDeferredIds(next).includes('demo.read'), false)
  })

  await check('静态契约：派生视图与 handler 不再抄 id / 写集合字面量', async () => {
    const schemasSource = await readFile(new URL('../src/features/ai-agent/tools/toolSchemas.ts', import.meta.url), 'utf8')
    const catalogSource = await readFile(new URL('../src/features/ai-agent/config/toolCatalog.ts', import.meta.url), 'utf8')
    const handlersSource = await readFile(new URL('../src/features/ai-agent/tools/toolHandlers.ts', import.meta.url), 'utf8')
    const registrySource = await readFile(new URL('../src/features/ai-agent/tools/toolRegistry.ts', import.meta.url), 'utf8')
    assert.ok(schemasSource.includes("from './capabilityRegistry'"), 'toolSchemas 必须从注册表派生')
    assert.ok(!schemasSource.includes("'workspace.getContext'"), 'toolSchemas 不得再抄 schema id')
    assert.ok(catalogSource.includes('CAPABILITIES.map(toCatalogEntry)'), 'toolCatalog 必须从注册表派生')
    assert.ok(!catalogSource.includes("id: 'workspace.getContext'"), 'toolCatalog 不得再抄目录项')
    assert.ok(handlersSource.includes('WRITE_CAPABILITY_IDS'), '写工具集合必须来自注册表')
    assert.ok(!handlersSource.includes('const WRITE_TOOL_IDS = new Set(['), '不得再手写写工具 id 列表')
    assert.ok(!stripComments(registrySource).includes('commitAgentPatch'), '注册表仍然不得出现写执行点')
    // 注册表源文件才是唯一逐条声明处：23 个 id 各出现一次。
    const capabilitiesSource = await readFile(new URL('../src/features/ai-agent/tools/capabilityRegistry.ts', import.meta.url), 'utf8')
    const declaredIds = capabilitiesSource.match(/^\s*id: '[a-z][a-zA-Z0-9._]*',$/gm) || []
    assert.equal(declaredIds.length, 24, '能力 id 只能在 capabilityRegistry 逐条声明一次')
  })

  await check('PolicyEngine 行为矩阵：只读放行、plan 只读、never 永不开放、低风险仅 accept_edits 自动', () => {
    assert.equal(DEFAULT_PERMISSION_MODE, 'ask')
    assert.deepEqual([...PERMISSION_MODES], ['plan', 'ask', 'accept_edits', 'full_auto'])
    assert.equal(normalizePermissionMode(undefined), 'ask')
    assert.equal(normalizePermissionMode('bogus'), 'ask')
    assert.equal(normalizePermissionMode('full_auto'), 'full_auto')
    assert.equal(buildApprovalKey('document.draft'), 'tool:document.draft')

    // 只读能力任何档位（含 plan）都放行，且不带审批键。
    for (const mode of PERMISSION_MODES) {
      const decision = decideCapabilityPolicy('document.read', { mode })
      assert.equal(decision.action, 'auto', `只读能力在 ${mode} 应放行`)
      assert.equal(decision.approvalKey, undefined)
    }
    // 未知能力永远拒绝，不信任工具名。
    assert.equal(decideCapabilityPolicy('not.a.tool', { mode: 'full_auto' }).action, 'deny')
    assert.equal(decideCapabilityPolicy('', { mode: 'full_auto' }).action, 'deny')
    // 破坏性 never：任何档位 / 授权都无法覆盖。
    for (const id of NEVER_CAPABILITY_IDS) {
      for (const mode of PERMISSION_MODES) {
        const decision = decideCapabilityPolicy(id, { mode, grantedKeys: [buildApprovalKey(id)] })
        assert.equal(decision.action, 'deny', `${id} 在 ${mode} 必须拒绝`)
      }
    }
    // plan：写能力全部拒绝，不产生可提交 Patch。
    assert.equal(decideCapabilityPolicy('document.draft', { mode: 'plan' }).action, 'deny')
    assert.equal(decideCapabilityPolicy('node.create', { mode: 'plan' }).action, 'deny')
    // ask：写能力都需要确认，并给出工具级审批键。
    for (const id of ['document.draft', 'node.create', 'sketch.generate']) {
      const decision = decideCapabilityPolicy(id, { mode: 'ask' })
      assert.equal(decision.action, 'ask', `${id} 在 ask 下应询问`)
      assert.equal(decision.approvalKey, `tool:${id}`)
    }
    // accept_edits：仅低风险可逆写自动，中 / 高风险仍 ask。
    for (const id of ['document.draft', 'document.outline', 'document.polish']) {
      assert.equal(decideCapabilityPolicy(id, { mode: 'accept_edits' }).action, 'auto', `${id} 在 accept_edits 下应自动`)
    }
    for (const id of ['node.create', 'node.template', 'node.link', 'canvas.layout', 'cardspec.generate', 'sketch.generate', 'card.html']) {
      assert.equal(decideCapabilityPolicy(id, { mode: 'accept_edits' }).action, 'ask', `${id} 在 accept_edits 下仍应询问`)
    }
    // full_auto：所有非 never 写能力自动。
    for (const id of ['document.draft', 'node.create', 'sketch.generate', 'card.html']) {
      assert.equal(decideCapabilityPolicy(id, { mode: 'full_auto' }).action, 'auto', `${id} 在 full_auto 下应自动`)
    }
    // grantedKeys：按工具粒度复用已有授权记忆。
    const granted = decideCapabilityPolicy('node.rename', { mode: 'ask', grantedKeys: ['tool:node.rename'] })
    assert.equal(granted.action, 'auto')
    // 非法 mode 字段不会放宽：回落 ask。
    assert.equal(decideCapabilityPolicy('node.create', { mode: 'ALL' }).action, 'ask')
  })

  await check('提案聚合：任一 deny 优先、任一 ask 则 ask、全 auto 才 auto、空列表保守询问', () => {
    const mixed = decideProposalPolicy(['document.draft', 'node.create'], { mode: 'accept_edits' })
    assert.equal(mixed.action, 'ask')
    assert.equal(mixed.approvalKey, 'tool:node.create')
    assert.deepEqual(mixed.capabilityIds, ['document.draft', 'node.create'])
    const allLow = decideProposalPolicy(['document.draft', 'document.polish', 'document.outline'], { mode: 'accept_edits' })
    assert.equal(allLow.action, 'auto')
    const denied = decideProposalPolicy(['document.draft', 'node.delete'], { mode: 'full_auto' })
    assert.equal(denied.action, 'deny')
    assert.equal(decideProposalPolicy(['document.draft'], { mode: 'plan' }).action, 'deny')
    assert.equal(decideProposalPolicy([], { mode: 'ask' }).action, 'ask')
    assert.equal(decideProposalPolicy(['document.draft', 'document.draft', 'bad.tool'], { mode: 'full_auto' }).action, 'deny')
    const dedup = decideProposalPolicy(['document.draft', 'document.draft'], { mode: 'ask' })
    assert.deepEqual(dedup.capabilityIds, ['document.draft'])
    assert.equal(decideProposalPolicy(['document.draft'], { mode: 'ask', grantedKeys: ['tool:document.draft'] }).action, 'auto')
  })

  await check('主进程写闸门策略接线：deny 拦截 / plan 只读 / ask·auto 随请求下发', async () => {
    const hostSource = await readFile(new URL('../electron/services/pi-agent-host.js', import.meta.url), 'utf8')
    const piTypesSource = await readFile(new URL('../src/shared/ipc/pi-types.ts', import.meta.url), 'utf8')
    const generatedSource = await readFile(new URL('../electron/agent-runtime.generated.js', import.meta.url), 'utf8')
    const hostCode = stripComments(hostSource)

    assert.ok(hostSource.includes("from '../agent-runtime.generated.js'"), '主进程策略判定必须复用生成物，不得复制第二份语义')
    assert.ok(generatedSource.includes('normalizePermissionMode') && generatedSource.includes('decideCapabilityPolicy'))
    assert.ok(piTypesSource.includes("export type PiPermissionMode = 'plan' | 'ask' | 'accept_edits' | 'full_auto'"))
    assert.ok(piTypesSource.includes('permissionMode?: PiPermissionMode'), 'pi:agent:start 载荷必须携带写入权限档位')
    assert.ok(piTypesSource.includes('export interface PiPatchPolicyPayload'))
    assert.ok(piTypesSource.includes("action: 'auto' | 'ask' | 'deny'"))
    assert.ok(piTypesSource.includes('policy?: PiPatchPolicyPayload'), 'pi:patch:request 必须携带策略决策')

    // 单能力：deny 清空 ops 并回结构化拒绝（模型可改写为回答 / 可审查提案）。
    assert.ok(hostCode.includes('decideCapabilityPolicy(capabilityId, { mode: run.permissionMode, grantedKeys: readGrantedKeys() })'))
    assert.ok(hostCode.includes("code: 'policy_denied'"))
    const denyStart = hostCode.indexOf("if (ops.length > 0 && policyDecision.action === 'deny')")
    const gateStart = hostCode.indexOf('if (ops.length > 0) {', denyStart)
    assert.ok(denyStart > 0 && gateStart > denyStart, 'deny 分支必须先于写闸门入队')
    assert.ok(hostCode.slice(denyStart, gateStart).includes('ops = []'), 'deny 必须丢弃 ops，不得进入写闸门')
    assert.ok(hostCode.includes('run.pendingPolicyIds.push(capabilityId)'), '入队 ops 必须同步登记能力 id')

    // 提案级：plan 拦截、deny 拦截、ask/auto 随 payload 下发并冻结到 pendingPatches。
    assert.ok(hostCode.includes('const capabilityIds = Array.isArray(run.pendingPolicyIds) ? run.pendingPolicyIds.splice(0) : []'))
    assert.ok(hostCode.includes("if (run.permissionMode === 'plan')"))
    const proposalPolicyIndex = hostCode.indexOf('decideProposalPolicy(capabilityIds, { mode: run.permissionMode, grantedKeys })')
    const pendingSetIndex = hostCode.indexOf('pendingPatches.set(requestId, {')
    assert.ok(proposalPolicyIndex > 0 && pendingSetIndex > proposalPolicyIndex, '提案级 deny 拦截必须早于 pendingPatches 与请求下发')
    assert.ok(hostCode.includes('policy: policyPayload'))
    assert.ok(hostCode.includes('policyAction: policyPayload.action'))
    assert.ok(hostCode.includes('policyMode: policyPayload.mode'))
    assert.ok(hostCode.includes('permissionMode: normalizePermissionMode(data.permissionMode)'), '非法档位必须回落 ask')

    // 自动应用仍由渲染层经 pi:patch:commit 提交，主进程只在审批结果中留痕 auto。
    assert.ok(hostCode.includes("host.send('pi:patch:request', payload)"))
    assert.ok(hostCode.includes("pending.policyAction === 'auto' ? { auto: true } : {}"))
    assert.ok(!hostCode.includes('commitAgentPatch('), '主进程不得出现绕过 workspacePort 的直接写点')
  })

  await check('渲染层自动应用链路：草稿闸门暂停转人工、唯一写点不变、设置页二次确认', async () => {
    const policySource = await readFile(new URL('../src/features/ai-agent/tools/policyEngine.ts', import.meta.url), 'utf8')
    const endpointSource = await readFile(new URL('../src/features/ai-agent/pi/piToolEndpoint.ts', import.meta.url), 'utf8')
    const patchActionsSource = await readFile(new URL('../src/features/ai-agent/model/patchActions.ts', import.meta.url), 'utf8')
    const actionsSource = await readFile(new URL('../src/features/ai-agent/AgentPanel.parts/useAgentPanelActions.ts', import.meta.url), 'utf8')
    const panelSource = await readFile(new URL('../src/features/ai-agent/AgentPanel.tsx', import.meta.url), 'utf8')
    const prefsSource = await readFile(new URL('../src/features/ai-agent/model/agentPreferencesStore.ts', import.meta.url), 'utf8')
    const settingsSource = await readFile(new URL('../src/features/settings/AiSettingsSection.tsx', import.meta.url), 'utf8')
    const runStoreSource = await readFile(new URL('../electron/services/ai-run-store.js', import.meta.url), 'utf8')

    // PolicyEngine 是纯函数：零 IO、不碰写执行点、只读能力注册表。
    const policyCode = stripComments(policySource)
    assert.ok(!policyCode.includes('commitAgentPatch'), '策略引擎不得触碰写执行点')
    assert.ok(!policyCode.includes('node:fs') && !policyCode.includes('window.'), '策略引擎必须保持纯函数')
    const policyImports = policyCode.match(/^import .*$/gm) || []
    assert.equal(policyImports.length, 2, '策略引擎只允许引用 pi-types 类型与能力注册表')

    // 端点：只有策略明确 auto 且主进程已持有提案时才挂起自动提交。
    assert.ok(endpointSource.includes('const policy = request.policy'))
    assert.ok(endpointSource.includes("policy?.action === 'auto'"))
    assert.ok(endpointSource.includes('...(autoApply ? { auto: true } : {})'))
    assert.ok(endpointSource.includes('...(autoApply && policy?.reason ? { autoReason: policy.reason } : {})'))

    // 自动应用：复用唯一写点 commitAgentPatch 的 runtime 提交链路，草稿闸门命中改为暂停而非放弃。
    assert.ok(patchActionsSource.includes('if (meta?.auto)'))
    assert.ok(patchActionsSource.includes('sessionStore.setPendingPatchMeta({ ...meta, auto: false, autoPaused: true })'))
    assert.ok(patchActionsSource.includes('自动应用已暂停：文档存在未保存草稿'))
    assert.ok(patchActionsSource.includes("const prefix = meta?.auto ? '已自动应用' : '已应用'"))
    assert.ok(patchActionsSource.includes('commitAgentPatch(pendingPatch, pendingPlan, selectedOpIds, api)'), '唯一写点不变')
    assert.ok(patchActionsSource.includes('respondPiPatchCommit({ requestId, approved: false })'), '手动路径草稿闸门仍要清理主进程待审批记录')
    const autoPauseStart = patchActionsSource.indexOf('if (meta?.auto) {')
    const manualGateStart = patchActionsSource.indexOf('变更未应用：文档存在未保存草稿', autoPauseStart)
    const discardCall = patchActionsSource.indexOf('respondPiPatchCommit({ requestId, approved: false })')
    assert.ok(autoPauseStart > 0 && manualGateStart > autoPauseStart && discardCall > manualGateStart, '自动暂停只转人工确认，不得回执放弃（保留主进程待提交记录）')

    // 动作层：随 run 下发档位；auto 时自动触发 applyPatch（含刷新当前房间）。
    assert.ok(actionsSource.includes('permissionMode: useAgentPreferencesStore.getState().permissionMode'))
    assert.ok(actionsSource.includes("const autoRequestId = pendingPatchMeta?.auto && !pendingPatchMeta.autoPaused ? pendingPatchMeta.requestId : ''"))
    assert.ok(actionsSource.includes('void applyPatch()'))
    assert.ok(actionsSource.includes('await graph?.refreshCurrentRoom()'))

    // 面板：自动应用期间隐藏预览防闪烁；暂停后恢复预览等待人工确认。
    assert.ok(panelSource.includes('const autoApplying = Boolean(pendingPatchMeta?.auto && !pendingPatchMeta.autoPaused)'))
    assert.ok(panelSource.includes('data-tm-ai-patch-auto'))
    assert.ok(panelSource.includes('{pendingPlan && !autoApplying && ('))

    // 偏好与设置页：四档位齐全、默认 ask、full_auto 需二次确认。
    assert.ok(prefsSource.includes("const PERMISSION_MODE_KEY = 'topomind:ai-permission-mode'"))
    assert.ok(prefsSource.includes('permissionMode: normalizePermissionMode(read(PERMISSION_MODE_KEY))'))
    for (const mode of PERMISSION_MODES) {
      assert.ok(prefsSource.includes(`value: '${mode}'`), `偏好选项缺少档位 ${mode}`)
    }
    assert.ok(settingsSource.includes('data-tm-ai-permission-mode-group'))
    assert.ok(settingsSource.includes('data-tm-ai-permission-mode={option.value}'))
    assert.ok(settingsSource.includes('aria-pressed={permissionMode === option.value}'))
    assert.ok(settingsSource.includes("if (option.value === 'full_auto' && permissionMode !== 'full_auto')"))
    assert.ok(settingsSource.includes('data-tm-ai-permission-confirm-full-auto'))
    assert.ok(settingsSource.includes('data-tm-ai-permission-confirm="full_auto"'))

    // 时间线：自动应用与人工确认区分文案。
    assert.ok(runStoreSource.includes("payload.policy.action === 'auto'"))
    assert.ok(runStoreSource.includes('按策略自动应用') && runStoreSource.includes('已自动应用'))
  })

  await check('审批记忆 SQLite：ai_policy_grants 自愈建表、授权 upsert 幂等、列表与撤销、缺库降级', () => {
    const dir = workDir('grants')
    const info = openDatabase(dir)
    const tableNames = () => info.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name)
    const indexNames = () => info.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => row.name)
    assert.ok(tableNames().includes('ai_policy_grants'), '空库直建必须包含 ai_policy_grants')
    assert.ok(indexNames().includes('idx_ai_policy_grants_time'))

    // 自愈：表被删后重跑 createSchema 幂等补回，版本仍为 v2（不新增迁移）。
    info.db.exec('DROP TABLE ai_policy_grants')
    assert.equal(tableNames().includes('ai_policy_grants'), false)
    createSchema(info.db, {})
    assert.ok(tableNames().includes('ai_policy_grants'))
    assert.ok(indexNames().includes('idx_ai_policy_grants_time'))
    assert.equal(Number(info.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value), SCHEMA_VERSION)

    const store = createAiRunStore({ getWorkDir: () => dir })
    assert.deepEqual(store.listPolicyGrants(), [])

    // 只收 tool:<id> 形状并去重；非 tool: 前缀直接丢弃，不落库。
    const first = store.grantPolicyKeys(['tool:document.draft', 'not-a-key', 'tool:', 'tool:document.draft', ''], { sessionId: 's1', runId: 'r1' })
    assert.equal(first.ok, true)
    assert.deepEqual(first.granted, ['tool:document.draft'])
    assert.deepEqual(store.grantPolicyKeys([], {}), { ok: false, granted: [] })
    assert.deepEqual(store.grantPolicyKeys(['bad'], {}), { ok: false, granted: [] })

    const second = store.grantPolicyKeys(['tool:node.rename'], { sessionId: 's2', runId: 'r2' })
    assert.equal(second.ok, true)
    assert.deepEqual(second.granted, ['tool:node.rename'])
    let grants = store.listPolicyGrants()
    assert.deepEqual(grants.map((grant) => grant.key).sort(), ['tool:document.draft', 'tool:node.rename'])
    const draft = grants.find((grant) => grant.key === 'tool:document.draft')
    assert.equal(draft.capabilityId, 'document.draft')
    assert.equal(draft.sourceSessionId, 's1')
    assert.equal(draft.sourceRunId, 'r1')
    assert.ok(draft.grantedAt > 0)

    // 重复授予只刷新来源与时间（ON CONFLICT DO UPDATE），不产生重复行。
    const again = store.grantPolicyKeys(['tool:document.draft'], { sessionId: 's3', runId: 'r3' })
    assert.equal(again.ok, true)
    grants = store.listPolicyGrants()
    assert.equal(grants.length, 2)
    const refreshed = grants.find((grant) => grant.key === 'tool:document.draft')
    assert.equal(refreshed.sourceSessionId, 's3')
    assert.equal(refreshed.sourceRunId, 'r3')
    assert.ok(refreshed.grantedAt >= draft.grantedAt)

    // 撤销：删行并返回 removed；重复撤销 removed=false；空键拒绝。
    assert.deepEqual(store.revokePolicyGrant('tool:document.draft'), { ok: true, removed: true })
    assert.deepEqual(store.listPolicyGrants().map((grant) => grant.key), ['tool:node.rename'])
    assert.deepEqual(store.revokePolicyGrant('tool:document.draft'), { ok: true, removed: false })
    assert.deepEqual(store.revokePolicyGrant(''), { ok: false, removed: false })

    // 库不可用时优雅降级，不抛错。
    const offline = createAiRunStore({ getWorkDir: () => '' })
    assert.deepEqual(offline.listPolicyGrants(), [])
    assert.deepEqual(offline.grantPolicyKeys(['tool:document.draft'], {}), { ok: false, granted: [] })
    assert.deepEqual(offline.revokePolicyGrant('tool:document.draft'), { ok: false, removed: false })
  })

  await check('isGrantableApprovalKey 行为矩阵：仅非 never 写能力的工具键可授予', () => {
    // WRITE_CAPABILITY_IDS 已排除 never，剩 11 个可进入写闸门的写能力全部可授予。
    assert.equal(WRITE_CAPABILITY_IDS.length, 11)
    for (const id of WRITE_CAPABILITY_IDS) {
      const key = buildApprovalKey(id)
      assert.equal(isGrantableApprovalKey(key), true, `${key} 应可授予`)
    }
    for (const id of NEVER_CAPABILITY_IDS) {
      assert.ok(!WRITE_CAPABILITY_IDS.includes(id), `${id} never 不应出现在写能力集合`)
    }
    // 破坏性 never：任何授权键都不可授予（提交时会被主进程过滤）。
    for (const id of NEVER_CAPABILITY_IDS) {
      assert.equal(isGrantableApprovalKey(buildApprovalKey(id)), false, `${id} never 不可授予`)
    }
    // 只读能力无需授权，不可记忆。
    const readIds = CAPABILITY_IDS.filter((id) => getCapability(id)?.kind === 'read')
    assert.ok(readIds.length > 0)
    for (const id of readIds) {
      assert.equal(isGrantableApprovalKey(buildApprovalKey(id)), false, `只读能力 ${id} 不可授予`)
    }
    for (const bad of ['document.draft', 'tool:', 'tool:Bad', 'tool:bad tool', 'tool:bad/tool', 'tool:not.a.tool', 'tool:bad..id', '', null, undefined, 123, {}, []]) {
      assert.equal(isGrantableApprovalKey(bad), false, `非法授权键 ${String(bad)} 必须拒绝`)
    }
    // 授权记忆只影响对应工具，不跨工具放大。
    assert.equal(decideCapabilityPolicy('node.rename', { mode: 'ask', grantedKeys: ['tool:node.rename'] }).action, 'auto')
    assert.equal(decideCapabilityPolicy('node.create', { mode: 'ask', grantedKeys: ['tool:node.rename'] }).action, 'ask')
    // plan 仍拦截写：授权记忆不能越档。
    assert.equal(decideCapabilityPolicy('node.rename', { mode: 'plan', grantedKeys: ['tool:node.rename'] }).action, 'deny')
  })

  await check('主进程审批记忆接线与 IPC 契约：grantedKeys 参与策略、提交成功按交集记住、列表/撤销通道', async () => {
    const hostSource = await readFile(new URL('../electron/services/pi-agent-host.js', import.meta.url), 'utf8')
    const piSource = await readFile(new URL('../electron/ipc/pi.js', import.meta.url), 'utf8')
    const contractSource = await readFile(new URL('../src/shared/ipc/contract.ts', import.meta.url), 'utf8')
    const channelsSource = await readFile(new URL('../electron/ipc/channels.generated.js', import.meta.url), 'utf8')
    const piTypesSource = await readFile(new URL('../src/shared/ipc/pi-types.ts', import.meta.url), 'utf8')
    const backendSource = await readFile(new URL('../src/core/pi-backend.ts', import.meta.url), 'utf8')
    const hostCode = stripComments(hostSource)

    // 授权读取：从 SQLite 审批记忆映射出 tool:* 键，缺失/异常回落空数组（绝不放宽）。
    assert.ok(hostCode.includes('function readGrantedKeys()'))
    assert.ok(hostCode.includes('host?.runStore?.listPolicyGrants?.()'))
    assert.ok(hostCode.includes('decideCapabilityPolicy(capabilityId, { mode: run.permissionMode, grantedKeys: readGrantedKeys() })'))
    assert.ok(hostCode.includes('const grantedKeys = readGrantedKeys()'))
    assert.ok(hostCode.includes('decideProposalPolicy(capabilityIds, { mode: run.permissionMode, grantedKeys })'))

    // 提案级 approvalKeys：仅 ask 且仅可授予键；随 payload 下发并冻结到 pendingPatches。
    assert.ok(hostCode.includes("proposalPolicy.action === 'ask'"))
    assert.ok(hostCode.includes('capabilityIds.map((id) => buildApprovalKey(id)).filter((key) => isGrantableApprovalKey(key))'))
    assert.ok(hostCode.includes('...(approvalKeys.length > 0 ? { approvalKeys } : {})'))
    assert.ok(hostCode.includes('policy: policyPayload'))
    const pendingSetIndex = hostCode.indexOf('pendingPatches.set(requestId, {')
    assert.ok(pendingSetIndex > 0)
    const pendingBlock = hostCode.slice(pendingSetIndex, pendingSetIndex + 900)
    assert.ok(pendingBlock.includes('approvalKeys,'), 'approvalKeys 必须冻结进待审批记录')
    assert.ok(pendingBlock.includes('policyAction: policyPayload.action'))
    assert.ok(pendingBlock.includes('policyMode: policyPayload.mode'))

    // 提交成功路径：只接受本次提案声明过且可授予的键，交集过滤后写入 SQLite 审批记忆。
    assert.ok(hostCode.includes('const rememberedKeys = rememberPendingGrants(pending, data.rememberKeys)'))
    assert.ok(hostCode.includes('...(rememberedKeys.length > 0 ? { rememberedKeys } : {})'))
    assert.ok(hostCode.includes('function rememberPendingGrants(pending, rawKeys)'))
    assert.ok(hostCode.includes('const allowed = Array.isArray(pending?.approvalKeys) ? pending.approvalKeys : []'))
    assert.ok(hostCode.includes('allowed.includes(key) && isGrantableApprovalKey(key)'), '渲染层无法借 rememberKeys 授予未声明 / never 键')
    assert.ok(hostCode.includes('host?.runStore?.grantPolicyKeys?.(valid, { sessionId: pending.sessionId, runId: pending.taskId })'))
    assert.ok(hostSource.includes('已记住 ${valid.length} 项工具授权'))
    // 记住发生在审批落痕之后、结果返回之前，只在提交成功分支内。
    const commitResolveStart = hostCode.indexOf('export async function commitPiPatch')
    assert.ok(commitResolveStart > 0)
    const commitBody = hostCode.slice(commitResolveStart)
    const rememberIndex = commitBody.indexOf('rememberPendingGrants(pending, data.rememberKeys)')
    const approvedEventIndex = commitBody.indexOf("appendPendingEvent(pending, 'approval_resolved'")
    const returnIndex = commitBody.indexOf('...(rememberedKeys.length > 0 ? { rememberedKeys } : {})')
    assert.ok(approvedEventIndex > 0 && rememberIndex > approvedEventIndex && returnIndex > rememberIndex, '记住授权必须在写入成功后执行并随结果返回')

    // 授权列表 / 撤销导出（供 pi.js 注册 IPC）。
    assert.ok(hostCode.includes('export function listPiPolicyGrants()'))
    assert.ok(hostCode.includes('export function revokePiPolicyGrant(payload)'))
    assert.ok(hostCode.includes('host.runStore.revokePolicyGrant(key)'))
    assert.ok(hostCode.includes('grants: host.runStore.listPolicyGrants()'))
    assert.ok(!hostCode.includes('commitAgentPatch('), '主进程仍不得出现绕过 workspacePort 的直接写点')

    // IPC 契约：通道真源、生成物、handler 与渲染层后端四者对齐。
    assert.ok(piSource.includes("ipcMain.handle('pi:policy:grants:list', function() { return listPiPolicyGrants(); })"))
    assert.ok(piSource.includes("ipcMain.handle('pi:policy:grants:revoke', function(e, payload) { return revokePiPolicyGrant(payload); })"))
    assert.ok(contractSource.includes("'pi:policy:grants:list': { args: []; result: PiPolicyGrantsResult }"))
    assert.ok(contractSource.includes("'pi:policy:grants:revoke': { args: [payload: PiPolicyGrantRevokePayload]; result: PiPolicyGrantsResult }"))
    assert.ok(channelsSource.includes("'pi:policy:grants:list'") && channelsSource.includes("'pi:policy:grants:revoke'"))
    assert.ok(piTypesSource.includes('approvalKeys?: string[]'))
    assert.ok(piTypesSource.includes('rememberKeys?: string[]'))
    assert.ok(piTypesSource.includes('rememberedKeys?: string[]'))
    assert.ok(piTypesSource.includes('export interface PiPolicyGrant'))
    assert.ok(piTypesSource.includes('export interface PiPolicyGrantsResult'))
    assert.ok(piTypesSource.includes('export interface PiPolicyGrantRevokePayload'))
    assert.ok(backendSource.includes("return invoke('pi:policy:grants:list')"))
    assert.ok(backendSource.includes("return invoke('pi:policy:grants:revoke', payload)"))
    assert.ok(backendSource.includes('export function listPiPolicyGrants(): Promise<PiPolicyGrantsResult>'))
    assert.ok(backendSource.includes('export function revokePiPolicyGrant(payload: PiPolicyGrantRevokePayload): Promise<PiPolicyGrantsResult>'))
  })

  await check('渲染层记住授权与设置页撤销 UI：仅人工确认可勾选、授权键交集收口、撤销即时刷新', async () => {
    const patchActionsSource = await readFile(new URL('../src/features/ai-agent/model/patchActions.ts', import.meta.url), 'utf8')
    const endpointSource = await readFile(new URL('../src/features/ai-agent/pi/piToolEndpoint.ts', import.meta.url), 'utf8')
    const sessionStoreSource = await readFile(new URL('../src/features/ai-agent/model/agentSessionStore.ts', import.meta.url), 'utf8')
    const previewSource = await readFile(new URL('../src/features/ai-agent/components/PatchPreview.tsx', import.meta.url), 'utf8')
    const panelSource = await readFile(new URL('../src/features/ai-agent/AgentPanel.tsx', import.meta.url), 'utf8')
    const settingsSource = await readFile(new URL('../src/features/settings/AiSettingsSection.tsx', import.meta.url), 'utf8')

    // 端点把主进程下发的 approvalKeys 冻结进 pendingPatchMeta。
    assert.ok(endpointSource.includes('const approvalKeys = Array.isArray(policy?.approvalKeys) ? policy.approvalKeys : []'))
    assert.ok(endpointSource.includes('...(approvalKeys.length > 0 ? { approvalKeys } : {})'))

    // 会话 store：默认不记住，切换 / 关闭提案复位，防上一条勾选污染下一条。
    assert.ok(sessionStoreSource.includes('approvalKeys?: string[]'))
    assert.ok(sessionStoreSource.includes('rememberApproval: boolean'))
    assert.ok(sessionStoreSource.includes('setRememberApproval: (value) => set({ rememberApproval: value })'))
    const clearLine = sessionStoreSource.split('\n').find((line) => line.includes('clearPendingPatch: () => set(')) || ''
    assert.ok(clearLine.includes('rememberApproval: false'), '关闭提案必须复位记住授权勾选')
    assert.equal(sessionStoreSource.match(/rememberApproval: false/g)?.length >= 3, true, '初始态 / 新提案 / 关闭提案三处都必须复位')

    // 提交：只有人工确认（非 auto）且勾选且本次提案声明了 approvalKeys 才附带 rememberKeys；否则保持原调用形态。
    assert.ok(patchActionsSource.includes('const rememberKeys = !meta?.auto && state.rememberApproval && Array.isArray(meta?.approvalKeys)'))
    assert.ok(patchActionsSource.includes('? await respondPiPatchCommit({ requestId, approved: true, selectedOpIds: [...selectedOpIds], rememberKeys })'))
    assert.ok(patchActionsSource.includes(': await respondPiPatchCommit({ requestId, approved: true, selectedOpIds: [...selectedOpIds] })'))
    assert.ok(patchActionsSource.includes('Array.isArray(result.rememberedKeys) && result.rememberedKeys.length > 0'))
    assert.ok(patchActionsSource.includes('已记住 ${result.rememberedKeys.length} 项工具授权，可在 AI 设置 → AI 助手中撤销。'))
    const rememberIndex = patchActionsSource.indexOf('const rememberKeys =')
    const commitIndex = patchActionsSource.indexOf('respondPiPatchCommit({ requestId, approved: true, selectedOpIds: [...selectedOpIds], rememberKeys })')
    assert.ok(rememberIndex > 0 && commitIndex > rememberIndex, 'rememberKeys 必须在提交前计算并随提交回传')

    // 预览勾选框与面板接线。
    assert.ok(previewSource.includes('rememberKeys?: string[]'))
    assert.ok(previewSource.includes('data-tm-ai-patch-remember=""'))
    assert.ok(previewSource.includes("rememberKeys.join('、')"))
    assert.ok(panelSource.includes('const rememberApproval = useAgentSessionStore((state) => state.rememberApproval)'))
    assert.ok(panelSource.includes('rememberKeys={pendingPatchMeta?.approvalKeys}'))
    assert.ok(panelSource.includes('remember={rememberApproval}'))
    assert.ok(panelSource.includes('onToggleRemember={() => useAgentSessionStore.getState().setRememberApproval(!rememberApproval)}'))

    // 设置页：挂载拉取授权列表、可逐条撤销并以返回列表覆盖、空态提示。
    assert.ok(settingsSource.includes("} from '@/core/pi-backend'"))
    assert.ok(settingsSource.includes('listPiPolicyGrants'))
    assert.ok(settingsSource.includes('probePiContextWindow'))
    assert.ok(settingsSource.includes('revokePiPolicyGrant'))
    assert.ok(settingsSource.includes('await listPiPolicyGrants()'))
    assert.ok(settingsSource.includes('await revokePiPolicyGrant({ key })'))
    assert.ok(settingsSource.includes('data-tm-ai-policy-grants=""'))
    assert.ok(settingsSource.includes('data-tm-ai-policy-grant-list=""'))
    assert.ok(settingsSource.includes('data-tm-ai-policy-grant={grant.key}'))
    assert.ok(settingsSource.includes('data-tm-ai-policy-grant-revoke={grant.key}'))
    assert.ok(settingsSource.includes('data-tm-ai-policy-grant-empty=""'))
  })

  await check('提案持久化 SQLite：ai_patch_proposals 自愈建表、存读解析、重启保留与孤儿清理、删会话清理', () => {
    const dir = workDir('proposal')
    const info = openDatabase(dir)
    const tableNames = () => info.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name)
    const indexNames = () => info.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => row.name)
    assert.ok(tableNames().includes('ai_patch_proposals'), '空库直建必须包含 ai_patch_proposals')
    assert.ok(indexNames().includes('idx_ai_patch_proposals_session'))

    // 自愈：表被删后重跑 createSchema 幂等补回，版本仍为 v2（不新增迁移）。
    info.db.exec('DROP TABLE ai_patch_proposals')
    assert.equal(tableNames().includes('ai_patch_proposals'), false)
    createSchema(info.db, {})
    assert.ok(tableNames().includes('ai_patch_proposals'))
    assert.ok(indexNames().includes('idx_ai_patch_proposals_session'))
    assert.equal(Number(info.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value), SCHEMA_VERSION)

    const store = createAiRunStore({ getWorkDir: () => dir })
    const marker = `${'x'.repeat(12000)}-tail`
    const patch = {
      schema: 'topomind.agent-patch',
      version: 1,
      taskId: 'pr1',
      baseRevision: { roomRev: 0 },
      ops: [{ op: 'document.update', documentId: 'doc-1', content: { marker } }],
    }
    const plan = {
      readyCount: 1,
      blockedCount: 0,
      snapshotDigest: 'digest-p1',
      documentDigests: { 'doc-1': 'doc-digest-1' },
      items: [{ opId: '0:document.update', status: 'ready', risk: 'low' }],
    }
    store.recordRunStart({ sessionId: 'ps1', taskId: 'pr1', userText: '写文档' })
    store.appendClientEvents({
      taskId: 'pr1', sessionId: 'ps1',
      events: [{ type: 'proposal_created', turnIndex: 2, payload: { requestId: 'req-p1', opCount: 1, opKinds: ['document.update'], readyCount: 1, blockedCount: 0 } }],
    })
    // 只有审批事件、还没落提案载荷时投影为 null（旧数据 / 落库失败降级不假装可恢复）。
    assert.equal(store.sessionView('ps1', []).pendingApprovals.length, 1)
    assert.equal(store.sessionView('ps1', []).pendingProposal, null)
    assert.equal(store.getPatchProposal('req-p1'), null)

    const saved = store.savePatchProposal({
      requestId: 'req-p1', sessionId: 'ps1', runId: 'pr1', roomPath: '房间-A/路径',
      policyAction: 'auto', policyMode: 'full_auto', approvalKeys: ['tool:document.draft'],
      turnIndex: 2, patch, plan,
    })
    assert.equal(saved.ok, true)
    const stored = store.getPatchProposal('req-p1')
    assert.equal(stored.status, 'pending')
    assert.equal(stored.roomPath, '房间-A/路径')
    assert.equal(stored.policyAction, 'auto')
    assert.equal(stored.policyMode, 'full_auto')
    assert.deepEqual(stored.approvalKeys, ['tool:document.draft'])
    assert.equal(stored.turnIndex, 2)
    assert.ok(stored.createdAt > 0)
    // 载荷不走事件裁剪：超过 8000 字符的文档正文必须逐字保留（截断会毁掉提交校验）。
    assert.equal(stored.patch.ops[0].content.marker, marker)
    assert.ok(stored.patch.ops[0].content.marker.length > 8000)
    assert.deepEqual(stored.plan, plan)

    const view = store.sessionView('ps1', [])
    assert.ok(view.pendingProposal, '有持久化提案时投影必须回传 pendingProposal')
    assert.equal(view.pendingProposal.requestId, 'req-p1')
    assert.equal(view.pendingProposal.runId, 'pr1')
    assert.deepEqual(view.pendingProposal.approvalKeys, ['tool:document.draft'])
    assert.equal(view.pendingProposal.patch.ops[0].content.marker, marker)
    assert.deepEqual(view.pendingProposal.plan, plan)
    assert.equal(store.listPatchProposals('ps1').length, 1)
    assert.deepEqual(store.listPatchProposals('missing'), [])

    // 模拟重启：pr1 仍是 running；另建两条对照（无提案的遗留审批 / 孤儿提案）。
    store.recordRunStart({ sessionId: 'ps2', taskId: 'pr2', userText: '旧审批' })
    store.appendClientEvents({
      taskId: 'pr2', sessionId: 'ps2',
      events: [{ type: 'proposal_created', payload: { requestId: 'req-legacy', opCount: 1 } }],
    })
    store.recordRunStart({ sessionId: 'ps3', taskId: 'pr3', userText: '孤儿提案' })
    assert.equal(store.savePatchProposal({ requestId: 'req-orphan', sessionId: 'ps3', runId: 'pr3', patch, plan }).ok, true)

    const marked = store.markInterruptedRuns()
    assert.equal(marked.ok, true)
    assert.equal(marked.count, 3, '三个遗留 running 都置 failed(interrupted)')
    assert.equal(marked.expiredApprovals, 1, '没有提案的遗留审批仍过期')
    assert.equal(marked.expiredProposals, 1, '没有 pending 审批的孤儿提案被清理')
    assert.equal(marked.keptApprovals, 1, '有持久化提案的审批跨重启保留')
    // 有提案的审批与提案都保持 pending，切回会话仍能恢复预览。
    assert.equal(store.getPatchProposal('req-p1').status, 'pending')
    assert.equal(store.sessionView('ps1', []).pendingProposal.requestId, 'req-p1')
    assert.equal(store.sessionView('ps1', []).pendingApprovals.length, 1)
    // 无提案的旧审批过期；孤儿提案置 discarded 并写 resolved_at。
    assert.equal(store.sessionView('ps2', []).pendingApprovals.length, 0)
    assert.equal(store.sessionView('ps2', []).approvals[0].status, 'discarded')
    assert.equal(store.getPatchProposal('req-orphan').status, 'discarded')
    assert.ok(store.getPatchProposal('req-orphan').resolvedAt > 0)
    // 重复启动不重复清理，也不动保留的待审提案。
    const second = store.markInterruptedRuns()
    assert.equal(second.expiredApprovals, 0)
    assert.equal(second.expiredProposals, 0)
    assert.equal(second.keptApprovals, 1)
    assert.equal(store.getPatchProposal('req-p1').status, 'pending')

    // 解析：pending → 终态（幂等），非 pending 不覆盖。
    assert.deepEqual(store.resolvePatchProposal('req-p1', 'approved'), { ok: true, resolved: true, status: 'approved' })
    const approved = store.getPatchProposal('req-p1')
    assert.equal(approved.status, 'approved')
    assert.ok(approved.resolvedAt > 0)
    assert.equal(store.sessionView('ps1', []).pendingProposal, null)
    assert.equal(store.resolvePatchProposal('req-p1', 'failed').resolved, false)
    assert.equal(store.getPatchProposal('req-p1').status, 'approved')
    assert.equal(store.savePatchProposal({ requestId: 'req-p2', sessionId: 'ps1', runId: 'pr1', patch, plan }).ok, true)
    assert.equal(store.resolvePatchProposal('req-p2', 'failed').status, 'failed')
    assert.equal(store.getPatchProposal('req-p2').status, 'failed')

    // 参数校验 / 超限降级 / 缺库降级（绝不让坏载荷入库或抛错）。
    assert.equal(store.savePatchProposal({ requestId: '', sessionId: 'ps1', runId: 'pr1', patch, plan }).ok, false)
    assert.equal(store.savePatchProposal({ requestId: 'req-bad', sessionId: 'ps1', runId: 'pr1', patch: undefined, plan }).ok, false)
    assert.equal(store.savePatchProposal({ requestId: 'req-big', sessionId: 'ps1', runId: 'pr1', patch: { blob: 'y'.repeat(2_000_001) }, plan }).ok, false)
    assert.equal(store.getPatchProposal('req-bad'), null)
    assert.equal(store.getPatchProposal('req-big'), null)
    const offline = createAiRunStore({ getWorkDir: () => '' })
    assert.deepEqual(offline.savePatchProposal({ requestId: 'req-x', sessionId: 's', runId: 'r', patch, plan }), { ok: false })
    assert.equal(offline.getPatchProposal('req-x'), null)
    assert.equal(offline.getPendingPatchProposal('s'), null)
    assert.deepEqual(offline.listPatchProposals('s'), [])
    assert.deepEqual(offline.resolvePatchProposal('req-x', 'approved'), { ok: false, resolved: false })

    // 删除会话清掉提案行（含终态），不影响别的会话。
    assert.equal(store.deleteSession('ps1').ok, true)
    assert.deepEqual(store.listPatchProposals('ps1'), [])
    assert.equal(info.db.prepare("SELECT COUNT(*) AS n FROM ai_patch_proposals WHERE session_id = 'ps1'").get().n, 0)
    assert.equal(store.listRuns('ps2').length, 1)
    assert.equal(store.deleteSession('ps2').ok, true)
    assert.equal(store.deleteSession('ps3').ok, true)
    assert.equal(info.db.prepare("SELECT COUNT(*) AS n FROM ai_patch_proposals WHERE session_id = 'ps3'").get().n, 0)
  })

  await check('主进程提案持久化接线：落库顺序、重启恢复强制人工确认、终态同步、request_not_found 保留', async () => {
    const hostSource = await readFile(new URL('../electron/services/pi-agent-host.js', import.meta.url), 'utf8')
    const hostCode = stripComments(hostSource)
    const runStoreSource = await readFile(new URL('../electron/services/ai-run-store.js', import.meta.url), 'utf8')
    const runStoreCode = stripComments(runStoreSource)
    const schemaSource = await readFile(new URL('../electron/db/schema.js', import.meta.url), 'utf8')

    // 表与序列化：仍属 schema v2 增量；提案载荷独立序列化，绝不走 clipValue 截断。
    assert.ok(schemaSource.includes('CREATE TABLE IF NOT EXISTS ai_patch_proposals'))
    assert.ok(schemaSource.includes('CREATE INDEX IF NOT EXISTS idx_ai_patch_proposals_session ON ai_patch_proposals(session_id, status)'))
    assert.equal(SCHEMA_VERSION, 4, '提案表已随 v3 纯 ID 模型升级（room_id），v4 仅做文档表物理布局与引用计数物化，不得回退到旧版本')
    assert.ok(runStoreCode.includes('DELETE FROM ai_patch_proposals WHERE session_id = ?'))
    const proposalJsonStart = runStoreCode.indexOf('function proposalJson(value)')
    const proposalJsonEnd = runStoreCode.indexOf('function normalizeRound(', proposalJsonStart)
    assert.ok(proposalJsonStart > 0 && proposalJsonEnd > proposalJsonStart)
    const proposalJsonCode = runStoreCode.slice(proposalJsonStart, proposalJsonEnd)
    assert.ok(proposalJsonCode.includes('maxProposalChars'), '提案序列化必须有整体上限')
    assert.ok(!proposalJsonCode.includes('clipValue'), '提案载荷不得走事件裁剪（8000 字符会毁掉 patch / plan）')
    assert.ok(!proposalJsonCode.includes('safeJson'))

    // 下发顺序：propose → 冻结 pendingPatches → proposal_created（建审批行）→ 提案落库 → host.send。
    const proposeIndex = hostCode.indexOf('const proposal = await host.workspacePort.proposePatch(run.toolRuntimeCtx, {')
    const pendingSetIndex = hostCode.indexOf('pendingPatches.set(requestId, {')
    const proposalEventIndex = hostCode.indexOf("appendRunEvent(run, 'proposal_created'")
    const saveProposalIndex = hostCode.indexOf('host.runStore.savePatchProposal?.({')
    const sendIndex = hostCode.indexOf("host.send('pi:patch:request', payload)")
    assert.ok(proposeIndex > 0 && pendingSetIndex > proposeIndex && proposalEventIndex > pendingSetIndex)
    assert.ok(saveProposalIndex > proposalEventIndex && sendIndex > saveProposalIndex, '提案必须先落库再下发，且晚于 proposal_created（审批行已建）')
    const pushStart = hostCode.indexOf('async function pushPatchRequest(run)')
    const pushEnd = hostCode.indexOf('function armWatchdog(', pushStart)
    assert.ok(pushStart > 0 && pushEnd > pushStart)
    const pushCode = hostCode.slice(pushStart, pushEnd)
    assert.ok(pushCode.includes("roomPath: typeof run.toolRuntimeCtx?.roomPath === 'string' ? run.toolRuntimeCtx.roomPath : '',"), '提案必须持久化 roomPath 供重启重建 runCtx')
    assert.ok(pushCode.includes('approvalKeys,'))
    assert.ok(pushCode.includes('patch: proposal.patch,'))
    assert.ok(pushCode.includes('plan: proposal.plan,'))
    assert.ok(pushCode.includes('turnIndex: run.currentTurnIndex,'))
    assert.ok(pushCode.includes("!run.disposed && run.mode !== 'delegate' && run.sessionId"), '已释放 / 委托 / 无会话 run 不得留下孤儿提案')
    const sendCatchDeleteIndex = pushCode.lastIndexOf('pendingPatches.delete(requestId)')
    const sendCatchResolveIndex = pushCode.indexOf("resolveStoredProposal(requestId, 'discarded')")
    assert.ok(sendCatchResolveIndex > sendCatchDeleteIndex, '下发失败清理内存待审时同步把提案行置 discarded')

    // 恢复：内存未命中时读 SQLite；固定 policyAction 'ask'（重启后绝不自动提交）；用 roomPath 重建 runCtx。
    assert.ok(hostCode.includes('function restorePendingPatch(requestId)'))
    assert.ok(hostCode.includes('const stored = host?.runStore?.getPatchProposal?.(requestId)'))
    assert.ok(hostCode.includes("if (!stored || stored.status !== 'pending') return null"))
    const restoreStart = hostCode.indexOf('function restorePendingPatch(requestId)')
    const restoreEnd = hostCode.indexOf('function resolveStoredProposal(', restoreStart)
    assert.ok(restoreStart > 0 && restoreEnd > restoreStart)
    const restoreCode = hostCode.slice(restoreStart, restoreEnd)
    assert.ok(restoreCode.includes('runCtx = host.workspacePort.createRuntime({ roomPath })'))
    assert.ok(restoreCode.includes("policyAction: 'ask',"), '重启恢复的提案必须强制人工确认，绝不继承 auto 档位')
    assert.ok(!restoreCode.includes('stored.policyAction'), '不得把持久化的 auto 档位带回恢复记录')
    assert.ok(restoreCode.includes('pendingPatches.set(requestId, pending)'))

    // 提交期：先恢复再判 request_not_found；放弃 / 端口不可用 / 失败 / 成功都同步提案终态。
    const commitStart = hostCode.indexOf('export async function commitPiPatch(payload)')
    const rememberStart = hostCode.indexOf('function rememberPendingGrants(', commitStart)
    assert.ok(commitStart > 0 && rememberStart > commitStart)
    const commitCode = hostCode.slice(commitStart, rememberStart)
    assert.ok(commitCode.includes('let pending = pendingPatches.get(requestId)'))
    assert.ok(commitCode.includes('if (!pending) pending = restorePendingPatch(requestId)'))
    const restoreCallIndex = commitCode.indexOf('pending = restorePendingPatch(requestId)')
    const notFoundIndex = commitCode.indexOf("code: 'request_not_found'")
    assert.ok(restoreCallIndex > 0 && notFoundIndex > restoreCallIndex, '恢复失败才返回 request_not_found')
    assert.equal((commitCode.match(/resolveStoredProposal\(requestId, 'discarded'\)/g) || []).length, 2, '放弃与工作区不可用两处都要置 discarded')
    assert.ok(commitCode.includes("resolveStoredProposal(requestId, 'failed')"))
    const approvedResolveIndex = commitCode.indexOf("resolveStoredProposal(requestId, 'approved')")
    const approvedEventIndex = commitCode.indexOf("appendPendingEvent(pending, 'approval_resolved'", approvedResolveIndex)
    const rememberCallIndex = commitCode.indexOf('rememberPendingGrants(pending, data.rememberKeys)')
    assert.ok(approvedResolveIndex > 0 && approvedEventIndex > approvedResolveIndex && rememberCallIndex > approvedEventIndex, '成功路径先落提案终态再留痕与记住授权')
    assert.ok(hostCode.includes('function resolveStoredProposal(requestId, status)'))
    assert.ok(hostCode.includes('host?.runStore?.resolvePatchProposal?.(requestId, status)'))
    // 删除会话同步清理提案：deletePiRunSession 仍走 runStore.deleteSession（内部补删提案行）。
    assert.ok(hostCode.includes('return host.runStore.deleteSession(id)'))
  })

  await check('渲染层 hydrate 恢复未决提案：投影约束、runtime 人工确认、无 auto 标记', async () => {
    const piTypesSource = await readFile(new URL('../src/shared/ipc/pi-types.ts', import.meta.url), 'utf8')
    const piBackendSource = await readFile(new URL('../src/core/pi-backend.ts', import.meta.url), 'utf8')
    const sessionStoreSource = await readFile(new URL('../src/features/ai-agent/model/agentSessionStore.ts', import.meta.url), 'utf8')
    const sessionStoreCode = stripComments(sessionStoreSource)
    const runStoreSource = await readFile(new URL('../electron/services/ai-run-store.js', import.meta.url), 'utf8')
    const runStoreCode = stripComments(runStoreSource)

    // 类型：shared 层用 unknown 承载 patch / plan（不得反向依赖 application 层类型），并由 pi-backend 重导出。
    assert.ok(piTypesSource.includes('export interface AiSessionPendingProposal'))
    assert.ok(piTypesSource.includes('pendingProposal?: AiSessionPendingProposal | null'))
    assert.ok(piTypesSource.includes('patch: unknown') && piTypesSource.includes('plan: unknown'))
    assert.ok(piBackendSource.includes('AiSessionPendingProposal'))

    // 主进程投影：只回传与 pending 审批同 requestId 的持久化提案（不投影已解析 / 孤儿载荷）。
    const viewStart = runStoreCode.indexOf('function sessionView(sessionId, messages, options = {})')
    const viewEnd = runStoreCode.indexOf('function collectReferences(', viewStart)
    assert.ok(viewStart > 0 && viewEnd > viewStart)
    const viewCode = runStoreCode.slice(viewStart, viewEnd)
    assert.ok(viewCode.includes('pendingRequestIds.has(proposal.requestId)'))
    assert.ok(viewCode.includes('pendingProposal,'))
    assert.ok(viewCode.includes('pendingProposal: null'))

    // 渲染层 hydrate：按投影恢复预览与 runtime 元信息，ready 项默认勾选；不自动应用、不勾选记住授权。
    const hydrateStart = sessionStoreCode.indexOf('const pendingProposal = view?.pendingProposal ?? null')
    const hydrateReturnStart = sessionStoreCode.indexOf('const activeRun = view?.activeRun ?? null', hydrateStart)
    assert.ok(hydrateStart > 0 && hydrateReturnStart > hydrateStart)
    const hydrateBlock = sessionStoreCode.slice(hydrateStart, hydrateReturnStart)
    assert.ok(hydrateBlock.includes('pendingPatch: pendingProposal.patch as AgentPatch'))
    assert.ok(hydrateBlock.includes('pendingPlan: plan'))
    assert.ok(hydrateBlock.includes("mode: 'runtime'"))
    assert.ok(hydrateBlock.includes("items.filter((item) => item.status === 'ready').map((item) => item.opId)"))
    assert.ok(hydrateBlock.includes('pendingProposal.approvalKeys'))
    assert.ok(!hydrateBlock.includes('auto: true'), '恢复的提案不得带 auto 自动应用标记')
    assert.ok(!hydrateBlock.includes('rememberApproval: true'), '恢复的提案不得默认勾选记住授权')
    assert.ok(sessionStoreCode.includes('...restoredProposal,'))

    // 动作层已有 runtime 提交 / 放弃链路：恢复出的 meta.mode='runtime' 会直接走 pi:patch:commit。
    const patchActionsSource = await readFile(new URL('../src/features/ai-agent/model/patchActions.ts', import.meta.url), 'utf8')
    assert.ok(patchActionsSource.includes("state.pendingPatchMeta?.mode === 'runtime'"))
    assert.ok(patchActionsSource.includes('respondPiPatchCommit({ requestId, approved: false })'))
  })

  await check('撤销检查点 / 整批快照回滚：端口接线与生成物 createWorkspaceApi 真跑', async () => {
    const workspaceApiSource = await readFile(new URL('../src/application/workspace/workspaceApi.ts', import.meta.url), 'utf8')
    const commitSource = await readFile(new URL('../src/application/ai/patch/commitAgentPatch.ts', import.meta.url), 'utf8')
    const portSource = await readFile(new URL('../electron/services/pi-workspace-port.js', import.meta.url), 'utf8')
    const bindSource = await readFile(new URL('../src/application/workspace/useWorkspaceApi.ts', import.meta.url), 'utf8')

    // 静态接线：写前快照检查点、图阶段失败回滚、成功释放、两处 deleteTopoDocument 端口绑定。
    assert.ok(workspaceApiSource.includes('rollbackDocumentWrites')
      && workspaceApiSource.includes('discardDocumentWrites')
      && workspaceApiSource.includes('documentCheckpoint')
      && workspaceApiSource.includes('deleteTopoDocument'))
    assert.ok(commitSource.includes('api.rollbackDocumentWrites()')
      && commitSource.includes('api.discardDocumentWrites()'))
    assert.ok(portSource.includes('db.deleteTopoDocument(workDir(), cardPath, documentId)'))
    assert.ok(bindSource.includes('storage.deleteTopoDocument(cardPath, documentId)'))
    // 主进程端口没有自动保存重试：图 flush 失败必须视为提交失败（不走渲染层 warning 兼容分支）。
    assert.ok(workspaceApiSource.includes('flushFailureIsFatal'))
    assert.ok(commitSource.includes('if (api.flushFailureIsFatal) throw error'))
    assert.ok(portSource.includes('flushFailureIsFatal: true'))

    // 生成物真跑：整批成功 → 检查点留存 → rollbackDocumentWrites 写回旧正文并广播旧内容。
    const original = {
      schema: 'topomind.smart-document', version: 1, title: '旧标题', blocks: [], metadata: {},
    }
    let disk = original
    const writes = []
    const events = []
    let failNextWrite = false
    let createdSeq = 0
    const api = createWorkspaceApi({
      storeApi: {
        getState: () => ({ nodes: [], edges: [] }),
        setNodes() {},
        setEdges() {},
      },
      roomPath: 'kb/room-a',
      dirPath: 'kb/room-a',
      buildMeta: () => ({}),
      documentStorage: {
        resolveDocumentById: async (docId) => ({
          status: 'ok', cardPath: 'kb/room-a/card-1', title: '旧标题',
          type: docId === 'doc-new-1' ? 'cardspec' : 'smart',
        }),
        readTopoDocument: async () => disk,
        writeTopoDocument: async (_cardPath, documentId, content) => {
          // 写盘队列与检查点必须同口径：中途失败会触发自动整批回滚。
          if (failNextWrite) { failNextWrite = false; throw new Error('模拟写盘失败') }
          writes.push({ documentId, content })
          disk = content
        },
        createTopoDocument: async () => {
          createdSeq += 1
          return { id: `doc-new-${createdSeq}` }
        },
        renameTopoDocument: async () => ({}),
        deleteTopoDocument: async (_cardPath, documentId) => { events.push(`delete:${documentId}`) },
      },
      documentBridge: {
        isDirty: () => false,
        onWritten: (documentId, _cardPath, content) => {
          events.push(`written:${documentId}:${content?.title ?? ''}`)
        },
      },
    })

    const next = { ...original, title: '新标题' }
    const applied = await api.applyDocumentWrites([{
      opId: '0:document.update_meta', documentId: 'doc-1', cardPath: 'kb/room-a/card-1',
      kind: 'smart', baseDigest: stableContentDigest(original), content: next, title: '新标题',
    }])
    assert.equal(applied.length, 1)
    assert.equal(applied[0].ok, true)
    assert.deepEqual(events, ['written:doc-1:新标题'])
    const rollback = await api.rollbackDocumentWrites()
    assert.equal(rollback.rolledBack, 1)
    assert.deepEqual(rollback.errors, [])
    assert.equal(writes.length, 2)
    assert.deepEqual(writes[1].content, original, '回滚必须写回写前旧正文')
    assert.equal(events.at(-1), 'written:doc-1:旧标题', '回滚必须广播旧内容让预览同步退回')
    const noop = await api.rollbackDocumentWrites()
    assert.equal(noop.rolledBack, 0, '检查点只能消费一次')

    // 阶段 2 中途失败：新建文档先建后写失败 → 自动删除该文档，不残留半成品。
    failNextWrite = true
    const failed = await api.applyDocumentWrites([{
      opId: '0:cardspec.create', documentId: 'pending-node', cardPath: 'kb/room-a/agent-n-0',
      kind: 'cardspec-create', baseDigest: '',
      content: { schema: 'topomind.card-spec', version: 1, title: '新卡片', layout: 'stack', components: [] },
    }])
    assert.equal(failed[0].ok, false)
    assert.equal(failed[0].code, 'cardspec_create_failed')
    assert.ok(events.includes('delete:doc-new-1'), '新建失败的文档必须被删除回滚')
  })

  console.log(`\nAI_RUNTIME_PHASE2_VERIFIED (${checks} checks)`)
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  closeAllDatabases()
  for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true })
}
