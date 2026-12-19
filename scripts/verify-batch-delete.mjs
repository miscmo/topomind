/**
 * 专项验证：多选节点菜单「删除选中 N 个节点」的整批删除 + 弹窗确认。
 *
 *   node scripts/verify-batch-delete.mjs
 *
 * 真跑内容：
 *  1) buildNodeCrudOperations().deleteChildNodes：esbuild 打包真跑，覆盖去重 /
 *     过滤不存在 id / 单次 store 更新 / 单次 temporal.pause / 单次 saveLater /
 *     部分失败与全部失败；
 *  2) useNodeActions().handleDeleteSelection：确认框文案与「取消不删」、
 *     只读闸门、成功 / 部分 / 全部失败的 toast 与 onAction；
 *  3) 渲染层接线源码断言（多选菜单 → 冻结快照 → 唯一写闸门）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const projectRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const read = (rel) => fs.readFileSync(path.join(projectRoot, rel), 'utf-8')

async function loadBundled(entry, plugins) {
  const bundled = await build({
    entryPoints: [path.join(projectRoot, entry)],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
    plugins,
  })
  return import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`)
}

const makeStore = (ids) => {
  const nodes = ids.map((id) => ({ id, data: { label: '节点 ' + id } }))
  const calls = []
  const state = {
    nodes,
    edges: ids.map((id) => ({ id: 'e-' + id, source: id, target: id })),
    nodesMap: new Map(nodes.map((n) => [n.id, n])),
    selectedNodeIds: [],
    viewport: { zoom: 1 },
    removeNodes(batch) { calls.push(['removeNodes', [...batch]]) },
    removeEdgesByNodeIds(batch) { calls.push(['removeEdgesByNodeIds', [...batch]]) },
  }
  const storeApi = {
    getState: () => state,
    temporal: {
      getState: () => ({
        pause: () => calls.push(['pause']),
        resume: () => calls.push(['resume']),
      }),
    },
  }
  return { state, storeApi, calls }
}

function makeCrudOps({ failIds = [], roomPath = 'KB1/Room' } = {}) {
  const { state, storeApi, calls } = makeStore(['A', 'B', 'C', 'X'])
  const deleted = []
  const saved = []
  const ops = {
    deleteCard: async (cardPath, label) => {
      const id = cardPath.split('/').at(-1)
      if (failIds.includes(id)) throw new Error('模拟删除失败: ' + id)
      deleted.push([cardPath, label])
    },
  }
  return {
    state, storeApi, calls, deleted, saved,
    build: async () => {
      const { buildNodeCrudOperations } = await loadBundled('src/hooks/useGraph/nodeCrudOperations.ts')
      return buildNodeCrudOperations({
        tabId: 't',
        storage: ops,
        getActiveGraphSession: () => ({ kbPath: 'KB1', roomPath, roomName: 'Room' }),
        loadRoom: async () => {},
        saveNow: async () => {},
        saveLater: async (p) => { saved.push(p) },
        isCreatingRef: { current: false },
        currentLoadedRoomPathRef: { current: roomPath },
        storeApi,
      })
    },
  }
}

// ===== 1) 批量删除 operation 真跑 =====
{
  const env = makeCrudOps()
  const crud = await env.build()
  assert.deepEqual(await crud.deleteChildNodes(['A', 'B', 'A', 'missing']), ['A', 'B'],
    '只返回真正进回收站且去重后的 id')
  assert.deepEqual(env.deleted, [['KB1/Room/A', '节点 A'], ['KB1/Room/B', '节点 B']],
    '每个节点删自己的目录，标签照旧传给回收站元数据')
  assert.deepEqual(env.calls, [
    ['pause'], ['removeNodes', ['A', 'B']], ['removeEdgesByNodeIds', ['A', 'B']], ['resume'],
  ], '整批只有一次 temporal.pause 与一次 store 更新')
  assert.deepEqual(env.saved, ['KB1/Room'], '整批只有一次后台落盘')

  assert.deepEqual(await crud.deleteChildNodes([]), [], '空集合不产生任何 IO')
  assert.deepEqual(await crud.deleteChildNodes(['missing']), [], '未知 id 不产生任何 IO')
  assert.equal(env.deleted.length, 2, '空集合 / 未知 id 都不得触发目录删除')
}

// 部分失败：只移除真正删成功的节点，绝不让内存与磁盘不一致。
{
  const env = makeCrudOps({ failIds: ['B'] })
  const crud = await env.build()
  assert.deepEqual(await crud.deleteChildNodes(['A', 'B', 'C']), ['A', 'C'])
  assert.deepEqual(env.calls.filter((c) => c[0] === 'removeNodes'), [['removeNodes', ['A', 'C']]])
  assert.deepEqual(env.calls.filter((c) => c[0] === 'removeEdgesByNodeIds'), [['removeEdgesByNodeIds', ['A', 'C']]])
  assert.equal(env.calls.filter((c) => c[0] === 'pause').length, 1, '部分失败仍只暂停一次撤销历史')
  assert.deepEqual(env.saved, ['KB1/Room'], '部分失败仍需落盘一次')
}

// 全部失败：内存、撤销历史、落盘全部保持原状。
{
  const env = makeCrudOps({ failIds: ['A', 'B'] })
  const crud = await env.build()
  assert.deepEqual(await crud.deleteChildNodes(['A', 'B']), [])
  assert.deepEqual(env.calls, [], '全部失败不得动 store / temporal')
  assert.deepEqual(env.saved, [], '全部失败不得落盘')
}

// ===== 2) 确认弹窗链路真跑 =====
const stubPlugin = {
  name: 'stub-use-node-actions',
  setup(b) {
    const stubs = {
      // 入口经 features/documents/public barrel 拉入更多文档模块（unifiedTree / 总线等），
      // stub 需覆盖它们用到的 React 导出；行为保持无副作用，不影响被测分支。
      react: 'const useCallback = (fn) => fn; const useMemo = (fn) => fn(); const useEffect = () => {}; const useLayoutEffect = () => {}; const useRef = (v) => ({ current: v }); const useState = (v) => [typeof v === \'function\' ? v() : v, () => {}]; const useSyncExternalStore = (_s, getSnapshot) => getSnapshot(); const memo = (c) => c; const forwardRef = (c) => c; const createContext = (v) => ({ Provider: ({ children }) => children, _currentValue: v }); const useContext = (c) => c._currentValue; export { useCallback, useMemo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, memo, forwardRef, createContext, useContext }; export default { useCallback, useMemo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, memo, forwardRef, createContext, useContext, createElement: () => {} };',
      confirm: 'export const useConfirmStore = (sel) => sel({ open: globalThis.__TM_TEST__.confirm });',
      log: 'export const logAction = () => {};',
      trace: 'export const recordStep = (s) => globalThis.__TM_TEST__.steps.push(s);',
      edge: 'export const useEdgeActions = () => ({ handleEdgeDelete: () => {}, handleEdgeStyle: () => {} });',
      store: 'export const useGraphStoreApi = () => globalThis.__TM_TEST__.storeApi;',
      storage: 'export const useStorage = () => ({});',
      readonly: 'export const isActiveCanvasReadOnly = () => globalThis.__TM_TEST__.readOnly; export const getActiveCanvasReadOnly = () => null; export const useActiveCanvasReadOnly = () => null;',
      toast: 'export const toast = (t) => globalThis.__TM_TEST__.toasts.push(t);',
      container: 'export const useActiveContainerStore = { getState: () => ({ bumpRevision() {} }) };',
      grid: 'export const useActiveRoomGrid = () => ({ width: 30, height: 24 });',
    }
    const rules = [
      [/^react$/, 'react'], [/confirmStore$/, 'confirm'], [/log-backend$/, 'log'],
      [/traceBuffer$/, 'trace'], [/useEdgeActions$/, 'edge'], [/stores\/graphStore$/, 'store'],
      [/core\/storage$/, 'storage'], [/canvasReadOnlyStore$/, 'readonly'], [/toastStore$/, 'toast'],
      [/activeContainerStore$/, 'container'], [/useActiveRoomGrid$/, 'grid'],
    ]
    for (const [filter, key] of rules) b.onResolve({ filter }, () => ({ path: key, namespace: 'tm-batch-delete-stub' }))
    b.onLoad({ filter: /.*/, namespace: 'tm-batch-delete-stub' }, (args) => ({ contents: stubs[args.path], loader: 'js' }))
  },
}
const { useNodeActions } = await loadBundled('src/features/graph/GraphPage/model/useNodeActions.ts', [stubPlugin])

