/**
 * 启动归位：给「渲染管线冷态结算」一个明确的归属阶段。
 *
 * 【实测背景】
 * 冷启动后第一次打开右键菜单，Blink 会在 `getBoundingClientRect()` 这道强制
 * 同步布局栅栏里做一次全文档 Layout（partialLayout:false）。同一会话里随后
 * 三次同规格的全量布局只要 0.07~0.40ms，只有首次要几百毫秒到数秒（隐藏/CDP
 * 窗口下会被放大到 3~4s）。也就是说这是一笔**一次性、且只由「真实覆盖层
 * 首次挂载并被测量」触发**的渲染引擎冷态初始化。
 *
 * 【为什么必须由真实组件完成】
 * 试过并证伪的做法：整页 rect 预热、CSS 变量写回、隐藏/可见的同构假浮层、
 * body portal、关 backdrop-filter / 动画 / 滚动容器、contain:layout paint、
 * 把状态移出 GraphPage（独立渲染域）。它们都只走增量布局，碰不到那条路径；
 * 而「真实菜单组件挂载一次」可以把成本完全付掉（之后首次右键 10ms）。
 * 所以这里不插假 DOM、不改菜单样式，而是借真实菜单组件做一次静默结算。
 *
 * 【为什么用户看不见、也不会干扰交互】
 * - 结算态带 `settlement` 标记：根节点 opacity:0、移出视口、不接事件；
 * - 菜单项改用 `data-tm-startup-settlement-item`，不冒充 `data-context-menu-item`；
 * - 结束前先确认当前菜单仍是自己的结算实例，避免误关用户刚打开的菜单；
 * - 整个应用生命周期只做一次，带超时兜底与性能指标埋点。
 *
 * 这笔成本因此从「用户第一次右键」搬回「启动阶段」，且可观测、可回归。
 */
import { PERFORMANCE_METRICS } from '@/shared/observability/performanceContract'
import { recordPerformance } from '../../../../core/performance-log'
import { CLOSED_MENU, type ContextMenuStoreApi } from './contextMenuStore'

const SETTLEMENT_TIMEOUT_MS = 5000

export interface StartupLayoutSettlementResult {
  durationMs: number
  timedOut: boolean
}

type SettlementWindow = Window & {
  __tmStartupLayoutSettlement?: StartupLayoutSettlementResult
}

let settled = false
let result: StartupLayoutSettlementResult | null = null
/**
 * 首屏空闲预热与用户立刻打开知识库可能撞在同一次结算里。没有 in-flight 复用时，
 * 第二次调用会看到 settled=true 但 result 还是 null，于是又挂一份结算菜单，
 * 冷态成本付两次且埋点重复。这里让并发调用共享同一个 Promise。
 */
let pending: Promise<StartupLayoutSettlementResult> | null = null

/** 供门禁 / 诊断夹具读取：启动归位是否已执行、耗时多少。 */
export function getStartupLayoutSettlement(): StartupLayoutSettlementResult | null {
  return result
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

async function twoFrames(): Promise<'frames'> {
  // 第一帧让 React 提交 + useLayoutEffect 的强制布局跑完，
  // 第二帧让合成层与首帧绘制走完。缺一帧都可能在下一次交互补做。
  await nextFrame()
  await nextFrame()
  return 'frames'
}

async function timeoutGuard(): Promise<'timeout'> {
  await new Promise((resolve) => setTimeout(resolve, SETTLEMENT_TIMEOUT_MS))
  return 'timeout'
}

/** 并发入口：结算只允许跑一次，进行中的调用直接复用同一份结果。 */
export function settleStartupLayout(
  store: ContextMenuStoreApi,
): Promise<StartupLayoutSettlementResult> {
  if (settled && result) return Promise.resolve(result)
  if (pending) return pending
  settled = true
  pending = runSettlement(store)
  return pending
}

async function runSettlement(
  store: ContextMenuStoreApi,
): Promise<StartupLayoutSettlementResult> {
  const startedAt = performance.now()
  // 必须是真实的菜单组件：同构的假 DOM 走增量布局，预付不掉这笔成本。
  store.getState().open({
    ...CLOSED_MENU,
    visible: true,
    x: -100000,
    y: -100000,
    settlement: true,
  })
  let timedOut: boolean
  try {
    timedOut = (await Promise.race([twoFrames(), timeoutGuard()])) === 'timeout'
  } finally {
    // 只关自己的结算实例：结算期间用户若已右键，别把他的菜单关掉。
    if (store.getState().menu.settlement) store.getState().close()
  }
  const durationMs = Math.round((performance.now() - startedAt) * 100) / 100
  result = { durationMs, timedOut }
  ;(window as SettlementWindow).__tmStartupLayoutSettlement = result
  recordPerformance(PERFORMANCE_METRICS.appStartup, durationMs, {
    module: 'Bootstrap',
    force: true,
    params: { phase: 'layout-settlement', timedOut },
  })
  return result
}
