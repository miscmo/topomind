/**
 * 画布缩放比例「按房间持久化」门禁（2026-12-09）。
 *
 * 跑法：npm run verify:canvas:zoom:persistence
 *
 * 用户现象：调完比例切 tab 再切回、或关闭重开，比例复位。
 * 根因两条，缺一不可：
 *  1. onMoveEnd 过去只在自由画布模式写回 graphStore.viewport，缩放手势
 *     完全不写回；切 tab 时 GraphPage 会卸载非活跃画布，
 *     重新挂载的 ReactFlow 用 defaultViewport 读回旧 zoom ⇒ 复位。
 *  2. 写回内存也不落盘：_graph.json 的 zoom/pan 只由节点 / 边编辑的
 *     saveNow / saveLater 顺带写入，纯缩放手势从不触发 ⇒ 关闭重开复位。
 * 这里把纯函数真跑 + 全链路静态契约一起锁死，防止任何一边被改回去。
 */
import { readGalaxyText } from './lib/source-galaxy.mjs'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const read = (rel: string) => readGalaxyText(path.join(ROOT, rel))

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

// ---- 1) 纯函数：只同步 zoom、x/y 恒保留，无变化不写盘 ----
// 【2026-12-12】自由画布下线后不再有 panMode 入参，也不再有「平移也要落盘」分支。
const stored = { x: 120, y: -80, zoom: 1 }
check('默认阈值只保留 zoom（平移阈值随自由画布一起下线）',
  DEFAULT_VIEWPORT_PERSIST_THRESHOLDS.zoom === 0.001
  && !('position' in DEFAULT_VIEWPORT_PERSIST_THRESHOLDS))

const zoomed = planPersistedViewport(stored, { x: -900, y: -700, zoom: 1.4 })
check('缩放：只把 zoom 写回落盘视口',
  zoomed && zoomed.zoom === 1.4 && zoomed.x === 120 && zoomed.y === -80,
  JSON.stringify(zoomed))
check('缩放：绝不回写由滚动条派生的 x/y',
  zoomed && zoomed.x === stored.x && zoomed.y === stored.y)
check('纯滚动（zoom 不变）：返回 null，不触发全量序列化',
  planPersistedViewport(stored, { x: -900, y: -700, zoom: 1 }) === null)
check('回到原倍率：仍要落盘（否则重开又变回放大的比例）',
  planPersistedViewport({ ...stored, zoom: 1.4 }, { x: -900, y: -700, zoom: 1 })?.zoom === 1)
check('镜头没动：返回 null', planPersistedViewport(stored, { ...stored }) === null)
check('浮点尾数不触发写盘（按钮 / 滚轮缓动的残差）',
  planPersistedViewport(stored, { ...stored, zoom: 1.0005 }) === null)
check('阈值边界严格大于：等于阈值不算变化',
  planPersistedViewport(stored, { ...stored, x: 120.5, zoom: 1.001 }) === null)
check('脏值（NaN / Infinity / 字符串）保守返回 null',
  planPersistedViewport(stored, { x: NaN, y: 0, zoom: 1 }) === null
  && planPersistedViewport(stored, { x: 0, y: 0, zoom: Infinity }) === null
  && planPersistedViewport({ x: NaN, y: 0, zoom: 1 }, { ...stored }) === null)
check('入参不被修改（store 快照不可变）',
  stored.x === 120 && stored.y === -80 && stored.zoom === 1)
check('阈值可注入（回归可收紧到 0）',
  planPersistedViewport(stored, { ...stored, zoom: 1.0005 }, { zoom: 0 })?.zoom === 1.0005)

// ---- 2) 写回链路：内存视口 + debounced 落盘必须成对出现 ----
const model = read('src/features/graph/GraphCanvas/model/useGraphCanvasModel.ts')
check('onMoveEnd 用唯一纯函数判定',
  model.includes('planPersistedViewport(storedViewport, viewport)'))
check('写回 graphStore 后必须排一次保存',
  /setStoredViewport\(next\)[\s\S]{0,120}graph\.scheduleCurrentRoomSave\(\)/.test(model),
  '只写内存不落盘 = 关闭重开必丢')
check('模式分支已删除：写回不再按 panMode 分流',
  !model.includes('panMode') && !read('src/domain/graph/canvasViewportPersistence.ts').includes('panMode'))
