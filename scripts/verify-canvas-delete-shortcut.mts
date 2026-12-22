/**
 * 画布删除快捷键（Backspace / Delete）门禁。
 *
 * 锁住三件事：
 *  1. 纯函数真跑：焦点守卫任一事实命中即拦截；目标解析「连线优先、其次节点集合」；
 *  2. 接线契约：快捷键必须挂在 useGraphPageActions（有确认框 / 批量动作的那层），
 *     scope:'canvas'、同时覆盖 Backspace 与 Delete、走既有删除动作而不是 xyflow API；
 *  3. 不制造第二个键盘入口：GraphCanvas 仍关着 xyflow 内置 deleteKeyCode，
 *     菜单文案的 Backspace 与真快捷键同时存在，且门禁已登记 verify-all / package.json。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const readSrc = (p: string) => readFile(new URL('../' + p, import.meta.url), 'utf-8')

let checks = 0
async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn()
  } catch (error) {
    console.error(`  FAIL ${name}`)
    throw error
  }
  checks += 1
  console.log(`  ok  ${name}`)
}

const { shouldBlockCanvasDeleteShortcut, resolveCanvasDeleteTarget } = await import(
  new URL('../src/features/graph/GraphPage/model/deleteShortcutGuards.ts', import.meta.url).href
) as Record<string, any>

const [
  guardsSrc,
  shortcutSrc,
  actionsSrc,
  canvasSrc,
  menuSrc,
  pkgSrc,
  verifyAllSrc,
] = await Promise.all([
  readSrc('src/features/graph/GraphPage/model/deleteShortcutGuards.ts'),
  readSrc('src/features/graph/GraphPage/model/useCanvasDeleteShortcut.ts'),
  readSrc('src/features/graph/GraphPage/model/useGraphPageActions.ts'),
  readSrc('src/features/graph/GraphCanvas/GraphCanvas.tsx'),
  readSrc('src/features/graph/GraphPage/components/GraphPageContextMenu.tsx'),
  readSrc('package.json'),
  readSrc('scripts/verify-all.mjs'),
])

// ───────────────────── 1. 焦点守卫纯函数真跑 ─────────────────────

const cleanFacts = {
  editableTarget: false,
  outsideCanvasScope: false,
  activeContainerSurface: false,
  overlayOpen: false,
  confirmDialogOpen: false,
}

await check('焦点守卫：全部干净时放行', () => {
  assert.equal(shouldBlockCanvasDeleteShortcut(cleanFacts), false)
})

await check('焦点守卫：任一让位事实命中即拦截', () => {
  const cases: Array<[string, Record<string, boolean>]> = [
    ['输入框 / contenteditable', { editableTarget: true }],
    ['焦点在画布 scope 之外', { outsideCanvasScope: true }],
    ['活跃白板容器表面', { activeContainerSurface: true }],
    ['浮层栈非空（右键菜单 / 下拉）', { overlayOpen: true }],
    ['确认对话框可见', { confirmDialogOpen: true }],
  ]
  for (const [label, patch] of cases) {
    assert.equal(
      shouldBlockCanvasDeleteShortcut({ ...cleanFacts, ...patch }),
      true,
      `应拦截：${label}`,
    )
  }
})

// ───────────────────── 2. 目标解析纯函数真跑 ─────────────────────

await check('目标解析：选中且仍存在的连线优先', () => {
  const target = resolveCanvasDeleteTarget({
    selectedEdgeId: 'e-1',
    edgeExists: (id: string) => id === 'e-1',
    selectedNodeIds: ['card-a'],
  })
  assert.deepEqual(target, { kind: 'edge', edgeId: 'e-1' })
})

await check('目标解析：陈旧 / 已删除的连线选中不生效，回落到节点', () => {
  assert.deepEqual(
    resolveCanvasDeleteTarget({
      selectedEdgeId: 'e-gone',
      edgeExists: () => false,
      selectedNodeIds: ['card-a'],
    }),
    { kind: 'nodes', nodeIds: ['card-a'] },
  )
  assert.deepEqual(
    resolveCanvasDeleteTarget({
      selectedEdgeId: 'e-gone',
      edgeExists: () => false,
      selectedNodeIds: [],
    }),
    { kind: 'none' },
  )
})

await check('目标解析：节点集合去重、去空，保持顺序；空集合 = none', () => {
  const target = resolveCanvasDeleteTarget({
    selectedEdgeId: null,
    edgeExists: () => false,
    selectedNodeIds: ['card-b', '', 'card-a', 'card-b'],
  })
  assert.deepEqual(target, { kind: 'nodes', nodeIds: ['card-b', 'card-a'] })
  assert.deepEqual(
    resolveCanvasDeleteTarget({ selectedEdgeId: null, edgeExists: () => false, selectedNodeIds: [] }),
    { kind: 'none' },
  )
})

// ───────────────────── 3. 接线契约（静态） ─────────────────────

await check('快捷键同时覆盖 Backspace / Delete，挂在 canvas scope 且不抢未命中键', () => {
  assert.ok(shortcutSrc.includes("useShortcut(['Backspace', 'Delete']"), '必须同时覆盖 Backspace 与 Delete')
  assert.ok(shortcutSrc.includes("scope: 'canvas'"), '必须限定在画布 scope 内')
  assert.ok(shortcutSrc.includes('preventDefault: false'), '默认不抢键，只有命中目标才 preventDefault')
  assert.ok(shortcutSrc.includes('event.preventDefault()'), '命中目标后需 preventDefault 防止冒泡出浏览器行为')
})

await check('焦点守卫五项全部接线（输入 / scope / 白板容器 / 浮层 / 确认框）', () => {
  assert.ok(shortcutSrc.includes('editableTarget: isEditableEventTarget(event.target)'), '输入类焦点必须让位')
  assert.ok(shortcutSrc.includes('[data-shortcut-scope="canvas"]'), '画布外焦点必须让位')
  assert.ok(shortcutSrc.includes('[data-tm-container-surface="active"]'), '活跃白板容器必须让位')
  assert.ok(shortcutSrc.includes('overlayOpen: getOverlayStack().length > 0'), '浮层打开时必须让位')
  assert.ok(shortcutSrc.includes('confirmDialogOpen: useConfirmStore.getState().visible'), '确认框打开时必须让位')
  assert.ok(shortcutSrc.includes('shouldBlockCanvasDeleteShortcut({'), '必须走纯函数判定')
  assert.ok(guardsSrc.includes('export function shouldBlockCanvasDeleteShortcut'), '守卫真源须在纯函数模块')
})

await check('多标签页隔离 + 只读闸门', () => {
  assert.ok(shortcutSrc.includes('tabStore.getState().activeTabId !== tabId'), '只让当前活跃标签页响应')
  assert.ok(shortcutSrc.includes('isActiveCanvasReadOnly()'), '只读期不触发删除 / 确认框')
})

await check('动作走页面层既有删除链路，不再用 xyflow deleteElements', () => {
  assert.ok(shortcutSrc.includes('resolveCanvasDeleteTarget'), '目标解析走纯函数')
  assert.ok(shortcutSrc.includes('handleEdgeDelete(target.edgeId)'), '连线删除走页面层 handleEdgeDelete')
  assert.ok(shortcutSrc.includes('handleDelete(target.nodeIds[0])'), '单节点走单删确认')
  assert.ok(shortcutSrc.includes('handleDeleteSelection(target.nodeIds)'), '多选走批量确认')
  assert.ok(shortcutSrc.includes('setSelectedEdgeId(null)'), '删边后清 UI 选中 id')
  assert.ok(!shortcutSrc.includes('deleteElements'), '原生快捷键不得再绕回 xyflow 删除 API')
  assert.ok(!shortcutSrc.includes('useReactFlow'), '快捷键 hook 不应依赖 ReactFlow 实例')
  assert.ok(!shortcutSrc.includes("addEventListener('keydown'"), '禁止另起 window keydown 监听，统一走 useShortcut')
})

await check('页面层已挂载快捷键，菜单文案与真快捷键并存', () => {
  assert.ok(
    actionsSrc.includes('useCanvasDeleteShortcut(tabId, { handleEdgeDelete, handleDelete, handleDeleteSelection })'),
    'useGraphPageActions 必须挂载快捷键并传入页面层删除动作',
  )
  assert.ok(menuSrc.includes("shortcut: 'Backspace'"), '菜单「删除」项保留 Backspace 提示，与真快捷键一致')
  assert.ok(canvasSrc.includes('deleteKeyCode={null}'), 'xyflow 内置键盘删除必须保持关闭，避免双删')
})

await check('门禁已登记 package.json 与 verify-all', () => {
  const pkg = JSON.parse(pkgSrc)
  assert.ok(pkg.scripts['verify:canvas:delete-shortcut'], 'package.json 需登记 verify:canvas:delete-shortcut')
  assert.ok(verifyAllSrc.includes("'verify:canvas:delete-shortcut'"), 'verify-all.mjs STEPS 需登记该门禁')
})

console.log(`\nCANVAS_DELETE_SHORTCUT_VERIFIED (${checks} checks)`)
