/**
 * 输入仲裁契约门禁。
 *
 * 【为什么需要】仲裁曾经是隐式的：监听器挂在传播路径的哪个节点、谁先注册、谁调用
 * `stopPropagation`，三者共同决定「这次按下归谁」。任何一层新增 / 改挂载点，都可能
 * 悄悄饿死另一层 —— 典型事故是组手势在 window 捕获阶段掐传播，挂在 document 的浮层
 * 关闭监听因此收不到事件，右键菜单点画布不消失。
 *
 * 【本门禁锁住的不变式】
 *  1. 除 `src/shared/input/inputBus.ts` 外，全仓不得在 window / document / ownerDocument
 *     上注册**捕获阶段**的仲裁类事件监听（pointer* / mouse* / click / contextmenu /
 *     keydown / keyup / focusin）。捕获监听是唯一能抢在总线之前动手的形态。
 *  2. 全仓不得出现 `stopImmediatePropagation`（它是唯一能饿死同节点总线监听器的手段），
 *     `src/main.tsx` 的全局异常接管是唯一白名单（它处理的是 error 事件，不参与仲裁）。
 *  3. `main.tsx` 必须在 `createRoot` 之前显式 `installInputBus()`。
 *
 * 【基线】存量违规记录在 `scripts/input-contracts-baseline.json`：**只许缩、不许长**。
 * 新增违规直接失败；基线条目已消失只提示（提醒顺手删掉），不阻塞。
 * 跑 `node --experimental-strip-types scripts/verify-input-contracts.mts --update` 重写基线。
 */
import assert from 'node:assert/strict'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const ROOT = new URL('../', import.meta.url)
const BASELINE_URL = new URL('./input-contracts-baseline.json', import.meta.url)
const BUS_FILE = 'src/shared/input/inputBus.ts'

/** 承载「这次交互归谁」的事件：这些类型的捕获监听才是仲裁入口。 */
const ARBITRATION_TYPES = [
  'pointerdown', 'pointerup', 'pointermove', 'pointercancel',
  'mousedown', 'mouseup', 'click', 'contextmenu',
  'keydown', 'keyup', 'focusin',
]

const HOST_PATTERN = '(?:window|document|ownerDocument|globalThis\\.window|doc|win)'
const LISTENER_RE = new RegExp(
  `${HOST_PATTERN}\\s*\\.\\s*addEventListener\\(\\s*['"](${ARBITRATION_TYPES.join('|')})['"]([^)]*)\\)`,
  'g',
)
const IMMEDIATE_STOP_RE = /\.stopImmediatePropagation\s*\(/g

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

/** 取 addEventListener 的第三个参数（顶层逗号切分），用来判断是不是捕获阶段。 */
function thirdArgument(argsText: string): string {
  const parts: string[] = []
  let depth = 0
  let current = ''
  for (const ch of argsText) {
    if (ch === '(' || ch === '{' || ch === '[') depth += 1
    else if (ch === ')' || ch === '}' || ch === ']') depth -= 1
    if (ch === ',' && depth === 0) {
      parts.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  parts.push(current)
  return (parts[2] ?? '').trim()
}

/**
 * 是否捕获阶段：`true` / `{ capture: true }` / `{ capture: someFlag }` 都算。
 * 变量形式的 capture 也要拦 —— 它同样能抢在总线之前动手，只是更难被肉眼发现。
 */
function isCapture(argsText: string): boolean {
  const third = thirdArgument(argsText)
  if (third === 'true') return true
  return /capture\s*:/.test(third)
}

async function collectSrcFiles(dir: URL, out: string[] = []): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const child = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir)
    if (entry.isDirectory()) {
      await collectSrcFiles(child, out)
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(fileURLToPath(child).replace(/\\/g, '/'))
    }
  }
  return out
}

const files = await collectSrcFiles(new URL('src/', ROOT))
const violations: { file: string; type: string; kind: 'capture-listener' | 'immediate-stop' }[] = []

for (const absolute of files) {
  const rel = absolute.slice(absolute.indexOf('/src/') + 1)
  if (rel === BUS_FILE) continue
  const code = stripComments(await readFile(absolute, 'utf-8'))

  for (const match of code.matchAll(LISTENER_RE)) {
    const [, type, rest] = match
    // 捕获监听才是仲裁入口；冒泡监听不在本门禁范围（它们本来就会被总线的
    // requestNativeStop 挡住，属于既有的「挡下游」语义）。
    if (!isCapture(rest)) continue
    violations.push({ file: rel, type, kind: 'capture-listener' })
  }

  if (rel !== 'src/main.tsx') {
    for (const _ of code.matchAll(IMMEDIATE_STOP_RE)) {
      violations.push({ file: rel, type: '*', kind: 'immediate-stop' })
    }
  }
}

violations.sort((a, b) => (a.file + a.type).localeCompare(b.file + b.type))

// ───────────────────────── 安装顺序 ─────────────────────────
const mainSrc = await readFile(new URL('src/main.tsx', ROOT), 'utf-8')
const installAt = mainSrc.indexOf('installInputBus()')
const rootAt = mainSrc.indexOf('createRoot(')
assert.ok(installAt > 0, 'main.tsx 必须显式安装输入总线（installInputBus()）')
assert.ok(rootAt > installAt, '输入总线必须在 createRoot 之前安装：否则可能被人抢先注册')

// ───────────────────────── 基线比对 ─────────────────────────
const update = process.argv.includes('--update')
const key = (v: { file: string; type: string; kind: string }) => `${v.kind}|${v.file}|${v.type}`

if (update) {
  await writeFile(BASELINE_URL, JSON.stringify(violations, null, 2) + '\n', 'utf-8')
  console.log(`verify-input-contracts: baseline updated (${violations.length} entries)`)
  process.exit(0)
}

let baseline: typeof violations = []
try {
  baseline = JSON.parse(await readFile(BASELINE_URL, 'utf-8')) as typeof violations
} catch {
  baseline = []
}
const baselineKeys = new Set(baseline.map(key))
const currentKeys = new Set(violations.map(key))

const added = violations.filter((v) => !baselineKeys.has(key(v)))
const stale = baseline.filter((v) => !currentKeys.has(key(v)))

assert.equal(
  added.length, 0,
  '新增输入仲裁违规（必须改为 subscribeInput + ctx.consume()，或走 overlayStack）：\n'
  + added.map((v) => `  - ${v.file}  [${v.kind}] ${v.type}`).join('\n'),
)

if (stale.length > 0) {
  console.log('verify-input-contracts: 基线中以下条目已消失，请顺手从 baseline 里删掉：')
  for (const v of stale) console.log(`  - ${v.file}  [${v.kind}] ${v.type}`)
}

console.log(`verify-input-contracts: ok（存量 ${violations.length} 条，仅许缩不许长）`)