check('卸载兜底读 xyflow 真实 transform',
  /useEffect\(\(\) => \(\) => \{[\s\S]{0,400}xyflowStore\.getState\(\)\.transform/.test(model))
check('卸载兜底同样写回 + 落盘',
  /graphStoreApi\.getState\(\)\.setViewport\(next\)[\s\S]{0,120}scheduleRoomSaveRef\.current\(\)/.test(model))
check('卸载兜底依赖只含稳定 store，避免缩放重渲染中途误触发',
  model.includes('}, [graphStoreApi, xyflowStore])'))

const persistence = read('src/hooks/useGraph/useGraphPersistence.ts')
check('scheduleCurrentRoomSave 取 tab 会话自己的 roomPath',
  persistence.includes('getActiveGraphSession().roomPath'))
check('scheduleCurrentRoomSave 走 debounced 视口轻量落盘（不是全量同步 saveNow）',
  persistence.includes('await saveViewport(dirPath)')
  && persistence.includes('saveViewport: (dirPath: string) => Promise<void>'))
check('视口落盘走独立轻量链路（不整图 buildMeta / 不重传节点边）',
  read('src/hooks/useGraph.ts').includes('saveViewport: ops.saveViewportLater')
  && read('src/hooks/useGraph/graphOperations.ts').includes('saveViewportLater')
  && read('src/hooks/useGraph/graphOperations.ts').includes('saveGraphViewportDebounced')
  && read('src/core/storage/service.ts').includes('saveGraphViewportDebounced')
  && read('src/core/storage/service.ts').includes('writeRoomViewport')
  && read('electron/db/util.js').includes('ROOM_VIEWPORT_UPSERT_SQL'))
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
const fileStorage = read('src/core/storage/db.ts')
check('convertGraphToDB 把 zoom/pan 写进 _graph.json',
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
const graphPage = read('src/features/graph/GraphPage/GraphPage.tsx')
// 【2026-12-16】画布改为常驻挂载（不再按 isActive 卸载）：切 tab 不重挂载，
// 比例必须靠每房间落盘 + 读数通道按房间重置来恢复，旧的「只渲染活跃 tab」口径已下线。
check('GraphPage 画布常驻挂载（切 tab 不卸载，比例靠落盘 + 读数通道重置恢复）',
  graphPage.includes('<GraphCanvas tabId={tabId}') && !graphPage.includes('{isActive ? ('))
// 读数通道是模块级单例：画布常驻挂载后切 tab 不重挂载，必须按激活态对齐本房间倍率。
const zoomRuntime = read('src/features/graph/GraphCanvas/model/canvasZoomRuntime.ts')
check('比例读数通道提供按房间重置入口',
  zoomRuntime.includes('export function resetCanvasZoom(')
  && zoomRuntime.includes('currentZoom = nextZoom') && zoomRuntime.includes('notify()'))
check('画布挂载时按本房间落盘倍率对齐读数（防跨 tab 串味）',
  model.includes('const initialRoomZoomRef = useRef(renderViewport.zoom)')
  && model.includes('resetCanvasZoom(initialRoomZoomRef.current)'))
check('画布常驻挂载时按激活态重置读数（切 tab 不重挂载也不串味）',
  model.includes('wasActiveRef') && model.includes('resetCanvasZoom(renderViewport.zoom)'))

// ---- 3.5) 【第二轮根因】读数对了不等于画布对了：fixed 必须把落盘倍率贴回真实 transform ----
// 第一轮只修了「写回 + 落盘」，漏了「重开时把落盘值应用到真实画布」：
// defaultViewport 只在 ReactFlow 挂载那一刻生效，而房间是异步加载的，挂载时 store 还是
// 默认 {0,0,1}；若没有补偿，真实 transform 永远停在 100%，
// 只有读数（走 renderViewport）是对的；滚轮一滚 syncFromScroll → onMoveEnd
// → updateZoomLevel(真实 100%) 就把读数也拉回去。旧 GUI 夹具只读 data-tm-canvas-zoom-percent
// 与磁盘，两者当时都"对"，所以假通过。
const panRuntime = read('src/features/graph/GraphCanvas/model/canvasPanRuntime.ts')
const frameSrc = read('src/features/graph/GraphCanvas/components/CanvasScrollFrame.tsx')
check('运行时提供 raw zoom 恢复入口（百分比入口会四舍五入，0.9326 会被压成 0.93）',
  panRuntime.includes('export function registerCanvasRawZoomApplier(')
  && panRuntime.includes('export function applyCanvasRawZoom('))
check('固定外壳注册 raw zoom applier，且同样经统一合法视口投影',
  frameSrc.includes('registerCanvasRawZoomApplier(')
  && /registerCanvasRawZoomApplier\([\s\S]{0,600}applyLegalViewport\(next\.viewport\)/.test(frameSrc))
check('落盘倍率与真实 transform 不一致时必须贴回画布',
  /useEffect\(\(\) => \{[\s\S]{0,400}applyCanvasRawZoom\(renderViewport\.zoom, tabId\)/.test(model),
  '只对齐读数、不贴回真实 transform = 画布仍是 100%')
check('贴回前先比对真实 transform，差值在阈值内不重复写（幂等，防与手势打架）',
  model.includes('xyflowStore.getState().transform[2]')
  && model.includes('Math.abs(currentZoom - renderViewport.zoom) <= 0.001'))
check('applier 未注册时下一帧重试一次，仍未接管就放弃',
  /applyCanvasRawZoom\(renderViewport\.zoom, tabId\)\) return[\s\S]{0,200}requestAnimationFrame/.test(model))
check('raw zoom applier 按 tab 归属，多 tab 常驻时不互相覆盖',
  panRuntime.includes('rawZoomAppliers') && frameSrc.includes('}, tabId), [applyLegalViewport, store, tabId])'))

// ---- 3.6) 【2026-12-21 第三轮根因】缩放入口按画布归属：读数变了不等于画布动了 ----
// 画布常驻挂载后单例 applier 会被后挂载 / 后台重渲染的 CanvasScrollFrame 覆盖：
// 在 A tab 点缩放，动作落到 B 的外壳上，A 的真实 transform 不动；而读数通道是
// 全局单例并给所有宿主写同一个值，B 的 onMove 会把 A 的比例控件也刷成新值。
// 修复：三个入口统一按 tabId 存归属表，没显式传 tabId 时按活跃 tab 路由。
check('三个缩放入口都按 tabId 归属（百分比 / raw / 程序化定位）',
  panRuntime.includes('zoomAppliers') && panRuntime.includes('rawZoomAppliers')
  && panRuntime.includes('viewportAppliers') && panRuntime.includes('pickApplier('))
check('归属解析显式 tabId 优先，否则按当前活跃 tab 路由',
  panRuntime.includes('resolveTabId(') && panRuntime.includes('useTabStore.getState().activeTabId'))
check('有归属表时严格按表命中，不回落到单例（防动作串到别的画布）',
  /table\.size > 0[\s\S]{0,200}return key \? table\.get\(key\)/.test(panRuntime))
check('固定外壳把百分比入口与定位入口都按自己的 tabId 注册',
  /registerCanvasZoomApplier\([\s\S]{0,600}, tabId\), \[applyLegalViewport, store, tabId\]/.test(frameSrc)
  && /registerFixedViewportApplier\([\s\S]{0,800}, tabId\), \[applyLegalViewport, store, tabId\]/.test(frameSrc))
check('读数通道只镜像当前活跃画布，后台画布不得刷活跃画布的比例读数',
  read('src/features/graph/GraphCanvas/model/useGraphCanvasModel.parts/useCanvasViewportGesture.ts')
    .includes('if (isCanvasActive) publishCanvasZoom(nextZoom)'))
check('按房间独立缩放的 GUI 门禁已登记（GUI 冒烟另跑，不进 verify-all STEPS）',
  read('package.json').includes('verify:canvas:room:zoom:gui')
  && readFileSync(path.join(ROOT, 'scripts/verify-canvas-room-zoom-gui.mjs'), 'utf8')
    .includes('CANVAS_ROOM_ZOOM_GUI_VERIFIED'))

// ---- 4) 门禁自身接入全量链 ----
check('新门禁登记进 package.json', read('package.json').includes('verify:canvas:zoom:persistence'))
check('新门禁登记进 verify-all.mjs', read('scripts/verify-all.mjs').includes('verify:canvas:zoom:persistence'))

console.log(`CANVAS_ZOOM_PERSISTENCE_VERIFIED: ${checks} assertions`)