function makeActionsRuntime({ confirmResult = true, deleteResult, readOnly = false } = {}) {
  const nodes = ['A', 'B', 'C'].map((id) => ({ id, data: { label: '节点 ' + id } }))
  const state = { nodes, nodesMap: new Map(nodes.map((n) => [n.id, n])) }
  const calls = []
  const runtime = {
    confirm: async (options) => { calls.push(['confirm', options]); return confirmResult },
    steps: [], toasts: [], readOnly,
    storeApi: { getState: () => state },
    onAction: () => calls.push(['onAction']),
  }
  globalThis.__TM_TEST__ = runtime
  const graph = {
    deleteChildNodes: async (ids) => {
      calls.push(['delete', [...ids]])
      return deleteResult ? deleteResult(ids) : [...ids]
    },
  }
  const actions = useNodeActions({ graph, onAction: runtime.onAction })
  return { actions, calls, runtime }
}

{
  const { actions, calls, runtime } = makeActionsRuntime()
  await actions.handleDeleteSelection(['A', 'B', 'A', 'missing'])
  const confirm = calls.find((c) => c[0] === 'confirm')[1]
  assert.equal(confirm.title, '删除选中节点', '批量删除必须弹确认框')
  assert.match(confirm.message, /选中的 2 个节点/, '确认文案必须说清数量')
  assert.match(confirm.message, /回收站/, '确认文案必须说明目录去向')
  assert.equal(confirm.confirmText, '删除 2 个节点')
  assert.deepEqual(calls.find((c) => c[0] === 'delete')[1], ['A', 'B'], '确认后才整批删除，且用去重后的有效集合')
  assert.deepEqual(runtime.steps, [{
    name: 'node.delete.confirm', outcome: 'confirmed',
    params: { count: 2, source: 'context-menu-batch' },
  }], '确认只写内存步骤，事实由执行层写')
  assert.equal(runtime.toasts[0].level, 'info', '全成功给 info toast')
  assert.ok(calls.some((c) => c[0] === 'onAction'), '删除成功后通知上层')
}

