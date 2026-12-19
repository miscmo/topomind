/**
 * 架构依赖方向门禁（分层边界 + 循环依赖）。
 *
 * 【为什么需要】
 * 分层边界此前只靠约定与注释维持：`core` 反向依赖 `stores` / `features`、
 * `application` 直接 import `features` 的内部实现，都不会让任何测试变红，
 * 直到某天想独立复用某个模块时才发现已经拆不开。本门禁把依赖方向变成
 * 可执行断言，与 `verify:input:contracts` / `verify:ipc:contracts` 同一套路数。
 *
 * 【本门禁锁住的不变式】
 *  1. 下行层不得反向依赖上行层（零容忍，无基线）：
 *     - `domain/**`   → 禁止 core / features / stores / plugins / application / hooks / contexts
 *     - `shared/**`   → 禁止 core / domain / features / stores / plugins / application / hooks / contexts
 *     - `stores/**`   → 禁止 features / plugins / application / hooks / contexts
 *     - `core/**`     → 禁止 features / plugins / stores / application / hooks / contexts
 *     - `application/**` → 禁止 hooks / contexts；`plugins/**` 只允许 `plugins/public/**`
 *     - `hooks/**`    → 禁止 features / plugins / contexts
 *       `hooks/`（尤其 `hooks/useGraph` + `contexts/GraphContext`）是 application 编排的 hook 形态：
 *       允许依赖 stores / core / application / domain / shared，禁止回指 features（防止编排层被页面实现绑死）。
 *  2. 渲染层（`src/**`）不得引用 `electron`、`node:*`，也不得用相对路径跳出 `src/`。
 *  3. 不得存在静态循环依赖（Barrel 再导出也算边），发现即失败。
 *  4. `application → features` 与跨 feature 依赖：存量记入基线，**只许缩、不许长**。
 *     AI patch 引擎已迁入 `application/ai/patch`，剩余条目是待收口的历史存量。
 *     application 调用 `features/<x>/public.ts`（公共契约出口）不算越层，不计入基线。
 *     新增一条深引就失败；条目消失只提示，提醒顺手从基线里删掉。
 *  5. feature 公共出口：目标 feature 根部存在 `public.ts` 时，其它 feature 只能引用它
 *     （`src/features/<to>/public.ts`），不得深引内部文件；未提供 public.ts 的 feature 不约束。
 *     存量深引记入 `featurePrivateImports` 基线，同样只许缩、不许长。
 *
 * 【基线条目格式】
 *  - `applicationToFeatures`：`<源文件> -> <解析后的目标文件>`（精确到文件，避免「多 import 一个」被吞掉）
 *  - `featureToFeature`：`<源 feature> -> <目标 feature>`
 *  - `featurePrivateImports`：`<源文件> -> <解析后的目标文件>`（仅目标 feature 有 public.ts 的跨 feature 深引）
 *
 * 跑法：npm run verify:arch:boundaries（已接入 scripts/verify-all.mjs）
 * 重写基线：node --experimental-strip-types scripts/verify-arch-boundaries.mts --update
 */
import assert from 'node:assert/strict'
import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC_DIR = path.join(ROOT, 'src')
const BASELINE_FILE = path.join(ROOT, 'scripts', 'arch-boundaries-baseline.json')
const SCRIPT_NAME = 'verify:arch:boundaries'
const UPDATE = process.argv.includes('--update')

interface LayerRule {
  from: string
  forbid: readonly string[]
}

/** 零容忍的下行层规则：from 层禁止依赖 forbid 中任一层的任何文件。 */
const LAYER_RULES: readonly LayerRule[] = [
  { from: 'domain', forbid: ['core', 'features', 'stores', 'plugins', 'application', 'hooks', 'contexts'] },
  { from: 'shared', forbid: ['core', 'domain', 'features', 'stores', 'plugins', 'application', 'hooks', 'contexts'] },
  { from: 'stores', forbid: ['features', 'plugins', 'application', 'hooks', 'contexts'] },
  { from: 'core', forbid: ['features', 'plugins', 'stores', 'application', 'hooks', 'contexts'] },
  { from: 'application', forbid: ['hooks', 'contexts'] },
  { from: 'hooks', forbid: ['features', 'plugins', 'contexts'] },
]

const SOURCE_FILE_RE = /\.(ts|tsx)$/
const SPEC_RESOLVE_EXTS = ['.ts', '.tsx', '.js', '.jsx', '/index.ts', '/index.tsx', '']

const rel = (fullPath: string): string => path.relative(ROOT, fullPath).split(path.sep).join('/')

async function listSourceFiles(dir: string, out: string[] = []): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) await listSourceFiles(fullPath, out)
    else if (SOURCE_FILE_RE.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(fullPath)
  }
  return out
}

