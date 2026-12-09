/**
 * AI Agent 契约门禁（S1-1 / S1-2 / S1-3 + P1 AgentPatch 三段）。
 *
 * 手动运行：node --experimental-strip-types --experimental-specifier-resolution=node \
 *   ./scripts/verify-ai-agent-contracts.mts
 *
 * 与 verify-critical 的 loadBundle 同口径：用 esbuild 把契约模块打包成 data URL
 * 后在 Node 里真跑，而不是只做源码文本匹配。检查内容：
 *  1. toolCatalog 与 docs/design/native-ai-agent-design.md §6.1 表格双向一致；
 *  2. 目录字段完整、never 组不可分配、无运行时能力；
 *  3. agentTypes 不含 baseURL / apiKeyRef（决策 9 的类型层封死）；
 *  4. renderPrompt 白名单 / 未命中降级 / 禁表达式 / 值不被二次求值 真跑；
 *  5. pi 请求体扩展字段 / 供应商能力位真跑，单 system 由 ResourceLoader 独占；
 *  6. normalizeAgentPatch 校验闸 / dryRunAgentPatch 零副作用 / commitAgentPatch 事务真跑。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const { build } = await import('esbuild')

async function loadBundle(relativePath: string): Promise<Record<string, unknown>> {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(relativePath, import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
  })
  return import(
    `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`
  ) as Promise<Record<string, unknown>>
}

const readText = (relativePath: string) => readFile(new URL(relativePath, import.meta.url), 'utf8')
const stripComments = (source: string) => source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\/\/[^\n]*/g, '')

let checks = 0
const check = (label: string, fn: () => void) => {
  fn()
  checks += 1
  console.log(`  ok  ${label}`)
}

