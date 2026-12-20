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
import { readGalaxyText } from './lib/source-galaxy.mjs'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { readMainProcessSource, readPreloadContractSource } from './lib/electron-sources.mjs'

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

const readText = (relativePath: string) => readGalaxyText(new URL(relativePath, import.meta.url))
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

check('§6.1 表格解析出 24 个工具 id', () => {
  assert.equal(docIds.length, 24, `实际解析到 ${docIds.length} 个：${docIds.join(', ')}`)
})
check('目录与 §6.1 双向一致（无遗漏 / 无多余 / 无重复）', () => {
  assert.deepEqual([...catalogIds].sort(), [...docIds].sort())
  assert.equal(new Set(catalogIds).size, catalogIds.length)
  assert.equal(catalogIds.length, 24)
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
check('目录状态：21 条 wired + 0 条 not-wired + 3 条 never', () => {
  assert.equal(catalog.filter((e) => e.status === 'wired').length, 21)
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
const agentTypesDtoSource = stripComments(await readText('../src/shared/ipc/agent-types.ts'))

check('Agent 定义不含连接配置（决策 9）', () => {
  assert.ok(!agentTypesDtoSource.includes('baseURL'), 'AgentDefinition 不得声明 baseURL')
  assert.ok(!agentTypesDtoSource.includes('apiKeyRef'), 'AgentDefinition 不得声明 apiKeyRef')
  assert.ok(!agentTypesDtoSource.includes('[key: string]'), 'AgentDefinition 不得使用索引签名')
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
const piTypesSource = stripComments(await readText('../src/shared/ipc/pi-types.ts'))
const piRequestBuilderSource = stripComments(await readText('../electron/services/pi-request-builder.js'))
const piSessionStoreSource = stripComments(await readText('../electron/services/pi-session-store.js'))
const piToolEndpointSource = stripComments(await readText('../src/features/ai-agent/pi/piToolEndpoint.ts'))
const piEventAdapterSource = stripComments(await readText('../src/features/ai-agent/pi/piEventAdapter.ts'))
const patchActionsSource = stripComments(await readText('../src/features/ai-agent/model/patchActions.ts'))
const preloadSource = stripComments(readPreloadContractSource())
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
// 6b) 输出预算：深度思考必须放大预算，窗口自适应夹取只做诊断（length 截断修复）
// ---------------------------------------------------------------------------
const resolveOutputBudget = builderModule.resolveOutputBudget as (input?: {
  requested?: number
  contextWindow?: number
  estimatedInput?: number
}) => { budget: number; capped: boolean; starved: boolean; headroom: number | null }

check('开深度思考时输出预算翻倍（reasoning 与正文共享 max_tokens）', () => {
  // 实测根因：2048 的预算被思考过程吃光后正文 0 token，只留 stopReason:'length'。
  const volc = buildRequestBody(
    { ...BASE_CONFIG, baseURL: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seed-1-6' },
    { reasoning: { mode: 'on', protocol: 'auto' } },
  ) as { fields: Record<string, unknown>; meta: Record<string, unknown> }
  assert.equal(volc.meta.reasoningSent, true)
  assert.equal(volc.meta.baseMaxTokens, 2048, '原始预算必须如实记录，供诊断对比')
  assert.equal(volc.fields.max_tokens, 4096, '发推理字段时预算必须翻倍')
  assert.equal(volc.meta.reasoningBudgetBoost, true)
  // 不发推理字段时预算必须原样，不能因为「模式是 on 但协议没识别」而误放大。
  const unknown = buildRequestBody(
    { ...BASE_CONFIG, baseURL: 'https://example.invalid/v1', model: 'unknown-model' },
    { reasoning: { mode: 'on', protocol: 'auto' } },
  ) as { fields: Record<string, unknown>; meta: Record<string, unknown> }
  assert.equal(unknown.meta.reasoningSent, false)
  assert.equal(unknown.fields.max_tokens, 2048, '未识别协议时不得放大预算')
  // 放大后仍受硬上限约束。
  const huge = buildRequestBody(
    { ...BASE_CONFIG, baseURL: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seed-1-6', maxTokens: 30000 },
    { reasoning: { mode: 'on', protocol: 'auto' } },
  ) as { fields: Record<string, unknown> }
  assert.equal(huge.fields.max_tokens, 32768, '放大不得突破输出硬上限')
})

check('输出预算按真实窗口自适应夹取，并判定是否已被输入饿死', () => {
  // 窗口充足：预算原样保留，绝不因为「有窗口」就凭空收紧。
  const roomy = resolveOutputBudget({ requested: 4096, contextWindow: 32768, estimatedInput: 8000 })
  assert.equal(roomy.budget, 4096)
  assert.equal(roomy.capped, false)
  assert.equal(roomy.starved, false)
  assert.equal(roomy.headroom, 32768 - 8000 - 4096)
  // 输入把窗口挤满：与 pi-ai 同口径夹到 1，并标记 starved —— 这才是「调大输出没用」的情形。
  const starved = resolveOutputBudget({ requested: 4096, contextWindow: 8000, estimatedInput: 6000 })
  assert.equal(starved.budget, 1, '必须能复现 pi-ai 的 1 token 夹取')
  assert.equal(starved.capped, true)
  assert.equal(starved.starved, true)
  // 窗口未知：一律原样返回，不做任何猜测。
  const unknown = resolveOutputBudget({ requested: 2048 })
  assert.equal(unknown.budget, 2048)
  assert.equal(unknown.headroom, null)
  assert.equal(unknown.starved, false)
})

// ---------------------------------------------------------------------------
// 7) AgentPatch v1 normalize 校验闸真跑（§5）
// ---------------------------------------------------------------------------
const normalizeModule = await loadBundle('../src/application/ai/patch/normalizeAgentPatch.ts')
const normalizeAgentPatch = normalizeModule.normalizeAgentPatch as (raw: unknown) => Record<string, unknown>
const dryRunModule = await loadBundle('../src/application/ai/patch/dryRunAgentPatch.ts')
const dryRunAgentPatch = dryRunModule.dryRunAgentPatch as (
  patch: unknown, snapshot: unknown, options?: unknown,
) => Record<string, unknown>
const computeSnapshotDigest = dryRunModule.computeSnapshotDigest as (snapshot: unknown) => string
const commitModule = await loadBundle('../src/application/ai/patch/commitAgentPatch.ts')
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
const legalSketch = {
  blocks: [{
    type: 'sketch',
    props: {
      width: 960, height: 600,
      elements: [
        { type: 'rect', x: 10, y: 10, w: 120, h: 60 },
        { type: 'arrow', x: 140, y: 40, w: 80, h: 0, points: [[0, 0], [80, 0]] },
        { type: 'text', x: 20, y: 90, w: 120, h: 30, text: '开始' },
      ],
    },
  }],
}
const sketchOp = (content: unknown, extra: Record<string, unknown> = {}) => ({
  op: 'sketch.create', roomPath: 'kb/room-a', title: '新画板', content, ...extra,
})
// 写链路下游（buildDocumentWrite / commit）拿到的永远是 normalize 之后的 content，
// 断言里也必须用这一份，否则会测出「真实链路根本不会出现」的载荷形态。
const legalSketchContent = (normalizeAgentPatch(makePatch([sketchOp(legalSketch)])) as {
  ops: Array<{ content: never }>
}).ops[0].content

const sketchTypesModule = await loadBundle('../src/features/documents/SketchDocument/sketchDocumentTypes.ts')
const sketchSceneVersion = sketchTypesModule.sketchSceneVersion as (content: unknown) => number

check('Sketch 写入闸：缺 id 自动补确定性 id，重复 normalize 结果一致（不抖动版本号）', () => {
  // 关键：normalize 自己绝不补随机 id（随机 id ⇒ 每次读盘版本号都变 ⇒ 每次重绘），
  // 补 id 是 AI 写入层的责任，且必须是确定性的。
  const first = normalizeAgentPatch(makePatch([sketchOp(legalSketch)])) as {
    ops: Array<{ content: { blocks: Array<{ id: string; props: { elements: Array<{ id: string; rev: number }> } }> } }>
  }
  const second = normalizeAgentPatch(makePatch([sketchOp(legalSketch)]))
  // 刻意**不**比整份对象：normalize 会把 metadata.createdAt / updatedAt 写成 Date.now()，
  // 两次调用跨毫秒就不逐字相同。真正必须稳定的是场景版本号与元素 (id, rev) ——
  // 版本号抖动 = 每次读盘都重绘，这才是要防的东西。
  const versionOf = (patch: typeof first) => sketchSceneVersion(patch.ops[0].content as never)
  assert.equal(versionOf(first), versionOf(second), '两次 normalize 的场景版本号必须一致')
  assert.deepEqual(
    first.ops[0].content.blocks[0].props.elements.map((e) => [e.id, e.rev]),
    second.ops[0].content.blocks[0].props.elements.map((e) => [e.id, e.rev]),
    '元素 (id, rev) 必须逐字稳定',
  )
  const block0 = first.ops[0].content.blocks[0]
  assert.equal(block0.id, 'ai-blk-0')
  assert.deepEqual(block0.props.elements.map((e) => e.id), ['ai-el-0', 'ai-el-1', 'ai-el-2'])
  assert.ok(block0.props.elements.every((e) => Number.isInteger(e.rev)), 'rev 必须是内容哈希整数')
})
check('Sketch 写入闸：元素被丢弃 / 空画板 / 版本不符一律 sketch_invalid，绝不静默少画', () => {
  // sketch 的 normalize 是「丢弃而非抛错」语义；AI 写入层必须把它升级成硬失败，
  // 否则「模型画 5 个、只落盘 3 个」在预览里完全看不出来。
  const withElements = (elements: unknown[]) => ({ blocks: [{ type: 'sketch', props: { elements } }] })
  const rect = { type: 'rect', x: 0, y: 0, w: 10, h: 10 }
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([sketchOp(
    withElements([rect, { ...rect, id: 'dup', type: 'polygon' }]),
  )]))), 'sketch_invalid', '未知类型必须拒绝')
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([sketchOp(
    withElements([{ ...rect, id: 'a' }, { ...rect, id: 'a' }]),
  )]))), 'sketch_invalid', 'id 重复必须拒绝')
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([sketchOp(
    withElements([{ id: 'l1', type: 'line', x: 0, y: 0, points: [[0, 0]] }]),
  )]))), 'sketch_invalid', '点数不足 2 个必须拒绝')
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([sketchOp(
    withElements([]),
  )]))), 'sketch_invalid', '空画板等同清空，破坏性操作不开放')
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([sketchOp(
    { ...legalSketch, version: 2 },
  )]))), 'sketch_invalid', '版本不符必须拒绝')
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([sketchOp('not-an-object')]))), 'sketch_invalid')
})
check('Sketch 写入闸：sketch.update 只认 documentId 与 content，不接受 roomPath', () => {
  const ok = normalizeAgentPatch(makePatch([
    { op: 'sketch.update', documentId: 'doc-1', content: legalSketch, roomPath: 'kb/evil' },
  ])) as { ops: Array<Record<string, unknown>> }
  assert.equal('roomPath' in ok.ops[0], false)
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([
    { op: 'sketch.update', content: legalSketch },
  ]))), 'schema_invalid')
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
  id: string, args: Record<string, unknown>, runtime?: unknown,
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
  assert.equal(wiredToolIds.length, 21)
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
check('sketch.generate 四处同源（目录 / schema / 注册表 / handler），且 schema 严格不误杀', () => {
  assert.ok(catalogIds.includes('sketch.generate'))
  const entry = catalog.find((item) => item.id === 'sketch.generate')
  assert.equal(entry?.status, 'wired')
  assert.equal(entry?.kind, 'write')
  assert.equal(entry?.permission, 'suggest')
  assert.ok(toolSchemaIds.includes('sketch.generate'))
  assert.ok(wiredToolIds.includes('sketch.generate'))
  assert.equal((handlersModule.isWriteToolId as (id: string) => boolean)('sketch.generate'), true)
  assert.equal(functionNameToToolId('sketch_generate'), 'sketch.generate')
  // pi 的 validateToolArguments() 按 TOOL_SCHEMAS 严格校验；OBJ 是 additionalProperties:false，
  // 漏声明任一字段都会让写工具直接失败、写闸门永不触发、主 loop 空转到轮次上限。
  const exported = exportToolSchemas(['sketch.generate'])[0]
  assert.equal(exported.function.name, 'sketch_generate')
  const parameters = exported.function.parameters as {
    required?: string[]
    properties: {
      content: {
        required?: string[]
        additionalProperties: boolean
        properties: {
          blocks: {
            maxItems: number
            items: {
              required?: string[]
              properties: { props: { required?: string[]; properties: { elements: { maxItems: number; items: { additionalProperties: boolean; required?: string[] } } } } }
            }
          }
        }
      }
    }
  }
  assert.deepEqual(parameters.required, ['content'])
  const content = parameters.properties.content
  assert.deepEqual(content.required, ['blocks'])
  assert.equal(content.properties.blocks.maxItems, 1)
  const blockItem = content.properties.blocks.items
  assert.deepEqual(blockItem.required, ['type', 'props'])
  assert.deepEqual(blockItem.properties.props.required, ['elements'])
  const element = blockItem.properties.props.properties.elements.items
  assert.equal(element.additionalProperties, false)
  assert.deepEqual(element.required, ['type', 'x', 'y'])
  // schema 层刻意比 normalize 的 2000 更严：AI 写整篇 JSON，元素数就是 token 成本，
  // 放到 2000 只会让模型截断出半张画板，而半张画板会被判「元素被丢弃」直接拒绝。
  assert.equal(blockItem.properties.props.properties.elements.maxItems, 500)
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
  assert.equal(schemas.length, 21)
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
check('默认 orchestrator 开放 21 个已接入工具（含 kb.ask / agent.delegate / card.html / plan.update / skill.read）且不再声明「不能修改」', () => {
  const block = agentStoreSource.match(/const DEFAULT_TOOL_IDS = \[([\s\S]*?)\]/)
  assert.ok(block, '缺少 DEFAULT_TOOL_IDS')
  const ids = [...(block?.[1] ?? '').matchAll(/'([^']+)'/g)].map((match) => match[1]).sort()
  assert.deepEqual(ids, [...wiredToolIds].sort())
  assert.ok(!agentStoreSource.includes('不能执行任何修改操作'))
})

check('pi 工具白名单：noTools:all + tools 显式白名单 + renderer 二次校验', () => {
  assert.ok(piHostSource.includes("noTools: 'all'"), 'pi 内置工具必须全关')
  assert.ok(/tools: (deferHeavyTools \? \[\.\.\.names, 'tool_search'\] : names)/.test(piHostSource), '工具白名单必须按开关决定是否带 tool_search')
  assert.ok(piHostSource.includes('customTools: tools'))
  assert.ok(piHostSource.includes('allowed.has(name)'), '主进程按 renderer 下发的白名单过滤')
  assert.ok(piToolEndpointSource.includes('setPiToolAllowlist'))
  assert.ok(piToolEndpointSource.includes('allowedIds'))
})
check('SSE / tool_calls 分片解析交给 pi-ai，产品侧不再有第二套解析器', () => {
  assert.ok(!piHostSource.includes('mergeToolCallDeltas'))
  assert.ok(!piHostSource.includes('flushFrame'))
  assert.ok(!preloadSource.includes("'ai:chat:chunk'"))
  assert.ok(piHostSource.includes("api: 'openai-completions'"))
  assert.ok(piHostSource.includes('session.subscribe((event) => forwardEvent(run, event))'))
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
check('写工具映射：10 类 op 全部结构化产出，不解析自由文本', () => {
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
    ['sketch.generate', { documentId: 'd1', content: legalSketchContent }, 'sketch.update'],
    ['sketch.generate', { roomPath: 'KB/A', title: '新画板', content: legalSketchContent }, 'sketch.create'],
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
const docWriteModule = await loadBundle('../src/application/ai/patch/documentWrite.ts')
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
const rawSketch = {
  schema: 'topomind.sketch-document', version: 1, title: '旧画板',
  blocks: [{
    id: 'blk-1', type: 'sketch',
    props: { width: 960, height: 600, background: '#ffffff', gridSize: 0, elements: [] },
  }],
  metadata: { createdAt: 1, updatedAt: 1 },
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
check('sketch.update 纯变换：写 kind=sketch，标题以磁盘为准，保留 generatedBy=ai', () => {
  const states = makeDocStates(rawSketch, { type: 'sketch' })
  const built = buildDocumentWrite(
    { op: 'sketch.update', documentId: 'doc-1', content: { ...legalSketchContent, title: '未命名画板' } },
    '0:sketch.update', states, 'kb/room-a', 0, 'task-001',
  )
  const content = built.write.content as Record<string, unknown>
  assert.equal(built.write.kind, 'sketch')
  assert.equal(content.schema, 'topomind.sketch-document')
  // AI 载荷里的标题常是「未命名画板」；覆盖成磁盘标题才不会让节点名与内容对不上。
  assert.equal(content.title, '文档一')
  assert.equal((content.metadata as Record<string, unknown>).generatedBy, 'ai')
  assert.equal(built.write.baseDigest, (states as Record<string, { digest: string }>)['doc-1'].digest)
  assert.equal(built.affectedCount, 3)
})
check('sketch.create 纯变换：kind=sketch-create、空摘要、容器路径，且不重跑 normalize 抹掉 ai 标记', () => {
  const built = buildDocumentWrite(
    { op: 'sketch.create', roomPath: 'kb/room-a', title: '新画板', content: legalSketchContent },
    '0:sketch.create', {}, 'kb/room-a', 0, 'task-001',
  )
  assert.equal(built.write.kind, 'sketch-create')
  assert.equal(built.write.baseDigest, '')
  assert.ok(String(built.write.cardPath).startsWith('kb/room-a/agent-n-'))
  // 回归：这里若再跑一次 normalizeSketchDocumentContent，generatedBy 会被抹掉。
  assert.equal((built.write.content as Record<string, unknown>).metadata !== undefined, true)
  assert.equal(((built.write.content as Record<string, unknown>).metadata as Record<string, unknown>).generatedBy, 'ai')
  assert.equal(built.affectedCount, 1)
})
check('sketch op 目标类型必须匹配：smart 文档拒绝 sketch.update', () => {
  const codeOf = (states: unknown) => {
    try {
      buildDocumentWrite(
        { op: 'sketch.update', documentId: 'doc-1', content: legalSketchContent },
        '0:sketch.update', states, 'kb/room-a', 0, 'task-001',
      )
      return 'no-throw'
    } catch (error) { return String((error as { code?: string }).code ?? 'unknown') }
  }
  assert.equal(codeOf(makeDocStates()), 'document_target_invalid')
  assert.equal(codeOf(makeDocStates(rawSketch, { type: 'sketch', dirty: true })), 'document_dirty')
  assert.equal(codeOf({}), 'target_not_found')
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
  deleted: string[]
  setNodes: () => number
  state: { nodes: Array<Record<string, unknown>> }
}
function makeDocHarness(options: {
  content?: unknown
  mutateContent?: (content: unknown) => unknown
  dirty?: boolean
  failWriteOn?: (info: { call: number; documentId: string }) => boolean
  failSetNodes?: boolean
  failFlush?: boolean
  flushFailureIsFatal?: boolean
} = {}): DocHarness {
  const nodes = makeNodes()
  const state = { nodes: nodes as Array<Record<string, unknown>>, edges: makeEdges(), historyRevision: 0 }
  const writes: Array<{ cardPath: string; documentId: string; content: unknown }> = []
  const published: string[] = []
  const created: string[] = []
  const deleted: string[] = []
  let setNodesCount = 0
  let writeCalls = 0
  let diskContent: unknown = options.content ?? rawSmartDoc(BASE_BLOCKS)
  if (options.mutateContent) diskContent = options.mutateContent(diskContent)
  const documentStorage = {
    resolveDocumentById: async (docId: string) => ({
      status: 'ok', cardPath: 'kb/room-a/card-1', title: '文档一',
      type: docId === 'doc-cs' ? 'cardspec' : 'smart',
    }),
    readTopoDocument: async () => diskContent,
    writeTopoDocument: async (cardPath: string, documentId: string, content: unknown) => {
      writeCalls += 1
      if (options.failWriteOn?.({ call: writeCalls, documentId })) throw new Error('模拟写盘失败')
      writes.push({ cardPath, documentId, content })
      diskContent = content
    },
    createTopoDocument: async (cardPath: string, input: { type: string; title: string }) => {
      created.push(`${cardPath}:${input.type}:${input.title}`)
      return { id: 'doc-new-9527' }
    },
    renameTopoDocument: async () => ({}),
    deleteTopoDocument: async (_cardPath: string, documentId: string) => {
      deleted.push(documentId)
    },
  }
  const storeApi = {
    getState: () => state,
    setNodes: (next: unknown) => {
      if (options.failSetNodes) throw new Error('模拟图事务失败')
      state.nodes = next as Array<Record<string, unknown>>; setNodesCount += 1
    },
    setEdges: () => {},
    temporal: {
      getState: () => ({ pause: () => {}, resume: () => {}, pastStates: [], futureStates: [] }),
      setState: () => {},
    },
  }
  const api = createWorkspaceApi({
    storeApi, roomPath: 'kb/room-a', roomRev: 7, documents: DOCUMENTS,
    dirPath: 'kb/room-a', buildMeta: () => ({}),
    ...(options.flushFailureIsFatal ? { flushFailureIsFatal: true } : {}),
    ...(options.failFlush
      ? { storage: { flushGraphSave: async () => { throw new Error('模拟图落盘失败') } } }
      : {}),
    documentStorage,
    documentBridge: {
      isDirty: () => options.dirty ?? false,
      onWritten: (id: string) => { published.push(id) },
    },
  }) as unknown as ApiLike
  return { api, writes, published, created, deleted, setNodes: () => setNodesCount, state }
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

await checkAsync('commit 真跑：sketch.create 建文档 + 建 containerType=sketch 容器节点', async () => {
  const h = makeDocHarness()
  const { patch, plan } = runPlanWithDocs(h, [
    { op: 'sketch.create', roomPath: 'kb/room-a', title: '新画板', content: legalSketchContent },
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
  // 容器类型必须与写入载荷一致：写 sketch 却挂 cardspec 容器，节点会永远空白。
  assert.deepEqual((container?.data as Record<string, unknown>).container, {
    type: 'sketch', documentId: 'doc-new-9527',
  })
  const written = h.writes[0].content as Record<string, unknown>
  assert.equal(written.schema, 'topomind.sketch-document')
  assert.equal(((written.metadata as Record<string, unknown>).generatedBy), 'ai')
})

await checkAsync('commit 真跑：文档阶段中途写盘失败 → 已写文档整批回滚、未广播新内容', async () => {
  const h = makeDocHarness({ failWriteOn: ({ call }) => call === 2 })
  const { patch, plan } = runPlanWithDocs(h, [
    { op: 'document.insert_blocks', documentId: 'doc-1', blocks: [{ type: 'paragraph', text: '第一批' }] },
    { op: 'document.insert_blocks', documentId: 'doc-1', blocks: [{ type: 'paragraph', text: '第二批' }] },
  ], makeDocStates())
  assert.equal(plan.items[0].status, 'ready')
  assert.equal(plan.items[1].status, 'ready')
  const result = await commitAgentPatch(
    patch, plan, plan.items.map((item) => item.opId), h.api,
  ) as { ok: boolean; appliedOpIds: string[]; issues: Array<{ code: string; message: string }> }
  assert.equal(result.ok, false)
  assert.deepEqual(result.appliedOpIds, [])
  assert.ok(result.issues.some((issue) => issue.message.includes('模拟写盘失败')), '必须暴露真实失败原因')
  // 第 1 次真实写入成功、第 2 次写失败、第 3 次为回滚写回旧内容（逆序恢复）。
  assert.equal(h.writes.length, 2)
  assert.equal(h.writes[0].documentId, 'doc-1')
  assert.deepEqual(h.writes[1].content, rawSmartDoc(BASE_BLOCKS), '失败后必须写回提交前旧内容')
  assert.deepEqual(h.published, [], '整批失败时不得广播任何新内容')
  assert.equal(h.setNodes(), 0)
})
await checkAsync('commit 真跑：cardspec.create 写正文失败 → 新建文档删除入回收站（零残留）', async () => {
  const h = makeDocHarness({ failWriteOn: ({ call }) => call === 1 })
  const { patch, plan } = runPlanWithDocs(h, [
    { op: 'cardspec.create', roomPath: 'kb/room-a', title: '失败卡片', spec: legalSpec },
  ], {})
  assert.equal(plan.items[0].status, 'ready')
  const result = await commitAgentPatch(patch, plan, [plan.items[0].opId], h.api) as {
    ok: boolean; issues: Array<{ code: string }>
  }
  assert.equal(result.ok, false)
  assert.equal(result.issues[0]?.code, 'cardspec_create_failed')
  assert.equal(h.created.length, 1)
  assert.deepEqual(h.deleted, ['doc-new-9527'], '新建文档必须随整批回滚删除')
  assert.equal(h.writes.length, 0, '正文从未落盘成功')
  assert.equal(h.setNodes(), 0, '图不得出现容器节点')
  assert.deepEqual(h.published, [])
})
await checkAsync('commit 真跑：图阶段失败 → 已写入文档整批回滚并广播旧内容', async () => {
  const h = makeDocHarness({ failSetNodes: true })
  const { patch, plan } = runPlanWithDocs(h, [
    { op: 'document.insert_blocks', documentId: 'doc-1', blocks: [{ type: 'paragraph', text: 'AI 新增' }] },
    { op: 'node.rename', nodeId: 'n1', title: '改名' },
  ], makeDocStates())
  assert.equal(plan.items[0].status, 'ready')
  assert.equal(plan.items[1].status, 'ready')
  const result = await commitAgentPatch(
    patch, plan, plan.items.map((item) => item.opId), h.api,
  ) as { ok: boolean; appliedOpIds: string[]; issues: Array<{ code: string; message: string }> }
  assert.equal(result.ok, false)
  assert.deepEqual(result.appliedOpIds, [])
  assert.equal(result.issues[0]?.code, 'commit_failed')
  assert.ok(result.issues[0]?.message.includes('已回滚已写入的 1 篇文档'))
  // 文档：先写新内容并广播，图失败后再写回旧内容并再广播旧内容（右栏 / 预览同步退回）。
  assert.equal(h.writes.length, 2)
  assert.deepEqual(h.writes[1].content, rawSmartDoc(BASE_BLOCKS))
  assert.deepEqual(h.published, ['doc-1', 'doc-1'])
  assert.equal(h.setNodes(), 0)
})
await checkAsync('commit 真跑：主进程端口 flush 落盘失败视为提交失败，并回滚已写文档', async () => {
  const h = makeDocHarness({ failFlush: true, flushFailureIsFatal: true })
  const { patch, plan } = runPlanWithDocs(h, [
    { op: 'document.insert_blocks', documentId: 'doc-1', blocks: [{ type: 'paragraph', text: 'AI 新增' }] },
    { op: 'node.rename', nodeId: 'n1', title: '改名' },
  ], makeDocStates())
  assert.equal(plan.items[0].status, 'ready')
  assert.equal(plan.items[1].status, 'ready')
  const result = await commitAgentPatch(
    patch, plan, plan.items.map((item) => item.opId), h.api,
  ) as { ok: boolean; appliedOpIds: string[]; issues: Array<{ code: string; message: string }> }
  assert.equal(result.ok, false, 'flush 失败必须返回 ok:false，绝不报告成功')
  assert.deepEqual(result.appliedOpIds, [])
  assert.equal(result.issues[0]?.code, 'commit_failed')
  assert.ok(result.issues[0]?.message.includes('模拟图落盘失败'))
  // 文档先写新内容并广播，flush 失败后整批回滚并再次广播旧内容。
  assert.equal(h.writes.length, 2)
  assert.deepEqual(h.writes[1].content, rawSmartDoc(BASE_BLOCKS))
  assert.deepEqual(h.published, ['doc-1', 'doc-1'])
})
await checkAsync('commit 真跑：提交成功后释放撤销检查点（快照不跨批次滞留）', async () => {
  const h = makeDocHarness()
  const { patch, plan } = runPlanWithDocs(h, [
    { op: 'document.insert_blocks', documentId: 'doc-1', blocks: [{ type: 'paragraph', text: 'AI 新增' }] },
  ], makeDocStates())
  const result = await commitAgentPatch(patch, plan, [plan.items[0].opId], h.api) as { ok: boolean }
  assert.equal(result.ok, true)
  const rollback = await h.api.rollbackDocumentWrites()
  assert.equal(rollback.rolledBack, 0, '成功提交后检查点必须已释放，回滚不得再改盘')
  assert.equal(h.writes.length, 1, '不得产生额外回写')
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
check('S3 子调用工具子集：8 个已接入只读工具（含 kb.ask / skill.read），无调度元工具 / 无写工具', () => {
  assert.equal(subAgentToolIds.length, 8)
  assert.ok(!subAgentToolIds.includes('agent.delegate'))
  assert.ok(subAgentToolIds.includes('kb.ask'))
  for (const id of subAgentToolIds) {
    const entry = catalog.find((item) => item.id === id)
    assert.equal(entry?.status, 'wired', `${id} 不是 wired`)
    assert.equal(entry?.permission, 'read-only', `${id} 不是只读`)
  }
  assert.deepEqual(
    [...subAgentToolIds].sort(),
    readToolIds.filter((id) => id !== 'agent.delegate' && id !== 'plan.update').sort(),
    '子调用工具集必须等于已实现读工具去掉两个调度元工具',
  )
  assert.ok(!subAgentToolIds.includes('plan.update'), '子委托的计划不得出现在主会话进度条上')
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
// 主进程已按域拆分到 electron/app/* 与 electron/ipc/*，断言读聚合源码（scripts/lib/electron-sources.mjs）。
const mainSource = stripComments(readMainProcessSource())
const aiBackendSource = stripComments(await readText('../src/core/ai-backend.ts'))
const panelSource = stripComments(await readText('../src/features/ai-agent/AgentPanel.tsx'))
const actionsSource = stripComments(await readText('../src/features/ai-agent/AgentPanel.parts/useAgentPanelActions.ts'))
// Phase 3：systemPrompt 分层装配（withToolSearchHint / withMemorySection）迁入 ContextAssembler，
// 面板经 assembleContext 产出最终提示词与本轮 ContextManifest。
const contextAssemblerSource = stripComments(await readText('../src/features/ai-agent/model/contextAssembler.ts'))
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
check('S3 主任务停止 / 超时按 run 级联 abort 在途子会话，预算只重置本 run', () => {
  assert.ok(actionsSource.includes('abortDelegationsForRun(taskId)'))
  assert.ok(actionsSource.includes('resetDelegationBudget(baseTaskId)'))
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
const sessionResetSource = stripComments(await readText('../src/application/session/resetClientSession.ts'))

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
  title: '知识卡片',
  components: [{ type: 'text', props: { text: '卡片组件里的可见文案 RAGCARDVISIBLE' } }],
}), 'utf8')
nodeFs.writeFileSync(nodePathMod.join(ragDocsDir, 'doc-rag-sketch.tsketch.json'), JSON.stringify({
  schema: 'topomind.sketch-document',
  version: 1,
  title: '手绘画板',
  blocks: [{
    id: 'sk1',
    type: 'sketch',
    props: {
      width: 800,
      height: 600,
      background: '#ffffff',
      gridSize: 20,
      elements: [
        { id: 'e1', type: 'text', rev: 1, x: 0, y: 0, w: 10, h: 10, stroke: '#1f2937', strokeWidth: 1, fill: 'transparent', opacity: 1, text: '画板里的手写标注 RAGSKETCHVISIBLE' },
        { id: 'e2', type: 'rect', rev: 1, x: 5, y: 5, w: 50, h: 50, stroke: '#ff0000', strokeWidth: 2, fill: '#00ff00', opacity: 1 },
      ],
    },
  }],
}), 'utf8')
nodeFs.writeFileSync(nodePathMod.join(ragDocsDir, 'doc-rag-htmlcard.thtmlcard.json'), JSON.stringify({
  schema: 'topomind.htmlcard-document',
  version: 1,
  title: 'HTML 卡片',
  html: '<div>HTMLSOURCEONLYMARKER</div>',
  summary: '卡片摘要里的可检索文字 RAGHTMLSUMMARY',
}), 'utf8')
nodeFs.writeFileSync(nodePathMod.join(ragDocsDir, 'doc-rag-draw.exdraw.json'), JSON.stringify({
  type: 'excalidraw',
  version: 2,
  title: '白板',
  elements: [
    { id: 'x1', type: 'text', text: '白板上的手写说明 RAGDRAWVISIBLE' },
    { id: 'x2', type: 'arrow', label: { text: '箭头标签 RAGDRAWLABEL' } },
  ],
}), 'utf8')
nodeFs.writeFileSync(nodePathMod.join(ragDocsDir, 'tree.json'), JSON.stringify({
  version: 2,
  documents: {
    [ragA]: { id: ragA, type: 'smart', title: '量子纠缠笔记', path: `${ragA}.tdoc.json`, parentId: null, sortOrder: 0 },
    [ragB]: { id: ragB, type: 'mindmap', title: '脑图标签', path: `${ragB}.tmind.json`, parentId: null, sortOrder: 1 },
    'doc-rag-card': { id: 'doc-rag-card', type: 'cardspec', title: '知识卡片', path: 'doc-rag-card.cardspec.json', parentId: null, sortOrder: 2 },
    'doc-rag-sketch': { id: 'doc-rag-sketch', type: 'sketch', title: '手绘画板', path: 'doc-rag-sketch.tsketch.json', parentId: null, sortOrder: 3 },
    'doc-rag-htmlcard': { id: 'doc-rag-htmlcard', type: 'htmlcard', title: 'HTML 卡片', path: 'doc-rag-htmlcard.thtmlcard.json', parentId: null, sortOrder: 4 },
    'doc-rag-draw': { id: 'doc-rag-draw', type: 'excalidraw', title: '白板', path: 'doc-rag-draw.exdraw.json', parentId: null, sortOrder: 5 },
  },
}), 'utf8')
nodeFs.writeFileSync(nodePathMod.join(ragDir, 'kbs', '契约知识库', '_graph.json'), JSON.stringify({
  children: { '节点甲': { name: '节点甲', kind: 'knowledge' } }, edges: [],
}), 'utf8')

const ragService = createAiIndexService({ getWorkDir: () => ragDir })
const ragIndexPath = nodePathMod.join(ragDir, '.topomind', 'ai-index', 'documents.json')

check('P3 索引首次问答才建：smart / mindmap / 画板 / 卡片的人可见文字都入索引，源码与颜色不入索引', () => {
  assert.equal(nodeFs.existsSync(ragIndexPath), false)
  const first = ragService.query({ question: '量子纠缠' })
  assert.equal(first.ok, true)
  assert.equal(first.meta.created, true)
  assert.equal(first.meta.rebuiltSources, 6)
  assert.equal(first.meta.totalSources, 6)
  assert.equal(first.hits[0]?.docId, ragA)
  assert.equal(first.hits[0]?.cardPath, '契约知识库/节点甲')
  assert.equal(first.hits[0]?.charRange.length, 2)
  assert.ok(first.hits[0]?.text.includes('量子纠缠'))
  // P2-2：画板 / 卡片的人可见文字现在可检索（此前整类被排除，AI 画的内容搜不到）。
  assert.equal(ragService.query({ question: 'RAGCARDVISIBLE' }).meta.noHit, false)
  assert.equal(ragService.query({ question: 'RAGSKETCHVISIBLE' }).meta.noHit, false)
  assert.equal(ragService.query({ question: 'RAGHTMLSUMMARY' }).meta.noHit, false)
  assert.equal(ragService.query({ question: 'RAGDRAWVISIBLE' }).meta.noHit, false)
  assert.equal(ragService.query({ question: 'RAGDRAWLABEL' }).meta.noHit, false)
  // 源码与样式绝不入索引：html 正文、颜色值都不是内容。
  assert.equal(ragService.query({ question: 'HTMLSOURCEONLYMARKER' }).meta.noHit, true)
  assert.equal(ragService.query({ question: 'ff0000' }).meta.noHit, true)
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
  assert.equal(healed.meta.totalSources, 6)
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

const refTypesSource = stripComments(await readText('../src/shared/ipc/ai-types.ts'))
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

check('P4-S 历史会话：pi 会话 IPC 白名单（含裸写入命令）+ pi JSONL 真源 + 恢复 / 新建 / 删除 UI', () => {
  for (const channel of ['pi:sessions:list', 'pi:sessions:get', 'pi:sessions:create', 'pi:sessions:append-user', 'pi:sessions:delete']) {
    assert.ok(preloadSource.includes(`'${channel}'`), `preload 缺少 ${channel}`)
    assert.ok(mainSource.includes(`'${channel}'`), `main 缺少 ${channel}`)
  }
  // D3 过渡已清理：整篇 upsert 通道与补写函数必须消失，只留两个窄写入命令。
  assert.ok(!preloadSource.includes("'pi:sessions:upsert'") && !mainSource.includes("'pi:sessions:upsert'"),
    'pi:sessions:upsert 整篇回写通道必须删除')
  assert.ok(piSessionStoreSource.includes('createSession') && piSessionStoreSource.includes('appendUserMessage'),
    '会话写入只保留 createSession / appendUserMessage 两个正式命令')
  assert.ok(!piSessionStoreSource.includes('appendMissingUserMessages') && !piSessionStoreSource.includes('function upsert'),
    'pi-session-store 不得残留 upsert / appendMissingUserMessages')
  assert.ok(mainSource.includes('piSessionStore'))
  assert.ok(!mainSource.includes('createAiSessionStore') && !preloadSource.includes("'ai:sessions:list'"),
    '旧 sessions.json store / 通道必须随 2B 一并删除')
  assert.ok(piSessionStoreSource.includes("const SESSION_DIR_NAME = 'pi-sessions'"))
  assert.ok(piSessionStoreSource.includes('maxSessions: 60'))
  assert.ok(piSessionStoreSource.includes('migrateFromLegacy'))
  assert.ok(piBackendSource.includes('piSessions'))
  assert.ok(sessionListSource.includes('sessionBackend'))
  assert.ok(sessionListSource.includes('sessionBackend.view('))
  assert.ok(sessionSource.includes('hydrate:'))
  // Phase 0：正文回写链路已删除，切会话只换投影不 aborts。
  assert.ok(!sessionListSource.includes('useAgentSessionStore.subscribe('))
  assert.ok(!sessionListSource.includes('buildSnapshot') && !sessionListSource.includes('scheduleSave'))
  assert.ok(!sessionListSource.includes('SAVE_MAX_WAIT_MS'))
  assert.ok(sessionListSource.includes('appendUserTurn') && sessionListSource.includes('refreshSummaries'))
  assert.ok(sessionListSource.includes('createSession') && sessionListSource.includes('appendUserMessage'))
  assert.ok(!sessionListSource.includes('persistUserTurn') && !sessionListSource.includes('sessionBackend.upsert')
    && !sessionListSource.includes('compatChain'),
    'D3 过渡（persistUserTurn / upsert 回写 / 旧索引兼容队列）必须清理干净')
  assert.ok(sessionListSource.includes('if (deletingActive) await abortCurrentRun()'))
  assert.ok(sessionListSource.includes('useAgentSessionStore.getState().hydrate('))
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
const adapterSource = stripComments(await readText('../src/features/ai-agent/pi/piEventAdapter.ts'))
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
  assert.ok(piHostSource.includes('resolveWindowForConfig'),
    'host 必须走真实窗口解析链，而不是直接用 contextBudget')
  assert.ok(!piHostSource.includes('Math.max(4096, Number(config.contextBudget) || 8000)'))
  // 语义铁律：裁剪预算永远不能当窗口。
  assert.ok(!piHostSource.includes('Number(config.contextBudget) || PI_MIN_CONTEXT_WINDOW'),
    'contextBudget（历史裁剪预算）不得再被当作 contextWindow')
  // 真实窗口不得被统一抬到下限：手填 / 网关 / 内置表给的是模型硬上限，如实采用。
  assert.ok(!piHostSource.includes('Math.max(PI_MIN_CONTEXT_WINDOW, resolved.value)'),
    '真实窗口不得被既有 32k 止血下限覆盖')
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

check('length 截断四件套：预算入口 / 思考放大 / 截断可见 / 自适应诊断', () => {
  // ① 设置页必须有 max_tokens 入口：旧版只有 Agent 设置里有，用户根本无处可调。
  assert.ok(aiSettingsSource.includes('data-tm-ai-max-tokens'), '设置页必须暴露最大输出入口')
  assert.ok(aiSettingsSource.includes('parseMaxTokens'), '必须走钳制解析，非数字沿用原值')
  assert.ok(aiSettingsSource.includes('maxTokens: parseMaxTokens(form.maxTokens, item.maxTokens)'))
  // ② 开深度思考时预算必须放大：reasoning 与正文共享 max_tokens。
  assert.ok(piRequestBuilderSource.includes('REASONING_OUTPUT_MULTIPLIER'))
  assert.ok(piRequestBuilderSource.includes('MAX_OUTPUT_TOKENS'))
  assert.ok(piRequestBuilderSource.includes('reasoningBudgetBoost'))
  // ③ 截断必须可见：有正文时也要推 truncated，并给「继续生成」。
  assert.ok(piHostSource.includes("truncated: run.lastStopReason === 'length'"))
  assert.ok(piHostSource.includes('outputBudget: run.outputBudget'))
  assert.ok(piHostSource.includes('outputStarved: budget.starved'))
  assert.ok(piTypesSource.includes('truncated?: boolean'))
  assert.ok(piEventAdapterSource.includes('truncated: Boolean(event.truncated)'))
  assert.ok(sessionSource.includes('truncation: AgentTruncation | null'))
  assert.ok(sessionSource.includes('clearTruncation'))
  assert.ok(panelSource.includes('data-tm-ai-truncation=""'))
  assert.ok(panelSource.includes('data-tm-ai-truncation-continue=""'))
  assert.ok(panelSource.includes('CONTINUE_AFTER_TRUNCATION_PROMPT'))
  // 「继续生成」必须禁止重复与重新开头，否则用户看到同一段被重讲一遍。
  assert.ok(panelSource.includes('不要重复已经写过的内容'))
  // ④ 自适应夹取只做诊断，不得覆盖 pi 自己的夹取结果。
  assert.ok(piHostSource.includes('resolveOutputBudget'))
  assert.ok(piRequestBuilderSource.includes('OUTPUT_RESERVE_TOKENS'))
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
  assert.ok(piHostSource.includes('contextWindow: window.value'),
    '窗口必须来自真实解析链，而不是直接用裁剪预算')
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
const aiTypesSource = stripComments(await readText('../src/shared/ipc/ai-types.ts'))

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
  assert.ok(piTypesSource.includes('modelId?: string'))
  assert.ok(mainSource.includes("'pi:agent:start'"))
  assert.ok(piHostSource.includes('host.keyStore.resolveModel(modelId)'))
  assert.ok(piHostSource.includes('resolveModel(modelRuntime, payload.modelId, payload.agentSnapshot, run)'))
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
  assert.ok(agentTypesDtoSource.includes('modelId?: string'))
})

// ---------------------------------------------------------------------------
// 10) htmlcard：AI 写通道（card.html）+ readHtmlCard 闸 + 静态扫描 + 回归防线
// ---------------------------------------------------------------------------
const htmlCardGuardModule = await loadBundle('../src/application/ai/patch/htmlCardGuard.ts')
const scanHtmlCardSource = htmlCardGuardModule.scanHtmlCardSource as (
  html: string,
) => { rule: string; reason: string } | null
const HTMLCARD_SCAN_RULE_IDS = htmlCardGuardModule.HTMLCARD_SCAN_RULE_IDS as string[]
const htmlCardTypesModule = await loadBundle('../src/features/documents/HtmlCardDocument/htmlCardDocumentTypes.ts')
const htmlCardLimits = htmlCardTypesModule.HTMLCARD_LIMITS as {
  maxHtml: number; maxSummary: number; maxTitle: number; maxHistory: number
}
const htmlCardContentVersion = htmlCardTypesModule.htmlCardContentVersion as (v: unknown) => number
const normalizeHtmlCardDocumentContent = htmlCardTypesModule.normalizeHtmlCardDocumentContent as (
  raw: unknown, title: string,
) => Record<string, unknown>
const htmlCardGuardSource = stripComments(await readText('../src/application/ai/patch/htmlCardGuard.ts'))

const LEGAL_HTML = '<div class="card"><style>.card{color:var(--tm-fg)}</style><p>子房间 3 个节点</p></div>'
const htmlCardOp = (content: unknown, extra: Record<string, unknown> = {}) => ({
  op: 'htmlcard.create', roomPath: 'kb/room-a', title: '新卡片', content, ...extra,
})
const legalHtmlCardContent = (normalizeAgentPatch(makePatch([
  htmlCardOp({ html: LEGAL_HTML, summary: '一句话摘要' }),
])) as { ops: Array<{ content: never }> }).ops[0].content

check('card.html 四处同源（目录 / schema / 注册表 / handler），schema 严格不误杀', () => {
  assert.ok(catalogIds.includes('card.html'))
  const entry = catalog.find((item) => item.id === 'card.html')
  assert.equal(entry?.status, 'wired')
  assert.equal(entry?.kind, 'write')
  assert.equal(entry?.permission, 'suggest')
  assert.ok(toolSchemaIds.includes('card.html'))
  assert.ok(wiredToolIds.includes('card.html'))
  assert.equal((handlersModule.isWriteToolId as (id: string) => boolean)('card.html'), true)
  assert.equal(functionNameToToolId('card_html'), 'card.html')
  // pi 的 validateToolArguments 按 TOOL_SCHEMAS 严格校验；OBJ 是 additionalProperties:false，
  // 漏声明任一字段都会让写工具直接失败、写闸门永不触发、主 loop 空转到轮次上限。
  const exported = exportToolSchemas(['card.html'])[0]
  assert.equal(exported.function.name, 'card_html')
  const parameters = exported.function.parameters as {
    required?: string[]
    additionalProperties: boolean
    properties: Record<string, { maxLength?: number }>
  }
  assert.equal(parameters.additionalProperties, false)
  assert.deepEqual([...(parameters.required ?? [])].sort(), ['html', 'summary'])
  assert.equal(parameters.properties.html?.maxLength, htmlCardLimits.maxHtml)
  assert.equal(parameters.properties.summary?.maxLength, htmlCardLimits.maxSummary)
  // 提示词规范必须真的落在 description 里：模型看不到设计文档。
  for (const token of ['window.tm', 'tm.on(\'input\'', 'data-theme', 'summary', '<script>']) {
    assert.ok(exported.function.description.includes(token), `card.html description 缺少「${token}」`)
  }
})

check('card.html 映射：给了 documentId 走 update，不给走 create；写工具不解析自由文本', () => {
  assert.equal(
    mapWriteToolToOp('card.html', { documentId: 'd1', html: LEGAL_HTML, summary: 'S' }).op,
    'htmlcard.update',
  )
  const created = mapWriteToolToOp('card.html', {
    roomPath: 'KB/A', title: '新卡片', html: LEGAL_HTML, summary: 'S', nodeId: 'n1',
  })
  assert.equal(created.op, 'htmlcard.create')
  assert.equal((created as { nodeId?: string }).nodeId, 'n1')
  // 缺必填参数必须抛错（由 executeToolCall 转成 error outcome，不中断整轮会话）。
  assert.throws(() => mapWriteToolToOp('card.html', { summary: 'S' }))
  assert.throws(() => mapWriteToolToOp('card.html', { html: LEGAL_HTML }))
})

check('card.html 是写工具：不得进子 Agent 只读子集', () => {
  assert.ok(!subAgentToolIds.includes('card.html'))
  assert.ok(!readToolIds.includes('card.html'))
})

check('readHtmlCard 硬失败：超长 / 空源码 / 缺摘要 / 摘要超长 / 版本不符 / 非对象', () => {
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([
    htmlCardOp({ html: 'x'.repeat(htmlCardLimits.maxHtml + 1), summary: 'S' }),
  ]))), 'htmlcard_invalid', '超长必须拒绝')
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([
    htmlCardOp({ html: '   ', summary: 'S' }),
  ]))), 'htmlcard_invalid', '空源码等同清空，破坏性操作不开放')
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([
    htmlCardOp({ html: LEGAL_HTML }),
  ]))), 'htmlcard_invalid', '缺摘要必须拒绝（宿主拿不到跨源 iframe 的 DOM）')
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([
    htmlCardOp({ html: LEGAL_HTML, summary: '   ' }),
  ]))), 'htmlcard_invalid', '空白摘要必须拒绝')
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([
    htmlCardOp({ html: LEGAL_HTML, summary: 'x'.repeat(htmlCardLimits.maxSummary + 1) }),
  ]))), 'htmlcard_invalid', '摘要超长必须拒绝')
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([
    htmlCardOp({ html: LEGAL_HTML, summary: 'S', version: 2 }),
  ]))), 'htmlcard_invalid', '版本不符必须拒绝')
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([
    htmlCardOp('not-an-object'),
  ]))), 'htmlcard_invalid')
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([
    htmlCardOp({ html: 42, summary: 'S' }),
  ]))), 'htmlcard_invalid', 'html 非字符串必须拒绝')
})

