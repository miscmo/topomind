/**
 * 全项目 lint「防新增」门禁（errors + warnings 双基线）。
 *
 * 背景：历史上存在约 250 个 error 与少量 warning（no-explicit-any / react-hooks 新规则 /
 * 空 catch / no-console 等），一次性重写既不现实也容易引入行为变化。这里冻结当前基线，保证：
 *   - 任何新文件带 error / warning → 失败；
 *   - 任何已有文件 error / warning 数上升 → 失败；
 *   - 修掉历史债后只会提示「可下调基线」，不会失败。
 *
 * 12-19 已把全项目清零（0 errors / 0 warnings），基线随之归零：
 * 之后任何新增的 error 或 warning 都会直接让门禁失败。
 *
 * 用法：
 *   npm run verify:lint:baseline            # 校验
 *   npm run lint:baseline:update           # 修完历史债后重建基线
 *
 * 与 `npm run lint` 使用同一套 eslint 配置和同一条命令（eslint . -f json），
 * 因此 eslint.config.js 的 ignores 变更会同时反映到基线里。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const baselinePath = path.join(here, 'lint-baseline.json')
const update = process.argv.includes('--update')
const eslintBin = path.join(root, 'node_modules', 'eslint', 'bin', 'eslint.js')

const run = spawnSync(process.execPath, [eslintBin, '.', '-f', 'json'], {
  cwd: root,
  encoding: 'utf8',
  // eslint 的 JSON 输出在 Windows 上按 UTF-8 计会明显大于字符数，且随文件数增长；
  // 32MB 在 5966 模块的项目里已被打满（spawnSync ENOBUFS），放宽到 128MB。
  maxBuffer: 128 * 1024 * 1024,
})
if (run.error) throw run.error
// eslint 的退出码：0=无 error，1=有 error（预期），>1=配置或运行故障。
if (run.status === null || run.status > 1) {
  console.error('eslint 执行失败：', run.stderr || `exit ${run.status}`)
  process.exit(1)
}

let results
try {
  results = JSON.parse(run.stdout)
} catch (error) {
  console.error('无法解析 eslint JSON 输出：', String(error))
  console.error((run.stdout || '').slice(0, 500))
  process.exit(1)
}

/** 按规则等级字段（errorCount / warningCount）统计各文件数量并排序。 */
function collectCounts(field) {
  const byFile = {}
  let total = 0
  for (const file of results) {
    const count = file[field] || 0
    if (!count) continue
    const rel = path.relative(root, file.filePath).split(path.sep).join('/')
    byFile[rel] = count
    total += count
  }
  const sorted = Object.fromEntries(Object.entries(byFile).sort(([a], [b]) => a.localeCompare(b)))
  return { total, byFile: sorted }
}

const errors = collectCounts('errorCount')
const warnings = collectCounts('warningCount')
const errorFiles = Object.keys(errors.byFile).length
const warningFiles = Object.keys(warnings.byFile).length

if (update) {
  fs.writeFileSync(
    baselinePath,
    `${JSON.stringify({ total: errors.total, byFile: errors.byFile, warnings }, null, 2)}\n`,
    'utf8'
  )
  console.log(
    `Lint baseline updated: ${errors.total} errors in ${errorFiles} files, ${warnings.total} warnings in ${warningFiles} files`
  )
  process.exit(0)
}

if (!fs.existsSync(baselinePath)) {
  console.error('缺少 lint 基线，请先运行 npm run lint:baseline:update')
  process.exit(1)
}
const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'))
// 旧基线没有 warnings 字段时按 0 处理：等价于「不允许新增任何 warning」。
const warningBaseline = baseline.warnings ?? { total: 0, byFile: {} }
const regressions = []
for (const [file, count] of Object.entries(errors.byFile)) {
  const was = baseline.byFile?.[file] ?? 0
  if (count > was) regressions.push(`${file}: ${was} → ${count} errors`)
}
if (errors.total > baseline.total) regressions.push(`total: ${baseline.total} → ${errors.total} errors`)
for (const [file, count] of Object.entries(warnings.byFile)) {
  const was = warningBaseline.byFile?.[file] ?? 0
  if (count > was) regressions.push(`${file}: ${was} → ${count} warnings`)
}
if (warnings.total > warningBaseline.total) {
  regressions.push(`total: ${warningBaseline.total} → ${warnings.total} warnings`)
}

if (regressions.length) {
  console.error('Lint baseline regression（历史债只允许减少，不允许新增）：')
  for (const line of regressions) console.error(`- ${line}`)
  process.exit(1)
}

console.log(
  `Lint baseline verified: ${errors.total} errors / ${errorFiles} files, ${warnings.total} warnings / ${warningFiles} files (baseline ${baseline.total} errors, ${warningBaseline.total} warnings)`
)
const errorDelta = baseline.total - errors.total
const warningDelta = warningBaseline.total - warnings.total
if (errorDelta > 0 || warningDelta > 0) {
  console.log(
    `历史告警减少了 errors ${errorDelta} / warnings ${warningDelta}，可运行 npm run lint:baseline:update 下调基线`
  )
}
