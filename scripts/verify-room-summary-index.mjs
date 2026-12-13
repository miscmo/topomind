/**
 * P2 房间摘要索引冗余 + 旧档惰性回填验证：esbuild 真跑两个服务 + 内存文件系统。
 *
 *   npm run verify:room:summary
 *
 * 覆盖：
 *  1. v2 写侧把 childCount 冗余进 _graph.json 的 tmSummary，零额外 IO；
 *  2. readGraphMeta 剥离 tmSummary，逻辑 meta 与写入前逐字段等价；
 *  3. 命中缓存只读 1 次索引；外部脏 tmSummary 被写侧重算覆盖；
 *  4. 旧档首载：只读「实际存在」的 nodes 分片（当场减少 IO），回填只排程不写盘；
 *  5. 后台回填：基于重读到的最新索引只补 tmSummary，其它字段逐字段不变；
 *  6. 回填后二次加载 1 次 IO、幂等不重复写、写失败静默、
 *     按「数量 + 时间预算」分批让出事件循环且不丢任务；
 *  7. 不注入写/调度 dep 时保持纯只读；_graph 目录不可读时回退全扫且语义一致；
 *  8. v1 单文件 / 未知版本 / 显式 v1→v2 迁移往返校验不回归；
 *  9. 源码接线契约：防剥离逻辑、防注入式回填被改回硬写盘。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const readSrc = (p) => readFile(path.join(ROOT, p), 'utf8')

async function loadBundled(relative) {
  const bundled = await build({
    entryPoints: [path.join(ROOT, relative)],
    bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent',
  })
  return await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`)
}

const { createGraphMetaService, graphMetaComparisonKey, GRAPH_SHARD_COUNT } =
  await loadBundled('electron/services/graph-meta-service.js')
const { createRoomSummaryService } = await loadBundled('scripts/legacy-fixtures/electron/services/room-summary-service.js')

// ===== 内存文件系统：同时建模「文件内容」与「父目录项集合」 =====
const WORK = '/work'
const files = new Map()
const entries = new Map()
const missingDirs = new Set()
const io = { reads: 0, writes: 0, readdirs: 0 }
const norm = (p) => String(p).replace(/\\/g, '/')
const joinPath = (...parts) => norm(parts.join('/'))
const dirname = (p) => path.posix.dirname(norm(p))
const basename = (p) => path.posix.basename(norm(p))
const clone = (v) => (v === undefined || v === null ? v : JSON.parse(JSON.stringify(v)))

function register(p) {
  const d = dirname(p)
  if (!entries.has(d)) entries.set(d, new Set())
  entries.get(d).add(basename(p))
}
const readJsonFile = (p) => { io.reads += 1; const k = norm(p); return files.has(k) ? clone(files.get(k)) : null }
let writeImpl = (p, v) => { io.writes += 1; files.set(norm(p), clone(v)); register(p) }
const writeJsonFile = (p, v) => writeImpl(p, v)
const ensureDir = (p) => register(norm(p))
const readdirNames = (p) => {
  io.readdirs += 1
  const key = norm(p)
  // 贴近真实 fs：目录不存在要抛 ENOENT，服务必须能保守回退。
  if (missingDirs.has(key) || !entries.has(key)) throw new Error(`ENOENT: ${key}`)
  return Array.from(entries.get(key))
}
const graphFilePath = (dir) => joinPath(dir, '_graph.json')
const resolveKbsPath = (rootDir, roomPath) => joinPath(rootDir, roomPath)
const requireValidWorkDir = (d) => d
const resetIo = () => { io.reads = 0; io.writes = 0; io.readdirs = 0 }

// 手动 pump 的调度器：能精确断言「本次读取返回时一次盘都没写」。
let scheduled = []
const schedule = (fn) => { scheduled.push(fn) }
const pump = () => {
  let guard = 0
  while (scheduled.length > 0 && guard < 1000) {
    guard += 1
    const batch = scheduled.splice(0, scheduled.length)
    for (const fn of batch) fn()
  }
  return guard
}
const clearScheduled = () => { scheduled = [] }

const graphMeta = createGraphMetaService({
  ensureDir, graphFilePath, joinPath, readJsonFile, requireValidWorkDir,
  resolveKbsPath, writeJsonFile,
})
const baseDeps = {
  readdirNames, readJson: readJsonFile, joinPath, dirname, basename,
  resolveKbsPath, documentExtensions: ['.tdoc.json', '.md'],
  shardCount: GRAPH_SHARD_COUNT,
  writeJsonFile, schedule,
}
const summaryService = createRoomSummaryService(baseDeps)
const readOnlyService = createRoomSummaryService({
  ...baseDeps, writeJsonFile: undefined, schedule: undefined,
})

const ROOM = 'kbs/基准库/房间'
const absRoom = joinPath(WORK, ROOM)
const indexPath = graphFilePath(absRoom)
const graphDir = joinPath(absRoom, '_graph')
const meta = {
  children: {
    'n-1': { name: '一', position: { x: 0, y: 0 } },
    'n-2': { name: '二', position: { x: 150, y: 0 } },
    'n-3': { name: '三', position: { x: 300, y: 0 } },
  },
  edges: [
    { id: 'e-1', source: 'n-1', target: 'n-2' },
    { id: 'e-2', source: 'n-2', target: 'n-3' },
  ],
  zoom: 1.25,
  pan: { x: -120, y: 80 },
  grid: { width: 30, height: 24 },
}

// 1) v2 写入：索引带 tmSummary.childCount，且不吞掉任何 meta 顶层字段
graphMeta.writeGraphMeta(WORK, ROOM, meta)
const index = files.get(indexPath)
assert.ok(index, 'v2 索引必须落盘')
assert.equal(index.version, 2, '新房间默认写 v2')
assert.deepEqual(index.tmSummary, { childCount: 3 }, '索引必须冗余 childCount')
assert.equal(index.children, undefined, 'v2 索引不得内联 children')
assert.equal(index.edges, undefined, 'v2 索引不得内联 edges')
assert.equal(index.zoom, 1.25, 'zoom 必须保留在索引')
assert.deepEqual(index.pan, meta.pan, 'pan 必须保留在索引')
assert.deepEqual(index.grid, meta.grid, 'grid 必须保留在索引')
console.log('[1] v2 写入冗余 childCount + 顶层字段保留        OK')

// 2) readGraphMeta 剥离派生字段，逻辑 meta 逐字段等价
const back = graphMeta.readGraphMeta(WORK, ROOM)
assert.equal(back.tmSummary, undefined, 'tmSummary 绝不进入逻辑 meta')
assert.equal(back.version, undefined, 'version 绝不进入逻辑 meta')
assert.equal(graphMetaComparisonKey(meta), graphMetaComparisonKey(back),
  '读写往返必须逐字段等价（migrateRoom 的校验口径）')
assert.equal(Object.keys(back.children).length, 3, 'children 必须完整')
assert.equal(back.edges.length, 2, 'edges 必须完整')
console.log('[2] readGraphMeta 剥离 tmSummary + 往返等价       OK')

// 3) 摘要命中缓存：只读 1 次索引，不扫分片、不排回填
const docsDir = joinPath(absRoom, '_docs')
writeJsonFile(joinPath(docsDir, 'doc.tdoc.json'), { title: '文档' })
clearScheduled()
resetIo()
const cached = summaryService.readRoomNodeSummaries(WORK, [ROOM])[ROOM]
assert.equal(cached.childCount, 3, '命中缓存的 childCount 必须正确')
assert.equal(cached.hasDetail, true, '_docs 里有 .tdoc.json，hasDetail 必须为 true')
assert.deepEqual(cached.position, meta.pan, 'position 必须来自索引 pan')
assert.equal(io.reads, 1, `命中缓存只允许读 1 次索引，实际 ${io.reads} 次`)
assert.equal(io.readdirs, 2, '父目录项缓存 1 次 + _docs 1 次')
assert.equal(io.writes, 0, '命中缓存不得写盘')
assert.equal(scheduled.length, 0, '命中缓存不得产生回填任务')
console.log(`[3] 摘要命中：reads=${io.reads}（原实现需 ${1 + GRAPH_SHARD_COUNT} 次）  OK`)

// 4) 外部传入的脏 tmSummary 不得覆盖写侧真实计数
const poisoned = { ...meta, tmSummary: { childCount: 9999 } }
graphMeta.writeGraphMeta(WORK, ROOM, poisoned)
assert.deepEqual(files.get(indexPath).tmSummary, { childCount: 3 },
  '写侧必须从 children 重算，不能信任外部传入的派生字段')
console.log('[4] 外部脏 tmSummary 被写侧重算覆盖                OK')

// ===== 以下整段模拟「老库首次打开」：索引是 v2 但没有 tmSummary =====
const legacyIndex = clone(files.get(indexPath))
delete legacyIndex.tmSummary
files.set(indexPath, legacyIndex)
const existingShards = Array.from(entries.get(graphDir) ?? [])
  .filter((name) => /^nodes-\d+\.json$/.test(name))
assert.ok(existingShards.length > 0 && existingShards.length < GRAPH_SHARD_COUNT,
  '夹具自检：真实写侧只落非空分片，数量应介于 1 与 16 之间')

// 5) 首载当场收益：只读实际存在的分片；回填只排程，本次读取零写盘
clearScheduled()
resetIo()
const legacy = summaryService.readRoomNodeSummaries(WORK, [ROOM])[ROOM]
assert.equal(legacy.childCount, cached.childCount, '旧档 childCount 必须与缓存一致')
assert.equal(legacy.hasDetail, cached.hasDetail, '旧档 hasDetail 必须与缓存一致')
assert.deepEqual(legacy.position, cached.position, '旧档 position 必须与缓存一致')
assert.equal(io.reads, 1 + existingShards.length,
  `旧档首载只读实际存在的分片（1 索引 + ${existingShards.length}），实际 ${io.reads} 次`)
assert.equal(io.readdirs, 3, '父目录 1 次 + _graph 分片目录 1 次 + _docs 1 次')
assert.equal(io.writes, 0, '回填绝不能阻塞本次加载 / 在返回前写盘')
assert.equal(scheduled.length, 1, '旧档首载必须排入一次后台回填')
console.log(`[5] 旧档首载：reads=${io.reads}（固定全扫需 ${1 + GRAPH_SHARD_COUNT} 次），writes=0  OK`)

// 6) 后台回填：只补 tmSummary，索引其它字段逐字段不变
pump()
assert.equal(io.writes, 1, 'pump 后应恰好写 1 次索引')
const filled = files.get(indexPath)
assert.deepEqual(filled.tmSummary, { childCount: 3 }, '回填的 childCount 必须等于分片统计结果')
const filledWithoutSummary = clone(filled)
delete filledWithoutSummary.tmSummary
assert.deepEqual(filledWithoutSummary, legacyIndex, '回填不得改动索引的任何其它字段')
console.log('[6] 后台回填只补 tmSummary + 索引逐字段等价        OK')

// 7) 老库首次打开之后：二次加载就只需 1 次索引 IO
clearScheduled()
resetIo()
const second = summaryService.readRoomNodeSummaries(WORK, [ROOM])[ROOM]
assert.equal(second.childCount, legacy.childCount, '二次加载 childCount 不变')
assert.equal(second.hasDetail, legacy.hasDetail, '二次加载 hasDetail 不变')
assert.deepEqual(second.position, legacy.position, '二次加载 position 不变')
assert.equal(io.reads, 1, `回填后二次加载只需 1 次 IO，实际 ${io.reads} 次`)
assert.equal(io.readdirs, 2, '回填后不再探测 _graph 分片目录')
assert.equal(io.writes, 0, '回填后不得再写盘')
assert.equal(scheduled.length, 0, '回填后不得再排回填任务（幂等）')
console.log('[7] 老库首开后二次加载 1 次 IO + 幂等            OK')

// 8) 并发保存保护：回填必须基于「重读到的最新索引」，不能覆盖期间改动
const concurrentIndex = clone(legacyIndex)
concurrentIndex.pan = { x: 999, y: 999 }
concurrentIndex.zoom = 0.5
files.set(indexPath, concurrentIndex)
clearScheduled()
resetIo()
const concurrent = summaryService.readRoomNodeSummaries(WORK, [ROOM])[ROOM]
assert.deepEqual(concurrent.position, { x: 999, y: 999 }, '读取必须看到并发写入的新 pan')
pump()
const afterConcurrent = files.get(indexPath)
assert.equal(afterConcurrent.pan.x, 999, '回填不得用过期快照覆盖 pan')
assert.equal(afterConcurrent.zoom, 0.5, '回填不得用过期快照覆盖 zoom')
assert.deepEqual(afterConcurrent.tmSummary, { childCount: 3 }, '并发场景下仍要完成回填')
console.log('[8] 回填 read-modify-write 不覆盖并发写盘          OK')

// 9) 写失败静默：回填是纯加速项，失败不影响摘要结果
files.set(indexPath, clone(legacyIndex))
const originalWriteImpl = writeImpl
writeImpl = () => { throw new Error('EACCES: simulated') }
clearScheduled()
resetIo()
let failedResult
assert.doesNotThrow(() => {
  failedResult = summaryService.readRoomNodeSummaries(WORK, [ROOM])[ROOM]
}, '回填写失败绝不能冒泡到加载链路')
assert.deepEqual(failedResult, legacy, '回填写失败时摘要结果必须完全一致')
assert.doesNotThrow(() => pump(), '后台回填失败不得抛出未捕获异常')
writeImpl = originalWriteImpl
console.log('[9] 回填写失败静默降级、加载结果不变              OK')

// 10) 未注入写/调度 dep 时仍是纯只读（门禁与旧宿主契约）
clearScheduled()
resetIo()
const readOnly = readOnlyService.readRoomNodeSummaries(WORK, [ROOM])[ROOM]
assert.equal(readOnly.childCount, 3, '纯只读宿主也必须得到正确计数')
assert.equal(io.writes, 0, '未注入 writeJsonFile 时绝不写盘')
assert.equal(scheduled.length, 0, '未注入 schedule 时绝不排程')
console.log('[10] 不注入即纯只读                               OK')

// 11) _graph 目录不可读时保守回退固定全扫，语义不变
missingDirs.add(graphDir)
clearScheduled()
resetIo()
const fallback = summaryService.readRoomNodeSummaries(WORK, [ROOM])[ROOM]
assert.equal(io.reads, 1 + GRAPH_SHARD_COUNT,
  `分片目录不可读时必须回退 16 次全扫，实际 ${io.reads} 次`)
assert.equal(fallback.childCount, 3, '回退全扫的结果必须与分片列表统计一致')
assert.equal(fallback.hasDetail, true, '回退全扫的 hasDetail 必须正确')
missingDirs.delete(graphDir)
clearScheduled() // 丢弃这一轮产生的回填任务，避免影响后续计数
console.log(`[11] _graph 不可读回退全扫 reads=${io.reads}             OK`)

// 12) 后台分批：受控时钟强制「每批只写 1 个」，队列不能丢任务
const BATCH_ROOT = 'kbs/批量库'
const batchPaths = []
for (let i = 0; i < 12; i += 1) {
  const dir = joinPath(WORK, BATCH_ROOT, `c${i}`)
  ensureDir(dir) // 让父目录项集合里存在该子目录
  writeJsonFile(graphFilePath(dir), { version: 2, pan: { x: i, y: i } })
  writeJsonFile(joinPath(dir, '_graph', 'nodes-0.json'), { only: {} })
  batchPaths.push(`${BATCH_ROOT}/c${i}`)
}
let fakeTick = 0
const batchService = createRoomSummaryService({
  ...baseDeps,
  backfillBatchSize: 100,
  backfillBudgetMs: 1,
  now: () => { fakeTick += 2; return fakeTick }, // 每次读钟都跨过预算 → 每批 1 个
})
clearScheduled()
resetIo()
const batchResult = batchService.readRoomNodeSummaries(WORK, batchPaths)
assert.equal(Object.keys(batchResult).length, 12, '批量房间必须全部返回摘要')
assert.equal(io.writes, 0, '首载返回前仍不得写盘')
assert.equal(scheduled.length, 1, '12 个任务合并成一次后台排程')
const batches = pump()
assert.ok(batches >= 12, `时间预算必须把回填拆成多批，实际 ${batches} 批`)
assert.equal(io.writes, 12, '分批回填不得丢任务')
for (const roomPath of batchPaths) {
  assert.deepEqual(files.get(graphFilePath(joinPath(WORK, roomPath))).tmSummary,
    { childCount: 1 }, `${roomPath} 必须完成回填`)
}
console.log(`[12] 回填 ${batches} 批全部完成、无任务丢失              OK`)

// 13) v1 单文件 / 未知版本：语义不变且都不产生回填
const V1 = 'kbs/基准库/旧房间'
const v1Dir = joinPath(WORK, V1)
ensureDir(v1Dir)
writeJsonFile(graphFilePath(v1Dir), {
  children: { a: {}, b: {} }, edges: [], pan: { x: 5, y: 6 },
})
const V3 = 'kbs/基准库/未来房间'
const v3Dir = joinPath(WORK, V3)
ensureDir(v3Dir)
writeJsonFile(graphFilePath(v3Dir), { version: 3, children: { q: {} }, pan: { x: 1, y: 2 } })
clearScheduled()
resetIo()
const v1 = summaryService.readRoomNodeSummaries(WORK, [V1, V3])
assert.equal(v1[V1].childCount, 2, 'v1 单文件房间 childCount 必须正确')
assert.deepEqual(v1[V1].position, { x: 5, y: 6 }, 'v1 position 必须正确')
assert.equal(v1[V3].childCount, 0, '未知版本必须降级为空摘要')
assert.equal(v1[V3].position, undefined, '未知版本不得产生 position')
assert.equal(io.reads, 2, 'v1 + 未知版本各只读 1 次索引')
assert.equal(io.writes, 0, 'v1 / 未知版本不得回填')
assert.equal(scheduled.length, 0, 'v1 / 未知版本不得排回填任务')
console.log('[13] v1 / 未知版本语义不变且不回填                 OK')

// 14) 显式 v1→v2 迁移的往返校验不能因新增派生字段误报
const migrated = graphMeta.migrateRoom(WORK, V1)
assert.equal(migrated, true, 'v1→v2 迁移应真正发生')
const migratedIndex = files.get(graphFilePath(v1Dir))
assert.equal(migratedIndex.version, 2, '迁移后必须是 v2')
assert.deepEqual(migratedIndex.tmSummary, { childCount: 2 }, '迁移后索引也要带派生计数')
console.log('[14] v1→v2 迁移往返校验通过                       OK')

// 15) 源码接线契约：防止将来有人把剥离逻辑删掉、或把回填改成硬写盘
const gmSrc = await readSrc('electron/services/graph-meta-service.js')
const rsSrc = await readSrc('scripts/legacy-fixtures/electron/services/room-summary-service.js')
const fsSrc = await readSrc('scripts/legacy-fixtures/electron/file-service.js')
assert.ok(gmSrc.includes("key !== 'version' && key !== 'tmSummary'"),
  'readGraphMeta 必须剥离 tmSummary')
assert.ok(gmSrc.includes('nextIndex.tmSummary = { childCount:'),
  'writeAsV2 必须从 children 重算 tmSummary')
assert.ok(gmSrc.includes("key !== 'tmSummary'"),
  'writeAsV2 必须先剔除外部传入的 tmSummary')
assert.ok(rsSrc.includes('index.tmSummary.childCount') && rsSrc.includes('Number.isFinite(cachedCount)'),
  'readRoomNodeSummaries 必须优先命中缓存')
assert.ok(rsSrc.includes('i < shardCount'),
  'readRoomNodeSummaries 必须保留旧档逐分片回退')
assert.ok(rsSrc.includes('listExistingNodeShards') && rsSrc.includes('flushBackfill()'),
  '旧档首载必须有分片目录探测 + 后台回填排程')
assert.ok(rsSrc.includes('readJson(task.indexPath)') && rsSrc.includes('Object.assign({}, current'),
  '回填必须重读最新索引做 read-modify-write')
assert.ok(rsSrc.includes('backfillBudgetMs') && rsSrc.includes('now() - started'),
  '回填必须按数量 + 时间预算双重让出事件循环，避免慢盘掉帧')
assert.ok(!rsSrc.includes("from 'fs'") && !rsSrc.includes('nodeFs')
  && !rsSrc.includes('statSync') && !rsSrc.includes('edges-'),
  '摘要层禁止直接引入 fs / 逐文件 stat / 读 edges 分片')
assert.ok(fsSrc.includes('writeJsonFile: _fs_writeJsonFile') && fsSrc.includes('schedule: (fn)'),
  '主进程必须注入原子写 + 空闲调度，否则老库不会自动回填')
console.log('[15] 源码接线契约                                 OK')

console.log('\nROOM_SUMMARY_INDEX_VERIFIED')