check('readHtmlCard 静态扫描：设计文档列的越界写法一条不漏', () => {
  // 设计文档 §9.2 的清单。命中只是「早失败」，真边界在 sandbox + CSP。
  const cases: Array<[string, string]> = [
    ['script-src', '<script src="https://cdn.example.com/x.js"></script>'],
    ['link', '<link rel="stylesheet" href="x.css">'],
    ['import-css', '<style>@import url(x.css);</style>'],
    ['iframe', '<iframe src="x"></iframe>'],
    ['object', '<object data="x"></object>'],
    ['embed', '<embed src="x">'],
    ['form', '<form action="/x"></form>'],
    ['fetch', '<script>fetch("/api")</script>'],
    ['xhr', '<script>new XMLHttpRequest()</script>'],
    ['websocket', '<script>new WebSocket("wss://x")</script>'],
    ['dynamic-import', '<script>import("./m.js")</script>'],
    ['send-beacon', '<script>navigator.sendBeacon("/x")</script>'],
    ['local-storage', '<script>localStorage.getItem("k")</script>'],
    ['session-storage', '<script>sessionStorage.getItem("k")</script>'],
    ['cookie', '<script>document.cookie</script>'],
    ['indexed-db', '<script>indexedDB.open("db")</script>'],
    ['window-parent', '<script>window.parent.postMessage(1, "*")</script>'],
    ['window-top', '<script>window.top.location</script>'],
    ['parent', '<script>parent.document</script>'],
    ['top', '<script>top.document</script>'],
    ['alert', '<script>alert(1)</script>'],
    ['confirm', '<script>confirm(1)</script>'],
    ['prompt', '<script>prompt(1)</script>'],
    ['url-external', '<style>.a{background:url(https://example.com/a.png)}</style>'],
  ]
  for (const [rule, html] of cases) {
    const hit = scanHtmlCardSource(html)
    assert.ok(hit, `未命中越界写法: ${html}`)
    assert.equal(hit?.rule, rule, `${html} 命中规则不符`)
    assert.equal(
      errorCode(() => normalizeAgentPatch(makePatch([htmlCardOp({ html, summary: 'S' })]))),
      'htmlcard_invalid',
      `${html} 必须被 readHtmlCard 拒绝`,
    )
  }
  assert.equal(cases.length, HTMLCARD_SCAN_RULE_IDS.length, '规则 id 全集必须与用例一一对应')
})

