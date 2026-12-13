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
 *  4. 造 kbs/ 目录的夹具必须自己建库、自己收左栏，防止旧档包袱回退。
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
for (const file of [
  'verify-canvas-grid-gui.mjs', 'verify-node-body-gui.mjs',
  'verify-linked-documents-gui.mjs', 'verify-cardspec-container-gui.mjs',
]) {
  const source = read(`scripts/${file}`)
  assert.ok(source.includes('importLegacyWorkspace(WORKDIR)'), `${file} 必须显式把旧档导入 SQLite`)
  assert.ok(source.includes('closeAllDatabases()'), `${file} 迁移后必须关闭 DB 连接`)
}
// 自由画布下线后左键拖空白只写 scroll，节点只能靠收起左栏挪出浮层。
for (const file of ['verify-canvas-grid-gui.mjs', 'verify-node-body-gui.mjs']) {
  assert.ok(read(`scripts/${file}`).includes('data-tm-left-dock-collapse'), `${file} 必须靠收起左栏让节点可见`)
}
// 远景缩放 / 语义 LOD 已整体删除：夹具不得再断言低比例降级占位等旧行为。
assert.ok(!read('scripts/verify-cardspec-container-gui.mjs').includes('下预览降级为「缩小显示中」占位'),
  '远景 LOD 下线后 cardspec 夹具不得再断言占位降级')

console.log(`FIXTURE_LEGACY_CONTRACTS_VERIFIED: ${fixtures.length} gui fixtures, ${DEAD_SELECTORS.length} retired selectors`)
