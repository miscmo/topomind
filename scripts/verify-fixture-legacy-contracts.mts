/**
 * GUI 夹具的「已下线入口」契约门禁。
 *
 * 背景（12-09）：`verify-canvas-grid-gui` / `verify-node-body-gui` 里仍拿
 * `data-tm-canvas-node-style` / `data-tm-node-layout-toggle` /
 * `data-tm-node-title-toggle` 当 waitFor 条件或点击目标。这些 DOM 在 P4 模板化后
 * 已删除，结果不只是几条 FAIL —— 更严重的是整段验证被 `if (ready)` 静默跳过：
 * 画布格子夹具报 32/35，实际有 11 条主体验证压根没跑。
 *
 * 规则：
 *  1. 已删选择器只允许出现在负向断言或注释里，不得再作为等待 / 点击目标；
 *  2. 现行入口（左栏画布设置的三个分区）必须在源码中真实存在；
 *  3. 两个夹具必须保留对现行入口的正向使用，防止「直接删断言」式清债；
 *  4. 凡是自己在夹具里造 kbs/ 旧档目录的，都必须自己把目录导入 SQLite（动态扫描）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

/** P4 后源码里已无任何渲染点的 DOM 契约（含前缀族，如 -radius / -apply）。 */
const DEAD_SELECTORS = [
  'data-tm-canvas-node-style',
  'data-tm-canvas-settings-section="nodes"',
  'data-tm-node-layout-toggle',
  'data-tm-node-title-toggle',
]

const fixtures = fs.readdirSync(path.join(ROOT, 'scripts'))
  .filter((name) => name.endsWith('.mjs') && name.includes('gui'))
  .sort()
assert.ok(fixtures.length >= 5, `扫描到的 GUI 夹具过少：${fixtures.length}`)

for (const file of fixtures) {
  const lines = read(`scripts/${file}`).split(/\r?\n/)
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim()
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue
    if (!DEAD_SELECTORS.some((selector) => line.includes(selector))) continue
    const negative = /!document\.querySelector/.test(line)
    const activeUse = /\.click\(\)|setReactInput|waitFor\(/.test(line)
    assert.ok(negative && !activeUse,
      `${file}:${index + 1} 已下线选择器只能用于负向断言，不能当等待 / 点击目标：${trimmed}`)
  }
}

// 「等一个幽灵 DOM」会让整段验证静默跳过，所以 ready 目标必须在源码里真实存在。
const aliveTargets = [
  ['src/features/graph/GraphPage/components/CanvasGridSettings.tsx', 'data-tm-canvas-grid-settings'],
  ['src/features/graph/GraphPage/components/CanvasSettingsPanel.tsx', 'data-tm-canvas-connect-handles'],
  ['src/features/graph/GraphPage/components/CanvasSelectedNodeSettings.tsx', 'data-tm-selected-node-settings'],
]
for (const [srcFile, selector] of aliveTargets) {
  assert.ok(read(srcFile).includes(selector), `${srcFile} 必须保留 ${selector}`)
}

// 清债不能靠删断言：节点级排版的四个入口、格子与手柄主链路都还得真跑。
const nodeBody = read('scripts/verify-node-body-gui.mjs')
for (const selector of [
  'data-tm-selected-node-layout-vertical',
  'data-tm-selected-node-layout-horizontal',
  'data-tm-selected-node-show-title-on',
  'data-tm-selected-node-show-title-off',
]) {
  assert.ok(nodeBody.includes(selector), `verify-node-body-gui.mjs 必须验证现行排版入口 ${selector}`)
}
const canvasGrid = read('scripts/verify-canvas-grid-gui.mjs')
for (const selector of ['data-tm-canvas-grid-apply', 'data-tm-canvas-connect-handles-off']) {
  assert.ok(canvasGrid.includes(selector), `verify-canvas-grid-gui.mjs 必须验证 ${selector}`)
}