check('readHtmlCard 不误杀：data: / blob: 内联资源与普通标识符前缀都放行', () => {
  const safe = [
    '<style>.a{background:url(data:image/png;base64,AAA)}</style>',
    '<style>.a{background:url("blob:abc")}</style>',
    '<script>const myLocalStorage = 1; const stop = 2; const parentNode = 3;</script>',
    '<div style="margin-top:8px">ok</div>',
    '<p>这段文字里出现了 fetch 这个词，但没有括号</p>',
  ]
  for (const html of safe) {
    assert.equal(scanHtmlCardSource(html), null, `误杀: ${html}`)
    assert.equal(
      errorCode(() => normalizeAgentPatch(makePatch([htmlCardOp({ html, summary: 'S' })]))),
      'no-throw',
      `误杀: ${html}`,
    )
  }
})

check('htmlcard 载荷确定性：同一份输入两次 normalize 完全一致（否则 baseDigest 预校验会随机失败）', () => {
  const first = normalizeAgentPatch(makePatch([htmlCardOp({ html: LEGAL_HTML, summary: 'S' })]))
  const second = normalizeAgentPatch(makePatch([htmlCardOp({ html: LEGAL_HTML, summary: 'S' })]))
  assert.deepEqual(first, second)
  const content = (first as { ops: Array<{ content: Record<string, unknown> }> }).ops[0].content
  assert.equal(content.schema, 'topomind.htmlcard-document')
  assert.equal(content.version, 1)
  assert.equal(content.html, LEGAL_HTML)
  assert.equal(content.summary, 'S')
  // 缺失时间戳必须省略字段，绝不能用 Date.now() 补。
  assert.equal('createdAt' in (content.metadata as Record<string, unknown>), false)
  assert.equal('updatedAt' in (content.metadata as Record<string, unknown>), false)
  // 内容版本只覆盖 html + summary：改标题不该让 iframe 重挂。
  const renamed = { ...content, title: '另一个标题' }
  assert.equal(htmlCardContentVersion(content), htmlCardContentVersion(renamed))
  const changed = { ...content, summary: '别的摘要' }
  assert.notEqual(htmlCardContentVersion(content), htmlCardContentVersion(changed))
  // normalize 自身不截断 html（截断等于把模型写的源码改成半截坏文档）。
  const oversized = 'x'.repeat(htmlCardLimits.maxHtml + 10)
  assert.equal(
    (normalizeHtmlCardDocumentContent({ version: 1, html: oversized, summary: 'S' }, 'T') as { html: string }).html.length,
    oversized.length,
  )
})

