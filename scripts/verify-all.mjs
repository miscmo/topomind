/**
 * 一键门禁总入口。
 *
 * 为什么不用 package.json 里的 `"a && b && c"`：Windows 上 npm 脚本由
 * PowerShell 5.1 / cmd 执行，`&&` 在 PowerShell 5.1 不是有效语句分隔符，
 * 会直接 ParserError。改成 Node 顺序 spawn，跨平台行为一致，且任一步失败即停。
 */
import { spawnSync } from 'node:child_process'

const STEPS = [
  ['npm', ['run', 'verify:design']],
  ['npm', ['run', 'verify:ai:markdown']],
  ['npm', ['run', 'verify:markdown:table:paste']],
  ['npm', ['run', 'verify:ai:models']],
  ['npm', ['run', 'typecheck']],
  ['npm', ['run', 'verify:critical']],
  ['npm', ['run', 'verify:db:contracts']],
  ['npm', ['run', 'verify:db:core']],
  ['npm', ['run', 'verify:layout:settlement']],
  ['npm', ['run', 'verify:fixture:contracts']],
  ['npm', ['run', 'verify:room:summary']],
  ['npm', ['run', 'verify:storage']],
  ['npm', ['run', 'verify:storage:credentials']],
  ['npm', ['run', 'verify:storage:config:persistence']],
  ['npm', ['run', 'verify:batch:delete']],
  ['npm', ['run', 'verify:zoom:mode']],
  ['npm', ['run', 'verify:canvas:grid']],
  ['npm', ['run', 'verify:canvas:new-node-size']],
  ['npm', ['run', 'verify:canvas:cell-region-shift']],
  ['npm', ['run', 'verify:canvas:cell-range-selection']],
  ['npm', ['run', 'verify:node:groups']],
  ['npm', ['run', 'verify:overlay:dismiss']],
  ['npm', ['run', 'verify:input:contracts']],
  ['npm', ['run', 'verify:canvas:pan']],
  ['npm', ['run', 'verify:canvas:zoom:persistence']],
  ['npm', ['run', 'verify:canvas:ruler']],
  ['npm', ['run', 'verify:canvas:scrollbar']],
  ['npm', ['run', 'verify:canvas:detail-budget']],
  ['npm', ['run', 'verify:canvas:edge-batch-layer']],
  ['npm', ['run', 'verify:contracts']],
  // 节点样式模板化 P0~P4 专项（纯函数 + 静态契约，GUI 冒烟另跑，不进全量清单）。
  ['npm', ['run', 'verify:node:decoration:scale']],
  ['npm', ['run', 'verify:node:template']],
  ['npm', ['run', 'verify:node:template:settings']],
  ['npm', ['run', 'verify:node:template:render']],
  ['npm', ['run', 'verify:node:template:cleanup']],
  ['npm', ['run', 'verify:ai:sessions']],
  ['npm', ['run', 'verify:document:session:flush']],
  ['npm', ['run', 'verify:html:import']],
  ['npm', ['run', 'verify:markdown:import']],
  ['npm', ['run', 'verify:plugins']],
  ['npm', ['run', 'verify:logging']],
  ['npm', ['run', 'verify:lint:baseline']],
]

for (const [command, args] of STEPS) {
  console.log(`\n=== ${command} ${args.join(' ')} ===`)
  const result = spawnSync(command, args, { stdio: 'inherit', shell: true })
  if (result.status !== 0) {
    console.error(`STEP_FAILED: ${command} ${args.join(' ')} (exit ${result.status})`)
    process.exit(result.status ?? 1)
  }
}
console.log('\nALL_VERIFY_PASSED')
