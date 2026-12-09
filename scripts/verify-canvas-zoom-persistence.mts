/**
 * 画布缩放比例「按房间持久化」门禁（2026-12-09）。
 *
 * 跑法：npm run verify:canvas:zoom:persistence
 *
 * 用户现象：调完比例切 tab 再切回、或关闭重开，比例复位。
 * 根因两条，缺一不可：
 *  1. onMoveEnd 只在 free 模式写回 graphStore.viewport，fixed 模式（左下角比例
 *     控件 / Ctrl+滚轮）完全不写回；切 tab 时 GraphPage 会卸载非活跃画布，
 *     重新挂载的 ReactFlow 用 defaultViewport 读回旧 zoom ⇒ 复位。
 *  2. 写回内存也不落盘：_graph.json 的 zoom/pan 只由节点 / 边编辑的
 *     saveNow / saveLater 顺带写入，纯缩放手势从不触发 ⇒ 关闭重开复位。
 * 这里把纯函数真跑 + 全链路静态契约一起锁死，防止任何一边被改回去。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const read = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8')

let checks = 0
function check(name: string, condition: unknown, detail = ''): void {
  assert.ok(condition, `${name}${detail ? ` — ${detail}` : ''}`)
  checks += 1
}

const { build } = await import('esbuild')
const bundled = await build({
  entryPoints: [fileURLToPath(new URL('../src/domain/graph/canvasViewportPersistence.ts', import.meta.url))],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  logLevel: 'silent',
})
const {
  DEFAULT_VIEWPORT_PERSIST_THRESHOLDS,
  planPersistedViewport,
} = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`) as Record<string, any>

// ---- 1) 纯函数：fixed 只同步 zoom、free 写全量，无变化不写盘 ----
const stored = { x: 120, y: -80, zoom: 1 }
check('默认阈值与旧 onMoveEnd 判定一致',
  DEFAULT_VIEWPORT_PERSIST_THRESHOLDS.position === 0.5
  && DEFAULT_VIEWPORT_PERSIST_THRESHOLDS.zoom === 0.001)

const fixedZoom = planPersistedViewport('fixed', stored, { x: -900, y: -700, zoom: 1.4 })
check('固定模式缩放：只把 zoom 写回落盘视口',
  fixedZoom && fixedZoom.zoom === 1.4 && fixedZoom.x === 120 && fixedZoom.y === -80,
  JSON.stringify(fixedZoom))
check('固定模式缩放：绝不回写由滚动条派生的 x/y',
  fixedZoom && fixedZoom.x === stored.x && fixedZoom.y === stored.y)
check('固定模式纯滚动（zoom 不变）：返回 null，不触发全量序列化',
  planPersistedViewport('fixed', stored, { x: -900, y: -700, zoom: 1 }) === null)
check('固定模式回到原倍率：仍要落盘（否则重开又变回放大的比例）',
  planPersistedViewport('fixed', { ...stored, zoom: 1.4 }, { x: -900, y: -700, zoom: 1 })?.zoom === 1)

const freeZoom = planPersistedViewport('free', stored, { x: 200, y: -30, zoom: 0.65 })
check('自由模式缩放：viewport 整体写回',
  freeZoom && freeZoom.zoom === 0.65 && freeZoom.x === 200 && freeZoom.y === -30,
  JSON.stringify(freeZoom))
check('自由模式纯平移：也要落盘（pan 与 zoom 同属一个房间视口）',
  planPersistedViewport('free', stored, { x: 121, y: -80, zoom: 1 })?.x === 121)
check('两种模式镜头没动：返回 null',
  planPersistedViewport('free', stored, { ...stored }) === null
  && planPersistedViewport('fixed', stored, { ...stored }) === null)
check('浮点尾数不触发写盘（按钮 / 滚轮缓动的残差）',
  planPersistedViewport('free', stored, { ...stored, zoom: 1.0005 }) === null
  && planPersistedViewport('free', stored, { ...stored, x: 120.2 }) === null)
check('阈值边界严格大于：等于阈值不算变化',
  planPersistedViewport('free', stored, { ...stored, x: 120.5, zoom: 1.001 }) === null)
check('脏值（NaN / Infinity / 字符串）保守返回 null',
  planPersistedViewport('free', stored, { x: NaN, y: 0, zoom: 1 }) === null
  && planPersistedViewport('fixed', stored, { x: 0, y: 0, zoom: Infinity }) === null
  && planPersistedViewport('free', { x: NaN, y: 0, zoom: 1 }, { ...stored }) === null)
check('入参不被修改（store 快照不可变）',
  stored.x === 120 && stored.y === -80 && stored.zoom === 1)
check('阈值可注入（回归可收紧到 0）',
  planPersistedViewport('free', stored, { ...stored, x: 120.01 }, { position: 0, zoom: 0 })?.x === 120.01)

// ---- 2) 写回链路：内存视口 + debounced 落盘必须成对出现 ----
const model = read('src/features/graph/GraphCanvas/model/useGraphCanvasModel.ts')
check('onMoveEnd 用唯一纯函数判定',
  model.includes('planPersistedViewport(panMode, storedViewport, viewport)'))
check('写回 graphStore 后必须排一次保存',
  /setStoredViewport\(next\)[\s\S]{0,120}graph\.scheduleCurrentRoomSave\(\)/.test(model),
  '只写内存不落盘 = 关闭重开必丢')
check('旧分支已删除：不能只在 free 模式写回',
  !model.includes("panMode === 'free' && viewportChanged"),
  'fixed 模式的比例会永远不进内存视口')
check('卸载兜底读 xyflow 真实 transform',
  /useEffect\(\(\) => \(\) => \{[\s\S]{0,400}xyflowStore\.getState\(\)\.transform/.test(model))
check('卸载兜底同样写回 + 落盘',
  /graphStoreApi\.getState\(\)\.setViewport\(next\)[\s\S]{0,120}scheduleRoomSaveRef\.current\(\)/.test(model))
check('卸载兜底依赖只含稳定 store，避免缩放重渲染中途误触发',
  model.includes('}, [graphStoreApi, xyflowStore])'))

const persistence = read('src/hooks/useGraph/useGraphPersistence.ts')
check('scheduleCurrentRoomSave 取 tab 会话自己的 roomPath',
  persistence.includes('getActiveGraphSession().roomPath'))
check('scheduleCurrentRoomSave 走 debounced saveLater（不是全量同步 saveNow）',
  persistence.includes('await saveLater(dirPath)') && persistence.includes('saveLater: (dirPath: string) => Promise<void>'))
check('保存失败只记日志，不产生未处理 rejection',
  persistence.includes("logger.catch('useGraphPersistence'"))

const useGraph = read('src/hooks/useGraph.ts')
check('useGraph 注入 ops.saveLater', useGraph.includes('saveLater: ops.saveLater'))
check('useGraph 暴露 scheduleCurrentRoomSave',
  useGraph.includes('scheduleCurrentRoomSave,')
  && /scheduleCurrentRoomSave,\s+hasPendingCurrentRoomSave,\s+\]\)/.test(useGraph))
const graphContext = read('src/contexts/GraphContext.tsx')
check('GraphContext 类型与实现都透传新方法',
  graphContext.includes('scheduleCurrentRoomSave: () => Promise<void>')
  && graphContext.includes('scheduleCurrentRoomSave: graph.scheduleCurrentRoomSave'))

// ---- 3) 房间级落盘真源：_graph.json 每房间一份 zoom/pan ----
const graphOps = read('src/hooks/useGraph/graphOperations.ts')
check('meta 快照包含当前 store 的 zoom/pan',
  graphOps.includes('{ zoom: store.viewport.zoom, pan: { x: store.viewport.x, y: store.viewport.y } }'))
const fileStorage = read('src/core/storage/file.ts')
check('convertGraphToFSB 把 zoom/pan 写进 _graph.json',
  fileStorage.includes('zoom: meta.viewport.zoom') && fileStorage.includes('pan: meta.viewport.pan'))
const roomLoader = read('src/hooks/useGraph/useGraphRoomLoader.ts')
check('打开房间时用该房间自己的 meta.viewport 初始化相机',
  roomLoader.includes('loaded.meta.viewport.pan.x') && roomLoader.includes('loaded.meta.viewport.zoom'))
const graphCanvas = read('src/features/graph/GraphCanvas/GraphCanvas.tsx')
check('ReactFlow 的 defaultViewport 来自落盘视口（切 tab 重挂载的读数入口）',
  graphCanvas.includes('defaultViewport={renderViewport}'))
check('fixed 模式的缩放入口仍走统一合法视口投影',
  read('src/features/graph/GraphCanvas/components/CanvasScrollFrame.tsx').includes('applyLegalViewport(next.viewport)'))
check('左下角比例控件仍走单一缩放入口',
  read('src/features/graph/GraphCanvas/components/FixedCanvasZoomControl.tsx').includes('applyCanvasZoomPercent(clampPercent(next))'))
const app = read('src/App.tsx')
check('多 tab 常驻挂载、每个 tab 独立 GraphStoreProvider',
  app.includes('tabs.filter(t => t.type === \'kb\').map(tab =>') && app.includes('<GraphStoreProvider>'))
check('GraphPage 只渲染活跃 tab 的画布（所以比例必须落盘才能在切回后恢复）',
  read('src/features/graph/GraphPage/GraphPage.tsx').includes('{isActive ? ('))
// 读数通道是模块级单例：切 tab 重新挂载时必须按本房间倍率重置，否则会显示上一个房间的比例。
const zoomRuntime = read('src/features/graph/GraphCanvas/model/canvasZoomRuntime.ts')
check('比例读数通道提供按房间重置入口',
  zoomRuntime.includes('export function resetCanvasZoom(')
  && zoomRuntime.includes('currentZoom = nextZoom') && zoomRuntime.includes('notify()'))
check('画布挂载时按本房间落盘倍率对齐读数（防跨 tab 串味）',
  model.includes('const initialRoomZoomRef = useRef(renderViewport.zoom)')
  && model.includes('resetCanvasZoom(initialRoomZoomRef.current)'))

// ---- 4) 门禁自身接入全量链 ----
check('新门禁登记进 package.json', read('package.json').includes('verify:canvas:zoom:persistence'))
check('新门禁登记进 verify-all.mjs', read('scripts/verify-all.mjs').includes('verify:canvas:zoom:persistence'))

console.log(`CANVAS_ZOOM_PERSISTENCE_VERIFIED: ${checks} assertions`)