check('htmlcard.update 只认 documentId 与 content，不接受 roomPath / title', () => {
  const ok = normalizeAgentPatch(makePatch([
    {
      op: 'htmlcard.update', documentId: 'doc-1',
      content: { html: LEGAL_HTML, summary: 'S' },
      roomPath: 'kb/evil', title: '覆盖标题',
    },
  ])) as { ops: Array<Record<string, unknown>> }
  assert.equal('roomPath' in ok.ops[0], false)
  assert.equal('title' in ok.ops[0], false)
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([
    { op: 'htmlcard.update', content: { html: LEGAL_HTML, summary: 'S' } },
  ]))), 'schema_invalid')
})

check('htmlcard.create 纯变换：kind=htmlcard-create、空摘要、容器路径，且保留 generatedBy=ai', () => {
  const built = buildDocumentWrite(
    { op: 'htmlcard.create', roomPath: 'kb/room-a', title: '新卡片', content: legalHtmlCardContent },
    '0:htmlcard.create', {}, 'kb/room-a', 0, 'task-001',
  )
  assert.equal(built.write.kind, 'htmlcard-create')
  assert.equal(built.write.baseDigest, '')
  assert.ok(String(built.write.cardPath).startsWith('kb/room-a/agent-n-'))
  const content = built.write.content as Record<string, unknown>
  assert.equal(content.schema, 'topomind.htmlcard-document')
  assert.equal((content.metadata as Record<string, unknown>).generatedBy, 'ai')
  assert.equal(built.affectedCount, 1)
})

check('htmlcard.update 纯变换：kind=htmlcard，标题以磁盘为准，保留 generatedBy=ai', () => {
  const previous = {
    schema: 'topomind.htmlcard-document', version: 1, title: '文档一',
    html: '<p>旧</p>', summary: '旧摘要',
    metadata: { createdAt: 1, updatedAt: 1, generatedBy: 'user' },
  }
  const states = makeDocStates(previous, { type: 'htmlcard' })
  const built = buildDocumentWrite(
    { op: 'htmlcard.update', documentId: 'doc-1', content: legalHtmlCardContent },
    '0:htmlcard.update', states, 'kb/room-a', 0, 'task-001',
  )
  const content = built.write.content as Record<string, unknown>
  assert.equal(built.write.kind, 'htmlcard')
  // AI 载荷里的标题来自 create 时的兜底值，与磁盘标题不同；必须被磁盘标题覆盖，
  // 否则右栏 / 节点名会与内容对不上。
  assert.notEqual((legalHtmlCardContent as unknown as { title: string }).title, '文档一')
  assert.equal(content.title, '文档一')
  assert.equal((content.metadata as Record<string, unknown>).generatedBy, 'ai')
  assert.equal(built.write.baseDigest, (states as Record<string, { digest: string }>)['doc-1'].digest)
})

check('htmlcard op 目标类型必须匹配：smart 文档拒绝 htmlcard.update', () => {
  const codeOf = (states: unknown) => {
    try {
      buildDocumentWrite(
        { op: 'htmlcard.update', documentId: 'doc-1', content: legalHtmlCardContent },
        '0:htmlcard.update', states, 'kb/room-a', 0, 'task-001',
      )
      return 'no-throw'
    } catch (error) { return String((error as { code?: string }).code ?? 'unknown') }
  }
  assert.equal(codeOf(makeDocStates()), 'document_target_invalid')
  assert.equal(codeOf({}), 'target_not_found')
})

await checkAsync('commit 真跑：htmlcard.create 建文档 + 建 containerType=htmlcard 容器节点', async () => {
  const h = makeDocHarness()
  const { patch, plan } = runPlanWithDocs(h, [
    { op: 'htmlcard.create', roomPath: 'kb/room-a', title: '新卡片', content: legalHtmlCardContent },
  ], {})
  assert.equal(plan.items[0].status, 'ready')
  const result = await commitAgentPatch(patch, plan, [plan.items[0].opId], h.api) as {
    ok: boolean; undoSteps: number
  }
  assert.equal(result.ok, true)
  assert.equal(result.undoSteps, 1)
  assert.equal(h.created.length, 1)
  assert.ok(h.created[0].endsWith(':htmlcard:新卡片'), `创建类型不符: ${h.created[0]}`)
  assert.equal(h.writes.length, 1)
  assert.equal(h.writes[0].documentId, 'doc-new-9527')
  const container = h.state.nodes.find((node) => node.id === String(
    (plan.items[0] as unknown as { documentWrite?: { nodeId?: string } }).documentWrite?.nodeId,
  ))
  assert.ok(container, '应新建容器节点')
  // 容器类型必须与写入载荷一致：写 htmlcard 却挂 cardspec 容器，节点会永远空白。
  assert.deepEqual((container?.data as Record<string, unknown>).container, {
    type: 'htmlcard', documentId: 'doc-new-9527',
  })
  const written = h.writes[0].content as Record<string, unknown>
  assert.equal(written.schema, 'topomind.htmlcard-document')
  assert.equal((written.metadata as Record<string, unknown>).generatedBy, 'ai')
})

check('htmlcard 回归防线：CardSpec 仍拒绝 html 组件，node.template 仍拒绝样式载荷', () => {
  // 设计文档 §10.2：html 卡片是「新开一条独立通道」，不是放宽既有校验。
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([
    { op: 'cardspec.update', documentId: 'doc-1', spec: { ...legalSpec, components: [{ id: 'c1', type: 'html', props: {} }] } },
  ]))), 'cardspec_invalid')
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([
    { op: 'cardspec.update', documentId: 'doc-1', spec: { ...legalSpec, components: [{ id: 'c1', type: 'text', props: { text: 'https://evil.example.com' } }] } },
  ]))), 'cardspec_invalid')
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([
    { op: 'node.template', nodeIds: ['n1'], patch: { headerColor: '#ff0000' } },
  ]))), 'schema_invalid')
  assert.equal(errorCode(() => normalizeAgentPatch(makePatch([
    { op: 'node.template', nodeIds: ['n1'], templateId: '../evil' },
  ]))), 'id_invalid')
})

check('静态扫描模块是纯函数：无 import、无动态求值、无 IO', () => {
  // 刻意不断言「不出现 document. / window. / fetch(」：本模块的**拒绝原因文案**里
  // 就写着 `document.cookie` / `window.parent` / `fetch()`（模型要照着改），
  // 那是字符串字面量而不是调用。真正要防的是「模块自己去碰运行时」。
  assert.ok(!/^\s*import\s/m.test(htmlCardGuardSource), '不得 import 任何模块')
  assert.ok(!/\beval\s*\(/.test(htmlCardGuardSource))
  assert.ok(!htmlCardGuardSource.includes('new Function'))
  assert.ok(!htmlCardGuardSource.includes('electronAPI'))
  assert.ok(!htmlCardGuardSource.includes('require('))
})

// ── 原地修改链路（2026-12-16）：nodeId 必须能解析成 update，且不得产出重复节点 ──
const htmlCardTargetModule = await loadBundle('../src/application/ai/patch/htmlCardTarget.ts')
const resolveHtmlCardDocumentId = htmlCardTargetModule.resolveHtmlCardDocumentId as (
  snapshot: unknown, nodeId: string,
) => string | null
const snapshotHasNode = htmlCardTargetModule.snapshotHasNode as (
  snapshot: unknown, nodeId: string,
) => boolean
const toolHandlersSource = stripComments(await readText('../src/features/ai-agent/tools/toolHandlers.ts'))
const toolRuntimeSource = stripComments(await readText('../src/features/ai-agent/model/useAgentToolRuntime.ts'))
const summarizeDocumentSource = stripComments(await readText('../src/features/ai-agent/tools/summarizeDocument.ts'))
const selectionSnapshotSource = stripComments(await readText('../src/features/ai-agent/model/aiSelectionSnapshot.ts'))
const cardTargetSnapshot = {
  nodes: [
    { id: 'card-1', containerType: 'htmlcard', linkedDocumentIds: ['doc_x'] },
    { id: 'card-2', containerType: 'sketch', linkedDocumentIds: ['doc_y'] },
    { id: 'plain-1' },
  ],
}

check('nodeId → 卡片 documentId 解析：只认同类型容器，解析不到一律 null（绝不猜）', () => {
  assert.equal(resolveHtmlCardDocumentId(cardTargetSnapshot, 'card-1'), 'doc_x')
  assert.equal(resolveHtmlCardDocumentId(cardTargetSnapshot, 'card-2'), null, '类型不符不得解析')
  assert.equal(resolveHtmlCardDocumentId(cardTargetSnapshot, 'plain-1'), null)
  assert.equal(resolveHtmlCardDocumentId(cardTargetSnapshot, 'missing'), null)
  assert.equal(resolveHtmlCardDocumentId(null, 'card-1'), null)
  assert.equal(resolveHtmlCardDocumentId(cardTargetSnapshot, ''), null)
  assert.equal(snapshotHasNode(cardTargetSnapshot, 'plain-1'), true)
  assert.equal(snapshotHasNode(cardTargetSnapshot, 'missing'), false)
})

check('card.html 原地修改：nodeId 指向已有 HTML 卡片容器时必须走 update（不得新建）', () => {
  const runtime = { snapshot: () => cardTargetSnapshot } as never
  const updated = mapWriteToolToOp(
    'card.html', { nodeId: 'card-1', html: LEGAL_HTML, summary: 'S' }, runtime,
  ) as { op: string; documentId?: string }
  assert.equal(updated.op, 'htmlcard.update')
  assert.equal(updated.documentId, 'doc_x')
  // 非卡片容器 / 无 runtime：仍然新建，行为不变。
  const created = mapWriteToolToOp(
    'card.html',
    { nodeId: 'plain-1', roomPath: 'KB/A', title: 'T', html: LEGAL_HTML, summary: 'S' },
    runtime,
  ) as { op: string }
  assert.equal(created.op, 'htmlcard.create')
  assert.equal(
    (mapWriteToolToOp('card.html', { nodeId: 'card-1', roomPath: 'KB/A', html: LEGAL_HTML, summary: 'S' }) as { op: string }).op,
    'htmlcard.create',
    '没有 runtime 快照时不得臆测目标类型',
  )
})

check('create 复用已存在 nodeId 一律阻断（否则图里出现两条同 id 记录，原节点不动）', () => {
  const snapshot = {
    roomPath: 'kb/room-a', roomRev: 7, edges: [], documents: [],
    nodes: [{
      id: 'card-1', label: '卡片', roomPath: 'kb/room-a', position: { x: 0, y: 0 },
      containerType: 'htmlcard', linkedDocumentIds: ['doc_x'],
    }],
  }
  const plan = dryRunAgentPatch(
    normalizeAgentPatch(makePatch([htmlCardOp({ html: LEGAL_HTML, summary: 'S' }, { nodeId: 'card-1' })])),
    snapshot as never,
    { now: 0 },
  ) as unknown as PlanLike
  assert.equal(plan.items[0].status, 'blocked')
  assert.equal(plan.items[0].blockedReason, 'document_target_invalid')
  // 不存在的 nodeId 仍然放行（create 本来就该新建节点）。
  const fresh = dryRunAgentPatch(
    normalizeAgentPatch(makePatch([htmlCardOp({ html: LEGAL_HTML, summary: 'S' }, { nodeId: 'card-new' })])),
    snapshot as never,
    { now: 0 },
  ) as unknown as PlanLike
  assert.notEqual(fresh.items[0].blockedReason, 'document_target_invalid')
})

check('原地修改的三块前置：读得到源码 / 选区带容器 docId / 回执不说「已改完」', () => {
  // ① document.read 必须把卡片源码整篇给模型（旧口径只认 blocks ⇒ 返回空正文）。
  //    摘要口径已收编到共享纯模块（主进程生成物复用同一份），断言读该真源。
  assert.ok(summarizeDocumentSource.includes("cardKind: 'htmlcard'"))
  assert.ok(summarizeDocumentSource.includes('MAX_HTMLCARD_SOURCE'))
  assert.ok(summarizeDocumentSource.includes('html: html.slice(0, MAX_HTMLCARD_SOURCE)'))
  assert.ok(toolRuntimeSource.includes("from '../tools/summarizeDocument'"), '渲染层必须复用共享摘要模块，不得再抄副本')
  // ② 选中容器节点时必须把 container.documentId 冻进快照并写进信封。
  assert.ok(toolRuntimeSource.includes('containerDocs'))
  assert.ok(selectionSnapshotSource.includes('containerDocs'))
  assert.ok(selectionSnapshotSource.includes('选中容器节点'))
  // ③ 写工具回执必须说清「尚未写入」，否则模型会直接回复「已经改好了」。
  assert.ok(toolHandlersSource.includes('尚未写入任何数据'))
  assert.ok(toolHandlersSource.includes('resolveHtmlCardDocumentId(runtime?.snapshot(), nodeId)'))
})

// ── 回复时序化：思考与回答分离 + 工具详情可展开（参考 Claude Code / Codex） ──
const agentPanelSource = stripComments(await readText('../src/features/ai-agent/AgentPanel.tsx'))
const timelineViewSource = stripComments(await readText('../src/features/ai-agent/components/AgentTimelineView.tsx'))
const sessionModule = await loadBundle('../src/features/ai-agent/model/agentSessionStore.ts')
const sessionStore = sessionModule.useAgentSessionStore as {
  getState: () => Record<string, (...args: never[]) => unknown> & {
    messages: Array<{ id: string; role: string; content: string }>
    timeline: Array<Record<string, unknown>>
    timelines: Record<string, Array<Record<string, unknown>>>
    timelineMessageId: string | null
  }
}

check('主进程转发 thinking 定界事件，渲染层不再丢弃思考内容', () => {
  assert.ok(piHostSource.includes("streamEvent?.type === 'thinking_start'"))
  assert.ok(piHostSource.includes("streamEvent?.type === 'thinking_end'"))
  assert.ok(piHostSource.includes("type: 'thinking_start'"))
  assert.ok(piHostSource.includes("type: 'thinking_end'"))
  assert.ok(piEventAdapterSource.includes("case 'thinking_start'"))
  assert.ok(piEventAdapterSource.includes("case 'thinking'"))
  assert.ok(piEventAdapterSource.includes("case 'thinking_end'"))
  assert.ok(piEventAdapterSource.includes('store.appendThinking'))
  assert.ok(piEventAdapterSource.includes('store.endThinking'))
  assert.ok(piEventAdapterSource.includes('store.beginRound'))
})

check('工具条目带参数 / 返回 / 变更内容，且开始即入时间线', () => {
  assert.ok(piToolEndpointSource.includes('sessionStore.startToolCall('))
  assert.ok(piToolEndpointSource.includes('finishToolCall('))
  assert.ok(piToolEndpointSource.includes('stringifyArgs(request.params)'))
  // 旧的「任务结束才 flush 轮次摘要」必须已经移除，否则跑工具期间面板仍然空白。
  assert.ok(!piToolEndpointSource.includes('recordToolRound'))
  assert.ok(!sessionSource.includes('recordToolRound'))
  assert.ok(!agentPanelSource.includes('data-tm-ai-tool-round'))
})

check('面板按时间线渲染，思考 / 工具 / 回答三块分离且工具详情可展开', () => {
  assert.ok(agentPanelSource.includes('AgentTimelineView'))
  assert.ok(timelineViewSource.includes('<details'))
  assert.ok(timelineViewSource.includes('深度思考'))
  assert.ok(timelineViewSource.includes('入参'))
  assert.ok(timelineViewSource.includes('返回结果'))
  assert.ok(timelineViewSource.includes('变更内容'))
  assert.ok(timelineViewSource.includes('data-tm-ai-timeline-round'))
  assert.ok(timelineViewSource.includes('data-tm-ai-timeline-note'))
})

check('Phase 0 事件投影：事件按 sessionId 路由、过程与审批落事件表', () => {
  assert.ok(sessionSource.includes('TimelineNoteEntry') && sessionSource.includes('pendingPatchMeta'))
  assert.ok(sessionSource.includes('assistant-live-') && sessionSource.includes('assistant-archived-'))
  assert.ok(sessionSource.includes('approvals:') && sessionSource.includes('pendingApprovals:'))
  assert.ok(piEventAdapterSource.includes('activeSessionId') && piEventAdapterSource.includes('refreshSummaries'))
  assert.ok(piToolEndpointSource.includes('reportRunEvents') && piToolEndpointSource.includes('isActiveSession'))
  for (const type of ['tool_call', 'tool_result', 'delegation', 'references', 'plan_update', 'proposal_created', 'notice']) {
    assert.ok(piToolEndpointSource.includes(`type: '${type}'`), `工具端缺少事件 ${type}`)
  }
  assert.ok(piToolEndpointSource.includes('setPendingPatchMeta('))
  assert.ok(patchActionsSource.includes("type: 'approval_resolved'"))
  assert.ok(patchActionsSource.includes("'approved'") && patchActionsSource.includes("'discarded'"))
})

const agentRuntimeDoc = await readText('../docs/design/agent-runtime-v2.md')
check('Phase 0 设计文档记录实现与验收口径', () => {
  assert.ok(agentRuntimeDoc.includes('Phase 0'))
  assert.ok(agentRuntimeDoc.includes('ai_run_events'))
})

check('时间线真跑：思考与回答分开、条目保序、工具详情完整、任务结束后仍可复盘', () => {
  const store = sessionStore.getState()
  store.clearSession()
  store.addUserMessage('帮我看看这个房间')
  store.startAssistant('task-tl')
  store.beginRound(0)
  store.beginThinking()
  store.appendThinking('先想一下要读哪个文档')
  store.endThinking()
  store.appendDelta('task-tl', 1, '我先读取文档。')
  store.startToolCall({ callId: 'call-1', toolId: 'document.read', args: '{"documentId":"doc-1"}' })
  store.finishToolCall('call-1', { outcome: 'result', result: '文档正文', ops: [], durationMs: 12 })
  store.beginRound(1)
  store.appendDelta('task-tl', 2, '结论是……')

  const live = sessionStore.getState()
  const kinds = live.timeline.map((item) => item.kind)
  assert.deepEqual(kinds, ['thinking', 'text', 'tool', 'text'], '时序必须是 思考 → 回答 → 工具 → 回答')
  assert.deepEqual(live.timeline.map((item) => item.round), [0, 0, 0, 1], '第二轮的条目必须带轮次序号 1')

  const thinking = live.timeline[0]
  assert.equal(thinking.text, '先想一下要读哪个文档')
  assert.equal(thinking.done, true)
  // 深度思考绝不能混进回答正文。
  const assistant = live.messages[live.messages.length - 1]
  assert.ok(!assistant.content.includes('先想一下'), '思考内容不得进入回答正文')
  assert.equal(assistant.content, '我先读取文档。结论是……')

  const tool = live.timeline[2]
  assert.equal(tool.toolId, 'document.read')
  assert.equal(tool.args, '{"documentId":"doc-1"}')
  assert.equal(tool.result, '文档正文')
  assert.equal(tool.status, 'done')
  assert.equal(tool.durationMs, 12)

  const messageId = live.timelineMessageId
  store.finish('task-tl', false)
  const settled = sessionStore.getState()
  assert.equal(settled.timeline.length, 0, '收敛后活动时间线必须清空')
  assert.equal(settled.timelines[messageId as string].length, 4, '归档必须保留全部 4 条供复盘')
})

check('Phase 0 投影真跑：hydrate 换入时间线 / 引用 / 审批并恢复 live run 气泡', () => {
  const store = sessionStore.getState()
  store.clearSession()
  store.hydrate(
    [{ id: 'u1', role: 'user', content: '问题' }, { id: 'a1', role: 'assistant', content: '回答' }],
    {
      sessionId: 's1',
      runs: [
        { id: 'r-done', status: 'settled', startedAt: 1, finishedAt: 2 },
        { id: 'r-live', status: 'running', startedAt: 5 },
      ],
      timelines: {
        a1: [{ id: 'n1', kind: 'note', round: 0, tone: 'plan', text: '任务计划：1 步', at: 1 }],
        'assistant-archived-r-done': [{ id: 'n2', kind: 'note', round: 0, tone: 'approval', text: '审批', at: 1 }],
        'assistant-live-r-live': [
          { id: 't1', kind: 'text', round: 0, text: '流式', at: 1 },
          { id: 'tool1', kind: 'tool', callId: 'c1', toolId: 'document.read', args: '{}', status: 'running', round: 0 },
        ],
      },
      approvals: [{ id: 'ap1', runId: 'r-done', status: 'approved' }],
      pendingApprovals: [{ id: 'ap2', runId: 'r-done', status: 'pending' }],
      references: [{ docId: 'd1', title: '文档' }],
      activeRun: { runId: 'r-live', startedAt: 5, round: 2, timelineKey: 'assistant-live-r-live' },
    },
  )
  const live = sessionStore.getState()
  assert.equal(live.status, 'streaming')
  assert.equal(live.taskId, 'r-live')
  assert.equal(live.timelineMessageId, 'assistant-live-r-live')
  assert.equal(live.timelineRound, 2)
  assert.equal(live.references.length, 1)
  assert.equal(live.approvals.length, 1)
  assert.equal(live.pendingApprovals.length, 1)
  assert.equal(live.timelines.a1.length, 1)
  assert.equal(live.timelines.a1[0].tone, 'plan')
  assert.ok(live.messages.some((item) => item.id === 'assistant-archived-r-done'), '无助手消息的归档 run 必须补一条复盘气泡')
  const liveBubble = live.messages.find((item) => item.id === 'assistant-live-r-live')
  assert.ok(liveBubble && liveBubble.streaming === true && liveBubble.content === '流式', 'live run 必须补一条流式占位气泡')
  store.clearSession()
})

// ── 上下文窗口占用与压缩（走 pi 官方 compact / setAutoCompactionEnabled） ──
const contextUsageModule = await loadBundle('../electron/services/pi-context-usage.js')
const estimateContextUsage = contextUsageModule.estimateContextUsage as (input: {
  messages?: unknown[]
  systemPrompt?: string
  contextWindow: number
}) => {
  contextWindow: number
  used: number
  free: number
  categories: Array<{ id: string; label: string; tokens: number; ratio: number }>
}
const contextMeterSource = stripComments(await readText('../src/features/ai-agent/components/AgentContextMeter.tsx'))
const sessionStoreSource = stripComments(await readText('../src/features/ai-agent/model/agentSessionStore.ts'))
const attachmentSource = stripComments(await readText('../src/features/ai-agent/model/imageAttachments.ts'))

check('上下文占用分类真跑：五类齐全、与 pi 同口径、systemPrompt 不重复计', () => {
  const usage = estimateContextUsage({
    contextWindow: 1000,
    // messages 里已有 system 消息时，外部 systemPrompt 必须被忽略，否则提示词被算两遍。
    systemPrompt: 'x'.repeat(4000),
    messages: [
      { role: 'system', content: 'sys', toolsAdded: [{ name: 'document_read' }] },
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'hi' },
          { type: 'thinking', thinking: 'think' },
          { type: 'toolCall', name: 'document_read', arguments: { documentId: 'd1' } },
        ],
      },
      { role: 'toolResult', content: [{ type: 'text', text: 'result body' }] },
    ],
  })
  assert.deepEqual(
    usage.categories.map((item) => item.id),
    ['system', 'tools', 'messages', 'toolResults', 'thinking'],
  )
  const byId = new Map(usage.categories.map((item) => [item.id, item]))
  assert.ok(byId.get('system')!.tokens > 0, '系统消息必须计入提示词')
  assert.ok(byId.get('tools')!.tokens > 0, 'toolsAdded 必须计入工具声明')
  assert.ok(byId.get('thinking')!.tokens > 0, 'thinking block 必须计入深度思考')
  assert.ok(byId.get('toolResults')!.tokens > 0, 'toolCall 入参与 toolResult 必须计入工具')
  // 外部 systemPrompt 被忽略：system 只来自那条 3 字符的 system 消息。
  assert.ok(byId.get('system')!.tokens < 100, '已有 system 消息时不得再叠加外部 systemPrompt')
  const sum = usage.categories.reduce((acc, item) => acc + item.tokens, 0)
  assert.equal(usage.used, sum, '已用必须等于各分类之和')
  assert.equal(usage.free, usage.contextWindow - usage.used)
})