{
  const { actions, calls, runtime } = makeActionsRuntime({ confirmResult: false })
  await actions.handleDeleteSelection(['A', 'B'])
  assert.equal(calls.some((c) => c[0] === 'delete'), false, '取消确认绝不删除')
  assert.deepEqual(runtime.steps, [], '取消确认不写步骤')
  assert.deepEqual(runtime.toasts, [], '取消确认不弹 toast')
}

{
  const { actions, calls, runtime } = makeActionsRuntime({ deleteResult: (ids) => ids.slice(0, 1) })
  await actions.handleDeleteSelection(['A', 'B', 'C'])
  assert.equal(runtime.toasts[0].level, 'warn', '部分失败给 warn toast')
  assert.match(runtime.toasts[0].message, /另有 2 个删除失败/)
}

{
  const { actions, calls, runtime } = makeActionsRuntime({ deleteResult: () => [] })
  await actions.handleDeleteSelection(['A', 'B'])
  assert.equal(runtime.toasts[0].level, 'error', '全部失败给 error toast')
  assert.equal(calls.some((c) => c[0] === 'onAction'), false, '全部失败不通知上层')
}

{
  const { actions, calls } = makeActionsRuntime({ readOnly: true })
  await actions.handleDeleteSelection(['A', 'B'])
  assert.deepEqual(calls, [], '只读期不弹确认也不删除')
  const empty = makeActionsRuntime()
  await empty.actions.handleDeleteSelection(['missing'])
  assert.equal(empty.calls.some((c) => c[0] === 'confirm'), false, '全是无效 id 时不弹空确认框')
}
delete globalThis.__TM_TEST__

// ===== 3) 渲染层接线 =====
const menu = read('src/features/graph/GraphPage/components/GraphPageContextMenu.tsx')
assert.ok(menu.includes('`删除选中 ${selectedCount} 个节点`'), '多选菜单必须有按数量提示的删除项')
assert.ok(/label: `删除选中 \$\{selectedCount\} 个节点`,[\s\S]{0,400}danger: true/.test(menu),
  '批量删除项必须是危险样式')
assert.ok(/onClose\(\)\s*\n\s*await onDeleteSelection\(\)/.test(menu),
  '异步 action 必须先 onClose 再 await')
assert.ok(menu.includes('disabled: selectedCount === 0 || canvasReadOnly'), '空集合 / 只读必须禁用')
const selectionItems = menu.slice(menu.indexOf('const selectionItems'), menu.indexOf('const edgeItems'))
assert.ok(selectionItems.includes('`删除选中 ${selectedCount} 个节点`'), '删除项必须落在多选专用菜单里')
const nodeItems = menu.slice(menu.indexOf('const nodeItems'), menu.indexOf('const items: MenuEntry[]'))
assert.ok(nodeItems.includes('...(targetInSelection && selectedCount > 1')
  && nodeItems.includes('`删除选中 ${selectedCount} 个节点`')
  && nodeItems.includes("label: '删除节点'"),
'Shift 点选后右键选区内节点也要有整批删除，且保留只删右键那一个的单删项')

const pageActions = read('src/features/graph/GraphPage/model/useGraphPageActions.ts')
assert.ok(pageActions.includes('onDeleteSelection: () => handleDeleteSelection(contextMenuStore.getState().menu.selectedIds)'),
  '批量删除必须用打开菜单时冻结在覆盖层状态源里的选中快照')
const nodeActions = read('src/features/graph/GraphPage/model/useNodeActions.ts')
assert.ok(nodeActions.includes("title: '删除选中节点'") && nodeActions.includes('await confirm({'),
  '删除前必须走唯一确认弹窗')
assert.ok(nodeActions.includes('graph.deleteChildNodes(ids)'), '确认后走整批删除 operation')
const graphHook = read('src/hooks/useGraph.ts')
assert.ok(graphHook.includes('deleteChildNodes: edit(ops.deleteChildNodes, noIds)'),
  '整批删除必须过唯一写闸门')
const graphContext = read('src/contexts/GraphContext.tsx')
assert.ok(graphContext.includes('deleteChildNodes: graph.deleteChildNodes'),
  '整批删除必须贯通到 GraphContext')

console.log('Batch delete checks verified')
