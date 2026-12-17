/**
 * 浮层关闭契约验证。
 *
 * 背景：组右键菜单只在「pointerdown 命中组」的分支里关闭，点画布空白 / 节点 / 组外
 * 时这些分支提前 return，菜单就一直留在画布上。根因不是漏了一行，而是浮层关闭
 * 职责散落在打开方的手势里，且每个浮层各自实现一套外部点击 / Esc。
 *
 * 本门禁锁住三件事：
 *  1. 判定收敛到唯一纯函数（可在 Node 里直接打包运行）；
 *  2. 浮层自己通过 useDismissableOverlay 收口，画布手势只管拖拽 / 选中；
 *  3. 右键菜单（组 / 画布 / 文档）都接同一契约，不能再回退到各自的 mousedown 监听。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const readSrc = (p: string) => readFile(new URL('../' + p, import.meta.url), 'utf-8')

const { isOverlayOwnedTarget, isEditableEventTarget } = await import(
  new URL('../src/shared/ui/overlayDismissTarget.ts', import.meta.url).href
) as Record<string, any>

// ───────────────────────── 1. 纯函数判定 ─────────────────────────

const insideTarget = { nodeType: 1, closest: () => null }
const outsideTarget = { nodeType: 1, closest: () => null }
const root = { contains: (node: unknown) => node === insideTarget }
const emojiTarget = {
  nodeType: 1,
  closest: (selector: string) => selector === '[data-tm-emoji-picker]:not([data-tm-exiting])' ? {} : null,
}

assert.equal(isOverlayOwnedTarget(insideTarget, root, []), true,
  '菜单根节点内的目标必须算浮层内部')
assert.equal(isOverlayOwnedTarget(outsideTarget, root, []), false,
  '菜单外的目标必须触发关闭')
assert.equal(isOverlayOwnedTarget(emojiTarget, root, ['[data-tm-emoji-picker]:not([data-tm-exiting])']), true,
  'portal 子面板必须能通过 ownedSelectors 声明为浮层内部')
assert.equal(isOverlayOwnedTarget(null, root, []), false, '空目标不得误判为内部')
assert.equal(isOverlayOwnedTarget({ nodeType: 3 }, root, []), false,
  '文本节点等没有 closest 的目标必须安全判为外部，不得抛错')

assert.equal(isEditableEventTarget({ tagName: 'INPUT' }), true, '输入框内的 Esc 让位给控件')
assert.equal(isEditableEventTarget({ tagName: 'TEXTAREA' }), true, '文本域内的 Esc 让位给控件')
assert.equal(isEditableEventTarget({ tagName: 'SELECT' }), true, '下拉框内的 Esc 让位给控件')
assert.equal(isEditableEventTarget({ isContentEditable: true, tagName: 'DIV' }), true,
  'contenteditable 内的 Esc 让位给控件')
assert.equal(isEditableEventTarget({
  tagName: 'DIV',
  closest: (selector: string) => selector === '[contenteditable="true"]' ? {} : null,
}), true, '可编辑祖先内的 Esc 让位给控件')
assert.equal(isEditableEventTarget({ tagName: 'DIV' }), false, '普通区域的 Esc 必须关闭浮层')

// ───────────────────────── 2. 统一契约接线 ─────────────────────────

const [
  hookSrc, stackSrc, busSrc, mainSrc,
  groupMenuSrc, groupGestureSrc, graphMenuSrc,
  sidebarModelSrc, breadcrumbSrc, documentMenuSrc,
  pkgSrc, verifyAllSrc,
] = await Promise.all([
  readSrc('src/shared/ui/useDismissableOverlay.ts'),
  readSrc('src/shared/ui/overlayStack.ts'),
  readSrc('src/shared/input/inputBus.ts'),
  readSrc('src/main.tsx'),
  readSrc('src/features/graph/GraphCanvas/group/GroupContextMenu.tsx'),
  readSrc('src/features/graph/GraphCanvas/group/useGroupGesture.ts'),
  readSrc('src/features/graph/GraphPage/components/GraphPageContextMenu.tsx'),
  readSrc('src/features/documents/model/useDocumentSidebarModel.ts'),
  readSrc('src/features/right-panel/components/DetailTab/DocumentBreadcrumb.tsx'),
  readSrc('src/features/documents/components/DocumentContextMenu.tsx'),
  readSrc('package.json'),
  readSrc('scripts/verify-all.mjs'),
])

// ── 2.1 唯一监听真源：输入总线 ──
assert.ok(busSrc.includes("target.addEventListener(type, (event) => dispatchInput(type, event), true)")
  && busSrc.includes('consume(reason?: string)')
  && busSrc.includes('requestNativeStop()'),
  '输入总线必须是唯一 window 捕获监听，且消费用标记位而不是掐传播')
assert.ok(busSrc.includes('if (nativeStop) event.stopPropagation()'),
  '原生 stopPropagation 只能在总线派发结束后统一执行一次，不得参与仲裁')
assert.ok(mainSrc.includes('installInputBus()'),
  'main.tsx 必须在任何 React 渲染之前显式安装输入总线（否则可能被人抢先注册）')

// ── 2.2 浮层栈：关闭判定的唯一调度者 ──
assert.ok(stackSrc.includes('subscribeInput') && stackSrc.includes("phase: 'overlay'")
  && stackSrc.includes('isOverlayOwnedTarget') && stackSrc.includes('isEditableEventTarget'),
  '浮层栈必须订阅输入总线的 overlay 档位，并复用纯函数判定')
assert.ok(!/(doc|document|window|win|target)\.addEventListener\(/.test(stackSrc),
  '浮层栈不得自己挂 DOM 监听：各自挂监听会被上游 stopPropagation 饿死')
assert.ok(stackSrc.includes('if (reg.modal) return') && stackSrc.includes('dismissOutside(ctx.event.target)'),
  '浮层栈必须实现「只关栈顶之上的层 / modal 护住下层」语义')
assert.ok(stackSrc.includes("id: 'overlay-stack:iframe-focus'") && stackSrc.includes('HTMLIFrameElement'),
  '浮层栈必须补上跨源 iframe 焦点通道：iframe 内的点击宿主收不到 pointerdown')

// ── 2.3 hook 退化为薄封装 ──
assert.ok(hookSrc.includes("from './overlayStack.ts'") && hookSrc.includes('useOverlay(')
  && !/(doc|document|window|win|target)\.addEventListener\(/.test(hookSrc),
  'useDismissableOverlay 必须是 overlayStack 的薄封装，不得再自己挂监听')
assert.ok(!hookSrc.includes("addEventListener('contextmenu'"),
  '外部关闭不得依赖 contextmenu：旧菜单的监听器会在新菜单打开后把它一起关掉')

assert.ok(groupMenuSrc.includes('useDismissableOverlay') && groupMenuSrc.includes('ref={rootRef}'),
  '组菜单必须自己挂关闭契约并绑定真实 DOM 根节点')
assert.ok(!groupGestureSrc.includes('setMenu(null)'),
  '组菜单关闭不得再散落在画布手势里（手势多个 early return 必漏）')
assert.ok(groupGestureSrc.includes('if (menuOpenRef.current) return'),
  'Esc 必须先由浮层收菜单，不得同一次按键顺带退出组选中态')

assert.ok(graphMenuSrc.includes('useDismissableOverlay')
  && graphMenuSrc.includes('ownedSelectors: EMOJI_PICKER_OWNED_SELECTORS')
  && graphMenuSrc.includes('onContextMenu={(event) => event.preventDefault()}'),
  '画布右键菜单必须复用统一关闭契约，并保留表情面板白名单 / 菜单内禁止原生右键')
assert.ok(!graphMenuSrc.includes("document.addEventListener('mousedown', handler, true)")
  && !graphMenuSrc.includes("window.addEventListener('scroll', handler, true)"),
  '画布右键菜单不得再保留第二套外部点击 / 滚动关闭监听')

assert.ok(sidebarModelSrc.includes('useDismissableOverlay')
  && breadcrumbSrc.includes('useDismissableOverlay'),
  '文档侧栏与面包屑右键菜单必须接入同一关闭契约')
assert.ok(!sidebarModelSrc.includes("document.addEventListener('mousedown', handleClick)")
  && !breadcrumbSrc.includes("document.addEventListener('contextmenu', blockMenu)"),
  '文档右键菜单不得再各自维护 mousedown / contextmenu 关闭监听')
assert.ok(documentMenuSrc.includes('onContextMenu={(event) => event.preventDefault()}'),
  '文档右键菜单内必须阻止浏览器原生菜单（关闭监听删除后不能缺口）')

assert.ok(pkgSrc.includes('verify:overlay:dismiss'), '门禁必须进 package.json')
assert.ok(verifyAllSrc.includes('verify:overlay:dismiss'), '门禁必须接入 npm run verify 全量链')

// ───────────────────────── 3. 总线 / 栈语义（运行时） ─────────────────────────

const bus = await import(
  new URL('../src/shared/input/inputBus.ts', import.meta.url).href
) as Record<string, any>
const stackMod = await import(
  new URL('../src/shared/ui/overlayStack.ts', import.meta.url).href
) as Record<string, any>

const makeEvent = (target: unknown) => ({
  target,
  composedPath: () => (target ? [target] : []),
  stopPropagation() { this.stopped = true },
  preventDefault() { this.prevented = true },
  stopped: false,
  prevented: false,
})

const outside = { nodeType: 1, closest: () => null }
const inA = { nodeType: 1, closest: () => null }
const inB = { nodeType: 1, closest: () => null }
const rootA = { contains: (n: unknown) => n === inA }
const rootB = { contains: (n: unknown) => n === inB }

const run = (fn: () => void) => {
  bus.resetInputBusForTest()
  stackMod.resetOverlayStackForTest()
  fn()
}

// 3.1 点在所有浮层之外：自栈顶向下全部关闭
run(() => {
  const closed: string[] = []
  stackMod.registerOverlay({ id: 'a', getRoot: () => rootA, onDismiss: () => closed.push('a') })
  stackMod.registerOverlay({ id: 'b', getRoot: () => rootB, onDismiss: () => closed.push('b') })
  bus.dispatchInput('pointerdown', makeEvent(outside))
  assert.deepEqual(closed, ['b', 'a'], '点在所有浮层外：必须自栈顶向下依次关闭')
})

// 3.2 点在下层浮层内部：只关它上面的层，下层保留
run(() => {
  const closed: string[] = []
  stackMod.registerOverlay({ id: 'a', getRoot: () => rootA, onDismiss: () => closed.push('a') })
  stackMod.registerOverlay({ id: 'b', getRoot: () => rootB, onDismiss: () => closed.push('b') })
  bus.dispatchInput('pointerdown', makeEvent(inA))
  assert.deepEqual(closed, ['b'], '点在下层内部：只关上层，下层必须保留')
})

// 3.3 modal 护住自己与下层
run(() => {
  const closed: string[] = []
  stackMod.registerOverlay({ id: 'a', getRoot: () => rootA, onDismiss: () => closed.push('a') })
  stackMod.registerOverlay({ id: 'm', getRoot: () => rootB, modal: true, onDismiss: () => closed.push('m') })
  bus.dispatchInput('pointerdown', makeEvent(outside))
  assert.deepEqual(closed, [], 'modal 层必须护住自己与下层，外部按下不替它关闭')
})

// 3.4 Esc 一次只关栈顶一层，且消费掉（手势层不得同一次按键连带退出组模态）
run(() => {
  const closed: string[] = []
  stackMod.registerOverlay({ id: 'a', getRoot: () => rootA, onDismiss: () => closed.push('a') })
  stackMod.registerOverlay({ id: 'b', getRoot: () => rootB, onDismiss: () => closed.push('b') })
  let gestureSawConsumed: boolean | null = null
  bus.subscribeInput({
    id: 'gesture', types: ['keydown'], phase: 'gesture',
    handle: (ctx: any) => { gestureSawConsumed = ctx.consumed },
  })
  const event = makeEvent(outside)
  ;(event as any).key = 'Escape'
  bus.dispatchInput('keydown', event)
  assert.deepEqual(closed, ['b'], 'Esc 一次只关栈顶一层')
  assert.equal(gestureSawConsumed, null, '浮层消费 Esc 后，手势层必须让路（respectConsumed ⇒ 根本不执行）')
  assert.equal((event as any).prevented, true, 'Esc 关闭浮层必须 preventDefault')
})

// 3.5 栈顶 modal 时 Esc 只消费不关闭（交给对话框自己）
run(() => {
  const closed: string[] = []
  stackMod.registerOverlay({ id: 'm', getRoot: () => rootB, modal: true, onDismiss: () => closed.push('m') })
  const event = makeEvent(outside)
  ;(event as any).key = 'Escape'
  bus.dispatchInput('keydown', event)
  assert.deepEqual(closed, [], '栈顶是 modal 时，Esc 不得替它关闭')
})

// 3.6 手势层 consume 不影响浮层栈收到事件（本次 bug 的结构性回归防线）
run(() => {
  const closed: string[] = []
  stackMod.registerOverlay({ id: 'a', getRoot: () => rootA, onDismiss: () => closed.push('a') })
  let gestureRan = false
  bus.subscribeInput({
    id: 'gesture', types: ['pointerdown'], phase: 'gesture',
    handle: (ctx: any) => { gestureRan = true; ctx.consume('group'); ctx.requestNativeStop() },
  })
  const event = makeEvent(outside)
  bus.dispatchInput('pointerdown', event)
  assert.equal(gestureRan, true, '手势层必须收到事件')
  assert.deepEqual(closed, ['a'], '手势层 consume / requestNativeStop 之后，浮层栈仍然必须关闭浮层')
  assert.equal((event as any).stopped, true, '总线必须在派发结束后统一执行原生 stopPropagation')
})

console.log('verify-overlay-dismiss: ok')
