/**
 * Agent 上下文门禁：确保面向 agent 的文本保持精简、可执行机制优先、历史文档不充当测试真源。
 *
 * 检查项：
 *  1. 根目录 AGENTS.md 存在且不超过 2500 字节 / 60 行，不包含已被删除的通用模板词；
 *  2. `.cursor/rules` 不再保留自动注入的通用模板规则；
 *  3. `docs/design/README.md` 覆盖目录内全部 markdown 文件（新文档必须声明状态）；
 *  4. 生成视图 `agent-tools.generated.md` 存在且声明生成来源，`event-coverage.md` 存在；
 *  5. 验证脚本只能读取生成物（`event-coverage.md` / `agent-tools.generated.md`），
 *     禁止再断言历史设计文档正文（防文档变回规范真源）；
 *  6. eslint 保留由文字转化来的 no-enum 规则；package.json / verify-all 登记新门禁。
 */
import assert from 'node:assert/strict'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel: string) => readFile(path.join(ROOT, rel), 'utf8')

let checks = 0
async function check(name: string, fn: () => Promise<void> | void) {
  try {
    await fn()
  } catch (error) {
    console.error(`  FAIL ${name}`)
    throw error
  }
  checks += 1
  console.log(`  ok  ${name}`)
}

const agentsPath = path.join(ROOT, 'AGENTS.md')
const agentsRaw = await readFile(agentsPath, 'utf8')
const agentsBytes = (await stat(agentsPath)).size
const agentsLines = agentsRaw.trimEnd().split(/\r?\n/).length

await check('AGENTS.md 精简预算（<=2500 字节 / <=60 行）', () => {
  assert.ok(agentsBytes <= 2500, `AGENTS.md 超预算: ${agentsBytes} bytes > 2500`)
  assert.ok(agentsLines <= 60, `AGENTS.md 过多行: ${agentsLines} > 60`)
})

await check('根指令不再包含已废弃通用模板内容', () => {
  for (const banned of ['v0.dev', 'TanStack', 'Next.js App Router', 'packages/ui/src/components', 'genius at reasoning']) {
    assert.ok(!agentsRaw.includes(banned), `AGENTS.md 含有失效模板词: ${banned}`)
  }
})

await check('.cursor/rules 不再自动注入通用模板规则', async () => {
  let entries: string[] = []
  try {
    entries = (await readdir(path.join(ROOT, '.cursor/rules'))).filter((name) => name.endsWith('.mdc'))
  } catch {
    entries = []
  }
  assert.deepEqual(entries, [], `仍有会被自动加载的 cursor 规则: ${entries.join(', ')}`)
})

await check('docs/design/README.md 覆盖全部设计文档', async () => {
  const index = await read('docs/design/README.md')
  const files = (await readdir(path.join(ROOT, 'docs/design'))).filter((name) => name.endsWith('.md') && name !== 'README.md')
  for (const file of files) {
    assert.ok(index.includes(`\`${file}\``), `docs/design/README.md 缺少条目: ${file}`)
  }
})

await check('生成视图存在且声明来源', async () => {
  const toolDoc = await read('docs/design/agent-tools.generated.md')
  assert.ok(toolDoc.includes('gen:agent-tools') && toolDoc.includes('禁止手改'), '工具目录生成视图缺少来源声明')
  assert.ok(toolDoc.includes('`workspace.getContext`'), '工具目录生成视图内容为空')
  const coverage = await read('docs/design/event-coverage.md')
  assert.ok(coverage.includes('事件目录逐项覆盖率核对表'), '事件覆盖率生成视图异常')
})

const stripComments = (source: string) => source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\/\/[^\n]*/g, '')

await check('verify 脚本只允许读取生成文档作为真源', async () => {
  const scriptDir = path.join(ROOT, 'scripts')
  const scripts = (await readdir(scriptDir)).filter((name) => /^verify-.*\.(mts|mjs)$/.test(name))
  const allowed = new Set(['event-coverage.md', 'agent-tools.generated.md'])
  const docRead = /(?:readText|readSource|readFile|readGalaxyText|read)\s*\(\s*['"]([^'"]*docs\/design\/[^'"]+)['"]/g
  const violations: string[] = []
  for (const name of scripts) {
    // 本脚本自身负责校验索引/生成物存在性，不属于契约断言。
    if (name === 'verify-agent-docs.mts') continue
    const source = stripComments(await readFile(path.join(scriptDir, name), 'utf8'))
    for (const match of source.matchAll(docRead)) {
      const base = path.basename(match[1])
      if (!allowed.has(base)) violations.push(`${name} -> ${match[1]}`)
    }
    const arrayEntry = /['"]\.\.\/docs\/design\/[^'"]+['"]/g
    for (const match of source.matchAll(arrayEntry)) {
      const base = path.basename(match[0].replace(/['"]/g, ''))
      if (!allowed.has(base)) violations.push(`${name} -> array ${match[0]}`)
    }
  }
  assert.deepEqual(violations, [], `verify 脚本仍耦合历史文档正文:\n${violations.join('\n')}`)
})

await check('由文本转化的 lint 规则仍在（禁 enum）', async () => {
  const config = await read('eslint.config.js')
  assert.ok(config.includes('TSEnumDeclaration'), 'eslint.config.js 缺少 TSEnumDeclaration 规则')
})

await check('新脚本与门禁已登记', async () => {
  const pkg = JSON.parse(await read('package.json'))
  assert.ok(pkg.scripts['gen:agent-tools'], 'package.json 缺少 gen:agent-tools')
  assert.ok(pkg.scripts['verify:agent:docs'], 'package.json 缺少 verify:agent:docs')
  const verifyAllSource = await read('scripts/verify-all.mjs')
  assert.ok(verifyAllSource.includes("'verify:agent:docs'"), 'scripts/verify-all.mjs STEPS 缺少 verify:agent:docs')
})

console.log(`AGENT_DOCS_VERIFIED: ${checks} checks passed (AGENTS.md ${agentsBytes} bytes / ${agentsLines} lines)`)
