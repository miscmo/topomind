/**
 * 启动归位 + 覆盖层几何基础设施的架构门禁（纯静态，进全量 verify）。
 *
 * 锁死四件事，防止「第一次右键特别慢」以任何形式回灌：
 *  1. 启动归位必须存在、由真实覆盖层组件完成、带超时与可观测埋点；
 *  2. 菜单状态必须留在 per-tab 覆盖层状态源，GraphPage 不得重新持有它；
 *  3. 交互路径的几何必须走统一服务；commit 阶段的同步布局读取只允许
 *     出现在启动结算分支，存量其余位置用显式清单锁死、只减不增；
 *  4. 结算 DOM 不得冒充交互菜单选择器（否则 GUI 夹具与真实交互都会误判）。
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const SRC = fileURLToPath(new URL('../src/', import.meta.url))
const SCRIPTS = fileURLToPath(new URL('../scripts/', import.meta.url))
const read = (rel: string) => readFileSync(path.join(SRC, rel), 'utf8')
const readScript = (rel: string) => readFileSync(path.join(SCRIPTS, rel), 'utf8')

const READ_LAYOUT = /getBoundingClientRect|offsetWidth|offsetHeight|getComputedStyle|scrollWidth|clientWidth|scrollHeight|clientHeight/

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (/\.(ts|tsx)$/.test(entry)) out.push(full)
  }
  return out
}

/** 粗略但稳定的块扫描：useLayoutEffect 调用所在行往后 22 行视为回调体。 */
function layoutEffectReadCount(source: string): number {
  const lines = source.split(/\r?\n/)
  let count = 0
  for (let i = 0; i < lines.length; i += 1) {
    if (!/useLayoutEffect\s*\(/.test(lines[i])) continue
    if (READ_LAYOUT.test(lines.slice(i, i + 22).join('\n'))) count += 1
  }
  return count
}

// --- 1. 启动归位 -----------------------------------------------------------
const settlement = read('features/graph/GraphPage/model/startupLayoutSettlement.ts')
assert.ok(settlement.includes("store.getState().open({"), '启动归位必须通过真实覆盖层状态源挂载菜单')
assert.ok(settlement.includes('settlement: true'), '结算实例必须带 settlement 标记')
assert.ok(settlement.includes('Promise.race([twoFrames(), timeoutGuard()])'), '结算必须等两帧且带超时兜底')
assert.ok(settlement.includes('menu.settlement) store.getState().close()'), '结算结束只能关掉自己的实例，不能误关用户菜单')
assert.ok(settlement.includes('recordPerformance(PERFORMANCE_METRICS.appStartup'), '结算耗时必须进性能指标')
assert.ok(settlement.includes("params: { phase: 'layout-settlement'"), '结算样本必须带 phase 维度')
assert.ok(settlement.includes('__tmStartupLayoutSettlement'), '结算结果必须暴露给诊断 / GUI 门禁')
assert.ok(settlement.includes('let settled = false'), '整个应用生命周期只允许结算一次')

const graphPage = read('features/graph/GraphPage/GraphPage.tsx')
assert.ok(graphPage.includes('settleStartupLayout(contextMenuStore)'), 'GraphPage 必须调用启动归位')
assert.ok(graphPage.includes('requestAnimationFrame(() => {'), '启动归位必须发生在首帧之后')
assert.ok(!graphPage.includes('contextMenuProps'), 'GraphPage 不得再把菜单 props 逐层透传')
assert.ok(graphPage.includes('createContextMenuStore()'), '每个标签页必须有独立的覆盖层状态源')

// --- 2. 覆盖层独立渲染域 ---------------------------------------------------
const store = read('features/graph/GraphPage/model/contextMenuStore.ts')
assert.ok(store.includes('export function createContextMenuStore'), '覆盖层状态源必须是 per-instance 工厂')
assert.ok(store.includes('setActions: (actions) => set((s) => (s.actions === actions ? s : { actions }))'),
  '动作注册必须做引用等值守卫，避免页面渲染抖动穿透菜单')
assert.ok(store.includes('NOOP_CONTEXT_MENU_ACTIONS'), '结算期动作未注册时必须有占位，保证真实 DOM 能挂载')

const actions = read('features/graph/GraphPage/model/useGraphPageActions.ts')
assert.ok(!actions.includes('contextMenuProps:'), 'useGraphPageActions 不得再返回菜单 props')
assert.ok(!actions.includes('setContextMenu('), '菜单状态不得留在 GraphPage 的 useState 里')
assert.ok(actions.includes('contextMenuStore.getState().open({'), '打开菜单必须写覆盖层状态源')
assert.ok(actions.includes('const canvasProps = useMemo('), '画布回调必须稳定引用，memo(GraphCanvas) 才生效')
assert.ok(actions.includes('contextMenuStore.getState().setActions(contextMenuActions)'), '动作必须注册到状态源')

// --- 3. 交互路径零 forced layout ------------------------------------------
const geometry = read('shared/ui/overlayGeometry.ts')
assert.ok(geometry.includes('useSyncExternalStore'), '几何服务必须用订阅式快照，组件只读数值')
assert.ok(geometry.includes('new ResizeObserver'), '全应用必须共享单一 ResizeObserver')
assert.ok(geometry.includes('requestAnimationFrame(flush)'), '测量必须合帧到 rAF，不能落在 commit 阶段')

const menu = read('features/graph/GraphPage/components/GraphPageContextMenu.tsx')
assert.ok(menu.includes('useOverlayGeometry(menuRef'), '右键菜单必须订阅统一几何服务')
assert.ok(!menu.includes('if (visible) measureMenu()'), '交互期不得再在每次渲染后同步测量')
assert.ok(!menu.includes('new ResizeObserver(measureMenu)'), '菜单不得再自建 ResizeObserver')
assert.ok(/useLayoutEffect\(\(\) => \{\s*if \(!settlement\) return/.test(menu),
  'commit 阶段唯一允许同步布局的分支必须严格限定为启动结算')
assert.ok(menu.includes("data-context-menu-item={settlement ? undefined : 'true'}"),
  '结算 DOM 不得冒充交互菜单选择器')
assert.ok(menu.includes("data-tm-startup-settlement-item={settlement ? 'true' : undefined}"),
  '结算 DOM 必须有独立标记，便于诊断与门禁识别')

// 存量豁免清单：总数只能减，不能增；清单与实际分布必须逐项一致。
// 想把某一项迁到几何服务，就同步把对应计数从清单里删掉 —— 这是显式的架构动作。
const EXEMPT: ReadonlyArray<readonly [string, number]> = [
  ['features/ai-agent/components/AgentQuestionRail.tsx', 1],
  ['features/documents/model/useDocumentSidebarModel.ts', 1],
  ['features/documents/SmartDocumentEditor/components/SmartDocumentSideMenu.tsx', 1],
  ['features/graph/GraphCanvas/components/EdgeRelationPicker.tsx', 1],
  ['features/graph/GraphCanvas/edges/EdgeToolbarAnchor.tsx', 1],
  ['features/graph/GraphPage/components/GraphPageContextMenu.tsx', 1],
  ['features/layout/NavRail/NavRail.tsx', 1],
  ['features/layout/useWorkspaceGeometry.ts', 2],
]
const actual = new Map<string, number>()
for (const file of walk(SRC)) {
  const count = layoutEffectReadCount(readFileSync(file, 'utf8'))
  if (count > 0) actual.set(path.relative(SRC, file).replace(/\\/g, '/'), count)
}
for (const [rel, expected] of EXEMPT) {
  assert.equal(actual.get(rel) ?? 0, expected,
    `commit 阶段布局读取的存量分布变了：${rel} 期望 ${expected} 处；新增一律走 useOverlayGeometry`)
}
for (const rel of actual.keys()) {
  assert.ok(EXEMPT.some(([known]) => known === rel),
    `发现未登记的 commit 阶段布局读取：${rel} —— 请改用 useOverlayGeometry，不要新增豁免`)
}
const total = [...actual.values()].reduce((a, b) => a + b, 0)
assert.ok(total <= 11, `commit 阶段布局读取总数只允许下降（当前 ${total}，上限 11）`)

// --- 4. 真机回归入口 -------------------------------------------------------
const gui = readScript('verify-layout-settlement-gui.mjs')
assert.ok(gui.includes('TOPOMIND_CDP_PORT'), '真机回归必须使用独立 CDP 端口')
assert.ok(gui.includes('diag-context-menu-latency.mjs'), '真机回归必须复用同一套分段计时夹具')
assert.ok(gui.includes('启动归位结算'), '真机回归必须断言启动归位已执行')
assert.ok(gui.includes('longtask'), '真机回归必须断言交互期没有长任务')

// --- 5. 冷启动 P95 回归基准（固定阈值，独立脚本 + npm 门禁）----------------
const coldBench = readScript('bench-startup-cold.mjs')
assert.ok(coldBench.includes("TOPOMIND_BENCH_CDP_PORT || 9281"), '冷启动基准必须使用独立 CDP 端口（默认 9281）')
assert.ok(coldBench.includes('window.__tmStartupLayoutSettlement'), '冷启动基准必须读取启动归位结果')
assert.ok(coldBench.includes("TM_BENCH_RUNS || 20"), '冷启动基准默认必须连续跑 20 次')
assert.ok(coldBench.includes('const LIMITS = {'), '冷启动基准必须有固定阈值表')
for (const key of ['enterWallP95Ms', 'settlementP95Ms', 'settlementMaxMs', 'roomLoadP95Ms', 'longTaskMaxMs']) {
  assert.ok(coldBench.includes(key), `冷启动基准阈值表缺少 ${key}`)
}
assert.ok(coldBench.includes('STARTUP_COLD_BENCH_PASSED') && coldBench.includes('STARTUP_COLD_BENCH_FAILED'),
  '冷启动基准必须给出明确的通过/失败标记')
assert.ok(coldBench.includes("app_startup(layout-settlement)") && coldBench.includes("room_load"),
  '冷启动基准必须汇总 layout-settlement 与 room_load 的 P95')
const pkg = JSON.parse(readFileSync(path.join(SCRIPTS, '..', 'package.json'), 'utf8'))
assert.equal(pkg.scripts['verify:startup:cold'], 'node scripts/bench-startup-cold.mjs --assert',
  'package.json 必须登记 verify:startup:cold 门禁（--assert 固定阈值）')
assert.equal(pkg.scripts['bench:startup:cold'], 'node scripts/bench-startup-cold.mjs',
  'package.json 必须登记 bench:startup:cold 基准脚本')

console.log(`LAYOUT_SETTLEMENT_GATE_PASSED (commit 阶段同步布局读取存量 ${total} 处，已锁死)`)
