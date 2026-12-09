/**
 * 启动归位真机回归（独立 CDP 端口 9272，复用分段计时夹具）。
 *
 * 断言的不是「菜单能不能打开」，而是「冷态成本有没有被归位」：
 *   - 启动结算确实执行且未超时；
 *   - 启动期不残留任何菜单 DOM（交互 / 结算选择器都为 0）；
 *   - 冷启动第一次右键 < 150ms 且没有 longtask；
 *   - 汇总里全部 7 次右键都在 150ms 内、且无 longtask。
 *
 * 不进全量 verify（要拉起独立 Electron），但改到启动链路 / 覆盖层时必须跑。
 *   npm run verify:layout:settlement:gui
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = 9272
const MAX_FIRST_MENU_MS = 150

const result = spawnSync(process.execPath, ['scripts/diag-context-menu-latency.mjs'], {
  cwd: PROJECT,
  env: { ...process.env, TOPOMIND_CDP_PORT: String(PORT) },
  encoding: 'utf8',
  timeout: 300000,
  maxBuffer: 20 * 1024 * 1024,
})
const output = `${result.stdout || ''}\n${result.stderr || ''}`
if (result.error || result.status !== 0) {
  console.error(output)
  throw result.error ?? new Error(`诊断夹具退出码 ${result.status}`)
}

const settlementMatch = output.match(/启动归位结算: (.+)/)
assert.ok(settlementMatch, '必须能读到启动归位结算结果')
const settlement = JSON.parse(settlementMatch[1])
assert.ok(settlement && typeof settlement.durationMs === 'number',
  '启动归位必须真实执行（不是 null）')
assert.equal(settlement.timedOut, false, '启动归位不得靠超时兜底结束')
console.log(`启动归位耗时: ${settlement.durationMs}ms（已计入启动阶段）`)

const strayMatch = output.match(/启动期残留菜单 DOM: (.+)/)
assert.ok(strayMatch, '必须能读到启动期残留 DOM 计数')
const stray = JSON.parse(strayMatch[1])
assert.equal(stray.interactive, 0, '启动结算的 DOM 不得冒充交互菜单')
assert.equal(stray.settlement, 0, '启动结算结束后不得残留菜单 DOM')

const firstMatch = output.match(/01 画布·冷启动首次[^\n]*\n\s*wall=\s*(\d+)ms/)
assert.ok(firstMatch, '必须能读到冷启动首次右键耗时')
const firstMs = Number(firstMatch[1])
assert.ok(firstMs < MAX_FIRST_MENU_MS,
  `冷启动首次右键 ${firstMs}ms，超过 ${MAX_FIRST_MENU_MS}ms —— 冷态成本又落回交互路径了`)

const summary = output.slice(output.indexOf('===== 汇总 ====='))
assert.ok(summary.length > 0, '必须能读到汇总')
const walls = [...summary.matchAll(/wall=\s*(\d+)ms/g)].map((m) => Number(m[1]))
assert.ok(walls.length >= 7, `汇总应有 7 行右键样本，实际 ${walls.length}`)
assert.ok(walls.every((ms) => ms < MAX_FIRST_MENU_MS),
  `有右键样本超过 ${MAX_FIRST_MENU_MS}ms: ${JSON.stringify(walls)}`)
const longtasks = [...summary.matchAll(/longtask=([^\s]+)/g)].map((m) => m[1])
assert.ok(longtasks.length > 0 && longtasks.every((v) => v === '-'),
  `交互期出现长任务: ${JSON.stringify(longtasks)}`)

console.log(`LAYOUT_SETTLEMENT_GUI_PASSED (首次右键 ${firstMs}ms，7 次样本 ${JSON.stringify(walls)}，零 longtask)`)