// 【2026-12-13】旧档自动迁移已从运行时下线：造 kbs/ 目录的夹具必须在 setup
// 末尾自己把目录导入 SQLite。漏掉就会从「进入工作空间」起全军覆没
// （canvas-grid 曾 4/29、node-body 曾 5/48，linked / cardspec 同样整体跪），
// 且极易被误判成产品回归。
//
// 【2026-12-16】原先这里写死了 4 个文件名，结果是「静默腐烂」：新增 / 漏改的
// 夹具没人管，`verify-input-focus-gui` 与 `verify-ai-sessions-gui` 就是这样
// 一路烂到「工作区里根本没有 topomind.db」才被发现（另有 12 个同类）。
// 现在改成**动态扫描**：凡是自己在夹具里造旧档目录（mkdirSync 出 kbs/，或
// writeFileSync 写 _graph.json）的 GUI 夹具，都必须显式导入 SQLite。
// 负向存在性断言（`!fs.existsSync(path.join(WORKDIR, 'kbs', ...))`）与注释
// 不算造目录，不会被误伤（verify-db-gui 即属此类，它直接建库）。
const stripComments = (source) => source
  .split(/\r?\n/)
  .filter((line) => {
    const trimmed = line.trim()
    return !trimmed.startsWith('//') && !trimmed.startsWith('*') && !trimmed.startsWith('/*')
  })
  .join('\n')
const buildsLegacyDir = (source) => {
  const code = stripComments(source)
  const makesKbsDir = /mkdirSync\([\s\S]{0,160}?['"`]kbs['"`]/.test(code)
  const writesGraph = /writeFileSync\([\s\S]{0,200}?(_graph\.json|GRAPH_FILE|graphPath)/.test(code)
  return makesKbsDir || writesGraph
}
const SELF_BUILT_MARKER = 'fixture:self-built-db'

const legacyFixtures = fixtures.filter((file) => buildsLegacyDir(read(`scripts/${file}`)))
assert.ok(legacyFixtures.length >= 10, `判定为「造旧档目录」的夹具过少，扫描口径可能失效：${legacyFixtures.length}`)
const legacyViolations = []
for (const file of legacyFixtures) {
  const source = read(`scripts/${file}`)
  // 逃生舱只给「自己建库、故意不造旧档目录语义」的夹具，且必须写明理由；
  // 已迁移的夹具不得再挂着标记，否则标记会变成静默跳过。
  if (source.includes(SELF_BUILT_MARKER)) {
    assert.ok(!source.includes('importLegacyWorkspace('),
      `${file} 已显式导入旧档，请删掉 ${SELF_BUILT_MARKER} 标记，别让它变成静默跳过`)
    continue
  }
  if (!source.includes('importLegacyWorkspace(WORKDIR)')) {
    legacyViolations.push(`${file}：自己造了 kbs/ 旧档目录却没导入 SQLite（工作区会没有 topomind.db，从「进入工作空间」起整体失败）`)
    continue
  }
  if (!source.includes('closeAllDatabases()')) {
    legacyViolations.push(`${file}：迁移后必须 closeAllDatabases() 关闭 DB 连接`)
  }
}
assert.equal(legacyViolations.length, 0,
  `以下 GUI 夹具违反了「造旧档目录必须自己导入 SQLite」：\n  - ${legacyViolations.join('\n  - ')}`)
// 自由画布下线后左键拖空白只写 scroll，节点只能靠收起左栏挪出浮层。
for (const file of ['verify-canvas-grid-gui.mjs', 'verify-node-body-gui.mjs']) {
  assert.ok(read(`scripts/${file}`).includes('data-tm-left-dock-collapse'), `${file} 必须靠收起左栏让节点可见`)
}
// 远景缩放 / 语义 LOD 已整体删除：夹具不得再断言低比例降级占位等旧行为。
assert.ok(!read('scripts/verify-cardspec-container-gui.mjs').includes('下预览降级为「缩小显示中」占位'),
  '远景 LOD 下线后 cardspec 夹具不得再断言占位降级')

console.log(`FIXTURE_LEGACY_CONTRACTS_VERIFIED: ${fixtures.length} gui fixtures, ${DEAD_SELECTORS.length} retired selectors`)