// ---------------------------------------------------------------------------
// 1) 解析 §6.1 表格：第一列里的每个反引号 id 都是一条工具，按 `/` 展开合并行。
// ---------------------------------------------------------------------------
const designDoc = await readText('../docs/design/native-ai-agent-design.md')
const sectionStart = designDoc.indexOf('### 6.1 工具清单')
const sectionEnd = designDoc.indexOf('### 6.2', sectionStart)
assert.ok(sectionStart >= 0 && sectionEnd > sectionStart, '设计文档缺少 §6.1 工具清单')
const section = designDoc.slice(sectionStart, sectionEnd)
const tableRows = section.split('\n').filter((line) => line.trim().startsWith('|')).slice(2)
const docIds: string[] = []
for (const row of tableRows) {
  const firstCell = row.split('|')[1] ?? ''
  for (const match of firstCell.matchAll(/`([^`]+)`/g)) {
    for (const part of match[1].split('/')) {
      const id = part.trim()
      if (id) docIds.push(id)
    }
  }
}

const catalogModule = await loadBundle('../src/features/ai-agent/config/toolCatalog.ts')
const catalog = catalogModule.TOOL_CATALOG as Array<{
  id: string
  kind: string
  permission: string
  params: unknown[]
  output: string
  source: string
  status: string
}>
const catalogIds = catalog.map((entry) => entry.id)

check('§6.1 表格解析出 20 个工具 id', () => {
  assert.equal(docIds.length, 20, `实际解析到 ${docIds.length} 个：${docIds.join(', ')}`)
})
check('目录与 §6.1 双向一致（无遗漏 / 无多余 / 无重复）', () => {
  assert.deepEqual([...catalogIds].sort(), [...docIds].sort())
  assert.equal(new Set(catalogIds).size, catalogIds.length)
  assert.equal(catalogIds.length, 20)
})
check('每条目录项字段完整且为纯静态数据', () => {
  for (const entry of catalog) {
    assert.ok(entry.id && /^[a-z][a-zA-Z0-9._]*$/.test(entry.id), `非法 id: ${entry.id}`)
    assert.ok(entry.kind === 'read' || entry.kind === 'write', `${entry.id} kind 非法`)
    assert.ok(['read-only', 'suggest', 'never'].includes(entry.permission), `${entry.id} 权限档非法`)
    assert.ok(Array.isArray(entry.params), `${entry.id} params 必须是数组`)
    assert.ok(entry.output && entry.output.length > 0, `${entry.id} 缺少输出说明`)
    assert.equal(entry.source, 'builtin', `${entry.id} 来源必须是 builtin`)
    assert.ok(['not-wired', 'wired', 'never'].includes(entry.status), `${entry.id} status 非法`)
  }
})
check('P3 目录状态：17 条 wired + 0 条 not-wired + 3 条 never', () => {
  assert.equal(catalog.filter((e) => e.status === 'wired').length, 17)
  assert.deepEqual(catalog.filter((e) => e.status === 'not-wired').map((e) => e.id), [])
  const neverIds = catalog.filter((e) => e.status === 'never').map((e) => e.id).sort()
  assert.deepEqual(neverIds, ['document.clear', 'node.delete', 'node.move_room'])
  assert.equal(catalog.filter((e) => e.permission === 'never').length, 3)
})
check('破坏性工具不可分配给 Agent', () => {
  const isAssignable = catalogModule.isAssignableToolId as (id: unknown) => boolean
  assert.equal(isAssignable('node.delete'), false)
  assert.equal(isAssignable('document.clear'), false)
  assert.equal(isAssignable('document.read'), true)
  assert.equal(isAssignable('not.a.tool'), false)
  assert.equal(isAssignable(undefined), false)
})
// 目录源码的静态检查（不进 bundle，直接读源码）
const catalogSource = stripComments(await readText('../src/features/ai-agent/config/toolCatalog.ts'))
check('目录源码不含网络 / IPC / 动态求值', () => {
  assert.ok(!catalogSource.includes('fetch('))
  assert.ok(!catalogSource.includes('electronAPI'))
  assert.ok(!/\beval\s*\(/.test(catalogSource))
  assert.ok(!catalogSource.includes('new Function'))
})

// ---------------------------------------------------------------------------
// 2) agentTypes 契约
// ---------------------------------------------------------------------------
const typesModule = await loadBundle('../src/features/ai-agent/config/agentTypes.ts')
const typesSource = stripComments(await readText('../src/features/ai-agent/config/agentTypes.ts'))

check('Agent 定义不含连接配置（决策 9）', () => {
  assert.ok(!typesSource.includes('baseURL'), 'AgentDefinition 不得声明 baseURL')
  assert.ok(!typesSource.includes('apiKeyRef'), 'AgentDefinition 不得声明 apiKeyRef')
  assert.ok(!typesSource.includes('[key: string]'), 'AgentDefinition 不得使用索引签名')
})
check('版本 / 枚举 / 约束常量符合 §15.8', () => {
  assert.equal(typesModule.AGENT_DEFINITION_VERSION, 1)
  assert.equal(typesModule.AGENT_CONFIG_VERSION, 1)
  assert.equal(typesModule.AGENT_DEFINITION_SCHEMA, 'topomind.agent-definition')
  const limits = typesModule.AGENT_LIMITS as Record<string, number>
  assert.equal(limits.systemPromptMax, 8000)
  assert.equal(limits.maxAgents, 50)
  const vars = typesModule.PROMPT_VAR_IDS as string[]
  assert.equal(vars.length, 9)
  assert.equal(new Set(vars).size, 9)
  const protocols = typesModule.REASONING_PROTOCOLS as string[]
  assert.equal(protocols.length, 7)
})
check('白名单枚举判定函数', () => {
  const isVar = typesModule.isPromptVarId as (v: unknown) => boolean
  const isMode = typesModule.isReasoningMode as (v: unknown) => boolean
  assert.equal(isVar('nodeTitle'), true)
  assert.equal(isVar('__proto__'), false)
  assert.equal(isVar(null), false)
  assert.equal(isMode('auto'), true)
  assert.equal(isMode('sometimes'), false)
})

// ---------------------------------------------------------------------------
// 3) renderPrompt 真跑
// ---------------------------------------------------------------------------
const promptModule = await loadBundle('../src/features/ai-agent/config/renderPrompt.ts')
const renderPrompt = promptModule.renderPrompt as (
  template: string, values: Record<string, string>, declared?: string[],
) => { prompt: string; missingVars: string[]; declaredVars: string[] }
const validate = promptModule.validatePromptTemplate as (
  template: string, declared: string[],
) => { ok: boolean; invalid: string[]; undeclared: string[] }

check('白名单变量正常替换', () => {
  const result = renderPrompt(
    '节点 {{nodeTitle}} 位于 {{roomPath}}',
    { nodeTitle: '知识图谱', roomPath: '根目录/A' },
    ['nodeTitle', 'roomPath'],
  )
  assert.equal(result.prompt, '节点 知识图谱 位于 根目录/A')
  assert.deepEqual(result.missingVars, [])
})
check('声明但缺值降级为占位符，不猜测不删除', () => {
  const result = renderPrompt('文档：{{documentTitle}}', {}, ['documentTitle'])
  assert.equal(result.prompt, '文档：[未提供:documentTitle]')
  assert.deepEqual(result.missingVars, ['documentTitle'])
})
check('表达式 / 函数 / 嵌套一律不求值、原样保留', () => {
  const template = 'A {{ nodeTitle.toUpperCase() }} B {{ a + b }} C {{ {{nodeTitle}} }}'
  const result = renderPrompt(template, { nodeTitle: 'X' }, ['nodeTitle'])
  assert.equal(result.prompt, template)
  const issue = validate(template, ['nodeTitle'])
  assert.equal(issue.ok, false)
  assert.equal(issue.invalid.length, 3)
})
check('未声明变量原样保留，编辑期可拦截', () => {
  const template = '{{nodeTitle}} / {{date}}'
  assert.equal(renderPrompt(template, { nodeTitle: 'X', date: 'D' }, ['nodeTitle']).prompt, 'X / {{date}}')
  const issue = validate(template, ['nodeTitle'])
  assert.deepEqual(issue.undeclared, ['date'])
})
check('变量值不会被二次当作模板求值', () => {
  const result = renderPrompt('{{nodeTitle}}', { nodeTitle: '{{roomPath}}' }, ['nodeTitle'])
  assert.equal(result.prompt, '{{roomPath}}')
})
check('变量值限长 2000 字', () => {
  const result = renderPrompt('{{nodeTitle}}', { nodeTitle: 'x'.repeat(5000) }, ['nodeTitle'])
  assert.equal(result.prompt.length, 2000)
})

// ---------------------------------------------------------------------------
// 4) 主进程 toolIds 镜像与目录一致（主进程无法 import TS，双份真源由门禁兜底）
// ---------------------------------------------------------------------------
const agentStoreSource = stripComments(await readText('../electron/services/ai-agent-store.js'))
const readIdSet = (name: string): string[] => {
  const match = new RegExp(`const ${name} = new Set\\(\\[([\\s\\S]*?)\\]\\)`).exec(agentStoreSource)
  return [...(match?.[1] ?? '').matchAll(/'([^']+)'/g)].map((item) => item[1])
}
check('主进程 ALLOWED_TOOL_IDS 与目录可分配集合一致', () => {
  const assignable = catalog.filter((entry) => entry.permission !== 'never').map((entry) => entry.id)
  assert.deepEqual(readIdSet('ALLOWED_TOOL_IDS').sort(), [...assignable].sort())
})
check('主进程 NEVER_TOOL_IDS 与目录 never 组一致', () => {
  const neverIds = catalog.filter((entry) => entry.permission === 'never').map((entry) => entry.id)
  assert.deepEqual(readIdSet('NEVER_TOOL_IDS').sort(), [...neverIds].sort())
})

// ---------------------------------------------------------------------------
// 5) pi 请求体扩展字段 / 能力位协商真跑（阶段 2B 迁移自 ai-request-builder.js）
// ---------------------------------------------------------------------------
// 阶段 2B 的源码真源：旧 ai-service.js / ai-request-builder.js / ai-session-store.js /
// agentToolLoop.ts / aiEventBridge.ts 已物理删除，门禁改锁 pi 宿主与 pi 适配层的契约。
const piHostSource = stripComments(await readText('../electron/services/pi-agent-host.js'))
const piBackendSource = stripComments(await readText('../src/core/pi-backend.ts'))
const piRequestBuilderSource = stripComments(await readText('../electron/services/pi-request-builder.js'))
const piSessionStoreSource = stripComments(await readText('../electron/services/pi-session-store.js'))
const piToolEndpointSource = stripComments(await readText('../src/features/ai-agent/pi/piToolEndpoint.ts'))
const piEventAdapterSource = stripComments(await readText('../src/features/ai-agent/pi/piEventAdapter.ts'))
const patchActionsSource = stripComments(await readText('../src/features/ai-agent/model/patchActions.ts'))
const preloadSource = stripComments(await readText('../electron/preload.js'))
// 现场回归：真跑 pi-ai 的上下文夹取函数，证明业务侧 contextBudget 不能当 contextWindow。
const piSimpleOptions = await loadBundle('../node_modules/@earendil-works/pi-ai/dist/api/simple-options.js')
const clampMaxTokensToContext = piSimpleOptions.clampMaxTokensToContext as (
  model: { contextWindow: number; maxTokens: number },
  context: unknown,
  maxTokens: number,
) => number
const builderModule = await loadBundle('../electron/services/pi-request-builder.js')
const buildRequestBody = builderModule.buildRequestBody as (
  config: Record<string, unknown>, agent: unknown,
) => { fields: Record<string, unknown>; meta: { protocol: string | null; reasoningSent: boolean; warnings: string[] } }
const BASE_CONFIG = {
  model: 'gpt-4o-mini', baseURL: 'https://api.openai.com/v1', temperature: 0.7, maxTokens: 2048,
}

check('无 Agent 时沿用全局默认参数，不发推理字段', () => {
  const built = buildRequestBody(BASE_CONFIG, null)
  assert.equal(built.fields.model, 'gpt-4o-mini')
  assert.equal(built.fields.temperature, 0.7)
  assert.equal(built.fields.max_tokens, 2048)
  assert.equal(built.meta.reasoningSent, false)
})
check('Agent 覆盖采样参数并钳制到合法范围', () => {
  const built = buildRequestBody(BASE_CONFIG, {
    model: {
      model: 'custom-model', temperature: 99, topP: 0.4, maxTokens: 4096, presencePenalty: 0.3,
    },
    reasoning: { mode: 'off', protocol: 'auto' },
  })
  assert.equal(built.fields.model, 'custom-model')
  assert.equal(built.fields.temperature, 2)
  assert.equal(built.fields.top_p, 0.4)
  assert.equal(built.fields.max_tokens, 4096)
  assert.equal(built.fields.presence_penalty, 0.3)
})
check('自动模式按能力表识别火山方舟 thinking', () => {
  const built = buildRequestBody(
    { ...BASE_CONFIG, baseURL: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seed-1-6' },
    { reasoning: { mode: 'auto', protocol: 'auto' } },
  )
  assert.deepEqual(built.fields.thinking, { type: 'enabled' })
  assert.equal(built.meta.protocol, 'volcengine.thinking')
  assert.equal(built.meta.reasoningSent, true)
})
check('reasoning_effort 协议剔除冲突的采样参数', () => {
  const built = buildRequestBody(BASE_CONFIG, {
    model: { temperature: 0.3, topP: 0.9 },
    reasoning: { mode: 'on', protocol: 'openai.reasoning_effort', effort: 'high' },
  })
  assert.equal(built.fields.reasoning_effort, 'high')
  assert.equal('temperature' in built.fields, false)
  assert.equal('top_p' in built.fields, false)
  assert.ok(built.meta.warnings.some((text) => text.includes('剔除')))
})
check('Qwen / SiliconFlow 走 enable_thinking', () => {
  const built = buildRequestBody(
    { ...BASE_CONFIG, baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
    { reasoning: { mode: 'on', protocol: 'auto' } },
  )
  assert.equal(built.fields.enable_thinking, true)
})
check('自动模式识别不到协议时降级为普通调用', () => {
  const built = buildRequestBody(
    { ...BASE_CONFIG, baseURL: 'https://example.invalid/v1', model: 'unknown-model' },
    { reasoning: { mode: 'auto', protocol: 'auto' } },
  )
  assert.equal(built.meta.protocol, null)
  assert.equal(built.meta.reasoningSent, false)
  assert.ok(built.meta.warnings.some((text) => text.includes('未识别推理协议')))
})
check('手动关闭：不发推理字段，默认开思考的服务发 disabled', () => {
  const off = buildRequestBody(BASE_CONFIG, { reasoning: { mode: 'off', protocol: 'auto' } })
  assert.equal(off.meta.reasoningSent, false)
  assert.equal('reasoning_effort' in off.fields, false)
  const volc = buildRequestBody(
    { ...BASE_CONFIG, model: 'doubao-seed-1-6' },
    { reasoning: { mode: 'off', protocol: 'auto' } },
  )
  assert.deepEqual(volc.fields.thinking, { type: 'disabled' })
})
check('top_k 只在能力位允许时发送', () => {
  const ignored = buildRequestBody(BASE_CONFIG, { model: { topK: 40 }, reasoning: { mode: 'off' } })
  assert.equal('top_k' in ignored.fields, false)
  assert.ok(ignored.meta.warnings.some((text) => text.includes('top_k')))
  const allowed = buildRequestBody(
    { ...BASE_CONFIG, baseURL: 'http://localhost:11434/v1' },
    { model: { topK: 40 }, reasoning: { mode: 'off' } },
  )
  assert.equal(allowed.fields.top_k, 40)
})
check('手选表外协议不猜测、不发送', () => {
  const built = buildRequestBody(BASE_CONFIG, { reasoning: { mode: 'on', protocol: 'made.up.protocol' } })
  assert.equal(built.meta.reasoningSent, false)
  assert.equal('thinking' in built.fields, false)
})

// ---------------------------------------------------------------------------
// 6) 单 system 构造（§15.4）：pi 侧由 ResourceLoader 的 override 独占
// ---------------------------------------------------------------------------
check('pi 宿主用 systemPromptOverride 独占 system，且关闭上下文文件自动发现', () => {
  assert.ok(piHostSource.includes('systemPromptOverride: () =>'))
  assert.ok(piHostSource.includes('noContextFiles: true'))
  assert.ok(piHostSource.includes('noSkills: true'))
  assert.ok(piHostSource.includes('noExtensions: true'))
  assert.ok(piHostSource.includes('projectTrusted: true'))
})
check('未传 systemPrompt 时回退内置默认，且长度受限（24000 字符）', () => {
  assert.ok(piHostSource.includes("shortText(payload.agentSnapshot?.systemPrompt, 24000) || 'You are TopoMind AI assistant.'"))
  assert.ok(piRequestBuilderSource.includes('detectReasoningProtocol'))
})

// --- 阶段 2B：能力位协商投影成 pi Model 覆盖项，深度思考不随旧网关一起消失 ---
const buildPiModelOverrides = builderModule.buildPiModelOverrides as (
  config: Record<string, unknown>, agent: unknown,
) => { temperature: number; maxTokens: number; samplingParams: Record<string, unknown>; compat: Record<string, unknown>; meta: { protocol: string | null } }
check('pi Model 覆盖项：命名字段与 samplingParams 分离，model 名不被 Agent 覆盖', () => {
  const built = buildPiModelOverrides(
    { model: 'gpt-4o-mini', baseURL: 'https://api.openai.com/v1', temperature: 0.7, maxTokens: 2048 },
    { model: { model: 'custom-model', temperature: 99, topP: 0.4 }, reasoning: { mode: 'off', protocol: 'auto' } },
  )
  assert.equal(built.temperature, 2)
  assert.equal(built.maxTokens, 2048)
  assert.equal(built.samplingParams.top_p, 0.4)
  // pi-coding-agent 的 createLoopConfig 不下发 Model.temperature，只能靠
  // samplingParams 在 buildParams 末尾覆盖进请求体，否则用户温度被静默忽略。
  assert.equal(built.samplingParams.temperature, 2)
  assert.ok(!('model' in built.samplingParams))
  assert.ok(!('max_tokens' in built.samplingParams))
})
check('pi Model 覆盖项：火山 thinking / qwen enable_thinking 经 samplingParams 下发', () => {
  const volc = buildPiModelOverrides(
    { model: 'doubao-seed-1-6', baseURL: 'https://ark.cn-beijing.volces.com/api/v3', temperature: 0.7, maxTokens: 2048 },
    { reasoning: { mode: 'on', protocol: 'auto' } },
  )
  assert.deepEqual(volc.samplingParams.thinking, { type: 'enabled' })
  assert.equal(volc.meta.protocol, 'volcengine.thinking')
  const qwen = buildPiModelOverrides(
    { model: 'qwen-plus', baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', temperature: 0.7, maxTokens: 2048 },
    { reasoning: { mode: 'on', protocol: 'auto' } },
  )
  assert.equal(qwen.samplingParams.enable_thinking, true)
})
check('pi Model 覆盖项：openai.reasoning_effort 剔除冲突采样参数并置能力位', () => {
  const built = buildPiModelOverrides(
    { model: 'o3-mini', baseURL: 'https://api.openai.com/v1', temperature: 0.7, maxTokens: 2048 },
    { model: { topP: 0.9 }, reasoning: { mode: 'on', protocol: 'auto', effort: 'high' } },
  )
  assert.equal(built.samplingParams.reasoning_effort, 'high')
  assert.ok(!('temperature' in built.samplingParams))
  assert.ok(!('top_p' in built.samplingParams))
  assert.equal(built.compat.supportsReasoningEffort, true)
})

// ---------------------------------------------------------------------------
// 7) AgentPatch v1 normalize 校验闸真跑（§5）
// ---------------------------------------------------------------------------
const normalizeModule = await loadBundle('../src/features/ai-agent/patch/normalizeAgentPatch.ts')
const normalizeAgentPatch = normalizeModule.normalizeAgentPatch as (raw: unknown) => Record<string, unknown>
const dryRunModule = await loadBundle('../src/features/ai-agent/patch/dryRunAgentPatch.ts')
const dryRunAgentPatch = dryRunModule.dryRunAgentPatch as (
  patch: unknown, snapshot: unknown, options?: unknown,
) => Record<string, unknown>
const computeSnapshotDigest = dryRunModule.computeSnapshotDigest as (snapshot: unknown) => string
const commitModule = await loadBundle('../src/features/ai-agent/patch/commitAgentPatch.ts')
const commitAgentPatch = commitModule.commitAgentPatch as (
  patch: unknown, plan: unknown, ids: readonly string[], api: unknown,
) => Promise<Record<string, unknown>>
const workspaceModule = await loadBundle('../src/application/workspace/workspaceApi.ts')
const createWorkspaceApi = workspaceModule.createWorkspaceApi as (deps: unknown) => Record<string, unknown>

interface PlanLike {
  taskId: string
  items: Array<{
    opId: string; index: number; op: string; status: string; blockedReason?: string
    affectedCount: number; summary: string; graphDelta?: unknown
    documentWrite?: { nodeId?: string; kind?: string }
  }>
  readyCount: number
  blockedCount: number
  totalAffected: number
  snapshotDigest: string
  documentDigests?: Record<string, string>
  warnings: string[]
}
interface ApiLike {
  snapshot(): unknown
  isEditable(): boolean
  beginTransaction(): void
  endTransaction(): void
  abortTransaction(): void
  applyGraphDelta(delta: unknown): void
  flush(): Promise<void>
  log(actionId: string, detail: Record<string, unknown>): void
}
const checkAsync = async (label: string, fn: () => Promise<void>) => {
  await fn()
  checks += 1
  console.log(`  ok  ${label}`)
}
const errorCode = (fn: () => unknown): string => {
  try { fn() } catch (error) { return String((error as { code?: string }).code ?? 'unknown') }
  return 'no-throw'
}
const makePatch = (ops: unknown[], baseRevision: unknown = { roomRev: 7 }) => ({
  schema: 'topomind.agent-patch', version: 1, taskId: 'task-001', baseRevision, ops,
})
const renameOp = { op: 'node.rename', nodeId: 'n1', title: '新标题' }
const templateOp = { op: 'node.template', nodeIds: ['n1'], templateId: 'preset-clean' }
const legalSpec = {
  version: 1, title: '卡片', layout: 'stack',
  components: [{ id: 'c1', type: 'text', props: { text: '正文' } }],
}

check('P2 真机回归：中文 / Unicode 房间名被接受（三类带 roomPath 的写工具可用）', () => {
  // 真机冒烟实测 graphSession.roomPath = 'AI工具冒烟库'；旧 ASCII-only 正则会让
  // node.link / canvas.layout / cardspec.create 在中文知识库里全部失效。
  for (const op of [
    { op: 'edge.create', roomPath: 'AI工具冒烟库', source: 'n1', target: 'n2', relation: 'related' },
    { op: 'canvas.layout', roomPath: 'AI工具冒烟库', algorithm: 'grid' },
    { op: 'cardspec.create', roomPath: 'AI工具冒烟库', title: '卡片', spec: legalSpec },
  ]) {
    const patch = normalizeAgentPatch(makePatch([op]))
    assert.equal((patch.ops[0] as { roomPath?: string }).roomPath, 'AI工具冒烟库')
  }
})
check('roomPath 放宽后仍拦截路径穿越 / URL / 控制字符', () => {
  for (const bad of ['../outside', 'kb/../other', 'https://example.com/v1', 'kb\\evil', 'kb\nroom']) {
    assert.throws(() => normalizeAgentPatch(makePatch([
      { op: 'node.create', roomPath: bad, title: 'X', position: { x: 0, y: 0 } },
    ])))
  }
})

check('normalize 合法 Patch：白名单构造且丢弃多余字段', () => {
  const raw = makePatch([{ ...renameOp, injected: 'should-drop' }], { roomRev: 7, junk: true })
  const patch = normalizeAgentPatch(raw) as { schema: string; version: number; ops: Record<string, unknown>[]; baseRevision: Record<string, unknown> }
  assert.equal(patch.schema, 'topomind.agent-patch')
  assert.equal(patch.version, 1)
  assert.equal(patch.ops.length, 1)
  assert.equal('injected' in patch.ops[0], false)
  assert.equal('junk' in patch.baseRevision, false)
})
check('未知 version / schema 抛错且不回写', () => {
  assert.equal(errorCode(() => normalizeAgentPatch({ ...makePatch([]), version: 2 })), 'version_invalid')
  assert.equal(errorCode(() => normalizeAgentPatch({ ...makePatch([]), schema: 'other' })), 'schema_invalid')
})
check('未知 op 抛 op_unknown', () => {
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([{ op: 'node.teleport' }]))), 'op_unknown')
})
check('三个破坏性 op 全部永不开放', () => {
  for (const forbidden of ['node.delete', 'node.move_room', 'document.clear']) {
    assert.equal(errorCode(() => normalizeAgentPatch(makePatch([{ op: forbidden }]))), 'op_forbidden')
  }
})
check('ops 超过 50 上限抛 ops_limit', () => {
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch(Array.from({ length: 51 }, () => renameOp)))), 'ops_limit')
})
check('node.template 只接受合法模板 id，拒绝样式载荷与非法 id', () => {
  // 旧 node.style 的样式载荷已整体下线：缺 templateId 直接 schema_invalid。
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([
    { op: 'node.template', nodeIds: ['n1'], patch: { headerFontWeight: 'bold' } },
  ]))), 'schema_invalid')
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([
    { op: 'node.template', nodeIds: ['n1'], templateId: '../evil' },
  ]))), 'id_invalid')
  const ok = normalizeAgentPatch(makePatch([templateOp])) as { ops: Array<{ templateId: string }> }
  assert.equal(ok.ops[0].templateId, 'preset-clean')
})
check('文档块数量 / 文本长度受限', () => {
  const blocks = Array.from({ length: 201 }, () => ({ type: 'paragraph', text: 'x' }))
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([
    { op: 'document.insert_blocks', documentId: 'doc-1', blocks },
  ]))), 'blocks_limit')
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([
    { op: 'document.insert_blocks', documentId: 'doc-1', blocks: [{ type: 'paragraph', text: 'x'.repeat(4001) }] },
  ]))), 'text_too_long')
})
check('CardSpec 拒绝 html 组件，合法载荷二次归一化', () => {
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([
    { op: 'cardspec.update', documentId: 'doc-1', spec: { ...legalSpec, components: [{ id: 'c1', type: 'html', props: {} }] } },
  ]))), 'cardspec_invalid')
  const ok = normalizeAgentPatch(makePatch([
    { op: 'cardspec.update', documentId: 'doc-1', spec: legalSpec },
  ])) as { ops: Array<{ spec: { components: unknown[] } }> }
  assert.equal(ok.ops[0].spec.components.length, 1)
})
check('baseRevision 结构非法被拒绝', () => {
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([], { roomRev: -1 }))), 'base_revision_invalid')
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([], { documentRev: { 'doc-1': 'bad' } }))), 'base_revision_invalid')
})
check('normalize 不 mutate 入参', () => {
  const raw = makePatch([renameOp])
  const before = JSON.stringify(raw)
  normalizeAgentPatch(raw)
  assert.equal(JSON.stringify(raw), before)
})

// ---------------------------------------------------------------------------
// 8) dryRun 零副作用真跑（§5 第二段）
// ---------------------------------------------------------------------------
const DOCUMENTS = [{ id: 'doc-1', revision: 3, blockCount: 2, blockIds: ['b1', 'b2'], title: '文档一' }]
const makeNodes = () => ([
  {
    id: 'n1', type: 'knowledgeCard', position: { x: 10, y: 20 },
    data: {
      label: '节点一', container: { type: 'cardspec' },
      linkedDocuments: [{ docId: 'doc-1' }], treeOrder: 2,
      nodeStyle: { headerFontSize: 14 }, templateId: 'preset-clean',
    },
  },
  { id: 'n2', type: 'knowledgeCard', position: { x: 200, y: 20 }, data: { label: '节点二' } },
])
const makeEdges = () => ([
  { id: 'e1', source: 'n1', target: 'n2', data: { relation: 'related', weight: 'main' } },
])
interface Harness {
  api: ApiLike
  storeApi: Record<string, unknown>
  state: { nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> }
  calls: { setNodes: number; setEdges: number; pause: number; resume: number; historyPush: number; log: string[] }
}
function makeHarness(options: { editable?: boolean; flushFails?: boolean; roomRev?: number } = {}): Harness {
  const nodes = makeNodes()
  const edges = makeEdges()
  const state = { nodes, edges, historyRevision: 0 }
  const calls = { setNodes: 0, setEdges: 0, pause: 0, resume: 0, historyPush: 0, log: [] as string[] }
  const storeApi = {
    getState: () => state,
    setNodes: (next: typeof nodes) => { state.nodes = next; calls.setNodes += 1 },
    setEdges: (next: typeof edges) => { state.edges = next; calls.setEdges += 1 },
    temporal: {
      getState: () => ({
        pause: () => { calls.pause += 1 },
        resume: () => { calls.resume += 1 },
        pastStates: [] as unknown[],
        futureStates: [] as unknown[],
      }),
      setState: (fn: (s: { pastStates: unknown[]; futureStates: unknown[] }) => { pastStates: unknown[] }) => {
        calls.historyPush = fn({ pastStates: [], futureStates: [] }).pastStates.length
      },
    },
  }
  const api = createWorkspaceApi({
    storeApi,
    roomPath: 'kb/room-a',
    roomRev: options.roomRev ?? 7,
    documents: DOCUMENTS,
    guard: () => options.editable ?? true,
    logger: (actionId: string) => { calls.log.push(actionId) },
    storage: {
      saveGraphDebounced: async () => {
        if (options.flushFails) throw new Error('disk-full')
      },
    },
    dirPath: 'kb/room-a',
    buildMeta: () => ({}),
  }) as unknown as ApiLike
  return { api, storeApi, state, calls }
}
const runPlan = (h: Harness, ops: unknown[], baseRevision: unknown = { roomRev: 7 }) => {
  const patch = normalizeAgentPatch(makePatch(ops, baseRevision))
  const plan = dryRunAgentPatch(patch, h.api.snapshot(), { now: 0 }) as unknown as PlanLike
  return { patch, plan }
}

check('图类 op 产出 ready 预览（before / after / 影响数 / graphDelta）', () => {
  const h = makeHarness()
  const { plan } = runPlan(h, [renameOp])
  assert.equal(plan.readyCount, 1)
  assert.equal(plan.items[0].status, 'ready')
  assert.equal(plan.items[0].opId, '0:node.rename')
  assert.equal(plan.items[0].affectedCount, 1)
  assert.ok(plan.items[0].graphDelta)
  assert.ok(plan.items[0].summary.includes('新标题'))
})
check('跨房间引用被阻断', () => {
  const h = makeHarness()
  const { plan } = runPlan(h, [{ op: 'node.create', roomPath: 'kb/other-room', title: '越界', position: { x: 0, y: 0 } }])
  assert.equal(plan.items[0].blockedReason, 'cross_room_ref')
})
check('目标不存在被阻断', () => {
  const h = makeHarness()
  const { plan } = runPlan(h, [{ op: 'node.rename', nodeId: 'missing', title: 'X' }])
  assert.equal(plan.items[0].blockedReason, 'target_not_found')
})
check('文档版本不匹配被阻断', () => {
  const h = makeHarness()
  const { plan } = runPlan(h, [
    { op: 'document.update_meta', documentId: 'doc-1', patch: { title: '新标题' } },
  ], { roomRev: 7, documentRev: { 'doc-1': 2 } })
  assert.equal(plan.items[0].blockedReason, 'document_revision_mismatch')
})
check('房间版本不匹配阻断全部图类变更', () => {
  const h = makeHarness()
  const { plan } = runPlan(h, [renameOp], { roomRev: 6 })
  assert.equal(plan.items[0].blockedReason, 'room_revision_mismatch')
  assert.ok(plan.warnings.some((w) => w.includes('重新生成 Patch')))
})
check('文档 / CardSpec 写入未抓到目标文档状态时降级阻断（不猜、不读盘）', () => {
  const h = makeHarness()
  const { plan } = runPlan(h, [
    { op: 'document.insert_blocks', documentId: 'doc-1', blocks: [{ type: 'paragraph', text: '新增' }] },
    { op: 'cardspec.update', documentId: 'doc-1', spec: legalSpec },
  ])
  assert.equal(plan.blockedCount, 2)
  assert.equal(plan.items[0].blockedReason, 'document_state_unavailable')
  assert.equal(plan.items[1].blockedReason, 'document_state_unavailable')
  assert.ok(plan.warnings.some((w) => w.includes('未能读取')))
})
check('dryRun 零副作用：patch 与快照均未被修改', () => {
  const h = makeHarness()
  const patch = normalizeAgentPatch(makePatch([renameOp, templateOp]))
  const snapshot = h.api.snapshot()
  const patchBefore = JSON.stringify(patch)
  const snapshotBefore = JSON.stringify(snapshot)
  dryRunAgentPatch(patch, snapshot)
  assert.equal(JSON.stringify(patch), patchBefore)
  assert.equal(JSON.stringify(snapshot), snapshotBefore)
  assert.equal(h.calls.setNodes, 0)
  assert.equal(h.calls.setEdges, 0)
})
check('snapshotDigest 稳定且随内容变化', () => {
  const h = makeHarness()
  const a = computeSnapshotDigest(h.api.snapshot())
  assert.equal(a, computeSnapshotDigest(h.api.snapshot()))
  Object.assign(h.state.nodes[0].data as Record<string, unknown>, { label: '改动过' })
  assert.notEqual(a, computeSnapshotDigest(h.api.snapshot()))
})
check('多 op 顺序累积到同一份 graphDelta', () => {
  const h = makeHarness()
  const { plan } = runPlan(h, [renameOp, templateOp])
  assert.equal(plan.readyCount, 2)
  const last = plan.items[1].graphDelta as { nodes: Array<Record<string, unknown>> }
  const first = last.nodes.find((node) => node.id === 'n1') as { label: string; templateId: string }
  assert.equal(first.label, '新标题')
  assert.equal(first.templateId, 'preset-clean')
})

// ---------------------------------------------------------------------------
// 9) commit 事务真跑（§5 第三段 / §11.3 P1 验收）
// ---------------------------------------------------------------------------
await checkAsync('取消（零勾选）后节点零改动、零事务、零日志', async () => {
  const h = makeHarness()
  const { patch, plan } = runPlan(h, [renameOp])
  const before = JSON.stringify(h.state)
  const result = await commitAgentPatch(patch, plan, [], h.api) as { ok: boolean; undoSteps: number; appliedOpIds: string[] }
  assert.equal(result.ok, true)
  assert.equal(result.undoSteps, 0)
  assert.equal(result.appliedOpIds.length, 0)
  assert.equal(JSON.stringify(h.state), before)
  assert.equal(h.calls.pause, 0)
  assert.equal(h.calls.setNodes, 0)
  assert.equal(h.calls.log.length, 0)
})
await checkAsync('正常提交：一次任务 = 一步 undo、一次 setNodes、留痕 ai.patch_commit', async () => {
  const h = makeHarness()
  const { patch, plan } = runPlan(h, [renameOp])
  const result = await commitAgentPatch(patch, plan, [plan.items[0].opId], h.api) as {
    ok: boolean; undoSteps: number; appliedOpIds: string[]; issues: unknown[]
  }
  assert.equal(result.ok, true)
  assert.equal(result.undoSteps, 1)
  assert.equal(result.issues.length, 0)
  assert.equal(h.calls.pause, 1)
  assert.equal(h.calls.resume, 1)
  assert.equal(h.calls.historyPush, 1)
  assert.equal(h.calls.setNodes, 1)
  assert.deepEqual(h.calls.log, ['ai.patch_commit'])
  assert.equal((h.state.nodes[0].data as Record<string, unknown>).label, '新标题')
})
await checkAsync('白名单字段往返不丢（container / linkedDocuments / treeOrder / nodeStyle / templateId）', async () => {
  const h = makeHarness()
  const { patch, plan } = runPlan(h, [renameOp])
  await commitAgentPatch(patch, plan, [plan.items[0].opId], h.api)
  const data = h.state.nodes[0].data as Record<string, unknown>
  assert.equal((data.container as { type: string }).type, 'cardspec')
  assert.equal((data.linkedDocuments as Array<{ docId: string }>)[0].docId, 'doc-1')
  assert.equal(data.treeOrder, 2)
  assert.equal((data.nodeStyle as { headerFontSize: number }).headerFontSize, 14)
  assert.equal(data.templateId, 'preset-clean')
})
await checkAsync('预览后快照变化（stale digest）直接拒绝且零写', async () => {
  const h = makeHarness()
  const { patch, plan } = runPlan(h, [renameOp])
  Object.assign(h.state.nodes[0].data as Record<string, unknown>, { label: '用户手动改过' })
  await assert.rejects(
    () => commitAgentPatch(patch, plan, [plan.items[0].opId], h.api),
    (error: unknown) => (error as { code?: string }).code === 'snapshot_stale',
  )
  assert.equal(h.calls.setNodes, 0)
  assert.equal(h.calls.pause, 0)
})
await checkAsync('只读闸门拒绝提交且零写', async () => {
  const h = makeHarness({ editable: false })
  const { patch, plan } = runPlan(h, [renameOp])
  await assert.rejects(
    () => commitAgentPatch(patch, plan, [plan.items[0].opId], h.api),
    (error: unknown) => (error as { code?: string }).code === 'guard_rejected',
  )
  assert.equal(h.calls.setNodes, 0)
})
await checkAsync('勾选被阻断的 op 直接拒绝且零写', async () => {
  const h = makeHarness()
  const { patch, plan } = runPlan(h, [
    { op: 'document.update_meta', documentId: 'doc-1', patch: { title: 'X' } },
  ])
  await assert.rejects(
    () => commitAgentPatch(patch, plan, [plan.items[0].opId], h.api),
    (error: unknown) => (error as { code?: string }).code === 'op_blocked',
  )
  assert.equal(h.calls.setNodes, 0)
})
await checkAsync('部分勾选：只应用选中项，被跳过的变更不出现', async () => {
  const h = makeHarness()
  const { patch, plan } = runPlan(h, [renameOp, templateOp])
  const result = await commitAgentPatch(patch, plan, [plan.items[1].opId], h.api) as {
    appliedOpIds: string[]; skippedOpIds: string[]
  }
  assert.deepEqual(result.appliedOpIds, ['1:node.template'])
  assert.deepEqual(result.skippedOpIds, ['0:node.rename'])
  const data = h.state.nodes[0].data as Record<string, unknown>
  assert.equal(data.label, '节点一')
  assert.equal(data.templateId, 'preset-clean')
})
await checkAsync('node.template 提交后只写 templateId，不改任何散装外观', async () => {
  const h = makeHarness()
  const { patch, plan } = runPlan(h, [{ op: 'node.template', nodeIds: ['n1'], templateId: 'preset-blue' }])
  assert.equal(plan.items[0].status, 'ready')
  const result = await commitAgentPatch(patch, plan, [plan.items[0].opId], h.api) as { appliedOpIds: string[] }
  assert.deepEqual(result.appliedOpIds, ['0:node.template'])
  const data = h.state.nodes[0].data as Record<string, unknown>
  assert.equal(data.templateId, 'preset-blue')
  assert.equal((data.nodeStyle as { headerFontSize: number }).headerFontSize, 14)
})
check('注入 templateIds 时，node.template 只允许切换库里已有的模板', () => {
  const h = makeHarness()
  const patch = normalizeAgentPatch(makePatch([
    { op: 'node.template', nodeIds: ['n1'], templateId: 'not-exist' },
  ]))
  const blockedPlan = dryRunAgentPatch(patch, h.api.snapshot(), {
    now: 0, templateIds: ['preset-clean', 'preset-blue'],
  }) as unknown as PlanLike
  assert.equal(blockedPlan.items[0].status, 'blocked')
  assert.equal(blockedPlan.items[0].blockedReason, 'target_not_found')
  const readyPlan = dryRunAgentPatch(patch, h.api.snapshot(), {
    now: 0, templateIds: ['preset-clean', 'not-exist'],
  }) as unknown as PlanLike
  assert.equal(readyPlan.items[0].status, 'ready')
})
await checkAsync('落盘失败不回滚内存事务，撤销栈仍可用', async () => {
  const h = makeHarness({ flushFails: true })
  const { patch, plan } = runPlan(h, [renameOp])
  const result = await commitAgentPatch(patch, plan, [plan.items[0].opId], h.api) as {
    ok: boolean; undoSteps: number; warnings: string[]
  }
  assert.equal(result.ok, true)
  assert.equal(result.undoSteps, 1)
  assert.equal(h.calls.historyPush, 1)
  assert.ok(result.warnings.some((w) => w.includes('落盘失败')))
})
await checkAsync('多 op 一次提交仍只产生一次事务与一步撤销', async () => {
  const h = makeHarness()
  const { patch, plan } = runPlan(h, [renameOp, templateOp])
  const ids = plan.items.map((item) => item.opId)
  await commitAgentPatch(patch, plan, ids, h.api)
  assert.equal(h.calls.pause, 1)
  assert.equal(h.calls.resume, 1)
  assert.equal(h.calls.historyPush, 1)
  assert.equal(h.calls.setNodes, 1)
  assert.equal(h.calls.setEdges, 0)
})

// ---------------------------------------------------------------------------
// 7b) P2 遗留：图数据落盘链路（真机冒烟 72/74 → 74/74 的回归防线）
// ---------------------------------------------------------------------------
interface FlushHarness {
  api: ApiLike
  built: Array<{ nodes: unknown[]; edges: unknown[] }>
}
function makeFlushHarness(storage: Record<string, unknown>): FlushHarness {
  const state = { nodes: makeNodes(), edges: makeEdges(), historyRevision: 0 }
  const built: Array<{ nodes: unknown[]; edges: unknown[] }> = []
  const api = createWorkspaceApi({
    storeApi: {
      getState: () => state,
      setNodes: (nodes: unknown[]) => { state.nodes = nodes as typeof state.nodes },
      setEdges: (edges: unknown[]) => { state.edges = edges as typeof state.edges },
    },
    roomPath: 'kb/room-a',
    dirPath: 'kb/room-a',
    storage,
    buildMeta: (nodes: unknown[], edges: unknown[]) => {
      built.push({ nodes, edges })
      return { nodes, edges }
    },
  }) as unknown as ApiLike
  return { api, built }
}

await checkAsync('flush 真跑：优先立即 flushGraphSave，meta 含提交后的完整节点与边', async () => {
  let immediate = 0
  let debounced = 0
  let savedMeta: unknown = null
  const h = makeFlushHarness({
    flushGraphSave: async (_target: string, build: () => unknown) => {
      immediate += 1
      savedMeta = build()
    },
    saveGraphDebounced: async () => { debounced += 1 },
  })
  await h.api.flush()
  assert.equal(immediate, 1, '应立即 flush 而不是等 300ms debounce')
  assert.equal(debounced, 0)
  const meta = savedMeta as { nodes: unknown[]; edges: Array<{ id: string }> }
  assert.equal(meta.nodes.length, 2)
  assert.equal(meta.edges.length, 1)
  assert.equal(meta.edges[0].id, 'e1')
  assert.equal(h.built.length, 1)
})
await checkAsync('flush 向后兼容：调用方只提供 saveGraphDebounced 时仍能写盘', async () => {
  let debounced = 0
  const h = makeFlushHarness({ saveGraphDebounced: async () => { debounced += 1 } })
  await h.api.flush()
  assert.equal(debounced, 1)
})
const runtimeBindingSource = stripComments(await readText('../src/features/ai-agent/model/useAgentToolRuntime.ts'))
const workspaceBindingSource = stripComments(await readText('../src/application/workspace/useWorkspaceApi.ts'))
check('P2 遗留回归：渲染层绑定确实注入真实 storage + buildMeta，flush 不再是 no-op', () => {
  assert.match(runtimeBindingSource, /useWorkspaceApi\(\{\s*tabId: activeTabId,\s*\.\.\.saveDeps\s*\}\)/)
  assert.match(runtimeBindingSource, /store\.flushGraphSave/)
  assert.match(runtimeBindingSource, /buildMetaFromNodesEdges/)
})
check('P2 遗留回归：dirPath 缺省回落到订阅式 roomPath，房间切换后写盘目标同步更新', () => {
  assert.match(workspaceBindingSource, /useGraphSession\(tabId\)/)
  assert.match(workspaceBindingSource, /dirPath: dirPath \|\| roomPath/)
})

// ---------------------------------------------------------------------------
// 8) P2 工具层：注册表 / schema / 协议 / 三段链路真跑
// ---------------------------------------------------------------------------
const schemasModule = await loadBundle('../src/features/ai-agent/tools/toolSchemas.ts')
const toolSchemaIds = schemasModule.TOOL_SCHEMA_IDS as string[]
const handlersModule = await loadBundle('../src/features/ai-agent/tools/toolHandlers.ts')
const mapWriteToolToOp = handlersModule.mapWriteToolToOp as (
  id: string, args: Record<string, unknown>,
) => Record<string, unknown>
const registryModule = await loadBundle('../src/features/ai-agent/tools/toolRegistry.ts')
const wiredToolIds = registryModule.WIRED_TOOL_IDS as string[]
const exportToolSchemas = registryModule.exportToolSchemas as (ids: readonly string[]) => Array<{
  type: string; function: { name: string; description: string; parameters: Record<string, unknown> }
}>
const parseToolArguments = registryModule.parseToolArguments as (raw: string) => Record<string, unknown>
const executeToolCall = registryModule.executeToolCall as (options: unknown) => Promise<{
  callId: string; toolId: string; outcome: { kind: string; text?: string; code?: string; ops?: unknown[] }; content: string
}>
const toolIdToFunctionName = registryModule.toolIdToFunctionName as (id: string) => string
const functionNameToToolId = registryModule.functionNameToToolId as (name: string) => string | null
const registrySource = stripComments(await readText('../src/features/ai-agent/tools/toolRegistry.ts'))

check('P2 注册表与目录 wired 集合双向一致', () => {
  const catalogWired = catalog.filter((entry) => entry.status === 'wired').map((entry) => entry.id).sort()
  assert.deepEqual([...wiredToolIds].sort(), catalogWired)
  assert.deepEqual([...toolSchemaIds].sort(), catalogWired)
  assert.equal(wiredToolIds.length, 17)
})
check('阶段 2B：cardspec.generate 的 spec schema 与 CardSpecContent 对齐，pi 严格校验不误杀', () => {
  // pi-agent-core 的 validateToolArguments() 会按 TOOL_SCHEMAS 严格校验 arguments；
  // OBJ 是 additionalProperties:false，漏声明 layout 会让 cardspec 写工具直接失败、
  // 写闸门永不触发，主 loop 一直空转到轮次上限（2B 真机冒烟实测）。
  const exported = exportToolSchemas(['cardspec.generate'])[0]
  const parameters = exported.function.parameters as {
    properties: { spec: { additionalProperties: boolean; properties: Record<string, { enum?: string[] }> } }
  }
  const spec = parameters.properties.spec
  assert.equal(spec.additionalProperties, false)
  assert.deepEqual(spec.properties.layout?.enum, ['stack', 'grid'])
  assert.ok(spec.properties.schema, 'schema 字段必须声明')
  assert.ok(spec.properties.metadata, 'metadata 字段必须声明')
})
check('三个破坏性工具没有被注册；P3 的 kb.ask 已接入', () => {
  for (const id of ['node.delete', 'node.move_room', 'document.clear']) {
    assert.ok(!wiredToolIds.includes(id), `${id} 不应出现在注册表`)
  }
  assert.equal(exportToolSchemas(['node.delete']).length, 0)
  assert.ok(wiredToolIds.includes('kb.ask'))
  assert.equal(exportToolSchemas(['kb.ask']).length, 1)
})
check('工具 name 无点号且可反查，schema 结构完整', () => {
  const schemas = exportToolSchemas(wiredToolIds)
  assert.equal(schemas.length, 17)
  for (const schema of schemas) {
    assert.equal(schema.type, 'function')
    assert.match(schema.function.name, /^[A-Za-z][A-Za-z0-9_-]*$/)
    assert.ok(schema.function.description.length > 0)
    assert.equal(schema.function.parameters.type, 'object')
    assert.ok(functionNameToToolId(schema.function.name))
  }
  assert.equal(toolIdToFunctionName('graph.read'), 'graph_read')
  assert.equal(functionNameToToolId('graph_read'), 'graph.read')
  assert.equal(exportToolSchemas([]).length, 0)
})
check('注册表源码无写执行点 / 网络 / 动态求值（auto 档无代码路径）', () => {
  assert.ok(!registrySource.includes('commitAgentPatch'))
  assert.ok(!registrySource.includes('fetch('))
  assert.ok(!registrySource.includes('electronAPI'))
  assert.ok(!/\beval\s*\(/.test(registrySource))
  assert.ok(!registrySource.includes('new Function'))
})
check('默认 orchestrator 开放 17 个已接入工具（含 kb.ask / agent.delegate）且不再声明「不能修改」', () => {
  const block = agentStoreSource.match(/const DEFAULT_TOOL_IDS = \[([\s\S]*?)\]/)
  assert.ok(block, '缺少 DEFAULT_TOOL_IDS')
  const ids = [...(block?.[1] ?? '').matchAll(/'([^']+)'/g)].map((match) => match[1]).sort()
  assert.deepEqual(ids, [...wiredToolIds].sort())
  assert.ok(!agentStoreSource.includes('不能执行任何修改操作'))
})

check('pi 工具白名单：noTools:all + tools 显式白名单 + renderer 二次校验', () => {
  assert.ok(piHostSource.includes("noTools: 'all'"), 'pi 内置工具必须全关')
  assert.ok(piHostSource.includes('tools: names') && piHostSource.includes('customTools: tools'))
  assert.ok(piHostSource.includes('allowed.has(name)'), '主进程按 renderer 下发的白名单过滤')
  assert.ok(piToolEndpointSource.includes('setPiToolAllowlist'))
  assert.ok(piToolEndpointSource.includes('allowedIds'))
})
check('SSE / tool_calls 分片解析交给 pi-ai，产品侧不再有第二套解析器', () => {
  assert.ok(!piHostSource.includes('mergeToolCallDeltas'))
  assert.ok(!piHostSource.includes('flushFrame'))
  assert.ok(!preloadSource.includes("'ai:chat:chunk'"))
  assert.ok(piHostSource.includes("api: 'openai-completions'"))
  assert.ok(piHostSource.includes('created.session.subscribe((event) => forwardEvent(run, event))'))
})
check('parseToolArguments 拒绝数组 / 非 JSON / 超长', () => {
  assert.throws(() => parseToolArguments('[1,2]'))
  assert.throws(() => parseToolArguments('not json'))
  assert.throws(() => parseToolArguments('"text"'))
  assert.deepEqual(parseToolArguments('{"a":1}'), { a: 1 })
})

const toolSnapshot = {
  roomPath: 'KB/A', roomRev: 3,
  nodes: [{ id: 'n1', label: '节点一', roomPath: 'KB/A', position: { x: 0, y: 0 } }],
  edges: [], documents: [],
  // 故意放一个 LOD 可见节点列表：graph.read 必须走全量 nodes，不能读它。
  visibleNodes: [],
}
const mockRuntime = {
  snapshot: () => toolSnapshot,
  getContext: () => ({
    activeTabId: 't1', roomPath: 'KB/A', workDir: '/tmp/workdir',
    selectedNodeIds: ['n1'], activeDocumentId: null,
  }),
  read: {
    searchDocuments: async () => [{ id: 'd1', title: '文档' }],
    listRooms: async () => [{ path: 'KB/A', name: 'A' }],
    readDocument: async () => ({ content: '正文' }),
    listDocumentRelations: async () => ({ incoming: [] }),
    listDocumentBacklinks: async () => [],
  },
}

await checkAsync('读工具真跑：graph.read 取全量节点，不读 lod.visibleNodes', async () => {
  const result = await executeToolCall({
    call: { id: 'c1', name: 'graph_read', arguments: '{}' },
    runtime: mockRuntime,
    allowedIds: new Set(['graph.read']),
  })
  assert.equal(result.outcome.kind, 'result')
  assert.match(result.content, /"totalNodes":1/)
  assert.ok(!result.content.includes('"visibleNodes"'))
})
await checkAsync('读工具真跑：workspace.getContext 不把磁盘工作目录发给模型', async () => {
  const result = await executeToolCall({
    call: { id: 'c2', name: 'workspace_getContext', arguments: '{}' },
    runtime: mockRuntime,
    allowedIds: new Set(['workspace.getContext']),
  })
  assert.equal(result.outcome.kind, 'result')
  assert.ok(!result.content.includes('/tmp/workdir'))
  assert.match(result.content, /"nodeCount":1/)
})
await checkAsync('未授权工具 / 非法参数被拒绝，不执行任何 handler', async () => {
  const denied = await executeToolCall({
    call: { id: 'c3', name: 'node_delete', arguments: '{}' },
    runtime: mockRuntime,
    allowedIds: new Set(['graph.read']),
  })
  assert.equal(denied.outcome.kind, 'error')
  assert.equal(denied.outcome.code, 'tool_not_allowed')
  const invalid = await executeToolCall({
    call: { id: 'c4', name: 'node_rename', arguments: '[1]' },
    runtime: mockRuntime,
    allowedIds: new Set(['node.rename']),
  })
  assert.equal(invalid.outcome.kind, 'error')
  assert.equal(invalid.outcome.code, 'tool_args_invalid')
})
check('写工具映射：9 类 op 全部结构化产出，不解析自由文本', () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['document.draft', { documentId: 'd1', blocks: [{ type: 'paragraph', text: '正文' }] }, 'document.insert_blocks'],
    ['document.polish', { documentId: 'd1', blockIds: ['b1'], blocks: [{ type: 'paragraph', text: '改' }] }, 'document.replace_blocks'],
    ['document.outline', { documentId: 'd1', blocks: [{ type: 'heading', text: '大纲' }] }, 'document.insert_blocks'],
    ['node.template', { nodeIds: ['n1'], templateId: 'preset-clean' }, 'node.template'],
    ['node.create', { roomPath: 'KB/A', title: '新节点', position: { x: 10, y: 20 } }, 'node.create'],
    ['node.rename', { nodeId: 'n1', title: '新标题' }, 'node.rename'],
    ['node.link', { roomPath: 'KB/A', source: 'n1', target: 'n2', relation: 'related' }, 'edge.create'],
    ['canvas.layout', { roomPath: 'KB/A', algorithm: 'grid' }, 'canvas.layout'],
    ['cardspec.generate', { documentId: 'd1', spec: { components: [] } }, 'cardspec.update'],
  ]
  for (const [id, args, expected] of cases) {
    assert.equal(mapWriteToolToOp(id, args).op, expected, `${id} 映射错误`)
  }
  assert.throws(() => mapWriteToolToOp('node.rename', {}))
  assert.throws(() => mapWriteToolToOp('node.delete', {}))
})
await checkAsync('写工具 → normalize → dryRun 三段链路真跑，产出可确认的 PatchPlan', async () => {
  const result = await executeToolCall({
    call: { id: 'c5', name: 'node_rename', arguments: '{"nodeId":"n1","title":"新标题"}' },
    runtime: mockRuntime,
    allowedIds: new Set(['node.rename']),
  })
  assert.equal(result.outcome.kind, 'patch')
  const ops = result.outcome.ops as unknown[]
  assert.equal(ops.length, 1)
  const patch = normalizeAgentPatch({
    schema: 'topomind.agent-patch', version: 1, taskId: 'task-p2',
    baseRevision: { roomRev: 3 }, ops,
  })
  const before = JSON.stringify(toolSnapshot)
  const plan = dryRunAgentPatch(patch, toolSnapshot) as PlanLike
  assert.equal(plan.items.length, 1)
  assert.equal(plan.items[0].status, 'ready')
  assert.equal(plan.readyCount, 1)
  assert.equal(plan.requiresConfirmation, true)
  assert.equal(JSON.stringify(toolSnapshot), before, 'dryRun 不得 mutate 快照')
})

// ---------------------------------------------------------------------------
// 7c) P2 遗留：文档块级写入与 CardSpec 写入（§19.4 遗留 1 的回归防线）
// ---------------------------------------------------------------------------
const docWriteModule = await loadBundle('../src/features/ai-agent/patch/documentWrite.ts')
const smartModule = await loadBundle('../src/features/documents/SmartDocumentEditor/smartDocumentTypes.ts')
const stableContentDigest = docWriteModule.stableContentDigest as (v: unknown) => string
const readDocumentBlockIds = docWriteModule.readDocumentBlockIds as (v: unknown) => string[]
const joinRoomChildRef = docWriteModule.joinRoomChildRef as (a: string, b: string) => string
const toBlockNoteBlock = docWriteModule.toBlockNoteBlock as (b: unknown) => Record<string, unknown>
const buildDocumentWrite = docWriteModule.buildDocumentWrite as (
  op: unknown, opId: string, states: unknown, roomPath: string, index: number, taskId: string,
) => { write: Record<string, unknown>; summary: string }

const rawSmartDoc = (blocks: unknown[]) => ({
  schema: 'topomind.smart-document', version: 1, title: '文档一', blocks,
  metadata: { createdAt: 1, updatedAt: 1 },
})
const BASE_BLOCKS = [
  { id: 'b1', type: 'paragraph', content: '原文' },
  { id: 'b2', type: 'heading', props: { level: 2 }, content: '小标题' },
]
const rawCardSpec = {
  schema: 'topomind.card-spec', version: 1, title: '卡片', layout: 'stack',
  components: [{ id: 'c1', type: 'text', props: { text: '旧正文' } }],
  metadata: { createdAt: 1, updatedAt: 1, generatedBy: 'user' },
}
const makeDocStates = (content: unknown = rawSmartDoc(BASE_BLOCKS), overrides: Record<string, unknown> = {}) => ({
  'doc-1': {
    documentId: 'doc-1', cardPath: 'kb/room-a/card-1', type: 'smart', title: '文档一',
    digest: stableContentDigest(content), blockIds: readDocumentBlockIds(content),
    blockCount: BASE_BLOCKS.length, dirty: false, content, ...overrides,
  },
})
const runPlanWithDocs = (h: { api: ApiLike }, ops: unknown[], states: unknown) => {
  const patch = normalizeAgentPatch(makePatch(ops))
  const plan = dryRunAgentPatch(patch, h.api.snapshot(), { now: 0, documentStates: states }) as unknown as PlanLike
  return { patch, plan }
}

check('内容摘要对键顺序不敏感、对内容变化敏感', () => {
  assert.equal(stableContentDigest({ a: 1, b: { c: 2, d: 3 } }), stableContentDigest({ b: { d: 3, c: 2 }, a: 1 }))
  assert.notEqual(stableContentDigest({ a: 1 }), stableContentDigest({ a: 2 }))
})
check('白名单 DocumentBlock 全部落在本应用 BlockNote schema 内', () => {
  const cases: Array<[string, string]> = [
    ['paragraph', 'paragraph'],
    ['heading', 'heading'],
    ['bulletListItem', 'bulletListItem'],
    ['numberedListItem', 'numberedListItem'],
    ['quote', 'quote'],
    ['code', 'codeBlock'],
    ['divider', 'paragraph'],
  ]
  for (const [input, expectedType] of cases) {
    const block = toBlockNoteBlock({ type: input, text: '正文', level: 9 })
    assert.equal(block.type, expectedType, `${input} 类型错误`)
    assert.equal(block.content, input === 'divider' ? '---' : '正文')
  }
  assert.deepEqual(toBlockNoteBlock({ type: 'code', text: 'x' }).props, { language: '' })
  assert.equal((toBlockNoteBlock({ type: 'heading', text: 'H', level: 9 }).props as Record<string, unknown>).level, 3)
  assert.equal((toBlockNoteBlock({ type: 'heading', text: 'H' }).props as Record<string, unknown>).level, 2)
})
check('房间子节点路径拼接与 joinRefs 同口径', () => {
  assert.equal(joinRoomChildRef('AI工具冒烟库', 'card-1'), 'AI工具冒烟库/card-1')
  assert.equal(joinRoomChildRef('/KB//A/', '/card-1/'), 'KB/A/card-1')
})
check('document.insert_blocks 纯变换：生成完整规范化载荷并保留原有块', () => {
  const built = buildDocumentWrite(
    { op: 'document.insert_blocks', documentId: 'doc-1', afterBlockId: 'b1', blocks: [{ type: 'quote', text: 'AI 引用' }] },
    '0:document.insert_blocks', makeDocStates(), 'kb/room-a', 0, 'task-001',
  )
  const content = built.write.content as Record<string, unknown>
  assert.equal(built.write.kind, 'smart')
  assert.equal((content.blocks as unknown[]).length, 3)
  assert.equal(((content.blocks as Array<Record<string, unknown>>)[1]).type, 'quote')
  assert.equal(content.schema, 'topomind.smart-document')
  assert.equal((content.metadata as Record<string, unknown>).generatedBy, 'ai')
})
check('智能文档 normalize 透传 generatedBy，用户下一次 autosave 不丢 AI 来源标记', () => {
  const roundTrip = smartModule.normalizeSmartDocumentContent as (v: unknown, title: string) => Record<string, unknown>
  const once = roundTrip({
    schema: 'topomind.smart-document', version: 1, title: 'T', blocks: [],
    metadata: { generatedBy: 'ai', summary: 'S', tags: ['a'] },
  }, 'T')
  const twice = roundTrip(JSON.parse(JSON.stringify(once)), 'T')
  assert.deepEqual(twice.metadata, once.metadata)
  assert.equal((twice.metadata as Record<string, unknown>).generatedBy, 'ai')
  assert.equal('generatedBy' in (roundTrip({ blocks: [] }, 'T').metadata as Record<string, unknown>), false)
})
check('document.replace_blocks 按块 id 精确替换，不误删其它块', () => {
  const built = buildDocumentWrite(
    { op: 'document.replace_blocks', documentId: 'doc-1', blockIds: ['b2'], blocks: [{ type: 'heading', text: '新标题', level: 1 }] },
    '0:document.replace_blocks', makeDocStates(), 'kb/room-a', 0, 'task-001',
  )
  const blocks = (built.write.content as Record<string, unknown>).blocks as Array<Record<string, unknown>>
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0].id, 'b1')
  assert.equal(blocks[1].type, 'heading')
  assert.equal((blocks[1].props as Record<string, unknown>).level, 1)
})
check('document.update_meta 的 summary / tags 经 normalize 后仍保留（下次 autosave 不丢）', () => {
  const built = buildDocumentWrite(
    { op: 'document.update_meta', documentId: 'doc-1', patch: { title: '改名', summary: '摘要', tags: ['AI', '知识'] } },
    '0:document.update_meta', makeDocStates(), 'kb/room-a', 0, 'task-001',
  )
  const content = built.write.content as Record<string, unknown>
  const metadata = content.metadata as Record<string, unknown>
  assert.equal(content.title, '改名')
  assert.equal(metadata.summary, '摘要')
  assert.deepEqual(metadata.tags, ['AI', '知识'])
  assert.equal(built.write.title, '改名')
})
check('cardspec.update 纯变换：过归一化闸并标记 generatedBy=ai', () => {
  const states = makeDocStates(rawCardSpec, { type: 'cardspec' })
  const built = buildDocumentWrite(
    { op: 'cardspec.update', documentId: 'doc-1', spec: legalSpec },
    '0:cardspec.update', states, 'kb/room-a', 0, 'task-001',
  )
  const content = built.write.content as Record<string, unknown>
  assert.equal(built.write.kind, 'cardspec')
  assert.equal(content.schema, 'topomind.card-spec')
  assert.equal(((content.metadata as Record<string, unknown>).generatedBy), 'ai')
})
check('cardspec.create 纯变换：生成容器路径与新建指令', () => {
  const built = buildDocumentWrite(
    { op: 'cardspec.create', roomPath: 'kb/room-a', title: '新卡片', spec: legalSpec },
    '0:cardspec.create', {}, 'kb/room-a', 0, 'task-001',
  )
  assert.equal(built.write.kind, 'cardspec-create')
  assert.equal(built.write.baseDigest, '')
  assert.ok(String(built.write.cardPath).startsWith('kb/room-a/agent-n-'))
})
check('文档写入硬门槛：脏草稿 / 类型不匹配 / 目标不存在全部阻断', () => {
  const dirty = makeDocStates(rawSmartDoc(BASE_BLOCKS), { dirty: true })
  const wrongType = makeDocStates(rawSmartDoc(BASE_BLOCKS), { type: 'cardspec' })
  const op = { op: 'document.insert_blocks', documentId: 'doc-1', blocks: [{ type: 'paragraph', text: 'X' }] }
  const codeOf = (states: unknown) => {
    try { buildDocumentWrite(op, '0:document.insert_blocks', states, 'kb/room-a', 0, 'task-001'); return 'no-throw' }
    catch (error) { return String((error as { code?: string }).code ?? 'unknown') }
  }
  assert.equal(codeOf(dirty), 'document_dirty')
  assert.equal(codeOf(wrongType), 'document_target_invalid')
  assert.equal(codeOf({}), 'target_not_found')
})
check('dryRun 注入文档状态后产出可提交预览与摘要表', () => {
  const h = makeHarness()
  const { plan } = runPlanWithDocs(h, [
    { op: 'document.insert_blocks', documentId: 'doc-1', blocks: [{ type: 'paragraph', text: '新增' }] },
    { op: 'cardspec.update', documentId: 'doc-1', spec: legalSpec },
  ], makeDocStates(rawCardSpec, { type: 'cardspec' }))
  // 两个 op 里只有 cardspec.update 与目标类型匹配；smart op 应单独降级为 blocked。
  assert.equal(plan.items[1].status, 'ready')
  assert.ok(plan.documentDigests !== undefined)
})

interface DocHarness {
  api: ApiLike
  writes: Array<{ cardPath: string; documentId: string; content: unknown }>
  published: string[]
  created: string[]
  setNodes: () => number
  state: { nodes: Array<Record<string, unknown>> }
}
function makeDocHarness(options: {
  content?: unknown
  mutateContent?: (content: unknown) => unknown
  dirty?: boolean
} = {}): DocHarness {
  const nodes = makeNodes()
  const state = { nodes: nodes as Array<Record<string, unknown>>, edges: makeEdges(), historyRevision: 0 }
  const writes: Array<{ cardPath: string; documentId: string; content: unknown }> = []
  const published: string[] = []
  const created: string[] = []
  let setNodesCount = 0
  let diskContent: unknown = options.content ?? rawSmartDoc(BASE_BLOCKS)
  if (options.mutateContent) diskContent = options.mutateContent(diskContent)
  const documentStorage = {
    resolveDocumentById: async (docId: string) => ({
      status: 'ok', cardPath: 'kb/room-a/card-1', title: '文档一',
      type: docId === 'doc-cs' ? 'cardspec' : 'smart',
    }),
    readTopoDocument: async () => diskContent,
    writeTopoDocument: async (cardPath: string, documentId: string, content: unknown) => {
      writes.push({ cardPath, documentId, content })
      diskContent = content
    },
    createTopoDocument: async (cardPath: string, input: { type: string; title: string }) => {
      created.push(`${cardPath}:${input.type}:${input.title}`)
      return { id: 'doc-new-9527' }
    },
    renameTopoDocument: async () => ({}),
  }
  const storeApi = {
    getState: () => state,
    setNodes: (next: unknown) => { state.nodes = next as Array<Record<string, unknown>>; setNodesCount += 1 },
    setEdges: () => {},
    temporal: {
      getState: () => ({ pause: () => {}, resume: () => {}, pastStates: [], futureStates: [] }),
      setState: () => {},
    },
  }
  const api = createWorkspaceApi({
    storeApi, roomPath: 'kb/room-a', roomRev: 7, documents: DOCUMENTS,
    dirPath: 'kb/room-a', buildMeta: () => ({}),
    documentStorage,
    documentBridge: {
      isDirty: () => options.dirty ?? false,
      onWritten: (id: string) => { published.push(id) },
    },
  }) as unknown as ApiLike
  return { api, writes, published, created, setNodes: () => setNodesCount, state }
}

await checkAsync('commit 真跑：文档写入落盘 + 广播外部写入 + 纯文档任务零图变更', async () => {
  const h = makeDocHarness()
  const states = makeDocStates()
  const { patch, plan } = runPlanWithDocs(h, [
    { op: 'document.insert_blocks', documentId: 'doc-1', blocks: [{ type: 'paragraph', text: 'AI 新增' }] },
  ], states)
  assert.equal(plan.items[0].status, 'ready')
  const result = await commitAgentPatch(patch, plan, [plan.items[0].opId], h.api) as {
    ok: boolean; undoSteps: number
  }
  assert.equal(result.ok, true)
  assert.equal(result.undoSteps, 0)
  assert.equal(h.writes.length, 1)
  assert.equal(h.writes[0].documentId, 'doc-1')
  const blocks = (h.writes[0].content as Record<string, unknown>).blocks as Array<Record<string, unknown>>
  assert.equal(blocks.length, 3)
  assert.equal(blocks[2].content, 'AI 新增')
  assert.deepEqual(h.published, ['doc-1'])
  assert.equal(h.setNodes(), 0)
})
await checkAsync('commit 真跑：预览后磁盘内容变化 → 摘要不匹配，零写入', async () => {
  const h = makeDocHarness({
    mutateContent: (content) => ({ ...(content as Record<string, unknown>), title: '用户已改动' }),
  })
  const states = makeDocStates()
  const { patch, plan } = runPlanWithDocs(h, [
    { op: 'document.insert_blocks', documentId: 'doc-1', blocks: [{ type: 'paragraph', text: 'X' }] },
  ], states)
  const result = await commitAgentPatch(patch, plan, [plan.items[0].opId], h.api) as {
    ok: boolean; issues: Array<{ code: string }>
  }
  assert.equal(result.ok, false)
  assert.equal(result.issues[0]?.code, 'document_revision_mismatch')
  assert.equal(h.writes.length, 0)
})
await checkAsync('commit 真跑：脏草稿 → 零写入', async () => {
  const h = makeDocHarness({ dirty: true })
  const { patch, plan } = runPlanWithDocs(h, [
    { op: 'document.insert_blocks', documentId: 'doc-1', blocks: [{ type: 'paragraph', text: 'X' }] },
  ], makeDocStates())
  const result = await commitAgentPatch(patch, plan, [plan.items[0].opId], h.api) as {
    ok: boolean; issues: Array<{ code: string }>
  }
  assert.equal(result.ok, false)
  assert.equal(result.issues[0]?.code, 'document_dirty')
  assert.equal(h.writes.length, 0)
})
await checkAsync('commit 真跑：cardspec.create 建文档 + 建容器节点并写入真实 documentId', async () => {
  const h = makeDocHarness()
  const { patch, plan } = runPlanWithDocs(h, [
    { op: 'cardspec.create', roomPath: 'kb/room-a', title: '新卡片', spec: legalSpec },
  ], {})
  assert.equal(plan.items[0].status, 'ready')
  const result = await commitAgentPatch(patch, plan, [plan.items[0].opId], h.api) as {
    ok: boolean; undoSteps: number
  }
  assert.equal(result.ok, true)
  assert.equal(result.undoSteps, 1)
  assert.equal(h.created.length, 1)
  assert.equal(h.writes.length, 1)
  assert.equal(h.writes[0].documentId, 'doc-new-9527')
  const container = h.state.nodes.find((node) => node.id === String(
    (plan.items[0] as unknown as { documentWrite?: { nodeId?: string } }).documentWrite?.nodeId,
  ))
  assert.ok(container, '应新建容器节点')
  assert.equal(container?.type, 'containerCard')
  assert.equal((container?.data as Record<string, unknown>).kind, 'container')
  assert.deepEqual((container?.data as Record<string, unknown>).container, {
    type: 'cardspec', documentId: 'doc-new-9527',
  })
})

await checkAsync('P2 遗留回归：右栏会话登记脏草稿、认领外部写入、拦截在途陈旧 autosave', async () => {
  const session = await readText('../src/features/right-panel/model/useDetailDocumentSession.ts')
  assert.ok(session.includes('markDocumentDirty'), '缺少脏草稿登记')
  assert.ok(session.includes('getDocumentExternalWrite'), '缺少外部写入认领')
  assert.ok(session.includes('getDocumentExternalRevision(activeTopoDocumentId) !== externalRevisionAtStart'),
    '缺少在途 autosave 拦截')
})
await checkAsync('P2 遗留回归：编辑器宿主按外部写入 revision 重挂载，避免旧 draft 回写', async () => {
  const registry = await readText('../src/features/documents/services/documentEditorRegistry.tsx')
  assert.ok(registry.includes('useDocumentExternalRevision'))
  assert.ok(registry.includes('editorInstanceKey'))
  const binding = await readText('../src/application/workspace/useWorkspaceApi.ts')
  assert.ok(binding.includes('bindDocumentPort'))
  assert.ok(binding.includes('publishDocumentExternalWrite'))
})

// ---------------------------------------------------------------------------
// 9) S3 自动调度：agent.delegate 真跑 + 白名单 / 预算 / 并发 / 级联取消回归
// ---------------------------------------------------------------------------
const subAgentToolIds = catalogModule.SUB_AGENT_TOOL_IDS as string[]
const readToolIds = handlersModule.READ_TOOL_IDS as string[]
const getReadHandler = handlersModule.getReadHandler as (
  id: string,
) => ((args: Record<string, unknown>, runtime: unknown) => Promise<{
  kind: string; text: string; code?: string; delegation?: unknown
}>) | null
check('S3 目录 / schema / 注册表：agent.delegate 四处同源且已接入', () => {
  assert.ok(catalogIds.includes('agent.delegate'))
  const entry = catalog.find((item) => item.id === 'agent.delegate')
  assert.equal(entry?.status, 'wired')
  assert.equal(entry?.permission, 'read-only')
  assert.ok(toolSchemaIds.includes('agent.delegate'))
  assert.ok(wiredToolIds.includes('agent.delegate'))
  const schemas = exportToolSchemas(['agent.delegate'])
  assert.equal(schemas.length, 1)
  assert.equal(schemas[0].function.name, 'agent_delegate')
  assert.deepEqual((schemas[0].function.parameters as { required?: string[] }).required, ['subAgentId', 'task'])
  assert.equal(functionNameToToolId('agent_delegate'), 'agent.delegate')
})
check('S3 子调用工具子集：7 个已接入只读工具（含 kb.ask），无调度元工具 / 无写工具', () => {
  assert.equal(subAgentToolIds.length, 7)
  assert.ok(!subAgentToolIds.includes('agent.delegate'))
  assert.ok(subAgentToolIds.includes('kb.ask'))
  for (const id of subAgentToolIds) {
    const entry = catalog.find((item) => item.id === id)
    assert.equal(entry?.status, 'wired', `${id} 不是 wired`)
    assert.equal(entry?.permission, 'read-only', `${id} 不是只读`)
  }
  assert.deepEqual([...subAgentToolIds].sort(), [...readToolIds].sort())
})
await checkAsync('S3 delegate handler 真跑：注入端口才执行，回灌结构化摘要；无端口直接拒绝', async () => {
  const handler = getReadHandler('agent.delegate')
  assert.ok(handler, '缺少 agent.delegate handler')
  let seen: unknown = null
  const runtime = {
    delegate: {
      run: async (request: { subAgentId: string; task: string }) => {
        seen = request
        return {
          ok: true, agentId: request.subAgentId, agentName: '子助手',
          systemPrompt: 'SUB_SYS', task: request.task, summary: '子调用回答',
          elapsedMs: 12, rounds: 0, toolIds: ['graph.read'],
        }
      },
    },
  }
  const outcome = await handler({ subAgentId: 'sub-1', task: '查一下' }, runtime)
  assert.equal(outcome.kind, 'delegate')
  assert.deepEqual(seen, { subAgentId: 'sub-1', task: '查一下' })
  const wire = JSON.parse(outcome.text) as Record<string, unknown>
  assert.equal(wire.ok, true)
  assert.equal(wire.subAgentId, 'sub-1')
  assert.equal(wire.agentName, '子助手')
  assert.equal(wire.summary, '子调用回答')
  const denied = await handler({ subAgentId: 'sub-1', task: 'x' }, {})
  assert.equal(denied.kind, 'error')
  assert.equal(denied.code, 'delegate_unavailable')
  const invalid = await handler({ subAgentId: '', task: '' }, runtime)
  assert.equal(invalid.kind, 'error')
  assert.equal(invalid.code, 'tool_args_invalid')
})
check('S3 级联取消：主任务取消时 abort 全部在途 pi 子会话', () => {
  assert.ok(piBackendSource.includes('abortPiRun'))
  assert.ok(piHostSource.includes('export async function abortPiRun'))
  assert.ok(piHostSource.includes('export async function runPiDelegate'))
  assert.ok(piToolEndpointSource.includes('export function clearPiToolOverride'))
  assert.ok(piHostSource.includes('run.pendingTools.clear()'), 'abort 时要清掉在途工具请求')
})

const delegationSource = stripComments(await readText('../src/features/ai-agent/model/agentDelegation.ts'))
const mainSource = stripComments(await readText('../electron/main.js'))
const aiBackendSource = stripComments(await readText('../src/core/ai-backend.ts'))
const panelSource = stripComments(await readText('../src/features/ai-agent/AgentPanel.tsx'))
const settingsSource = stripComments(await readText('../src/features/settings/AgentSettingsSection.tsx'))
const cardSource = stripComments(await readText('../src/features/ai-agent/components/DelegationCard.tsx'))
check('S3 调度白名单只认 allowedSubAgentIds，且排除 orchestrator / 未启用 Agent', () => {
  assert.ok(delegationSource.includes('config.allowedSubAgentIds.includes(subAgentId)'))
  assert.ok(delegationSource.includes("agent.kind === 'orchestrator'"))
  assert.ok(delegationSource.includes('!agent.enabled'))
})
check('S3 预算 / 并发 / 子轮次上限显式存在，且子 runtime 不注入 delegate 端口', () => {
  assert.ok(delegationSource.includes('MAX_PARALLEL_DELEGATIONS = 3'))
  assert.ok(delegationSource.includes('MAX_DELEGATIONS_PER_TASK = 4'))
  assert.ok(delegationSource.includes('MAX_SUB_TOOL_ROUNDS = 2'))
  assert.ok(delegationSource.includes('const subRuntime'))
  assert.ok(!/subRuntime:\s*ToolRuntime\s*=\s*\{[^}]*delegate/s.test(delegationSource))
  assert.ok(delegationSource.includes('exportToolSchemas(toolIds)'))
})
check('S3 主任务取消 / 新建会话会级联 abort 全部在途子会话', () => {
  assert.ok(panelSource.includes('abortAllDelegations()'))
  assert.ok(panelSource.includes('resetDelegationBudget()'))
  assert.ok(delegationSource.includes('void abortPiRun(taskId)'))
  assert.ok(delegationSource.includes('clearPiToolOverride(taskId)'))
  assert.ok(piToolEndpointSource.includes('recordDelegation('))
})
check('S3 子委托贯通 renderer → IPC → 主进程一次性 inMemory 会话（旧 SSE 已删）', () => {
  assert.ok(piBackendSource.includes("'pi:delegate:run'"))
  assert.ok(preloadSource.includes("'pi:delegate:run'"))
  assert.ok(mainSource.includes("'pi:delegate:run'"))
  assert.ok(mainSource.includes('runPiDelegate(payload)'))
  assert.ok(piHostSource.includes('export async function runPiDelegate'))
  assert.ok(piHostSource.includes('sdk.SessionManager.inMemory(host.getWorkDir())'))
  assert.ok(piHostSource.includes("if (!host || run.disposed || run.mode === 'delegate') return"),
    '子会话必须屏蔽 pi:agent:event，否则会误把主气泡 finish 掉')
  assert.ok(!mainSource.includes('ai:chat:start') && !preloadSource.includes('ai:chat:cancel'))
})
check('S3 子委托工具端点按 taskId 隔离：只读 runtime + 只读白名单，不回落主会话', () => {
  assert.ok(delegationSource.includes('registerPiToolOverride(taskId, subRuntime, allowedIds)'))
  assert.ok(piToolEndpointSource.includes('overrides.get(request.taskId)'))
  assert.ok(piToolEndpointSource.includes('const runtime = override?.runtime ?? current.runtime'))
  assert.ok(piToolEndpointSource.includes('const allowedIds = override?.allowedIds ?? current.allowedIds'))
  assert.ok(piToolEndpointSource.includes('if (current.overrides.has(request.taskId)) return'),
    '子会话工具明细不得混进主会话工具轮次')
})
check('S3 委托卡片与设置页白名单入口已挂（可复盘 / 可配置）', () => {
  assert.ok(panelSource.includes('<DelegationCard'))
  assert.ok(cardSource.includes('data-tm-ai-delegation'))
  assert.ok(cardSource.includes('data-tm-ai-delegation-prompt'))
  assert.ok(settingsSource.includes('data-tm-agent-delegate-allowlist'))
  assert.ok(settingsSource.includes('toggleDelegateAllowed'))
})

// ---------------------------------------------------------------------------
// 10) P3 / D：简版 RAG（主进程索引 + 上下文信封 + kb.ask + 引用跳转）真跑
// ---------------------------------------------------------------------------
const indexModule = await loadBundle('../electron/services/ai-index-service.js')
const contextModule = await loadBundle('../src/features/ai-agent/model/contextBuilder.ts')
const createAiIndexService = indexModule.createAiIndexService as (deps: {
  getWorkDir: () => string
}) => {
  query: (raw: Record<string, unknown>) => {
    ok: boolean
    code?: string
    hits: Array<{
      ref: number
      docId: string
      cardPath: string
      title: string
      breadcrumb: string
      charRange: [number, number]
      text: string
      score: number
    }>
    meta: {
      created: boolean
      rebuiltSources: number
      removedSources: number
      totalSources: number
      totalChunks: number
      noHit: boolean
      scope: string
      tookMs: number
      termCoverage?: number
    }
  }
  stats: () => { built: boolean; sources: number; chunks: number }
}
const buildContextEnvelope = contextModule.buildContextEnvelope as (input: {
  l1?: string
  l2?: Array<{ label: string; text: string; score?: number }>
  l3?: Array<{ label: string; text: string; score?: number }>
  budget?: number
}) => {
  text: string
  usedTokens: number
  budget: number
  droppedL3: number
  droppedL2: number
  keptL3: number
  layers: string[]
}
const buildRetrievalEnvelope = contextModule.buildRetrievalEnvelope as (
  question: string,
  hits: readonly unknown[],
  budget?: number,
) => {
  text: string
  references: Array<{ ref: number; docId: string; cardPath: string; title: string }>
  noHit: boolean
}
const parseReferenceToken = contextModule.parseReferenceToken as (token: string) => number | null
const extractPlainText = indexModule.extractPlainText as (content: unknown, type: string) => string
const chunkText = indexModule.chunkText as (text: string, size?: number, overlap?: number) => Array<{ start: number; end: number; text: string }>
const tokenize = indexModule.tokenize as (text: string) => string[]

const markdownSource = stripComments(await readText('../src/features/ai-agent/AiMarkdown.tsx'))
const sessionSource = stripComments(await readText('../src/features/ai-agent/model/agentSessionStore.ts'))
const runtimeSource = stripComments(await readText('../src/features/ai-agent/model/useAgentToolRuntime.ts'))
const indexServiceSource = stripComments(await readText('../electron/services/ai-index-service.js'))
const contextSource = stripComments(await readText('../src/features/ai-agent/model/contextBuilder.ts'))
const sessionListSource = stripComments(await readText('../src/features/ai-agent/model/agentSessionListStore.ts'))
const sessionUiSource = stripComments(await readText('../src/features/ai-agent/components/SessionHistory.tsx'))
const sessionResetSource = stripComments(await readText('../src/core/session-reset.ts'))

const nodeFs = await import('node:fs')
const nodeOs = await import('node:os')
const nodePathMod = await import('node:path')
const ragDir = nodeFs.mkdtempSync(nodePathMod.join(nodeOs.tmpdir(), 'tm-rag-contract-'))
const ragDocsDir = nodePathMod.join(ragDir, 'kbs', '契约知识库', '节点甲', '_docs')
nodeFs.mkdirSync(ragDocsDir, { recursive: true })
const ragTdoc = (title: string, text: string) => ({
  schema: 'topomind.smart-document',
  version: 1,
  title,
  blocks: [{ id: 'b1', type: 'paragraph', content: [{ type: 'text', text }] }],
})
const ragA = 'doc-rag-a'
const ragB = 'doc-rag-b'
const ragAPath = nodePathMod.join(ragDocsDir, `${ragA}.tdoc.json`)
const ragBPath = nodePathMod.join(ragDocsDir, `${ragB}.tmind.json`)
const ragARaw = JSON.stringify(ragTdoc('量子纠缠笔记', '量子纠缠是本地知识检索的关键概念，可用于引用定位。'.repeat(3)))
nodeFs.writeFileSync(ragAPath, ragARaw, 'utf8')
nodeFs.writeFileSync(ragBPath, JSON.stringify({
  schema: 'topomind.mindmap-document',
  version: 2,
  title: '脑图标签',
  root: { data: { text: '中心主题' }, children: [{ data: { text: '拓扑记忆方法' }, children: [] }] },
}), 'utf8')
nodeFs.writeFileSync(nodePathMod.join(ragDocsDir, 'doc-rag-card.cardspec.json'), JSON.stringify({
  schema: 'topomind.card-spec',
  title: '不应被索引',
  components: [{ type: 'text', props: { text: 'CARDSPEC_SECRET_MARKER' } }],
}), 'utf8')
nodeFs.writeFileSync(nodePathMod.join(ragDocsDir, 'tree.json'), JSON.stringify({
  version: 2,
  documents: {
    [ragA]: { id: ragA, type: 'smart', title: '量子纠缠笔记', path: `${ragA}.tdoc.json`, parentId: null, sortOrder: 0 },
    [ragB]: { id: ragB, type: 'mindmap', title: '脑图标签', path: `${ragB}.tmind.json`, parentId: null, sortOrder: 1 },
    'doc-rag-card': { id: 'doc-rag-card', type: 'cardspec', title: '不应被索引', path: 'doc-rag-card.cardspec.json', parentId: null, sortOrder: 2 },
  },
}), 'utf8')
nodeFs.writeFileSync(nodePathMod.join(ragDir, 'kbs', '契约知识库', '_graph.json'), JSON.stringify({
  children: { '节点甲': { name: '节点甲', kind: 'knowledge' } }, edges: [],
}), 'utf8')

const ragService = createAiIndexService({ getWorkDir: () => ragDir })
const ragIndexPath = nodePathMod.join(ragDir, '.topomind', 'ai-index', 'documents.json')

check('P3 索引首次问答才建：只索引 .tdoc / .tmind，cardspec 正文不入索引', () => {
  assert.equal(nodeFs.existsSync(ragIndexPath), false)
  const first = ragService.query({ question: '量子纠缠' })
  assert.equal(first.ok, true)
  assert.equal(first.meta.created, true)
  assert.equal(first.meta.rebuiltSources, 2)
  assert.equal(first.meta.totalSources, 2)
  assert.equal(first.hits[0]?.docId, ragA)
  assert.equal(first.hits[0]?.cardPath, '契约知识库/节点甲')
  assert.equal(first.hits[0]?.charRange.length, 2)
  assert.ok(first.hits[0]?.text.includes('量子纠缠'))
  assert.equal(ragService.query({ question: 'CARDSPEC_SECRET_MARKER' }).meta.noHit, true)
  const index = JSON.parse(nodeFs.readFileSync(ragIndexPath, 'utf8')) as { version: number; postings: Record<string, unknown> }
  assert.equal(index.version, 1)
  assert.ok(Object.keys(index.postings).length > 0)
})
check('P3 中文切分命中脑图节点标签，未命中与范围过滤都不编造', () => {
  const mind = ragService.query({ question: '拓扑记忆方法' })
  assert.ok(mind.hits.some((hit) => hit.docId === ragB))
  assert.equal(ragService.query({ question: '完全不存在的词ZZZZ' }).meta.noHit, true)
  assert.equal(ragService.query({ question: '量子纠缠', scope: 'room', roomPath: '契约知识库/别的节点' }).meta.noHit, true)
  assert.equal(ragService.query({ question: '量子纠缠', scope: 'kb', roomPath: '契约知识库' }).hits.length > 0, true)
  assert.equal(ragService.query({ question: '' }).ok, false)
})
check('P3 通用词防误命中：中文长问题只撞上一个常见词时判定未命中', () => {
  // 正文含「检索」，但整句与文档无关；若无覆盖率下限，会误返回 [ref:1] 让模型编造引用。
  const irrelevant = ragService.query({ question: '绝对不存在的检索词 RAGMISS9527ZZZ' })
  assert.equal(irrelevant.meta.noHit, true)
  assert.equal(irrelevant.hits.length, 0)
  assert.ok((irrelevant.meta.termCoverage ?? 1) < 0.25)
  // 真实命中不受影响：完整词 + 常见词组合仍能定位到同一片段。
  const relevant = ragService.query({ question: '量子纠缠的知识检索讲了什么' })
  assert.equal(relevant.meta.noHit, false)
  assert.ok(relevant.hits.some((hit) => hit.docId === ragA))
})
check('P3 正文抽取 / chunk 重叠 / 中文 bigram 分词纯函数真跑', () => {
  const text = extractPlainText(ragTdoc('T', '一段正文'), 'smart')
  assert.ok(text.includes('一段正文'))
  assert.equal(extractPlainText({ blocks: [{ type: 'image', props: { url: 'data:image/png;base64,AAAA' } }] }, 'smart'), '')
  const chunks = chunkText('0123456789abcdef', 10, 3)
  assert.equal(chunks[0]?.start, 0)
  assert.ok(chunks.length > 1 && chunks[1].start < chunks[0].end)
  assert.equal(chunks[1].start, chunks[0].end - 3)
  const terms = tokenize('量子纠缠 knowledge')
  assert.ok(terms.includes('量子') || terms.includes('量子纠缠'))
  assert.ok(terms.includes('knowledge'))
})
check('P3 增量重建：只重解析签名变化的源文件，且不改写任何业务文件', () => {
  const before = ragService.stats().sources
  nodeFs.writeFileSync(ragAPath, JSON.stringify(ragTdoc('量子纠缠笔记', '量子纠缠补充段落，索引应按 stat 签名增量重建。'.repeat(3))), 'utf8')
  const future = new Date(Date.now() + 5000)
  nodeFs.utimesSync(ragAPath, future, future)
  const next = ragService.query({ question: '量子纠缠' })
  assert.equal(next.meta.created, false)
  assert.equal(next.meta.rebuiltSources, 1)
  assert.equal(next.meta.totalSources, before)
  assert.equal(nodeFs.readFileSync(ragBPath, 'utf8').includes('拓扑记忆方法'), true)
})
check('P3 索引损坏自愈：坏 JSON / 版本不符一律全量重建', () => {
  nodeFs.writeFileSync(ragIndexPath, '{broken json', 'utf8')
  const healed = ragService.query({ question: '量子纠缠' })
  assert.equal(healed.ok, true)
  assert.equal(healed.meta.created, true)
  assert.equal(healed.meta.totalSources, 2)
  assert.equal((JSON.parse(nodeFs.readFileSync(ragIndexPath, 'utf8')) as { version: number }).version, 1)
})

check('P3 上下文信封：预算超支按 L3 → L2 回收，L1 永不裁剪', () => {
  const env = buildContextEnvelope({
    l1: '锚点',
    l2: [{ label: 'l2', text: 'A'.repeat(500) }],
    l3: [{ label: 'l3', text: 'B'.repeat(500), score: 1 }],
    budget: 300,
  })
  assert.equal(env.budget, 300)
  assert.equal(env.keptL3, 1)
  assert.equal(env.droppedL2, 1)
  assert.ok(env.layers.includes('L1'))
  assert.ok(!env.layers.includes('L2'))
  assert.ok(env.text.includes('锚点') && env.text.includes('B'.repeat(20)))
})
const ragHit = {
  ref: 1,
  docId: ragA,
  cardPath: '契约知识库/节点甲',
  title: '量子纠缠笔记',
  breadcrumb: '契约知识库 / 节点甲',
  charRange: [0, 120] as [number, number],
  text: '量子纠缠是本地知识检索的关键概念。',
  score: 3,
}
check('P3 外发信封：只发 [ref:i] / 标题 / 片段，docId 与磁盘路径只留内存映射', () => {
  const env = buildRetrievalEnvelope('量子纠缠', [ragHit])
  assert.equal(env.noHit, false)
  assert.ok(env.text.includes('[ref:1]'))
  assert.ok(!env.text.includes(ragA))
  assert.ok(!env.text.includes('契约知识库/节点甲'))
  assert.equal(env.references[0]?.docId, ragA)
  assert.equal(env.references[0]?.cardPath, '契约知识库/节点甲')
})
check('P3 未命中不编造：明确「未检索到」且没有任何引用编号 / 映射', () => {
  const env = buildRetrievalEnvelope('没有的内容', [])
  assert.equal(env.noHit, true)
  assert.ok(env.text.includes('未检索到'))
  assert.equal(/\[ref:\d+\]/.test(env.text), false)
  assert.equal(env.references.length, 0)
})
check('P3 预算裁掉的片段不留死链；引用编号解析拒绝伪造值', () => {
  const env = buildRetrievalEnvelope('量子纠缠', [
    ragHit,
    { ...ragHit, ref: 2, text: 'C'.repeat(100000) },
  ], 400)
  assert.equal(env.references.length, 1)
  assert.equal(env.references[0]?.ref, 1)
  assert.equal(env.text.includes('[ref:2]'), false)
  assert.equal(parseReferenceToken('[ref:3]'), 3)
  assert.equal(parseReferenceToken('[ref:x]'), null)
  assert.equal(parseReferenceToken('[ref:0]'), null)
})
check('P3 kb.ask 四处同源：目录 / schema / 注册表 / handler，且是只读工具', () => {
  const entry = catalog.find((item) => item.id === 'kb.ask')
  assert.equal(entry?.status, 'wired')
  assert.equal(entry?.kind, 'read')
  assert.equal(entry?.permission, 'read-only')
  assert.ok(toolSchemaIds.includes('kb.ask'))
  assert.ok(wiredToolIds.includes('kb.ask'))
  assert.ok(readToolIds.includes('kb.ask'))
  assert.ok(handlersModule.getReadHandler)
  const schemas = exportToolSchemas(['kb.ask'])
  assert.equal(schemas.length, 1)
  assert.equal(schemas[0].function.name, 'kb_ask')
  assert.deepEqual((schemas[0].function.parameters as { required?: string[] }).required, ['question'])
  assert.equal(functionNameToToolId('kb_ask'), 'kb.ask')
})
await checkAsync('P3 kb.ask handler 真跑：命中 / 未命中 / 索引不可用三条路径', async () => {
  const handler = getReadHandler('kb.ask') as (
    args: Record<string, unknown>,
    runtime: Record<string, unknown>,
  ) => Promise<{ kind: string; text: string; references?: unknown[]; code?: string }>
  assert.ok(handler)
  const runtime = {
    getContext: () => ({ roomPath: '契约知识库/节点甲' }),
    index: {
      query: async (request: Record<string, unknown>) => {
        const noHit = String(request.question).includes('不存在')
        return {
          ok: true,
          hits: noHit ? [] : [ragHit],
          meta: { noHit },
        }
      },
    },
  }
  const hit = await handler({ question: '量子纠缠', scope: 'room' }, runtime)
  assert.equal(hit.kind, 'references')
  assert.ok(hit.text.includes('[ref:1]'))
  assert.equal(hit.references?.length, 1)
  const miss = await handler({ question: '完全不存在的词' }, runtime)
  assert.equal(miss.kind, 'references')
  assert.ok(miss.text.includes('未检索到'))
  assert.equal(miss.references?.length, 0)
  const noPort = await handler({ question: '量子纠缠' }, { getContext: () => ({ roomPath: '' }) })
  assert.equal(noPort.kind, 'error')
  assert.equal(noPort.code, 'kb_index_unavailable')
})
await checkAsync('P3 registry 把 references 挂到 ToolExecutionResult（不进 wire 之外）', async () => {
  const executeToolCall = registryModule.executeToolCall as (options: Record<string, unknown>) => Promise<Record<string, unknown>>
  const result = await executeToolCall({
    call: { id: 'call-rag', name: 'kb_ask', arguments: JSON.stringify({ question: '量子纠缠' }) },
    runtime: {
      getContext: () => ({ roomPath: '契约知识库/节点甲' }),
      index: { query: async () => ({ ok: true, hits: [ragHit] }) },
    },
    allowedIds: new Set(['kb.ask']),
  })
  assert.equal(result.toolId, 'kb.ask')
  assert.equal((result.outcome as { kind: string }).kind, 'references')
  assert.equal((result.references as unknown[]).length, 1)
  assert.ok(String(result.content).includes('[ref:1]'))
})
check('P3 IPC / 引用跳转链路：preload 三白名单 + 主进程 handler + 唯一外发点', () => {
  assert.ok(preloadSource.includes("'ai:index:query'"))
  assert.ok(mainSource.includes("'ai:index:query'"))
  assert.ok(mainSource.includes('createAiIndexService'))
  assert.ok(aiBackendSource.includes('queryAiIndex'))
  assert.ok(runtimeSource.includes('queryAiIndex'))
  assert.ok(indexServiceSource.includes("'ai-index'"))
  assert.ok(contextSource.includes('buildRetrievalEnvelope'))
  assert.ok(piToolEndpointSource.includes('recordReferences'))
  assert.ok(sessionSource.includes('recordReferences'))
  assert.ok(panelSource.includes('requestOpenReference'))
  assert.ok(markdownSource.includes('data-tm-ai-ref'))
  assert.ok(designDoc.includes('`kb.ask`'))
})

const docLinkBridgeSource = stripComments(await readText('../src/features/documents/SmartDocumentEditor/docLinkBridge.ts'))
const detailPanelSource = stripComments(await readText('../src/features/right-panel/components/DetailTab/DetailPanel.tsx'))
const previewStoreSource = stripComments(await readText('../src/features/right-panel/model/referencePreviewStore.ts'))
const previewPanelSource = stripComments(await readText('../src/features/right-panel/components/DetailTab/ReferencePreviewPanel.tsx'))
const rightPanelShellSource = stripComments(await readText('../src/features/right-panel/RightPanelShell.tsx'))
const smartEditorSource = stripComments(await readText('../src/features/documents/SmartDocumentEditor/SmartDocumentEditor.tsx'))
const editorRegistrySource = stripComments(await readText('../src/features/documents/services/documentEditorRegistry.tsx'))
const editorToolbarSource = stripComments(await readText('../src/features/documents/SmartDocumentEditor/components/EditorTopToolbar.tsx'))
check('P5-r 引用预览自带目标：右栏临时只读展示，画布零联动', () => {
  // 双链桥（编辑器内）与引用桥（右栏详情常驻）分离，引用桥可等待 reveal 后注册。
  assert.ok(docLinkBridgeSource.includes('setReferenceOpenHandler'))
  assert.ok(docLinkBridgeSource.includes('clearReferenceOpenHandler'))
  assert.ok(docLinkBridgeSource.includes('requestOpenReference'))
  assert.ok(docLinkBridgeSource.includes('Date.now() + timeoutMs'))
  assert.ok(docLinkBridgeSource.includes('nodeName?: string'))
  // 引用 handler 只 resolve + openPreview，绝不切房间 / 选中节点 / 写激活项 / flush 草稿。
  const previewFn = detailPanelSource.slice(
    detailPanelSource.indexOf('const openReferencePreview'),
    detailPanelSource.indexOf('const openReferencePreviewRef'),
  )
  assert.ok(previewFn.includes("view: 'reference-preview'") && previewFn.includes('openPreview({'))
  assert.ok(!previewFn.includes('enterRoomInTab') && !previewFn.includes('setNodes('))
  assert.ok(!previewFn.includes('setActiveDocumentPathForNode') && !previewFn.includes('flushDocumentSave'))
  assert.ok(detailPanelSource.includes('openReferencePreviewRef'))
  assert.ok(detailPanelSource.includes('setReferenceOpenHandler(handler)'))
  assert.ok(!detailPanelSource.includes('!id || !selectedNodeId || !isActive'))
  assert.ok(detailPanelSource.includes('Promise<boolean>'))
  // 文档双链 / 引用关系列表仍保留它们自己的跨房间导航语义，未被误改成预览。
  assert.ok(detailPanelSource.includes('tabStore.getState().enterRoomInTab'))
  // AI 回答只走引用桥；旧的双链优先路径与劝退文案都必须消失。
  assert.ok(panelSource.includes('requestOpenReference'))
  assert.ok(!panelSource.includes('requestOpenDocumentLink'))
  assert.ok(!panelSource.includes('请先在画布选中一个节点后重试'))
  // 预览层：绝对覆盖常驻详情、按目标 cardPath 读正文。
  // 关键：必须复用「节点关联文档 / 正常右栏」同一套 adapter 渲染链路，才能拿到
  // listAttachments + getAttachmentAbsoluteUrl + resolveFileUrl，把文档里持久化的
  // `_attach/xxx` 相对引用解析成 local-file://；裸挂编辑器会让预览里图片全裂。
  assert.ok(rightPanelShellSource.includes('ReferencePreviewPanel') && rightPanelShellSource.includes('showReferencePreview'))
  assert.ok(previewPanelSource.includes('data-tm-ai-reference-preview') && previewPanelSource.includes('closePreview'))
  assert.ok(previewPanelSource.includes('readTopoDocument(cardPath, docId)'))
  assert.ok(previewPanelSource.includes("getDocumentEditorAdapter('smart')"))
  assert.ok(previewPanelSource.includes('SMART_ADAPTER.render(adapterProps)'))
  assert.ok(previewPanelSource.includes('preview: true'))
  assert.ok(previewPanelSource.includes('attachmentCardPath: cardPath'))
  assert.ok(previewPanelSource.includes('attachmentInsertTargetKey: topoDocumentPath(docId)'))
  assert.ok(!previewPanelSource.includes('<SmartDocumentEditor'))
  assert.ok(editorRegistrySource.includes('resolveFileUrl={resolveFileUrl}'))
  assert.ok(editorRegistrySource.includes('readOnly={preview}'))
  assert.ok(editorRegistrySource.includes('registerGlobalHandlers={!preview}'))
  // 第二个 adapter 实例必须让出 AI 选中态单例通道，否则会覆盖主文档上下文。
  assert.ok(editorRegistrySource.includes('if (preview) return undefined'))
  assert.ok(editorRegistrySource.includes('if (preview) return'))
  assert.ok(!previewPanelSource.includes('enterRoomInTab') && !previewPanelSource.includes('setNodes('))
  assert.ok(previewStoreSource.includes('target: null') && previewStoreSource.includes('closePreview'))
  assert.ok(smartEditorSource.includes('if (!registerGlobalHandlers) return'))
  // 预览复用完整编辑器，顶部工具栏的「样式 / 折叠」也必须跟着 readOnly 禁用，
  // 否则在只读预览里点一下就能改全局编辑器样式并落盘。
  assert.ok((editorToolbarSource.match(/disabled=\{disabled\}/g) ?? []).length >= 4)
  assert.ok(editorToolbarSource.includes('if (disabled) return'))
})
check('P5-r 预览层与详情并存：DetailPanel 常驻挂载，关闭后原状恢复', () => {
  assert.ok(rightPanelShellSource.includes('relative flex flex-1 min-h-0 flex-col overflow-hidden'))
  assert.ok(rightPanelShellSource.includes('<DetailPanel tabId={tabId} isActive={isActive && rightPanelTab'))
  assert.ok(previewPanelSource.includes('absolute inset-0'))
  assert.ok(previewPanelSource.includes('key={`${target.docId}:${target.cardPath}`}'))
  assert.ok(previewPanelSource.includes('preview: true'))
  assert.ok(editorRegistrySource.includes('readOnly={preview}') && editorRegistrySource.includes('registerGlobalHandlers={!preview}'))
})

const refTypesSource = stripComments(await readText('../src/core/ai-types.ts'))
check('P5-r 引用可读名真跑：索引产出节点名 / 块标签，旧索引零迁移', () => {
  const hit = ragService.query({ question: '量子纠缠' }).hits[0] as Record<string, unknown>
  assert.equal(hit.nodeName, '节点甲', '所属节点应显示真实名字，而不是 cardPath 末段 id')
  assert.equal(hit.breadcrumb, '契约知识库 / 节点甲')
  assert.ok(typeof hit.blockLabel === 'string' && String(hit.blockLabel).includes('段落'),
    `命中块应带可读标签，实际：${String(hit.blockLabel)}`)
  assert.ok(typeof hit.snippet === 'string' && String(hit.snippet).includes('量子纠缠'))
  // 块标签按需读源文档算出，不写进倒排索引：AI_INDEX_VERSION 仍是 1。
  const index = JSON.parse(nodeFs.readFileSync(ragIndexPath, 'utf8')) as {
    version: number
    sources: Record<string, unknown>
  }
  assert.equal(index.version, 1)
  assert.ok(!JSON.stringify(index.sources).includes('blockLabel'))
  // 信封仍只外发编号 / 标题 / 位置 / 片段；三层名字只留在渲染层内存映射里。
  const env = buildRetrievalEnvelope('量子纠缠', [hit])
  assert.ok(env.text.includes('[ref:1]') && !env.text.includes(String(hit.blockLabel)))
  assert.equal((env.references[0] as unknown as Record<string, unknown>)?.nodeName, '节点甲')
})
check('P5-r 引用 UI 链路：三层名字从类型 → 信封 → Markdown 全部贯通', () => {
  assert.ok(refTypesSource.includes('nodeName?: string') && refTypesSource.includes('blockLabel?: string'))
  assert.ok(indexServiceSource.includes('extractBlockSpans') && indexServiceSource.includes('findBlockLabel'))
  assert.ok(indexServiceSource.includes('formatDocumentSource'), '面包屑必须复用主进程统一口径')
  assert.ok(contextSource.includes('hit.nodeName') && contextSource.includes('hit.blockLabel'))
  assert.ok(markdownSource.includes('data-tm-ai-ref-label') && markdownSource.includes('data-tm-ai-ref-sources'))
  assert.ok(markdownSource.includes('item.nodeName') && markdownSource.includes('item.blockLabel'))
  assert.ok(markdownSource.includes('data-tm-ai-ref'), '旧的可点引用契约必须保留')
})
nodeFs.rmSync(ragDir, { recursive: true, force: true })

check('P4-S 历史会话：四条 pi IPC 白名单 + pi JSONL 真源 + 恢复 / 新建 / 删除 UI', () => {
  for (const channel of ['pi:sessions:list', 'pi:sessions:get', 'pi:sessions:upsert', 'pi:sessions:delete']) {
    assert.ok(preloadSource.includes(`'${channel}'`), `preload 缺少 ${channel}`)
    assert.ok(mainSource.includes(`'${channel}'`), `main 缺少 ${channel}`)
  }
  assert.ok(mainSource.includes('piSessionStore'))
  assert.ok(!mainSource.includes('createAiSessionStore') && !preloadSource.includes("'ai:sessions:list'"),
    '旧 sessions.json store / 通道必须随 2B 一并删除')
  assert.ok(piSessionStoreSource.includes("const SESSION_DIR_NAME = 'pi-sessions'"))
  assert.ok(piSessionStoreSource.includes('maxSessions: 60'))
  assert.ok(piSessionStoreSource.includes('migrateFromLegacy'))
  assert.ok(piBackendSource.includes('piSessions'))
  assert.ok(sessionListSource.includes('sessionBackend'))
  assert.ok(sessionSource.includes('hydrate:'))
  assert.ok(sessionListSource.includes('useAgentSessionStore.subscribe('))
  assert.ok(sessionListSource.includes('SAVE_MAX_WAIT_MS'))
  assert.ok(sessionListSource.includes('resetForWorkspace'))
  assert.ok(sessionListSource.includes("'topomind:ai-active-session'"))
  assert.ok(sessionResetSource.includes('resetForWorkspace'))
  assert.ok(sessionUiSource.includes('data-tm-ai-session-list'))
  assert.ok(sessionUiSource.includes('data-tm-ai-session-confirm'))
  assert.ok(panelSource.includes('<SessionHistory'))
  assert.ok(panelSource.includes('ensureLoaded'))
  assert.ok(panelSource.includes('data-tm-ai-session-toggle'))
  // 消息区独立标记：GUI 冒烟必须只查正文，避免历史列表标题造成假阳性。
  assert.ok(panelSource.includes('data-tm-ai-messages'))
  assert.ok(designDoc.includes('P4-S'))
})

const composerSource = stripComments(await readText('../src/features/ai-agent/components/AgentComposer.tsx'))
const composerStoreSource = stripComments(await readText('../src/features/ai-agent/model/agentComposerStore.ts'))
const controlsCssSource = stripComments(await readText('../src/styles/controls.css'))
const tokensCssSource = stripComments(await readText('../src/styles/tokens.css'))
const controlStylesSource = stripComments(await readText('../src/shared/ui/controlStyles.ts'))
const baseCssSource = stripComments(await readText('../src/styles/base.css'))

check('P4-C 输入区：多行自适应 + 快捷回复 + 输入历史 + 统一控件契约', () => {
  assert.ok(panelSource.includes('<AgentComposer'))
  assert.ok(panelSource.includes('pushInput'))
  assert.ok(composerSource.includes('data-tm-ai-composer'))
  assert.ok(composerSource.includes('scrollHeight'))
  assert.ok(composerSource.includes('isComposing'))
  assert.ok(composerSource.includes('data-tm-ai-quick-reply'))
  assert.ok(composerSource.includes('data-tm-ai-input-history'))
  assert.ok(composerSource.includes('发送'))
  assert.ok(composerStoreSource.includes('MAX_HISTORY'))
  assert.ok(composerStoreSource.includes('DEFAULT_QUICK_REPLIES'))
  assert.ok(composerStoreSource.includes("'topomind:ai-input-history'"))
  assert.ok(controlsCssSource.includes('.tm-composer-input'))
  assert.ok(controlsCssSource.includes('max-height: 14em'))
  assert.ok(controlsCssSource.includes('.tm-composer:focus-within'))
  assert.ok(controlStylesSource.includes("composerInput: 'tm-composer-input'"))
  assert.ok(designDoc.includes('P4-C'))
})

check('P4-C 对话排版：用户右对齐 / AI 左对齐 / 去掉角色标签', () => {
  assert.ok(panelSource.includes('data-tm-ai-message-row'))
  assert.ok(panelSource.includes("'justify-end'") && panelSource.includes("'justify-start'"))
  assert.ok(panelSource.includes("'max-w-[85%]'"))
  assert.ok(!panelSource.includes("isUser ? '你' : 'AI 助手'"))
  assert.ok(designDoc.includes('26.1 气泡排版'))
})

check('P4-C 焦点框：输入控件不画任何 accent outline，聚焦唯一的反馈是边框变色', () => {
  // 锁住全局兜底规则的选择器列表：一旦有人把 input/textarea/select 加回去，
  // Chromium 下鼠标点击又会多出一个方框。
  const globalRule = baseCssSource.match(/button:focus-visible,[\s\S]*?\{\s*outline: 2px solid[^}]*\}/)
  assert.ok(globalRule, '未找到全局键盘焦点环规则')
  assert.ok(!/input:focus-visible|textarea:focus-visible|select:focus-visible/.test(globalRule[0]),
    '全局 2px outline 规则不得再包含文本输入控件')
  // 2px 环带多个 :not() 且同为 !important，特异性高于文本输入专项规则；
  // 必须在选择器自身里排除输入控件，否则给裸输入加 tabIndex 就会让旧问题回归。
  assert.match(globalRule[0], /:not\(input\):not\(textarea\):not\(select\)/,
    '全局 2px outline 规则需显式排除 input/textarea/select')
  // 2026-12-07 彻底收口：不再有 1px accent 兜底，也不再靠 .tm-* 白名单逐个豁免，
  // 所有 input/textarea/select 统一不画 outline。
  const textInputRule = baseCssSource.match(/input:focus-visible,[\s\S]*?\{[^}]*\}/)
  assert.ok(textInputRule, '未找到文本输入控件的 outline 专项规则')
  assert.match(textInputRule[0], /outline: none !important/,
    '文本输入控件必须统一 outline:none，焦点由边框色指示')
  assert.ok(!baseCssSource.includes('outline: 1px solid var(--color-accent) !important'),
    '不得再给输入控件加 1px accent 兜底描边')
  assert.ok(!baseCssSource.includes('outline-offset: 0 !important'),
    '不得再留 outline-offset:0 的兜底描边')
  assert.ok(controlsCssSource.includes('.tm-input:focus,\n.tm-select:focus { border-color: var(--color-accent); }'))
  assert.ok(controlsCssSource.includes('.tm-composer:focus-within { border-color: var(--color-accent); }'))
  assert.ok(!controlsCssSource.includes('.tm-input:focus,\n.tm-select:focus { border-color: var(--color-accent); box-shadow:'))
  assert.ok(!controlsCssSource.includes('.tm-composer:focus-within {\n  border-color: var(--color-accent);\n  box-shadow:'))
  assert.ok(designDoc.includes('focus-visible'))
})

// --- P4-L 三边栏布局：顶部瘦身 + 左右折叠按钮（2026-11-26；2026-12-08 左栏收敛为两页）---
const dockShellSource = stripComments(await readText('../src/features/graph/GraphPage/components/NodeTreePanel.tsx'))
const canvasSettingsSource = stripComments(await readText('../src/features/graph/GraphPage/components/CanvasSettingsPanel.tsx'))
const dockStoreSource = stripComments(await readText('../src/stores/nodeTreePanelStore.ts'))
const collapseButtonSource = stripComments(await readText('../src/features/layout/LeftDockCollapseButton.tsx'))
const workspaceLayoutSource = stripComments(await readText('../src/features/documents/components/Layout/DocumentWorkspaceLayout.tsx'))
const rightPanelContainerSource = stripComments(await readText('../src/features/right-panel/RightPanelContainer.tsx'))

check('P4-L 左栏：冗余标题行已删，节点结构页下线后两页各自保留折叠入口', () => {
  assert.ok(!dockShellSource.includes('PANEL_HEADER'))
  assert.ok(!dockShellSource.includes('入口已预留') && !dockShellSource.includes('当前工作区'))
  assert.ok(!dockShellSource.includes('当前画布') && !dockShellSource.includes('个节点'))
  assert.ok(!dockShellSource.includes('flex h-10 shrink-0 items-center gap-2 border-b'))
  assert.ok(!dockShellSource.includes('data-tm-node-tree-toolbar')
    && !dockShellSource.includes('data-tm-node-tree-expand-all')
    && !dockShellSource.includes('data-tm-node-tree-collapse-all')
    && !dockShellSource.includes('data-tm-node-tree-search'),
  '节点结构页的搜索 / 展开全部 / 收起全部必须随功能一起下线')
  assert.ok(panelSource.includes('<LeftDockCollapseButton />'))
  assert.ok(canvasSettingsSource.includes('trailing={<LeftDockCollapseButton />}'))
  assert.ok(dockStoreSource.includes('collapseLeftDock'))
  assert.ok(collapseButtonSource.includes('data-tm-left-dock-collapse'))
  assert.ok(designDoc.includes('P4-L'))
})

check('P4-L 右栏：折叠按钮常驻容器层，文档 rail 保持 全屏 → 固定', () => {
  // 折叠入口上提到 RightPanelContainer：空状态 / 样式分区 / 引用预览 / 无文档节点
  // 展开时都只有这一枚按钮；文档布局的 rail 不再条件渲染第二枚。
  assert.ok(rightPanelContainerSource.includes('data-tm-right-panel-collapse')
    && rightPanelContainerSource.includes('onClick={collapse}')
    && rightPanelContainerSource.includes('aria-label="折叠右侧面板"')
    && rightPanelContainerSource.includes('disabled={pinned}'),
  '容器层必须有唯一、常驻且 pin 时禁用的折叠按钮')
  assert.ok(!workspaceLayoutSource.includes('data-tm-right-panel-collapse')
    && !workspaceLayoutSource.includes('PanelRightClose'),
  '文档 rail 不得再自带折叠按钮（否则空状态会消失、展开态会出现两枚）')
  const maximizeIdx = workspaceLayoutSource.indexOf('onClick={toggleMaximized}')
  const pinIdx = workspaceLayoutSource.indexOf('onClick={toggleRightPanelPinned}')
  assert.ok(maximizeIdx > 0 && maximizeIdx < pinIdx,
    '竖 rail 顺序必须是：全屏 → 固定')
  assert.ok(workspaceLayoutSource.includes('pt-10 pb-2'),
    'rail 顶部必须让出容器层常驻折叠按钮的位置')
})

// --- 工具轮次上限 / 写闸门：阶段 2B 改由 pi 的 finishTurn + prepareRequest 承担 ---
const preferencesSource = stripComments(await readText('../src/features/ai-agent/model/agentPreferencesStore.ts'))
const aiSettingsSource = stripComments(await readText('../src/features/settings/AiSettingsSection.tsx'))

check('工具轮次上限不再硬编码 3，改为用户可调偏好并随 pi run 快照', () => {
  assert.ok(!piHostSource.includes('MAX_TOOL_ROUNDS = 3'))
  assert.ok(piHostSource.includes('Math.min(50, Math.max(1, Number(data.maxToolRounds) || 20))'))
  assert.ok(panelSource.includes('useAgentPreferencesStore.getState().maxToolRounds'))
  assert.ok(preferencesSource.includes('DEFAULT_MAX_TOOL_ROUNDS = 20'))
  assert.ok(preferencesSource.includes('MAX_TOOL_ROUNDS_LIMIT = 50'))
  assert.ok(preferencesSource.includes('topomind:ai-max-tool-rounds'))
  assert.ok(preferencesSource.includes('Math.min(MAX_TOOL_ROUNDS_LIMIT, Math.max(1, Math.round(num)))'))
})

check('写工具出现即停：finishTurn end，同批读工具照常执行后汇总 ops', () => {
  assert.ok(piHostSource.includes('export function resolveToolResponse'))
  assert.ok(piHostSource.includes('run.writeGateHit = true'))
  assert.ok(piHostSource.includes('run.pendingOps.push(...ops)'))
  assert.ok(piHostSource.includes("if (run.writeGateHit) return { action: 'end' }"))
  assert.ok(piHostSource.includes('pushPatchRequest(run)'))
  assert.ok(piToolEndpointSource.includes('setPendingPatch(patch, plan)'))
  assert.ok(patchActionsSource.includes('commitAgentPatch(pendingPatch, pendingPlan, selectedOpIds, api)'))
  assert.ok(patchActionsSource.includes('clearPendingPatch()'))
})

check('达到轮次 / 字符预算上限仍回灌最后一轮结果，并发起由 beforeToolCall 拦截工具的收尾请求', () => {
  assert.ok(!piHostSource.includes('本次自动检索结束'), '旧硬截断文案必须移除')
  assert.ok(piHostSource.includes('const reachedRoundLimit = run.turnCount >= run.maxToolRounds'))
  assert.ok(piHostSource.includes('const reachedContextBudget = run.contextChars >= MAX_TOOL_CONTEXT_CHARS'))
  assert.ok(piHostSource.includes('run.finalizing = true'))
  assert.ok(piHostSource.includes("return { action: 'continue' }"))
  // pi 1.7.0 改不动 transcript 里已生成的工具声明，收尾轮靠 beforeToolCall
  // block + terminate 拦掉幻觉工具，保证「作答但不再拉起工具循环」。
  assert.ok(piHostSource.includes('session.agent.beforeToolCall = async (context, signal) =>'))
  assert.ok(piHostSource.includes('return { block: true, terminate: true, reason:'))
})

check('上限说明写进当前流式气泡，不另起一条留下「正在生成…」空占位', () => {
  assert.ok(sessionSource.includes('appendAssistantText: (content) => set((state) => {'))
  assert.ok(sessionSource.includes('content: last.content + content'))
  assert.ok(piHostSource.includes("type: 'notice'"))
  assert.ok(piEventAdapterSource.includes("case 'notice'"))
  assert.ok(piEventAdapterSource.includes('store.appendAssistantText'))
})

check('收尾轮不再接管幻觉 toolCalls；工具结果累计字符预算是第二道闸', () => {
  assert.ok(piHostSource.includes("if (run.finalizing) return { action: 'end' }"))
  assert.ok(piHostSource.includes('MAX_TOOL_CONTEXT_CHARS = 120_000'))
  assert.ok(piHostSource.includes('run.contextChars += content.length'))
})

check('provider 失败不静默收尾：捕获 pi 的 error 信号，空正文时推 error 而非 settled', () => {
  // pi 1.7.0 的 session.prompt() 对 HTTP 失败不 reject，只留 stopReason:'error'
  // 的 assistant message 与 auto_retry_* 事件；旧宿主无条件 settled 会让 renderer
  // 删掉空气泡回到 idle，表现为「发了消息没回答、也没报错」。
  assert.ok(!piHostSource.includes("if (type === 'auto_retry')"), '旧的不存在的事件名必须移除')
  assert.ok(piHostSource.includes("if (type === 'auto_retry_start')"))
  assert.ok(piHostSource.includes("if (type === 'auto_retry_end' && event.success === false)"))
  assert.ok(piHostSource.includes("message.stopReason === 'error'"))
  assert.ok(piHostSource.includes('run.lastError = shortText'))
  assert.ok(piHostSource.includes('!text && (run.lastError || run.timedOut || lengthTruncated)'))
  assert.ok(piHostSource.includes('emitError(run, result.code, result.message)'))
  assert.ok(piHostSource.includes("if (!run.failureEmitted) emit(run, { type: 'settled', aborted: true"))
})

check('现场回归：contextWindow 不得把输出预算夹到 1（第二轮静默截断）', () => {
  // pi-ai 用 `contextWindow - estimatedInput - 4096` 夹 maxTokens，下限就是 1。
  // 旧实现把业务侧 contextBudget（默认 8000）直接当 contextWindow；第二轮重放
  // 带 toolsAdded 的 system message 后估算输入约 4.5k，输出预算被夹到 1，模型
  // 只吐 1 个思考 token 就 stopReason:'length'，UI 完全看不到下文。
  const heavyContext = {
    messages: [
      { role: 'system', content: 'x'.repeat(16000) },
      { role: 'user', content: '你好' },
    ],
  }
  assert.equal(clampMaxTokensToContext({ contextWindow: 8000, maxTokens: 2048 }, heavyContext, 2048), 1,
    '旧窗口必须能复现 1 token 的静默截断')
  assert.equal(clampMaxTokensToContext({ contextWindow: 32768, maxTokens: 2048 }, heavyContext, 2048), 2048,
    '修复后的窗口必须保留完整输出预算')
  assert.ok(piHostSource.includes('PI_MIN_CONTEXT_WINDOW = 32768'))
  assert.ok(piHostSource.includes('Math.max(PI_MIN_CONTEXT_WINDOW, Number(config.contextBudget) || PI_MIN_CONTEXT_WINDOW)'))
  assert.ok(!piHostSource.includes('Math.max(4096, Number(config.contextBudget) || 8000)'))
})

check('现场回归：length 零正文显式报错，轮次诊断日志只记元数据', () => {
  assert.ok(piHostSource.includes("run.lastStopReason === 'length'"))
  assert.ok(piHostSource.includes("result.code = 'length_truncated'"))
  assert.ok(piHostSource.includes('run.lastStopReason = shortText(String(message.stopReason'))
  assert.ok(piHostSource.includes("'ai.chat'"))
  assert.ok(piHostSource.includes("'ai.chat_failed'"))
  assert.ok(mainSource.includes('log: mainLog'))
  // 诊断日志只写元数据，不把会话正文 / 工具参数 / 密钥写进日志。
  assert.ok(piHostSource.includes('textChars: run.accumulatedText.length'))
  assert.ok(!piHostSource.includes('text: run.accumulatedText,'))
})

check('主会话静默看门狗：连续无 pi 事件时主动报错并 abort，避免永久 streaming', () => {
  assert.ok(piHostSource.includes('MAIN_SILENCE_TIMEOUT_MS = 90_000'))
  assert.ok(piHostSource.includes('function armWatchdog(run)'))
  assert.ok(piHostSource.includes('run.lastActivity = Date.now()'))
  assert.ok(piHostSource.includes("emitError(run, 'timeout'"))
  assert.ok(piHostSource.includes('if (run.watchdog) clearTimeout(run.watchdog)'))
  assert.ok(piHostSource.includes('armWatchdog(run)'))
})

check('AI 助手设置页暴露轮次上限按钮组与契约属性', () => {
  assert.ok(aiSettingsSource.includes('data-tm-ai-max-tool-rounds-group'))
  assert.ok(aiSettingsSource.includes('data-tm-ai-max-tool-rounds={value}'))
  assert.ok(aiSettingsSource.includes('MAX_TOOL_ROUNDS_OPTIONS.map'))
  assert.ok(aiSettingsSource.includes('setMaxToolRounds(value)'))
})

check('旧 SSE 网关 / 消息窗口 / 流式通道已随 2B 一并删除', () => {
  assert.ok(!mainSource.includes('createAiService'))
  assert.ok(!mainSource.includes("'ai:chat:start'"))
  assert.ok(!preloadSource.includes("'ai:chat:chunk'"))
  assert.ok(!preloadSource.includes("'ai:chat:cancel'"))
  assert.ok(!piBackendSource.includes('subscribeAiEvent'))
  assert.ok(piHostSource.includes('contextWindow: Math.max(PI_MIN_CONTEXT_WINDOW'))
  assert.ok(piHostSource.includes("if (type === 'compaction')"))
})

// --- 对话区左缘「提问记录」轨道（2026-11-27） ---
const questionRailSource = stripComments(await readText('../src/features/ai-agent/components/AgentQuestionRail.tsx'))

check('P4-Q 提问记录轨道：只取当前会话的用户提问，平时只有刻度', () => {
  assert.ok(panelSource.includes('<AgentQuestionRail'))
  assert.ok(panelSource.includes('data-tm-ai-messages-host'))
  assert.ok(panelSource.includes("style={{ paddingLeft: 'var(--ai-question-rail-gutter)' }}"))
  assert.ok(questionRailSource.includes("messages.filter((item) => item.role === 'user')"))
  assert.ok(questionRailSource.includes('data-tm-ai-question-rail'))
  assert.ok(questionRailSource.includes('data-tm-ai-question-count={entries.length}'))
  assert.ok(questionRailSource.includes('data-tm-ai-question-tick={item.id}'))
  assert.ok(questionRailSource.includes('if (entries.length === 0) return null'))
  assert.ok(!questionRailSource.includes('localStorage'), '轨道不得再存一份会话状态')
})

check('P4-Q 悬停浮出提问详情卡，点击刻度定位回原消息', () => {
  assert.ok(questionRailSource.includes('data-tm-ai-question-card={hovered.id}'))
  assert.ok(questionRailSource.includes('onJump(id)'))
  assert.ok(questionRailSource.includes('useLayoutEffect'))
  assert.ok(panelSource.includes('data-tm-ai-message-id={message.id}'))
  assert.ok(panelSource.includes('data-tm-ai-message-target'))
  assert.ok(panelSource.includes("behavior: 'smooth'"))
  assert.ok(questionRailSource.includes('timeFromMessageId'), '时间从消息 id 解析，不新增落盘字段')
  assert.ok(questionRailSource.includes('aria-current={activeId === item.id'))
})

check('P4-Q 轨道视觉全部走设计系统，目标消息用短时描边提示', () => {
  assert.ok(controlsCssSource.includes('.tm-ai-question-layer'))
  assert.ok(controlsCssSource.includes('.tm-ai-question-track'))
  assert.ok(controlsCssSource.includes('.tm-ai-question-tick'))
  assert.ok(controlsCssSource.includes('.tm-ai-question-card'))
  assert.ok(controlsCssSource.includes("[data-tm-ai-message-target='true']"))
  assert.ok(controlStylesSource.includes("aiQuestionLayer: 'tm-ai-question-layer'"))
  assert.ok(controlStylesSource.includes("aiQuestionCard: 'tm-ai-question-card'"))
  assert.ok(controlStylesSource.includes("aiQuestionCardFoot: 'tm-ai-question-card-foot'"))
})

check('P4-Q 轨道压缩为垂直居中的一小段：不贯穿消息区、不画竖线、激活刻度自动滚入段内', () => {
  const rule = /\.tm-ai-question-track\s*\{([\s\S]*?)\}/.exec(controlsCssSource)?.[1] ?? ''
  assert.ok(rule.includes('top: 50%'), '刻度段必须垂直居中')
  assert.ok(rule.includes('transform: translateY(-50%)'))
  assert.ok(rule.includes('max-height: min(var(--ai-question-track-max-height), 56%)'))
  assert.ok(!rule.includes('bottom:'), '不得再用 top+bottom 撑满整个消息区')
  assert.ok(!rule.includes('space-between'), '刻度不得沿消息区全长等距铺开')
  assert.ok(!controlsCssSource.includes('.tm-ai-question-track::before'), '不得有贯穿竖线伪元素')
  assert.ok(tokensCssSource.includes('--ai-question-track-max-height: 168px'))
  assert.ok(questionRailSource.includes('track.scrollTop += above'))
  assert.ok(questionRailSource.includes('track.scrollTop += below'))
})

// ---------------------------------------------------------------------------
// P5：多模型配置 / 全局默认 / Agent 绑定 / 对话界面临时切换
// 存储与解析函数的真跑断言在 scripts/verify-ai-models.mjs；这里锁死跨文件链路。
// ---------------------------------------------------------------------------
const keyStoreSource = stripComments(await readText('../electron/services/ai-key-store.js'))
const modelStoreSource = stripComments(await readText('../src/features/ai-agent/model/aiModelStore.ts'))
const aiTypesSource = stripComments(await readText('../src/core/ai-types.ts'))

check('P5 存储：models[] + defaultModelId 与顶层镜像，老配置零迁移', () => {
  assert.ok(keyStoreSource.includes('normalizeModelProfiles'))
  assert.ok(keyStoreSource.includes('DEFAULT_MODEL_ID'))
  assert.ok(keyStoreSource.includes('MAX_MODELS'))
  assert.ok(keyStoreSource.includes('models.some((profile) => profile.id === requestedDefault)'))
  assert.ok(keyStoreSource.includes('normalizeConnection(active, legacyPatch)'))
  assert.ok(keyStoreSource.includes('keys[modelId]'), '专属 Key 必须按模型 id 隔离')
  assert.ok(keyStoreSource.includes('readApiKey(profile.id)'))
  assert.ok(aiTypesSource.includes('models: AiModelProfile[]'))
  assert.ok(aiTypesSource.includes('defaultModelId: string'))
  assert.ok(aiTypesSource.includes('modelKeys?: Record<string, string>'))
})

check('P5 请求链路：modelId 随本轮快照贯通 renderer → pi IPC → 宿主 resolveModel', () => {
  assert.ok(piBackendSource.includes('modelId?: string'))
  assert.ok(mainSource.includes("'pi:agent:start'"))
  assert.ok(piHostSource.includes('host.keyStore.resolveModel(modelId)'))
  assert.ok(piHostSource.includes('resolveModel(modelRuntime, payload.modelId, payload.agentSnapshot)'))
  assert.ok(aiTypesSource.includes('modelId?: string'))
  assert.ok(panelSource.includes('modelId: activeModel.id'))
  assert.ok(delegationSource.includes('modelId: resolved.modelId'))
  assert.ok(piHostSource.includes('buildPiModelOverrides(config, agentSnapshot)'))
})

check('P5 三处 UI：列表增删改 / 全局默认 / Agent 绑定 / 底栏切换', () => {
  assert.ok(aiSettingsSource.includes('data-tm-ai-model-list'))
  assert.ok(aiSettingsSource.includes('data-tm-ai-model-add'))
  assert.ok(aiSettingsSource.includes('data-tm-ai-model-delete={profile.id}'))
  assert.ok(aiSettingsSource.includes('data-tm-ai-model-default={profile.id}'))
  assert.ok(aiSettingsSource.includes('id="ai-base-url"') && aiSettingsSource.includes('id="ai-model"')
    && aiSettingsSource.includes('id="ai-api-key"'), '既有 GUI 冒烟的输入框 id 不得改动')
  assert.ok(settingsSource.includes('data-tm-ai-agent-model-select'))
  assert.ok(agentStoreSource.includes('result.modelId = input.modelId'))
  assert.ok(composerSource.includes('data-tm-ai-model-picker'))
  assert.ok(composerSource.includes('data-tm-ai-model-menu'))
  assert.ok(composerSource.includes('data-tm-ai-model-option={profile.id}'))
  assert.ok(controlsCssSource.includes('.tm-ai-model-menu'))
  assert.ok(controlStylesSource.includes("aiModelMenu: 'tm-ai-model-menu'"))
})

check('P5 优先级与隔离：会话覆盖 > Agent 绑定 > 全局默认，工作区切换重拉', () => {
  assert.ok(modelStoreSource.includes('[sessionModelId, agentModelId, defaultModelId]'))
  assert.ok(modelStoreSource.includes('resetForWorkspace'))
  assert.ok(preferencesSource.includes('SESSION_MODEL_ID_KEY'))
  assert.ok(preferencesSource.includes('setSessionModelId'))
  assert.ok(sessionResetSource.includes('useAiModelStore.getState().resetForWorkspace()'))
  assert.ok(typesSource.includes('modelId?: string'))
})

console.log(`\nAI_AGENT_CONTRACTS_PASSED (${checks} checks)`)