/** 去掉块注释与行注释（字符串里的 // 可能被误删，但只影响 import 解析，宁可少判不误判）。 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

function collectSpecifiers(source: string): string[] {
  const code = stripComments(source)
  const specs: string[] = []
  const patterns = [
    /\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  for (const pattern of patterns) {
    let match: RegExpExecArray | null
    while ((match = pattern.exec(code)) !== null) specs.push(match[1])
  }
  return specs
}

async function isFile(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isFile()
  } catch {
    return false
  }
}

/** 相对路径 / `@/` 别名解析到 `src/` 内的真实文件；裸包名（含 electron）返回 null。 */
async function resolveSpecifier(fromFile: string, spec: string): Promise<string | null> {
  let base: string | null = null
  if (spec.startsWith('.')) base = path.resolve(path.dirname(fromFile), spec)
  else if (spec.startsWith('@/')) base = path.join(SRC_DIR, spec.slice(2))
  if (!base) return null
  for (const ext of SPEC_RESOLVE_EXTS) {
    const candidate = base + ext
    if (await isFile(candidate)) return rel(candidate)
  }
  return null
}

interface Edge {
  from: string
  spec: string
  to: string | null
}

async function main() {
  const files = await listSourceFiles(SRC_DIR)
  const edges: Edge[] = []
  for (const file of files) {
    const source = await readFile(file, 'utf8')
    for (const spec of collectSpecifiers(source)) {
      edges.push({ from: rel(file), spec, to: await resolveSpecifier(file, spec) })
    }
  }

  // ── 1) 严格规则：零容忍违规 ──────────────────────────────────────────
  const strictViolations: string[] = []
  for (const edge of edges) {
    const fromLayer = edge.from.split('/')[1]
    const rule = LAYER_RULES.find((item) => item.from === fromLayer)
    if (rule) {
      if (edge.spec === 'electron' || edge.spec.startsWith('electron/')) {
        strictViolations.push(`${edge.from} -> ${edge.spec}  [渲染层禁止引用 electron]`)
        continue
      }
      if (edge.spec.startsWith('node:')) {
        strictViolations.push(`${edge.from} -> ${edge.spec}  [渲染层禁止引用 node:*]`)
        continue
      }
      if (!edge.to) {
        if (edge.spec.startsWith('.') && !path.resolve(path.dirname(path.join(ROOT, edge.from)), edge.spec).startsWith(SRC_DIR + path.sep)) {
          strictViolations.push(`${edge.from} -> ${edge.spec}  [相对路径跳出 src/]`)
        }
        continue
      }
      const toLayer = edge.to.split('/')[1]
      if (rule.forbid.includes(toLayer)) {
        strictViolations.push(`${edge.from} -> ${edge.to}  [${fromLayer} 不得依赖 ${toLayer}]`)
      }
      if (fromLayer === 'application' && toLayer === 'plugins' && !edge.to.startsWith('src/plugins/public/')) {
        strictViolations.push(`${edge.from} -> ${edge.to}  [application 只允许依赖 plugins/public]`)
      }
    } else if (edge.spec === 'electron' || edge.spec.startsWith('electron/') || edge.spec.startsWith('node:')) {
      strictViolations.push(`${edge.from} -> ${edge.spec}  [渲染层禁止引用 electron / node:*]`)
    }
  }

  // ── 2) 基线规则：application → features、跨 feature 依赖 ──────────────
  const applicationToFeatures = new Set<string>()
  const featureToFeature = new Set<string>()
  for (const edge of edges) {
    if (!edge.to) continue
    const fromFeature = edge.from.match(/^src\/features\/([^/]+)\//)
    const toFeature = edge.to.match(/^src\/features\/([^/]+)\//)
    if (edge.from.startsWith('src/application/') && toFeature) {
      // feature 公共出口 public.ts 是对外契约面，application 可经它调用；深引内部实现才计入存量。
      if (/^src\/features\/[^/]+\/public\.ts$/.test(edge.to)) continue
      applicationToFeatures.add(`${edge.from} -> ${edge.to}`)
    } else if (fromFeature && toFeature && fromFeature[1] !== toFeature[1]) {
      featureToFeature.add(`${fromFeature[1]} -> ${toFeature[1]}`)
    }
  }

  // ── 2.5) feature 公共出口：目标 feature 有 public.ts 时，跨 feature 只能引用它 ──
  const featurePrivateImports = new Set<string>()
  const publicEntryCache = new Map<string, boolean>()
  for (const edge of edges) {
    if (!edge.to) continue
    const fromFeature = edge.from.match(/^src\/features\/([^/]+)\//)
    const toTarget = edge.to.match(/^src\/features\/([^/]+)\/(.+)$/)
    if (!fromFeature || !toTarget || fromFeature[1] === toTarget[1]) continue
    if (toTarget[2] === 'public.ts') continue
    let hasPublic = publicEntryCache.get(toTarget[1])
    if (hasPublic === undefined) {
      hasPublic = await isFile(path.join(SRC_DIR, 'features', toTarget[1], 'public.ts'))
      publicEntryCache.set(toTarget[1], hasPublic)
    }
    if (hasPublic) featurePrivateImports.add(`${edge.from} -> ${edge.to}`)
  }

  // ── 3) 循环依赖：SCC 检出全部强连通分量（含 Barrel 再导出边）──────────
  const graph = new Map<string, string[]>()
  for (const edge of edges) {
    if (!edge.to) continue
    const list = graph.get(edge.from) ?? []
    if (edge.to !== edge.from) list.push(edge.to)
    graph.set(edge.from, list)
  }
  const index = new Map<string, number>()
  const low = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const cycles: string[][] = []
  let counter = 0
  const visit = (node: string): void => {
    index.set(node, counter)
    low.set(node, counter)
    counter += 1
    stack.push(node)
    onStack.add(node)
    for (const next of graph.get(node) ?? []) {
      if (!graph.has(next)) continue
      if (!index.has(next)) {
        visit(next)
        low.set(node, Math.min(low.get(node)!, low.get(next)!))
      } else if (onStack.has(next)) {
        low.set(node, Math.min(low.get(node)!, index.get(next)!))
      }
    }
    if (low.get(node) === index.get(node)) {
      const component: string[] = []
      while (true) {
        const item = stack.pop()!
        onStack.delete(item)
        component.push(item)
        if (item === node) break
      }
      if (component.length > 1) cycles.push(component.sort())
    }
  }
  for (const node of graph.keys()) {
    if (!index.has(node)) visit(node)
  }
  cycles.sort((a, b) => a[0].localeCompare(b[0]))

  // ── 4) 基线对比：只许缩、不许长 ───────────────────────────────────────
  interface Baseline {
    applicationToFeatures: string[]
    featureToFeature: string[]
    featurePrivateImports?: string[]
  }
  if (UPDATE) {
    const next: Baseline = {
      applicationToFeatures: [...applicationToFeatures].sort(),
      featureToFeature: [...featureToFeature].sort(),
      featurePrivateImports: [...featurePrivateImports].sort(),
    }
    await writeFile(BASELINE_FILE, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    console.log(`verify-arch-boundaries: baseline updated（application→features ${next.applicationToFeatures.length} 条，跨 feature ${next.featureToFeature.length} 对，跨 feature 深引 ${next.featurePrivateImports?.length ?? 0} 条）`)
    return
  }

  let baseline: Baseline = { applicationToFeatures: [], featureToFeature: [], featurePrivateImports: [] }
  try {
    baseline = JSON.parse(await readFile(BASELINE_FILE, 'utf8')) as Baseline
  } catch {
    baseline = { applicationToFeatures: [], featureToFeature: [], featurePrivateImports: [] }
  }

  const compare = (label: string, current: Set<string>, allowed: readonly string[]): void => {
    const allowedSet = new Set(allowed)
    const added = [...current].filter((item) => !allowedSet.has(item)).sort()
    const stale = allowed.filter((item) => !current.has(item))
    assert.equal(
      added.length, 0,
      `${label} 新增越层依赖（禁止方向：由上层实现回流到下层/旁路；如确有需要，先迁移目标或走架构评审并显式更新基线）：\n`
      + added.map((item) => `  - ${item}`).join('\n'),
    )
    if (stale.length > 0) {
      console.log(`verify-arch-boundaries: ${label} 基线中以下条目已消失，请顺手移除：`)
      for (const item of stale) console.log(`  - ${item}`)
    }
  }

  // 先跑基线对比（增量提示），再统一断言硬约束，失败信息更完整。
  compare('application → features', applicationToFeatures, baseline.applicationToFeatures ?? [])
  compare('跨 feature 依赖', featureToFeature, baseline.featureToFeature ?? [])
  compare('跨 feature 深引（仅目标 feature 提供 public.ts 时）', featurePrivateImports, baseline.featurePrivateImports ?? [])

  assert.equal(
    strictViolations.length, 0,
    '存在分层越界 / 渲染层违禁依赖（必须修复，不接受基线）：\n'
    + [...strictViolations].sort().map((item) => `  - ${item}`).join('\n'),
  )

  if (cycles.length > 0) {
    assert.fail(
      `检测到 ${cycles.length} 个循环依赖（必须打断，不接受基线）：\n`
      + cycles.map((component) => `  - ${component.join(' ↔ ')}`).join('\n'),
    )
  }

  // ── 5) 门禁自身登记校验（与 verify:ipc:contracts 同一约定）──────────────
  const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8')) as { scripts?: Record<string, string> }
  assert.ok(pkg.scripts?.[SCRIPT_NAME], `package.json 缺少脚本 ${SCRIPT_NAME}`)
  const verifyAll = await readFile(path.join(ROOT, 'scripts', 'verify-all.mjs'), 'utf8')
  assert.ok(verifyAll.includes(`'${SCRIPT_NAME}'`), `scripts/verify-all.mjs 的 STEPS 未登记 ${SCRIPT_NAME}`)

  console.log(
    `verify-arch-boundaries: ok（严格违规 0 · 循环依赖 0 · `
    + `application→features 存量 ${applicationToFeatures.size} 条 / 跨 feature ${featureToFeature.size} 对 / `
    + `跨 feature 深引 ${featurePrivateImports.size} 条，仅许缩不许长）`,
  )
}

await main()