check('上下文占用：空闲夹到 0、占比按窗口归一、缺省输入不抛错', () => {
  const overflow = estimateContextUsage({
    contextWindow: 10,
    messages: [{ role: 'user', content: 'x'.repeat(4000) }],
  })
  assert.equal(overflow.free, 0, '已用超过窗口时空闲必须夹到 0，不能是负数')
  const overflowById = new Map(overflow.categories.map((item) => [item.id, item]))
  assert.ok(overflowById.get('messages')!.ratio > 0, '有内容的分类占比必须为正')
  assert.ok(overflow.categories.every((item) => item.ratio >= 0), '占比不得为负')
  const empty = estimateContextUsage({ contextWindow: 0, messages: [] })
  assert.equal(empty.used, 0)
  assert.equal(empty.free, empty.contextWindow, '空会话的空闲必须等于整个窗口')
  assert.ok(empty.categories.every((item) => item.tokens === 0))
})

check('压缩走 pi 官方 API，不自造第二套策略', () => {
  assert.ok(piHostSource.includes('await session.compact('), '手动压缩必须调用 pi 的 AgentSession.compact()')
  assert.ok(piHostSource.includes('session.setAutoCompactionEnabled('), '自动压缩开关必须透传给 pi')
  // 摘要生成与切点计算由 pi 负责；宿主不得自己调 generateSummary / findCutPoint。
  assert.ok(!piHostSource.includes('generateSummary('), '不得自行生成压缩摘要')
  assert.ok(!piHostSource.includes('findCutPoint('), '不得自行计算压缩切点')
  assert.ok(piHostSource.includes("type: 'compaction_start'"))
  assert.ok(piHostSource.includes("type: 'compaction_end'"))
  assert.ok(piHostSource.includes('readContextUsage(session, run)'))
})

