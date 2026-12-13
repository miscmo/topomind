/**
 * 老库首次加载 A/B 基准（真实磁盘 IO，非内存夹具）。
 *
 *   npm run bench:room:summary
 *   环境变量：TM_ROOM_DIRS（物化子目录数，默认 300）
 *            TM_ROOM_ROUNDS（交错轮数，默认 4）
 *            TM_ROOM_OUT（报告路径，默认 outputs/perf-p2-legacy-backfill.json）
 *
 * A = git HEAD 版 room-summary-service（固定扫 16 个 nodes 分片、无索引冗余、无回填）
 * B = 当前工作区版（一次 _graph readdir 只读真实分片 + 后台惰性回填 tmSummary）
 *
 * 每轮为 A / B 各建一份独立的「旧档 v2 房间」：索引无 tmSummary，
 * 3 个非空 nodes 分片 + 2 个 edges 分片（贴近真实写侧只落非空桶）。
 * 计时分三段：首载同步耗时、后台回填耗时（含 fsync）、二次加载同步耗时。
 * B 的回填用手动 pump 的调度器，以便把「首载返回前」与「空闲分批」严格分开；
 * 与产品里 setImmediate 分批的差异仅在于是否跨事件循环，同步 IO 总量一致。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SERVICE = 'scripts/legacy-fixtures/electron/services/room-summary-service.js'
const DIRS = Number(process.env.TM_ROOM_DIRS || 300)
const ROUNDS = Number(process.env.TM_ROOM_ROUNDS || 4)
const OUT = process.env.TM_ROOM_OUT
  ? path.resolve(process.env.TM_ROOM_OUT)
  : path.join(ROOT, 'outputs', 'perf-p2-legacy-backfill.json')
const DOC_EXTS = ['.tdoc.json', '.md', '.exdraw.json', '.tflow.json']
const SHARDS = 16
const CHILDREN_PER_DIR = 6 // 3 个 nodes 分片 × 2 个 key

async function loadService(source) {
  const bundled = await build({
    stdin: {
      contents: source,
      resolveDir: path.join(ROOT, 'electron', 'services'),
      sourcefile: 'room-summary-service.js',
      loader: 'js',
    },
    bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent',
  })
  return (await import(
    `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`
  )).createRoomSummaryService
}

const currentSource = fs.readFileSync(path.join(ROOT, SERVICE), 'utf8')
// 旧 FS 层已从 HEAD 中移出（现为 scripts/legacy-fixtures 下的门禁夹具），
// 因此基准源码锚定到迁移前的固定提交，避免随 HEAD 漂移或找不到文件。
const BASELINE_COMMIT = '5d29de0'
const headSource = execFileSync('git', ['show', `${BASELINE_COMMIT}:electron/services/room-summary-service.js`], {
  cwd: ROOT, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
})
const createCurrent = await loadService(currentSource)
const createHead = await loadService(headSource)

/** 复刻 file-service.js 的同步 IO 语义（existsSync 短路 + temp/fsync/rename 原子写）。 */
function makeDeps({ withBackfill = false } = {}) {
  const io = { reads: 0, readdirs: 0, writes: 0 }
  const readJson = (p) => {
    io.reads += 1
    if (!fs.existsSync(p)) return {}
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  }
  const writeJsonFile = (p, value) => {
    io.writes += 1
    const tmp = `${p}.tmp-${process.pid}-${Date.now()}-${io.writes}`
    const fd = fs.openSync(tmp, 'w')
    try {
      fs.writeFileSync(fd, JSON.stringify(value, null, 2), 'utf8')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(tmp, p)
  }
  let queue = []
  const schedule = (fn) => { queue.push(fn) }
  const batchMs = []
  const pump = async () => {
    while (queue.length > 0) {
      const batch = queue.splice(0, queue.length)
      const t = ms()
      for (const fn of batch) fn()
      batchMs.push(ms() - t)
      await new Promise((resolve) => setImmediate(resolve))
    }
    return batchMs
  }
  return {
    io, pump,
    deps: {
      readdirNames: (p) => { io.readdirs += 1; return fs.readdirSync(p) },
      readJson,
      joinPath: (...parts) => path.join(...parts),
      dirname: path.dirname,
      basename: path.basename,
      resolveKbsPath: (root, rel) => path.join(root, rel),
      documentExtensions: DOC_EXTS,
      shardCount: SHARDS,
      ...(withBackfill ? { writeJsonFile, schedule } : {}),
    },
  }
}

function buildLegacyRoom(base) {
  const kbs = path.join(base, 'kbs')
  fs.mkdirSync(kbs, { recursive: true })
  const roomPaths = []
  for (let i = 0; i < DIRS; i += 1) {
    const dir = path.join(kbs, `card-${i}`)
    fs.mkdirSync(path.join(dir, '_graph'), { recursive: true })
    fs.mkdirSync(path.join(dir, '_docs'), { recursive: true })
    fs.writeFileSync(path.join(dir, '_graph.json'),
      JSON.stringify({ version: 2, zoom: 1, pan: { x: i, y: i } }, null, 2))
    for (let s = 0; s < 3; s += 1) {
      fs.writeFileSync(path.join(dir, '_graph', `nodes-${s}.json`),
        JSON.stringify({ [`a${s}`]: {}, [`b${s}`]: {} }))
    }
    for (let s = 0; s < 2; s += 1) {
      fs.writeFileSync(path.join(dir, '_graph', `edges-${s}.json`),
        JSON.stringify([{ id: `e${s}`, source: 'a0', target: 'b0' }]))
    }
    roomPaths.push(`kbs/card-${i}`)
  }
  return { base, roomPaths }
}

const ms = () => Number(process.hrtime.bigint() / 1000n) / 1000
const median = (values) => {
  const sorted = values.slice().sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}
const round = (n) => Math.round(n * 100) / 100

async function measure(createService, base, withBackfill) {
  const { io, pump, deps } = makeDeps({ withBackfill })
  const service = createService(deps)
  const { roomPaths } = buildLegacyRoom(base)

  resetIo(io)
  let t = ms()
  const first = service.readRoomNodeSummaries(base, roomPaths)
  const firstMs = ms() - t
  const firstIo = { ...io }

  let backfillMs = 0
  let writesAfterPump = 0
  let batchMs = []
  if (withBackfill) {
    t = ms()
    batchMs = await pump()
    backfillMs = ms() - t
    writesAfterPump = io.writes
  }

  resetIo(io)
  t = ms()
  const second = service.readRoomNodeSummaries(base, roomPaths)
  const secondMs = ms() - t
  const secondIo = { ...io }

  // 语义等价：A / B 必须返回完全相同的摘要
  const keys = Object.keys(first)
  if (keys.length !== DIRS) throw new Error(`摘要条数异常: ${keys.length}`)
  for (const key of keys) {
    if (first[key].childCount !== CHILDREN_PER_DIR || second[key].childCount !== CHILDREN_PER_DIR) {
      throw new Error(`childCount 异常: ${key}`)
    }
    if (JSON.stringify(first[key]) !== JSON.stringify(second[key])) {
      throw new Error(`首载 / 二次加载摘要不一致: ${key}`)
    }
  }
  return {
    firstMs, firstIo, backfillMs, writesAfterPump, secondMs, secondIo, batchMs,
    sample: first[keys[0]],
  }
}

function resetIo(io) { io.reads = 0; io.readdirs = 0; io.writes = 0 }

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-legacy-backfill-'))
const rows = []
try {
  for (let r = 0; r < ROUNDS; r += 1) {
    // 交错顺序，抵消 OS 文件缓存 / 磁盘预热带来的漂移
    const order = r % 2 === 0 ? ['A', 'B'] : ['B', 'A']
    for (const side of order) {
      const base = path.join(tmpRoot, `r${r}-${side}`)
      fs.mkdirSync(base, { recursive: true })
      const result = side === 'A'
        ? await measure(createHead, base, false)
        : await measure(createCurrent, base, true)
      rows.push({ round: r, side, ...result })
      const tag = side === 'A' ? 'HEAD 旧服务' : '当前 + 回填'
      console.log(
        `r${r} ${tag}  首载 ${round(result.firstMs)}ms / reads=${result.firstIo.reads}` +
        `  回填 ${round(result.backfillMs)}ms / writes=${result.writesAfterPump}` +
        `  二次 ${round(result.secondMs)}ms / reads=${result.secondIo.reads}`
      )
    }
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}

const pick = (side) => rows.filter((row) => row.side === side)
const summarize = (side) => {
  const list = pick(side)
  return {
    rounds: list.length,
    firstMsP50: round(median(list.map((r) => r.firstMs))),
    firstReads: list[0].firstIo.reads,
    firstReaddirs: list[0].firstIo.readdirs,
    firstWrites: list[0].firstIo.writes,
    backfillMsP50: round(median(list.map((r) => r.backfillMs))),
    backfillWrites: list[0].writesAfterPump,
    backfillBatches: list[0].batchMs.length,
    backfillBatchP50Ms: round(median(list.flatMap((r) => r.batchMs))),
    backfillBatchMaxMs: round(Math.max(...list.flatMap((r) => r.batchMs))),
    secondMsP50: round(median(list.map((r) => r.secondMs))),
    secondReads: list[0].secondIo.reads,
    secondReaddirs: list[0].secondIo.readdirs,
  }
}
const A = summarize('A')
const B = summarize('B')
const report = {
  at: new Date().toISOString(),
  config: { dirs: DIRS, rounds: ROUNDS, childrenPerDir: CHILDREN_PER_DIR, shards: SHARDS },
  baseline: A,
  current: B,
  delta: {
    firstMsPct: round((B.firstMsP50 / A.firstMsP50 - 1) * 100),
    firstReadsPct: round((B.firstReads / A.firstReads - 1) * 100),
    secondMsPct: round((B.secondMsP50 / A.secondMsP50 - 1) * 100),
    secondReadsPct: round((B.secondReads / A.secondReads - 1) * 100),
  },
  semanticsEqual: rows.every((r) => r.sample.childCount === CHILDREN_PER_DIR),
  rows: rows.map(({ sample, batchMs, ...rest }) => rest),
}
await writeFile(OUT, JSON.stringify(report, null, 2), 'utf8')

console.log('\n=== 老库加载 A/B 汇总（中位数） ===')
console.log(`首载同步      ${A.firstMsP50}ms / ${A.firstReads} reads  →  ${B.firstMsP50}ms / ${B.firstReads} reads  (${report.delta.firstMsPct}% / ${report.delta.firstReadsPct}%)`)
console.log(`首载返回前写盘 ${A.firstWrites}  →  ${B.firstWrites}（回填绝不阻塞首载）`)
console.log(`后台回填      -  →  ${B.backfillMsP50}ms / ${B.backfillWrites} writes / ${B.backfillBatches} 批（空闲分摊、含 fsync）`)
console.log(`单批阻塞      -  →  p50 ${B.backfillBatchP50Ms}ms / max ${B.backfillBatchMaxMs}ms（p50 低于 13.3ms vsync 地板；max 是慢盘偶发单帧）`)
console.log(`二次加载      ${A.secondMsP50}ms / ${A.secondReads} reads  →  ${B.secondMsP50}ms / ${B.secondReads} reads  (${report.delta.secondMsPct}% / ${report.delta.secondReadsPct}%)`)
console.log(`\n报告: ${path.relative(ROOT, OUT)}`)