check('占用检视 / 手动压缩的 IPC 三处同源登记', () => {
  for (const channel of ['pi:context:inspect', 'pi:context:compact']) {
    assert.ok(piBackendSource.includes(`'${channel}'`), `pi-backend 缺 ${channel}`)
    assert.ok(preloadSource.includes(`'${channel}'`), `preload 白名单缺 ${channel}`)
    assert.ok(mainSource.includes(`'${channel}'`), `main.js 缺 ${channel}`)
  }
  // 检视必须是只读的：不得 prompt、不得推事件。
  assert.ok(piHostSource.includes('export async function inspectPiContext('))
  assert.ok(!/inspectPiContext[\s\S]{0,2000}?\.prompt\(/.test(piHostSource), '检视不得发起对话')
})

check('面板在对话框下方展示占比，并提供手动压缩与自动压缩开关', () => {
  assert.ok(agentPanelSource.includes('AgentContextMeter'))
  assert.ok(agentPanelSource.includes('compactPiContext'))
  assert.ok(agentPanelSource.includes('inspectPiContext'))
  assert.ok(agentPanelSource.includes('autoCompact:'))
  assert.ok(contextMeterSource.includes('压缩上下文'))
  assert.ok(contextMeterSource.includes('自动压缩'))
  assert.ok(contextMeterSource.includes('空闲'))
  assert.ok(preferencesSource.includes('autoCompact'))
  assert.ok(preferencesSource.includes('setAutoCompact'))
})

// ── 真实上下文窗口：网关自报 → 内置表 → 手填 → 兜底 ──
const windowModule = await loadBundle('../electron/services/pi-context-window.js')
const parseModelsResponse = windowModule.parseModelsResponse as (
  payload: unknown, modelName?: string,
) => number | null
const parseOllamaShowResponse = windowModule.parseOllamaShowResponse as (payload: unknown) => number | null
const lookupKnownContextWindow = windowModule.lookupKnownContextWindow as (name: string) => number | null
const resolveContextWindow = windowModule.resolveContextWindow as (input: {
  configured?: unknown
  probed?: unknown
  modelName?: string
}) => { value: number; source: string }

check('窗口解析真跑：各家网关字段 / Ollama / 精确匹配 / 脏数据', () => {
  // OpenRouter / vLLM / llama.cpp / OpenAI 官方字段名各不相同，必须统一识别。
  assert.equal(parseModelsResponse({ data: [{ id: 'm', context_length: 131072 }] }, 'm'), 131072)
  assert.equal(parseModelsResponse({ data: [{ id: 'm', context_window: 200000 }] }, 'm'), 200000)
  assert.equal(parseModelsResponse({ data: [{ id: 'm', max_context_length: 64000 }] }, 'm'), 64000)
  assert.equal(parseModelsResponse({ data: [{ id: 'm', max_input_tokens: 128000 }] }, 'm'), 128000)
  assert.equal(parseModelsResponse({ data: [{ id: 'm', max_model_len: 8192 }] }, 'm'), 8192)
  assert.equal(parseModelsResponse({ data: [{ id: 'm', n_ctx: 4096 }] }, 'm'), 4096)
  // 部分网关把窗口塞在嵌套对象里。
  assert.equal(parseModelsResponse({ data: [{ id: 'm', top_provider: { context_length: 32768 } }] }, 'm'), 32768)
  // 多模型网关必须精确匹配，绝不能拿到邻居模型的窗口。
  assert.equal(parseModelsResponse({ data: [{ id: 'other', context_length: 1000 }, { id: 'm', context_length: 65536 }] }, 'm'), 65536)
  assert.equal(parseModelsResponse({ data: [{ id: 'other', context_length: 1000 }] }, 'm'), null)
  // 脏数据：0 / 负数 / 超小值 / 字符串一律当「网关没报」。
  assert.equal(parseModelsResponse({ data: [{ id: 'm', context_length: 0 }] }, 'm'), null)
  assert.equal(parseModelsResponse({ data: [{ id: 'm', context_length: -1 }] }, 'm'), null)
  assert.equal(parseModelsResponse({ data: [{ id: 'm', context_length: 12 }] }, 'm'), null)
  assert.equal(parseModelsResponse({ data: [{ id: 'm', context_length: 'abc' }] }, 'm'), null)
  assert.equal(parseModelsResponse(null, 'm'), null)
  assert.equal(parseModelsResponse({ data: [] }, 'm'), null)
  // Ollama 原生 /api/show：arch 前缀随模型变。
  assert.equal(parseOllamaShowResponse({ model_info: { 'llama.context_length': 131072 } }), 131072)
  assert.equal(parseOllamaShowResponse({ model_info: { 'qwen3.context_length': 40960 } }), 40960)
  assert.equal(parseOllamaShowResponse({ model_info: { 'gemma.context_length': 0 } }), null)
  assert.equal(parseOllamaShowResponse({}), null)
})

check('内置已知模型表：带厂商前缀 / 版本后缀也能命中，未知模型诚实返回 null', () => {
  assert.equal(lookupKnownContextWindow('openai/gpt-4o-2024-08-06'), 128000)
  assert.equal(lookupKnownContextWindow('qwen3-32b-instruct-q4'), 131072)
  assert.equal(lookupKnownContextWindow('claude-sonnet-4-5'), 200000)
  assert.equal(lookupKnownContextWindow('totally-unknown-model'), null)
  assert.equal(lookupKnownContextWindow(''), null)
  // 长前缀优先：gpt-4.1 不能被更短的 gpt-4 前缀吃掉。
  assert.equal(lookupKnownContextWindow('gpt-4.1-mini'), 1047576)
})

check('窗口来源优先级：手填 > 网关 > 内置表 > 兜底，且来源如实标注', () => {
  assert.deepEqual(resolveContextWindow({ configured: 200000, probed: 131072, modelName: 'gpt-4o' }),
    { value: 200000, source: 'configured' })
  assert.deepEqual(resolveContextWindow({ configured: '', probed: 65536, modelName: 'zzz' }),
    { value: 65536, source: 'gateway' })
  assert.deepEqual(resolveContextWindow({ configured: null, probed: null, modelName: 'gpt-4o' }),
    { value: 128000, source: 'known' })
  const fallback = resolveContextWindow({ configured: null, probed: null, modelName: 'zzz' })
  assert.equal(fallback.source, 'fallback', '探不到必须标成估算，不能伪装成真实窗口')
  assert.ok(fallback.value >= 32768, '兜底窗口不得小于既有下限，否则输出预算会被夹到 1')
  // 手填的脏值必须回落到自动，而不是把 0 / 负数写进窗口。
  assert.equal(resolveContextWindow({ configured: 0, probed: null, modelName: 'zzz' }).source, 'fallback')
  assert.equal(resolveContextWindow({ configured: -5, probed: null, modelName: 'zzz' }).source, 'fallback')
})

check('窗口配置字段独立于 contextBudget，且探测通道三处同源登记', () => {
  // 语义铁律：裁剪预算与真实窗口是两个字段，配置层必须分开存。
  assert.ok(keyStoreSource.includes('contextWindow: normalizeOptionalWindow(input.contextWindow)'),
    'normalizeConnection 白名单必须收纳 contextWindow')
  assert.ok(keyStoreSource.includes('contextBudget: Math.round(clampNumber('),
    'contextBudget 必须保留为独立的历史裁剪预算')
  assert.ok(keyStoreSource.includes('function normalizeOptionalWindow'),
    '留空必须归一成 null（自动），不能写 0')
  // 探测只读、不写配置、不记 Key。
  assert.ok(piHostSource.includes('export async function probePiContextWindow('))
  assert.ok(piHostSource.includes('async function probeGatewayWindow('))
  assert.ok(piHostSource.includes('parseModelsResponse(models.data, modelName)'))
  assert.ok(piHostSource.includes('parseOllamaShowResponse(show.data)'))
  assert.ok(piHostSource.includes('windowProbeCache'))
  for (const channel of ['pi:model:probe-window']) {
    assert.ok(piBackendSource.includes(`'${channel}'`), `pi-backend 缺 ${channel}`)
    assert.ok(preloadSource.includes(`'${channel}'`), `preload 缺 ${channel}`)
    assert.ok(mainSource.includes(`'${channel}'`), `main 缺 ${channel}`)
  }
  // 用量快照必须带来源，否则用户无法判断这个百分比该不该信。
  assert.ok(piHostSource.includes('contextWindowSource'))
  assert.ok(piTypesSource.includes('contextWindowSource'))
  assert.ok(contextMeterSource.includes('contextWindowSource'))
  // 设置页入口：手填 + 自动探测，且不能破坏 GUI 冒烟契约。
  assert.ok(aiSettingsSource.includes('probePiContextWindow'))
  assert.ok(aiSettingsSource.includes('ai-context-window'))
  assert.ok(aiSettingsSource.includes('data-tm-settings-ai'))
  assert.ok(aiSettingsSource.includes('id="ai-base-url"') && aiSettingsSource.includes('id="ai-model"'))
  assert.ok(aiSettingsSource.includes('id="ai-api-key"'))
})

// ── P0-1 运行中插话 / 排队（pi 官方 steer / followUp / clearQueue） ──
check('运行中插话走 pi 官方 steer / followUp，队列可撤回且三处同源登记', () => {
  assert.ok(piHostSource.includes('export async function steerPiRun('))
  assert.ok(/await session\.steer\(text/.test(piHostSource), '插话必须用 pi 官方 AgentSession.steer()')
  assert.ok(/await session\.followUp\(text/.test(piHostSource), '排队必须用 pi 官方 AgentSession.followUp()')
  assert.ok(piHostSource.includes('run.session.clearQueue()'), '撤回必须用 pi 官方 clearQueue()')
  assert.ok(piHostSource.includes("type === 'queue_update'"), '宿主必须转发 pi 官方队列事件')
  // 插话不得新建 run、不得动会话真源。
  assert.ok(!/steerPiRun[\s\S]{0,600}?startPiRun/.test(piHostSource), '插话不得另起一次 run')
  for (const channel of ['pi:agent:steer', 'pi:agent:queue:clear']) {
    assert.ok(piBackendSource.includes(`'${channel}'`), `pi-backend 缺 ${channel}`)
    assert.ok(preloadSource.includes(`'${channel}'`), `preload 缺 ${channel}`)
    assert.ok(mainSource.includes(`'${channel}'`), `main 缺 ${channel}`)
  }
  // 中止时必须把未送达的原文还给用户。
  assert.ok(piHostSource.includes('restored'), 'abort 必须回传未送达的队列原文')
  // 渲染层：输入框在 streaming 时不再禁止发送，且提供撤回入口。
  assert.ok(composerSource.includes('data-tm-ai-steer'), '运行中必须有插话入口')
  assert.ok(composerSource.includes('data-tm-ai-send'), '空闲时的发送按钮契约不得改动')
  assert.ok(panelSource.includes('steerPiRun') && panelSource.includes('clearPiQueue'))
  assert.ok(panelSource.includes('data-tm-ai-queue-withdraw'), '待发队列必须可撤回')
  assert.ok(adapterSource.includes("case 'queue_update'"), '渲染层必须消费 pi 官方队列事件')
})

// ── P0-2 成本与用量统计（pi 官方 getSessionStats） ──
check('用量与成本走 pi 官方 getSessionStats，同时给出本轮增量与会话累计', () => {
  assert.ok(piHostSource.includes('session?.getSessionStats?.()'), '统计必须取 pi 官方 getSessionStats()')
  // 本轮增量必须有开跑基线，否则「本轮」和「累计」是同一个数。
  assert.ok(piHostSource.includes('run.statsBaseline = '), '必须记录本轮开跑时的统计基线')
  assert.ok(piHostSource.includes('statsBaseline: null'), 'run 初始必须显式带基线字段')
  assert.ok(piHostSource.includes('readSessionStats(session, run)'), '用量快照必须带统计')
  assert.ok(piTypesSource.includes('stats?: PiSessionStats'))
  assert.ok(piTypesSource.includes('export interface PiSessionStats'))
  assert.ok(contextMeterSource.includes('data-tm-ai-usage-stats'), '用量条必须展示统计')
  // 缓存命中率必须由 cacheRead / input 现算，不许写死。
  assert.ok(contextMeterSource.includes('stats.session.cacheRead / stats.session.input'))
})

// ── P0-3 Prompt 缓存预热（pi 官方 setCacheWarmingMode） ──
check('Prompt 缓存预热走 pi 官方 setCacheWarmingMode，三档可选且默认 idle', () => {
  assert.ok(piHostSource.includes('created.session.setCacheWarmingMode(warming)'), '必须用 pi 官方缓存预热')
  assert.ok(piHostSource.includes('cacheWarmingStatus?.state'), '检视结果必须带预热状态')
  assert.ok(piTypesSource.includes('cacheWarming?:'))
  assert.ok(preferencesSource.includes('DEFAULT_CACHE_WARMING'))
  assert.ok(preferencesSource.includes("'off'") && preferencesSource.includes("'streaming'") && preferencesSource.includes("'idle'"))
  assert.ok(preferencesSource.includes('setCacheWarming'))
  assert.ok(aiSettingsSource.includes('data-tm-ai-cache-warming-group'), '设置页必须提供三档入口')
  assert.ok(panelSource.includes('cacheWarming: useAgentPreferencesStore.getState().cacheWarming'))
})

// ── P0-4 历史分叉重跑（pi 官方 navigateTree + 当前分支 getBranch） ──
check('回到某条提问重新问走 pi 官方 navigateTree，且只列当前分支的提问点', () => {
  assert.ok(piHostSource.includes('export async function listPiForkPoints('))
  assert.ok(piHostSource.includes('export async function forkPiSession('))
  assert.ok(piHostSource.includes('await session.navigateTree(entryId'), '回溯必须用 pi 官方 navigateTree()')
  assert.ok(piHostSource.includes('session.sessionManager?.getBranch?.()'), '必须按当前分支列提问点')
  // getUserMessagesForForking 返回文件内全部 user message（跨分支），用它会回溯到另一条分支。
  assert.ok(!piHostSource.includes('getUserMessagesForForking'), '不得用跨分支的全量提问列表')
  // 回溯只移叶子指针，不得删历史、不得新建会话文件。
  assert.ok(!/forkPiSession[\s\S]{0,1200}?\.delete\(/.test(piHostSource), '回溯不得删除历史条目')
  for (const channel of ['pi:session:fork:points', 'pi:session:fork']) {
    assert.ok(piBackendSource.includes(`'${channel}'`), `pi-backend 缺 ${channel}`)
    assert.ok(preloadSource.includes(`'${channel}'`), `preload 缺 ${channel}`)
    assert.ok(mainSource.includes(`'${channel}'`), `main 缺 ${channel}`)
  }
  assert.ok(panelSource.includes('listPiForkPoints') && panelSource.includes('forkPiSession'))
  assert.ok(panelSource.includes('data-tm-ai-reask'), '用户气泡必须提供回溯入口')
  // 原文必须回填输入框，且渲染层同步截断到该提问。
  assert.ok(panelSource.includes('result.editorText || text'), '原文必须回填输入框')
  assert.ok(panelSource.includes('all.slice(0, index + 1)'), '渲染层必须截断到该提问')
  // 运行中不得回溯。
  assert.ok(panelSource.includes("status === 'streaming'"), '运行中必须拒绝回溯')
})

// ── P0-5 工作区上下文漂移（发问冻结 vs 实时） ──
const driftModule = await loadBundle('../src/features/ai-agent/model/contextDrift.ts')
const buildContextFingerprint = driftModule.buildContextFingerprint as (context: unknown) => Record<string, unknown>
const contextFingerprintKey = driftModule.contextFingerprintKey as (fingerprint: Record<string, unknown>) => string
const diffContextFingerprint = driftModule.diffContextFingerprint as (
  sent: unknown, live: unknown,
) => { changed: boolean; reasons: string[] }

check('上下文漂移真跑：无漂移 / 各项漂移 / 顺序敏感 / 缺字段不抛错', () => {
  const base = {
    activeTabId: 'tab-1', roomPath: '/r/a', activeDocumentId: 'doc-1',
    selection: {
      documentId: 'doc-1', documentTitle: '标题', documentNodeId: 'n-1',
      nodeIds: ['n-1', 'n-2'], nodeLabels: ['甲', '乙'],
      blockIds: ['b-1'], blockExcerpt: '片段',
      pinned: [{ kind: 'document', id: 'doc-9', label: '引用' }],
    },
  }
  const sent = buildContextFingerprint(base)
  // 同一份上下文：指纹稳定、判定无漂移。
  assert.equal(contextFingerprintKey(sent), contextFingerprintKey(buildContextFingerprint(base)))
  assert.deepEqual(diffContextFingerprint(sent, buildContextFingerprint(base)), { changed: false, reasons: [] })
  // 缺字段 / null 一律归一，不抛错。
  assert.equal(diffContextFingerprint(null, sent).changed, false)
  assert.equal(diffContextFingerprint(sent, null).changed, false)
  assert.equal(diffContextFingerprint(sent, buildContextFingerprint({})).changed, true)
  // 逐项漂移都要能报出来。
  const swapDoc = buildContextFingerprint({ ...base, activeDocumentId: 'doc-2', selection: { ...base.selection, documentId: 'doc-2' } })
  assert.ok(diffContextFingerprint(sent, swapDoc).reasons.some((r) => r.includes('文档')))
  const swapNodes = buildContextFingerprint({ ...base, selection: { ...base.selection, nodeIds: ['n-3'] } })
  assert.ok(diffContextFingerprint(sent, swapNodes).reasons.some((r) => r.includes('节点')))
  const swapBlocks = buildContextFingerprint({ ...base, selection: { ...base.selection, blockIds: ['b-9'] } })
  assert.ok(diffContextFingerprint(sent, swapBlocks).reasons.some((r) => r.includes('内容块')))
  const swapPinned = buildContextFingerprint({ ...base, selection: { ...base.selection, pinned: [] } })
  assert.ok(diffContextFingerprint(sent, swapPinned).reasons.some((r) => r.includes('引用')))
  const swapRoom = buildContextFingerprint({ ...base, roomPath: '/r/b' })
  assert.ok(diffContextFingerprint(sent, swapRoom).reasons.some((r) => r.includes('房间')))
  const swapTab = buildContextFingerprint({ ...base, activeTabId: 'tab-2' })
  assert.ok(diffContextFingerprint(sent, swapTab).reasons.some((r) => r.includes('标签页')))
  // 顺序敏感：信封里节点顺序就是模型看到的顺序，换序也算漂移。
  const reorder = buildContextFingerprint({ ...base, selection: { ...base.selection, nodeIds: ['n-2', 'n-1'] } })
  assert.equal(diffContextFingerprint(sent, reorder).changed, true)
  // 纯展示性字段（标题 / 片段）变化不算漂移。
  const cosmetic = buildContextFingerprint({ ...base, selection: { ...base.selection, documentTitle: '改名了', blockExcerpt: '别的片段' } })
  assert.equal(diffContextFingerprint(sent, cosmetic).changed, false)
})

check('上下文漂移接入面板：发问冻结指纹、实时订阅、同步走 pi 官方 steer', () => {
  assert.ok(panelSource.includes('setSentContext(buildContextFingerprint(workspaceContext))'), '发问必须冻结指纹')
  assert.ok(panelSource.includes('diffContextFingerprint(sentContext, liveContext)'), '面板必须比对实时指纹')
  assert.ok(panelSource.includes('data-tm-ai-context-drift'), '漂移必须可见')
  assert.ok(panelSource.includes('data-tm-ai-context-sync'), '必须提供同步入口')
  assert.ok(panelSource.includes('steerPiRun({ taskId: store.taskId, text: payload'), '运行中同步必须走 pi 官方 steer')
  // 指纹只在内存：换会话 / 新建会话必须清空，否则会把上一个会话的漂移带过来。
  assert.ok(sessionStoreSource.includes('sentContext: null'))
  assert.ok(sessionStoreSource.includes('setSentContext'))
  // 工具 handler 必须读实时状态：一旦有人把 runtime 改成快照，漂移提示就变成假安全。
  assert.ok(toolRuntimeSource.includes('const getContext = (): ToolWorkspaceContext =>'), '工作区上下文必须是每次调用现读')
  assert.ok(toolRuntimeSource.includes('storeApi.getState()'), '节点选中必须现读 graphStore')
})

// ── P1-1 任务计划（plan.update） ──
const planModule = await loadBundle('../src/features/ai-agent/plan/taskPlan.ts')
const normalizeTaskPlan = planModule.normalizeTaskPlan as (raw: unknown) => Array<{ id: string; title: string; status: string }>
const planProgress = planModule.planProgress as (steps: unknown) => { total: number; done: number; percent: number; current: { title: string } | null }

check('任务计划真跑：整份覆盖 / 确定性 id / 唯一 in_progress / 上限 / 空标题丢弃', () => {
  // 正常清单：缺 id 按顺序补确定性 id。
  const steps = normalizeTaskPlan([
    { title: '读取文档', status: 'done' },
    { title: '生成大纲', status: 'in_progress' },
    { title: '写回建议', status: 'pending' },
  ])
  assert.deepEqual(steps.map((s) => s.id), ['step-1', 'step-2', 'step-3'])
  assert.deepEqual(steps.map((s) => s.status), ['done', 'in_progress', 'pending'])
  // 同一份输入两次归一必须完全一致（面板 diff 与回执都依赖它）。
  assert.deepEqual(
    normalizeTaskPlan([{ title: 'A', status: 'pending' }]),
    normalizeTaskPlan([{ title: 'A', status: 'pending' }]),
  )
  // id 重复时退回顺序 id，绝不产生两条同 id。
  const dup = normalizeTaskPlan([{ id: 'x', title: 'A', status: 'pending' }, { id: 'x', title: 'B', status: 'pending' }])
  assert.equal(new Set(dup.map((s) => s.id)).size, 2)
  // 多个 in_progress 只保留第一个，其余降级为 pending。
  const multi = normalizeTaskPlan([
    { title: 'A', status: 'in_progress' },
    { title: 'B', status: 'in_progress' },
  ])
  assert.deepEqual(multi.map((s) => s.status), ['in_progress', 'pending'])
  // 非法状态归一为 pending；空标题丢弃；非对象丢弃。
  const messy = normalizeTaskPlan([
    { title: '  ', status: 'done' },
    { title: '有效', status: 'weird' },
    null,
    'not-an-object',
  ])
  assert.deepEqual(messy, [{ id: 'step-2', title: '有效', status: 'pending' }])
  // 空数组 = 清空计划，合法。
  assert.deepEqual(normalizeTaskPlan([]), [])
  // 非数组必须抛错（静默忽略会让模型以为计划被接受了）。
  assert.throws(() => normalizeTaskPlan({ steps: [] }))
  // 超上限必须抛错，不能静默截断。
  assert.throws(() => normalizeTaskPlan(Array.from({ length: 13 }, (_, i) => ({ title: `步骤 ${i}`, status: 'pending' }))))
  // 标题限长且剥控制字符。
  const long = normalizeTaskPlan([{ title: 'a'.repeat(500), status: 'pending' }])[0]
  assert.equal(long.title.length, 120)
  // 进度：done 计数 / 百分比 / 当前步。
  assert.deepEqual(planProgress(steps), { total: 3, done: 1, percent: 33, current: { id: 'step-2', title: '生成大纲', status: 'in_progress' } })
  assert.deepEqual(planProgress([]), { total: 0, done: 0, percent: 0, current: null })
})

check('plan.update 四处同源：目录 / schema / 注册表 / handler，且不碰业务数据', () => {
  assert.ok(catalogIds.includes('plan.update'))
  const entry = catalog.find((item) => item.id === 'plan.update')
  assert.equal(entry?.status, 'wired')
  assert.equal(entry?.permission, 'read-only', '计划不是写操作，不需要人工确认')
  assert.ok(toolSchemaIds.includes('plan.update'))
  assert.ok(wiredToolIds.includes('plan.update'))
  assert.equal(functionNameToToolId('plan_update'), 'plan.update')
  const exported = exportToolSchemas(['plan.update'])[0]
  const parameters = exported.function.parameters as {
    required?: string[]
    properties: { steps: { maxItems?: number; items?: { required?: string[]; additionalProperties?: boolean } } }
  }
  assert.deepEqual(parameters.required, ['steps'])
  assert.equal(parameters.properties.steps.maxItems, 12)
  assert.deepEqual(parameters.properties.steps.items?.required, ['title', 'status'])
  // 计划不得进入写闸门：handler 不产 Patch、不 import commitAgentPatch。
  assert.ok(!registrySource.includes('commitAgentPatch'))
  // 面板必须渲染进度；子委托的计划不得污染主会话。
  assert.ok(panelSource.includes('AgentPlanCard'))
  assert.ok(piToolEndpointSource.includes('setTaskPlan'))
  assert.ok(piToolEndpointSource.includes('result.plan && tracked'), '子委托的计划不得写进主会话')
  assert.ok(sessionStoreSource.includes('setTaskPlan'))
  // 主进程白名单与默认工具集必须同步，否则新会话拿不到这个工具。
  assert.ok(agentStoreSource.includes("'plan.update'"))
})

// ── P1-2 图片输入（pi 官方 ImageContent） ──
const imageInputModule = await loadBundle('../electron/services/pi-image-input.js')
const parseImageAttachments = imageInputModule.parseImageAttachments as (raw: unknown) => {
  ok: boolean; message?: string; images?: Array<{ type: string; data: string; mimeType: string }>
}
const attachmentModule = await loadBundle('../src/features/ai-agent/model/imageAttachments.ts')
const validateImageFile = attachmentModule.validateImageFile as (file: { name: string; type: string; size: number }) => string | null
const validateAttachmentCount = attachmentModule.validateAttachmentCount as (current: number, incoming: number) => string | null
const parseImageDataUrl = attachmentModule.parseImageDataUrl as (dataUrl: unknown) => { mimeType: string; data: string; bytes: number } | null

check('图片附件真跑：格式 / 大小 / 数量 / base64 合法性，两层校验同源', () => {
  const png = 'data:image/png;base64,AAAA'
  assert.deepEqual(parseImageAttachments([{ dataUrl: png }]), {
    ok: true, images: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }],
  })
  // 空 / 缺省都合法（纯文本消息不带图）。
  assert.deepEqual(parseImageAttachments(undefined), { ok: true, images: [] })
  assert.deepEqual(parseImageAttachments(null), { ok: true, images: [] })
  assert.deepEqual(parseImageAttachments([]), { ok: true, images: [] })
  // 数量上限。
  assert.equal(parseImageAttachments(Array.from({ length: 5 }, () => ({ dataUrl: png }))).ok, false)
  // 格式闸：SVG 可以内嵌脚本，一律不收。
  assert.equal(parseImageAttachments([{ dataUrl: 'data:image/svg+xml;base64,AAAA' }]).ok, false)
  assert.equal(parseImageAttachments([{ dataUrl: 'https://example.com/a.png' }]).ok, false)
  assert.equal(parseImageAttachments([{ dataUrl: 'data:image/png,notbase64' }]).ok, false)
  // base64 正文必须干净。
  assert.equal(parseImageAttachments([{ dataUrl: 'data:image/png;base64,AA<script>' }]).ok, false)
  // 超大图片按字节数拒绝。
  const huge = 'data:image/png;base64,' + 'A'.repeat(Math.ceil((6 * 1024 * 1024 * 4) / 3))
  assert.equal(parseImageAttachments([{ dataUrl: huge }]).ok, false)
  // 非数组必须拒绝。
  assert.equal(parseImageAttachments({ dataUrl: png }).ok, false)

  // 渲染层同口径。
  assert.equal(validateImageFile({ name: 'a.png', type: 'image/png', size: 1024 }), null)
  assert.ok(validateImageFile({ name: 'a.svg', type: 'image/svg+xml', size: 1024 }))
  assert.ok(validateImageFile({ name: 'a.png', type: 'image/png', size: 0 }))
  assert.ok(validateImageFile({ name: 'a.png', type: 'image/png', size: 6 * 1024 * 1024 }))
  assert.equal(validateAttachmentCount(2, 2), null)
  assert.ok(validateAttachmentCount(3, 2))
  assert.deepEqual(parseImageDataUrl(png), { mimeType: 'image/png', data: 'AAAA', bytes: 3 })
  assert.equal(parseImageDataUrl('data:image/svg+xml;base64,AAAA'), null)
  // 两层上限必须一致，否则渲染层放行、主进程拒绝（或反之）。
  assert.equal(imageInputModule.MAX_IMAGES, attachmentModule.MAX_IMAGE_ATTACHMENTS)
  assert.equal(imageInputModule.MAX_IMAGE_BYTES, attachmentModule.MAX_IMAGE_BYTES)
  assert.deepEqual(imageInputModule.ALLOWED_IMAGE_MIME, attachmentModule.ALLOWED_IMAGE_MIME)
})

check('图片输入走 pi 官方 ImageContent：模型声明图片模态，宿主三处同源登记', () => {
  // pi 在 model.input 不含 image 时会**静默丢掉**图片，必须如实声明。
  assert.ok(piHostSource.includes("input: ['text', 'image']"), '模型必须声明图片输入模态')
  assert.ok(piHostSource.includes('parseImageAttachments(payload.images)'), 'start 必须解析附件')
  assert.ok(piHostSource.includes('{ images: parsed.images }'), '必须用 pi 官方 PromptOptions.images')
  assert.ok(piHostSource.includes('session.steer(text, images)'), '插话必须带图')
  assert.ok(piHostSource.includes('session.followUp(text, images)'), '排队必须带图')
  // 图片必须在建 run 之前校验，否则会留下一个空跑的任务。
  assert.ok(piHostSource.includes('const parsedImages = parseImageAttachments(data.images)'))
  assert.ok(piTypesSource.includes('images?: PiImageAttachment[]'))
  // 渲染层：附件入口 + 气泡预览 + 数量上限。
  assert.ok(composerSource.includes('data-tm-ai-attachment-add'))
  assert.ok(composerSource.includes('data-tm-ai-attachments'))
  assert.ok(composerSource.includes('onPaste'))
  assert.ok(panelSource.includes('data-tm-ai-message-images'))
  // 附件只在内存：不落盘、不写 localStorage、不进日志。
  assert.ok(!attachmentSource.includes('localStorage'))
})

// ── P1-3 工具搜索（pi 官方 tool_search + deferred 暴露） ──
const hintModule = await loadBundle('../src/features/ai-agent/config/toolSearchHint.ts')
const withToolSearchHint = hintModule.withToolSearchHint as (prompt: string, enabled: boolean) => string

check('按需加载提示真跑：关闭时一个字节都不改，开启时把三个重工具告诉模型', () => {
  const base = '你是 TopoMind 内置的 AI 助手。'
  assert.equal(withToolSearchHint(base, false), base, '关闭开关必须完全退回旧行为')
  assert.equal(withToolSearchHint('', false), '')
  const on = withToolSearchHint(base, true)
  assert.ok(on.startsWith(base), '必须是在原提示词后追加')
  for (const name of ['sketch_generate', 'card_html', 'cardspec_generate', 'tool_search']) {
    assert.ok(on.includes(name), `提示必须点名 ${name}`)
  }
  // 提示词为空时也不能产出空串，否则模型完全不知道有这回事。
  assert.equal(withToolSearchHint('', true), hintModule.TOOL_SEARCH_HINT)
})

check('重工具延迟暴露走 pi 官方 tool_search，且只在开关打开时生效', () => {
  assert.ok(piHostSource.includes('DEFERRED_TOOL_NAMES'), '必须有明确的重工具名单')
  for (const name of ['sketch_generate', 'card_html', 'cardspec_generate']) {
    assert.ok(piHostSource.includes(`'${name}'`), `名单必须含 ${name}`)
  }
  // 延迟暴露必须是 pi 官方的 exposure，而不是自己藏工具。
  assert.ok(piHostSource.includes("exposure: 'deferred'"), '必须用 pi 官方 deferred 暴露')
  assert.ok(piHostSource.includes('sdk.createToolSearchExtension()(pi)'), '必须挂 pi 官方 tool_search 扩展')
  // tool_search 注册时 defaultActive: false，不显式进白名单就永远不会被激活。
  assert.ok(piHostSource.includes("'tool_search'"), 'tool_search 必须进工具白名单')
  // 关闭开关时不得改变任何行为。
  assert.ok(piHostSource.includes("payload?.deferHeavyTools === true"), '必须由开关控制')
  // 渲染层：开关 + 提示词 + 三处透传。
  assert.ok(preferencesSource.includes('deferHeavyTools'))
  assert.ok(preferencesSource.includes('setDeferHeavyTools'))
  assert.ok(aiSettingsSource.includes('data-tm-ai-tool-search-group'))
  assert.ok(panelSource.includes('assembleContext('))
  assert.ok(contextAssemblerSource.includes('withToolSearchHint('), 'tool hint 注入必须迁入上下文装配器而不是丢失')
  assert.ok(panelSource.includes('deferHeavyTools: useAgentPreferencesStore.getState().deferHeavyTools'))
  assert.ok(panelSource.includes('deferHeavyTools: prefs.deferHeavyTools'))
  assert.ok(piTypesSource.includes('deferHeavyTools?: boolean'))
  // 被延迟的工具仍必须在渲染层白名单里，否则加载进来也执行不了。
  assert.ok(piHostSource.includes('allowed.has(name)'), '渲染层白名单不得随延迟暴露收窄')
})


// ── P1-4 模型路由（子委托走指定模型） ──
const toolTypesSource = stripComments(await readText('../src/features/ai-agent/tools/toolTypes.ts'))

check('子委托模型路由真跑：只在目标模型存在且已配置密钥时生效，否则回落子 Agent 绑定', () => {
  assert.ok(delegationSource.includes('function resolveDelegateModelId('), '必须有独立的路由函数')
  assert.ok(delegationSource.includes('useAgentPreferencesStore.getState().delegateModelId'), '必须读偏好里的子委托模型')
  assert.ok(delegationSource.includes('if (routed?.hasKey) return routed.id'), '路由目标必须存在且已配置密钥')
  assert.ok(delegationSource.includes('models.resolveActive(agentModelId)?.id'), '路由不可用时必须回落子 Agent 绑定')
  assert.ok(delegationSource.includes('modelId: resolveDelegateModelId(agent.modelId ?? null)'), 'resolveSubAgent 必须走路由')
  assert.ok(delegationSource.includes('...(resolved.modelId ? { modelId: resolved.modelId } : {})'), '成功结果必须回报实际模型')
  assert.ok(delegationSource.includes('...(partial.modelId ? { modelId: partial.modelId } : {})'), '失败结果也要回报实际模型')
  // 路由只影响子委托，绝不能改主会话模型。
  assert.ok(delegationSource.includes('modelId: resolved.modelId || undefined'), '子调用必须用路由后的模型')
  // 调度层不 import UI：路由是纯逻辑，不许把设置页拖进来。
  assert.ok(!delegationSource.includes('components/'), 'agentDelegation 不得依赖 UI 组件')
})

check('子委托模型四处同源：偏好 store / 结果类型 / 委托卡片 / 设置页', () => {
  assert.ok(preferencesSource.includes('DELEGATE_MODEL_KEY'))
  assert.ok(preferencesSource.includes('delegateModelId'))
  assert.ok(preferencesSource.includes('setDelegateModelId'))
  // 只存短 id，不存 baseURL / key。
  assert.ok(!preferencesSource.includes('apiKey'), '偏好里绝不能出现密钥')
  assert.ok(toolTypesSource.includes('modelId?: string'), 'AgentDelegateResult 必须能带模型 id')
  assert.ok(cardSource.includes('record.modelId'), '委托卡片必须显示实际使用的模型')
  assert.ok(aiSettingsSource.includes('data-tm-ai-delegate-model-group'))
  assert.ok(aiSettingsSource.includes('data-tm-ai-delegate-model='))
  assert.ok(aiSettingsSource.includes('setDelegateModelId(event.target.value || null)'), '选「跟随绑定」必须写回 null')
  assert.ok(aiSettingsSource.includes('disabled={!profile.hasKey}'), '未配置密钥的模型不可选')
})


// ── P1-5 跨会话记忆（用户显式维护，不自动抽取） ──
const memoryModule = await loadBundle('../src/features/ai-agent/model/agentMemory.ts')
const memoryHostModule = await loadBundle('../electron/services/ai-memory-store.js')
const memorySource = stripComments(await readText('../src/features/ai-agent/model/agentMemory.ts'))
const memoryStoreSource = stripComments(await readText('../src/features/ai-agent/model/agentMemoryStore.ts'))
const memoryHostSource = stripComments(await readText('../electron/services/ai-memory-store.js'))
const withMemorySection = memoryModule.withMemorySection as (p: string, e: unknown, on: boolean) => string
const normalizeMemoryList = memoryModule.normalizeMemoryList as (raw: unknown) => Array<{ id: string; text: string; createdAt: number }>

check('跨会话记忆真跑：关闭 / 空列表逐字节不改，上限 / 去重 / 脏数据确定性', () => {
  const base = '你是 TopoMind 内置的 AI 助手。'
  assert.equal(withMemorySection(base, [], true), base, '空列表必须完全退回旧行为')
  assert.equal(withMemorySection(base, [{ id: 'a', text: 'x' }], false), base, '关闭开关必须完全退回旧行为')
  assert.equal(withMemorySection('', [], true), '')
  const on = withMemorySection(base, [{ id: 'a', text: 'x', createdAt: 1 }], true)
  assert.ok(on.startsWith(base), '必须是在原提示词后追加')
  assert.ok(on.includes(memoryModule.MEMORY_SECTION_TITLE as string))
  assert.ok(on.includes('1. x'), '必须编号列出')
  // 脏数据。
  assert.deepEqual(normalizeMemoryList(null), [])
  assert.deepEqual(normalizeMemoryList('nope'), [])
  assert.deepEqual(normalizeMemoryList([null, 1, {}, { text: '   ' }]), [])
  // 去重（id 与文本都算）。
  assert.equal(normalizeMemoryList([
    { id: 'a', text: 'x' }, { id: 'a', text: 'y' }, { id: 'b', text: 'x' }, { id: 'c', text: 'z' },
  ]).length, 2)
  // 上限截断。
  const many = Array.from({ length: 60 }, (_, i) => ({ id: `m${i}`, text: `t${i}` }))
  assert.equal(normalizeMemoryList(many).length, memoryModule.MAX_MEMORY_ENTRIES)
  // 超长文本截断到上限。
  assert.equal(normalizeMemoryList([{ id: 'a', text: 'x'.repeat(1000) }])[0].text.length, memoryModule.MAX_MEMORY_TEXT)
  // 幂等：再跑一次结果不变。
  assert.deepEqual(normalizeMemoryList(normalizeMemoryList(many)), normalizeMemoryList(many))
  // 记忆只允许出现在 system prompt，绝不允许被当成工具参数外发。
  assert.ok(!memorySource.includes('localStorage'))
})

check('跨会话记忆两层同源：上限常量一致，IPC 三处登记，写入校验不半写', () => {
  assert.equal(memoryHostModule.MAX_MEMORY_ENTRIES, memoryModule.MAX_MEMORY_ENTRIES, '条数上限必须两层一致')
  assert.equal(memoryHostModule.MAX_MEMORY_TEXT, memoryModule.MAX_MEMORY_TEXT, '文本上限必须两层一致')
  // 主进程：独立文件 + 原子写 + 版本校验抛错。
  assert.ok(memoryHostSource.includes("'memory.json'"))
  assert.ok(memoryHostSource.includes('writeJsonAtomic'))
  assert.ok(memoryHostSource.includes("throw memoryError('memory_version_invalid'"))
  assert.ok(memoryHostSource.includes("throw memoryError('memory_duplicate_id'"))
  assert.ok(memoryHostSource.includes('export function normalizeMemoryFile'))
  // IPC 三处同源。
  assert.ok(mainSource.includes("ipcMain.handle('ai:memory:get'"))
  assert.ok(mainSource.includes("ipcMain.handle('ai:memory:set'"))
  assert.ok(preloadSource.includes("'ai:memory:get'") && preloadSource.includes("'ai:memory:set'"))
  assert.ok(aiBackendSource.includes("invoke('ai:memory:get')"))
  assert.ok(aiBackendSource.includes("invoke('ai:memory:set', memory)"))
})

check('跨会话记忆只由用户显式写入：AI 没有写记忆的工具，且按工作区隔离', () => {
  // 目录里绝不能出现记忆类工具：自动写入会跨会话污染每一次回答。
  assert.ok(!catalogSource.includes('memory.'), '工具目录不得提供写记忆的工具')
  // 渲染层 store：只在用户触发时写，且不落 localStorage。
  assert.ok(memoryStoreSource.includes('addEntry'))
  assert.ok(memoryStoreSource.includes('removeEntry'))
  assert.ok(memoryStoreSource.includes('clearEntries'))
  assert.ok(memoryStoreSource.includes('resetForWorkspace'))
  assert.ok(!memoryStoreSource.includes('localStorage'), '记忆正文不得进 localStorage')
  // 换工作区必须重读，否则会把上一份记忆带进新工作区。
  assert.ok(sessionResetSource.includes('useAgentMemoryStore.getState().resetForWorkspace()'))
  // 面板：发问 / 检视两处都要注入，且注入前必须先读盘。
  assert.ok(panelSource.includes('await useAgentMemoryStore.getState().ensureLoaded()'))
  assert.ok(panelSource.includes('assembleContext('))
  assert.ok(contextAssemblerSource.includes('withMemorySection('), '记忆段落必须迁入上下文装配器而不是丢失')
  assert.ok(panelSource.includes('data-tm-ai-remember'))
  // 偏好开关 + 设置页管理入口。
  assert.ok(preferencesSource.includes('memoryEnabled'))
  assert.ok(preferencesSource.includes('setMemoryEnabled'))
  assert.ok(aiSettingsSource.includes('data-tm-ai-memory-group'))
  assert.ok(aiSettingsSource.includes('data-tm-ai-memory-input'))
  assert.ok(aiSettingsSource.includes('data-tm-ai-memory-add'))
  assert.ok(aiSettingsSource.includes('data-tm-ai-memory-remove'))
  assert.ok(aiSettingsSource.includes('data-tm-ai-memory-clear'))
})


// ── P2-1 回答反馈与评测集 ──
const feedbackModule = await loadBundle('../src/features/ai-agent/model/agentFeedback.ts')
const feedbackHostModule = await loadBundle('../electron/services/ai-feedback-store.js')
const feedbackSource = stripComments(await readText('../src/features/ai-agent/model/agentFeedback.ts'))
const feedbackStoreSource = stripComments(await readText('../src/features/ai-agent/model/agentFeedbackStore.ts'))
const feedbackHostSource = stripComments(await readText('../electron/services/ai-feedback-store.js'))
const normalizeFeedbackList = feedbackModule.normalizeFeedbackList as (raw: unknown) => Array<Record<string, unknown>>
const feedbackStats = feedbackModule.feedbackStats as (raw: unknown) => { total: number; up: number; down: number; ratio: number; byModel: Record<string, unknown> }
const buildEvalCases = feedbackModule.buildEvalCases as (raw: unknown, options?: { onlyDown?: boolean }) => string

check('回答反馈真跑：非法评分丢弃、同答只留最新、统计不出现 NaN、评测集只导差评', () => {
  assert.deepEqual(normalizeFeedbackList(null), [])
  assert.deepEqual(normalizeFeedbackList([null, 1, {}, { rating: 'maybe' }, { rating: 'up' }]), [])
  const list = normalizeFeedbackList([
    { id: 'a', messageId: 'm1', rating: 'up', question: 'q1', createdAt: 1 },
    { id: 'b', messageId: 'm1', rating: 'down', question: 'q1b', createdAt: 2 },
    { id: 'c', messageId: 'm2', rating: 'down', question: 'q2', toolIds: ['z', 'a', 'a'], createdAt: 3 },
  ])
  assert.equal(list.length, 2, '同一 messageId 只保留最后一条')
  assert.equal(list[0].messageId, 'm1')
  assert.equal(list[0].rating, 'down')
  assert.deepEqual(list[1].toolIds, ['a', 'z'], '工具 id 必须去重且排序')
  // 空统计不出现 NaN。
  const empty = feedbackStats([])
  assert.equal(empty.total, 0)
  assert.equal(empty.ratio, 0)
  const stats = feedbackStats(list)
  assert.equal(stats.total, 2)
  assert.equal(stats.down, 2)
  assert.equal(stats.ratio, 0)
  // 评测集默认只导差评，且一行一个用例、不含回答正文字段。
  const jsonl = buildEvalCases(list)
  const lines = jsonl.split('\n')
  assert.equal(lines.length, 2)
  for (const line of lines) {
    const parsed = JSON.parse(line) as Record<string, unknown>
    assert.ok(typeof parsed.question === 'string')
    assert.ok(!('content' in parsed) && !('answer' in parsed), '评测集不得包含回答正文')
  }
  assert.equal(buildEvalCases(list, { onlyDown: false }).split('\n').length, 2)
  assert.equal(buildEvalCases([]), '')
  // 隐私：反馈不得进 localStorage。
  assert.ok(!feedbackSource.includes('localStorage'))
  assert.ok(!feedbackStoreSource.includes('localStorage'))
})

check('回答反馈两层同源：上限一致、IPC 三处登记、写入校验不半写', () => {
  for (const key of ['MAX_FEEDBACK_RECORDS', 'MAX_FEEDBACK_QUESTION', 'MAX_FEEDBACK_NOTE', 'MAX_FEEDBACK_TOOL_IDS']) {
    assert.equal(feedbackHostModule[key], feedbackModule[key], `${key} 必须两层一致`)
  }
  assert.ok(feedbackHostSource.includes("'feedback.json'"))
  assert.ok(feedbackHostSource.includes('writeJsonAtomic'))
  assert.ok(feedbackHostSource.includes("throw feedbackError('feedback_version_invalid'"))
  assert.ok(feedbackHostSource.includes("throw feedbackError('feedback_duplicate_message'"))
  assert.ok(mainSource.includes("ipcMain.handle('ai:feedback:get'"))
  assert.ok(mainSource.includes("ipcMain.handle('ai:feedback:set'"))
  assert.ok(preloadSource.includes("'ai:feedback:get'") && preloadSource.includes("'ai:feedback:set'"))
  assert.ok(aiBackendSource.includes("invoke('ai:feedback:get')"))
  assert.ok(aiBackendSource.includes("invoke('ai:feedback:set', feedback)"))
  // 反馈文件只存问题与评分，绝不存回答正文。
  assert.ok(!feedbackHostSource.includes('content'), '反馈存储不得出现回答正文字段')
})

check('回答反馈接入面板与设置页：气泡打分、按工作区隔离、可导出评测集', () => {
  assert.ok(panelSource.includes('useAgentFeedbackStore.getState().rate('))
  assert.ok(panelSource.includes('data-tm-ai-feedback="up"'))
  assert.ok(panelSource.includes('data-tm-ai-feedback="down"'))
  // 评价必须带上当时的问题与工具轨迹，否则评测集没法回放。
  assert.ok(panelSource.includes("item.role === 'user'"))
  assert.ok(panelSource.includes("entry.kind === 'tool' ? [entry.toolId] : []"))
  // 换工作区必须重读。
  assert.ok(feedbackStoreSource.includes('resetForWorkspace'))
  assert.ok(sessionResetSource.includes('useAgentFeedbackStore.getState().resetForWorkspace()'))
  // 设置页：统计 / 导出 / 清空。
  assert.ok(aiSettingsSource.includes('data-tm-ai-feedback-group'))
  assert.ok(aiSettingsSource.includes('data-tm-ai-feedback-stats'))
  assert.ok(aiSettingsSource.includes('data-tm-ai-feedback-export'))
  assert.ok(aiSettingsSource.includes('data-tm-ai-feedback-clear'))
  assert.ok(aiSettingsSource.includes('buildEvalCases(feedbackRecords)'))
})


// ── P2-2 检索升级：画板 / 卡片入索引 + 本地轻量重排 ──
const rerankScore = indexModule.rerankScore as (
  chunkText: string, baseScore: number, terms: string[], question: string,
) => number
const extractBlockSpans = indexModule.extractBlockSpans as (
  content: unknown, type: string, prefixLength?: number,
) => Array<{ start: number; end: number; label: string }>

check('P2-2 轻量重排真跑：未命中不动分，覆盖率 / 整句 / 位置只在同分附近改写名次', () => {
  const terms = ['量子', '纠缠']
  // 空片段 / 零分 / 一个词都没命中：一律原样返回，绝不凭空加分。
  assert.equal(rerankScore('', 5, terms, '量子纠缠'), 5)
  assert.equal(rerankScore('abc', 0, terms, '量子纠缠'), 0)
  assert.equal(rerankScore('完全不相关的正文', 3, terms, '量子纠缠'), 3)
  // 覆盖率越高分越高。
  const both = rerankScore('量子与纠缠都在这段里', 2, terms, '量子纠缠')
  const one = rerankScore('只有量子没有另一个词', 2, terms, '量子纠缠')
  assert.ok(both > one, '两个词都命中必须高于只命中一个')
  assert.ok(one >= 2, '命中一个词也必须不低于原始 BM25 分')
  // 整句原样出现有额外加成。
  const exact = rerankScore('这段讲量子纠缠的原理', 2, terms, '量子纠缠')
  const scattered = rerankScore('量子……后面隔很远才出现纠缠', 2, terms, '量子纠缠')
  assert.ok(exact > scattered, '整句命中必须高于分散命中')
  // 命中越靠前越好。
  const early = rerankScore('量子纠缠是主题，后面是一大段无关内容'.repeat(3), 2, terms, '量子纠缠')
  const late = rerankScore('一大段无关内容'.repeat(10) + '量子纠缠', 2, terms, '量子纠缠')
  assert.ok(early > late, '主题句靠前必须高于靠后')
  // 确定性：同输入同输出。
  assert.equal(rerankScore('量子纠缠', 2, terms, '量子纠缠'), rerankScore('量子纠缠', 2, terms, '量子纠缠'))
})

check('P2-2 画板 / 卡片抽取真跑：只取人可见文字，源码 / 资源路径 / 颜色不入索引', () => {
  const sketch = {
    blocks: [{
      props: {
        background: '#ffffff',
        elements: [
          { type: 'text', text: '画板文字', stroke: '#ff0000', fill: '#00ff00' },
          { type: 'rect', stroke: '#123456', points: [[0, 0], [1, 1]] },
        ],
      },
    }],
  }
  const sketchText = extractPlainText(sketch, 'sketch')
  assert.ok(sketchText.includes('画板文字'))
  assert.ok(!sketchText.includes('ff0000') && !sketchText.includes('123456'), '颜色值不得入索引')
  assert.ok(!sketchText.includes('points'), '几何数据不得入索引')

  const htmlcard = { title: 'T', html: '<div>SOURCECODE</div>', summary: '摘要文字' }
  const cardText = extractPlainText(htmlcard, 'htmlcard')
  assert.ok(cardText.includes('摘要文字'))
  assert.ok(!cardText.includes('SOURCECODE'), 'html 源码绝不入索引')

  const cardspec = {
    components: [
      { type: 'text', props: { text: '卡片文案', src: 'assets/a.png', styleRef: 'x' } },
      { type: 'table', props: { headers: ['列一'], rows: [['单元格']] } },
    ],
  }
  const specText = extractPlainText(cardspec, 'cardspec')
  assert.ok(specText.includes('卡片文案') && specText.includes('单元格'))
  assert.ok(!specText.includes('assets/a.png'), '资源路径不得入索引')

  const draw = { elements: [{ type: 'text', text: '白板文字' }, { type: 'arrow', label: { text: '箭头标签' } }] }
  const drawText = extractPlainText(draw, 'excalidraw')
  assert.ok(drawText.includes('白板文字') && drawText.includes('箭头标签'))

  // 块标签：容器型文档也要能告诉用户「命中了哪一块」。
  const spans = extractBlockSpans(sketch, 'sketch', 0)
  assert.ok(spans.length >= 1 && spans[0].label.includes('画板'))
  // 非容器类型不受影响。
  assert.deepEqual(extractBlockSpans({ blocks: [] }, 'smart', 0), [])
})

check('P2-2 覆盖面与重排接入查询链路：四类容器可索引，重排只作用于候选池', () => {
  for (const type of ['sketch', 'htmlcard', 'cardspec', 'excalidraw']) {
    assert.ok(indexServiceSource.includes(`${type}:`), `${type} 必须登记扩展名`)
  }
  assert.ok(indexServiceSource.includes('RERANK_POOL_MULTIPLIER'))
  assert.ok(indexServiceSource.includes('MAX_RERANK_POOL'))
  assert.ok(indexServiceSource.includes('rerankScore(text, baseScore, terms, queryState.question)'))
  assert.ok(indexServiceSource.includes('meta.rerankPool = candidates.length'))
  // 重排必须是本地特征，绝不引模型 / 远程服务。
  assert.ok(!indexServiceSource.includes('fetch('), '检索服务不得发起网络请求')
  assert.ok(indexServiceSource.includes('CONTAINER_TEXT_KEYS'), '容器文案必须走更窄的白名单')
})

// ---------------------------------------------------------------------------
// N) 老工作区工具集迁移：版本化补齐 + 失效 id 提示（真跑，非文本匹配）
// ---------------------------------------------------------------------------
const agentStoreModule = await import(
  new URL('../electron/services/ai-agent-store.js', import.meta.url).href
) as {
  normalizeAgentConfig: (raw: unknown, report?: unknown) => {
    agents: Array<{ id: string; toolIds: string[]; systemPrompt: string; toolIdsVersion?: number }>
  }
  migrateAgentConfig: (config: unknown) => {
    config: { agents: Array<{ toolIds: string[]; systemPrompt: string; toolIdsVersion?: number }> }
    report: {
      added: string[]
      renamed: Array<{ from: string; to: string }>
      dropped: string[]
      promptPatched: string[]
    }
    changed: boolean
  }
  dedupeMigrationReport: (report: {
    added: string[]
    renamed: Array<{ from: string; to: string }>
    dropped: string[]
    promptPatched: string[]
  }) => {
    added: string[]
    renamed: Array<{ from: string; to: string }>
    dropped: string[]
    promptPatched: string[]
  }
}

const legacyAgentConfig = {
  version: 1,
  orchestratorId: 'orchestrator.default',
  allowedSubAgentIds: [],
  agents: [
    {
      id: 'orchestrator.default',
      name: '通用助手',
      kind: 'orchestrator',
      systemPrompt: '你是助手。\n{{tools}}\n',
      toolIds: ['document.read', 'node.style', 'totally.bogus'],
      promptVars: [],
      model: {},
    },
  ],
}

check('老工作区迁移：补齐新工具、改名旧 id、丢弃失效 id、写入工具集版本', () => {
  const report = { added: [] as string[], renamed: [] as Array<{ from: string; to: string }>, dropped: [] as string[], promptPatched: [] as string[] }
  const normalized = agentStoreModule.normalizeAgentConfig(legacyAgentConfig, report)
  const migrated = agentStoreModule.migrateAgentConfig(normalized)
  const agent = migrated.config.agents[0]

  for (const id of ['card.html', 'sketch.generate', 'plan.update', 'skill.read']) {
    assert.ok(agent.toolIds.includes(id), `必须补齐 ${id}`)
    assert.ok(migrated.report.added.includes(id), `${id} 必须记入 added 报告`)
  }
  assert.ok(agent.toolIds.includes('node.template'), 'node.style 应改名为 node.template')
  assert.ok(!agent.toolIds.includes('node.style'), '旧 id 不得残留')
  assert.ok(!agent.toolIds.includes('totally.bogus'), '失效 id 不得残留')
  assert.deepEqual(report.renamed, [{ from: 'node.style', to: 'node.template' }])
  assert.deepEqual(report.dropped, ['totally.bogus'])

  // systemPrompt 补写沙箱 / 计划规范，且不覆盖用户原有内容。
  assert.ok(agent.systemPrompt.includes('card.html'))
  assert.ok(agent.systemPrompt.includes('plan.update'))
  assert.ok(agent.systemPrompt.includes('你是助手。'), '原有提示词不得被覆盖')
  assert.ok(agent.systemPrompt.includes('{{tools}}'), '模板变量不得被吃掉')
  assert.ok(
    agent.systemPrompt.indexOf('card.html') < agent.systemPrompt.indexOf('{{tools}}'),
    '规范应插在 {{tools}} 之前，保持工具清单收尾',
  )
  assert.equal(agent.toolIdsVersion, 2)
  assert.ok(migrated.changed, '有改动时必须标记 changed 以便落盘')
})

check('迁移幂等：已到最新版本时不再补工具，也不重开用户手动关掉的旧工具', () => {
  const normalized = agentStoreModule.normalizeAgentConfig({
    version: 1,
    orchestratorId: 'orchestrator.default',
    allowedSubAgentIds: [],
    agents: [
      {
        id: 'orchestrator.default',
        name: '通用助手',
        kind: 'orchestrator',
        // 用户手动关掉了 sketch.generate / plan.update / skill.read，提示词里已有 card.html 规范。
        systemPrompt: '你是助手。\ncard.html 沙箱规范\n{{tools}}\n',
        toolIds: ['document.read', 'card.html'],
        toolIdsVersion: 2,
        promptVars: [],
        model: {},
      },
    ],
  })
  const migrated = agentStoreModule.migrateAgentConfig(normalized)
  const agent = migrated.config.agents[0]
  assert.deepEqual(migrated.report.added, [], '最新版本不得再补工具')
  assert.deepEqual(migrated.report.promptPatched, [], '已有规范不得重复插入')
  assert.ok(!agent.toolIds.includes('sketch.generate'), '不得重开用户手动关掉的工具')
  assert.ok(!agent.toolIds.includes('plan.update'), '不得重开用户手动关掉的工具')
  assert.ok(!agent.toolIds.includes('skill.read'), '不得重开用户手动关掉的工具')
  assert.equal(agent.toolIdsVersion, 2)
})

check('v1 → v2 迁移：只补 skill.read，已到 v1 的配置不漏补也不重复补', () => {
  const normalized = agentStoreModule.normalizeAgentConfig({
    version: 1,
    orchestratorId: 'orchestrator.default',
    allowedSubAgentIds: [],
    agents: [
      {
        id: 'orchestrator.default',
        name: '通用助手',
        kind: 'orchestrator',
        // 已走过 v1 迁移、提示词已有 card.html 规范；用户手动关掉了 sketch.generate / plan.update。
        systemPrompt: '你是助手。\ncard.html 沙箱规范\n{{tools}}\n',
        toolIds: ['document.read', 'card.html'],
        toolIdsVersion: 1,
        promptVars: [],
        model: {},
      },
    ],
  })
  const migrated = agentStoreModule.migrateAgentConfig(normalized)
  const agent = migrated.config.agents[0]
  assert.deepEqual(migrated.report.added, ['skill.read'], 'v1 → v2 只补 skill.read')
  assert.deepEqual(migrated.report.promptPatched, [], '已有规范不得重复插入')
  assert.ok(!agent.toolIds.includes('sketch.generate'), '不得重开用户手动关掉的工具')
  assert.ok(!agent.toolIds.includes('plan.update'), '不得重开用户手动关掉的工具')
  assert.equal(agent.toolIdsVersion, 2)
  assert.ok(migrated.changed)
})

check('迁移报告跨 agent 聚合后去重：同一 id 只出现一次', () => {
  // 报告跨 agent 聚合，两个 agent 各自命中同一条迁移时不能把同一 id 打印两遍。
  const deduped = agentStoreModule.dedupeMigrationReport({
    added: ['card.html', 'card.html', 'plan.update'],
    renamed: [
      { from: 'node.style', to: 'node.template' },
      { from: 'node.style', to: 'node.template' },
    ],
    dropped: ['totally.bogus', 'totally.bogus'],
    promptPatched: ['card.html', 'card.html'],
  })
  assert.deepEqual(deduped.added, ['card.html', 'plan.update'])
  assert.deepEqual(deduped.renamed, [{ from: 'node.style', to: 'node.template' }])
  assert.deepEqual(deduped.dropped, ['totally.bogus'])
  assert.deepEqual(deduped.promptPatched, ['card.html'])
})

check('迁移实现契约：版本常量 / 别名表 / 读盘迁移落盘 / 保存推版本', () => {
  assert.ok(agentStoreSource.includes('const TOOL_SET_VERSION = 2'))
  assert.ok(agentStoreSource.includes('const TOOL_SET_ADDITIONS = Object.freeze('))
  assert.ok(agentStoreSource.includes("'node.style': 'node.template'"))
  assert.ok(agentStoreSource.includes('export function migrateAgentConfig'))
  assert.ok(agentStoreSource.includes('migrateAgentConfig(config)'))
  assert.ok(
    agentStoreSource.includes('writeJsonAtomic(configPath(getWorkDir()), migrated.config)'),
    '迁移结果必须写回磁盘，否则用户手动关掉的新工具会被每次启动重新打开',
  )
  assert.ok(agentStoreSource.includes('toolIdsVersion: TOOL_SET_VERSION'))
  // 失效 id 必须进报告，不能再静默丢弃。
  assert.ok(agentStoreSource.includes('report?.renamed.push'))
  assert.ok(agentStoreSource.includes('report?.dropped.push'))
})

const agentSettingsSource = stripComments(await readText('../src/features/settings/AgentSettingsSection.tsx'))
const agentDefinitionStoreSource = stripComments(
  await readText('../src/features/ai-agent/model/agentDefinitionStore.ts'),
)
check('失效提示：设置页展示迁移报告并可关闭', () => {
  for (const marker of [
    'data-tm-agent-migration',
    'data-tm-agent-migration-dismiss',
    'data-tm-agent-migration-added',
    'data-tm-agent-migration-prompt',
    'data-tm-agent-migration-renamed',
    'data-tm-agent-migration-dropped',
  ]) {
    assert.ok(agentSettingsSource.includes(marker), `设置页缺少 ${marker}`)
  }
  assert.ok(agentSettingsSource.includes('dismissMigration'))
  assert.ok(agentDefinitionStoreSource.includes('dismissMigration'))
  assert.ok(agentDefinitionStoreSource.includes('migration: result.migration ?? null'))
})

console.log(`\nAI_AGENT_CONTRACTS_PASSED (${checks} checks)`)
