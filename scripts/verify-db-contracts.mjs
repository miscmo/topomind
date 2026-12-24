/**
 * SQLite 唯一真源 · 静态架构契约门禁。
 *
 * 目标：锁住「彻底去掉 fs / 目录语义」这条架构红线，防止后来者把
 * 文件系统 JSON 真源或 fs:* 通道悄悄加回来。
 */
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { readMainProcessSource, readPreloadContractSource } from './lib/electron-sources.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')
const results = []
function check(name, fn) {
  try { fn(); results.push({ name, ok: true }); console.log(`PASS  ${name}`) }
  catch (error) { results.push({ name, ok: false, error: error.message }); console.log(`FAIL  ${name} → ${error.message}`) }
}

// 主进程已按域拆分到 electron/app/* 与 electron/ipc/*，断言读聚合源码（scripts/lib/electron-sources.mjs）。
const main = readMainProcessSource()
// 白名单清单已收口到 src/shared/ipc/contract.ts（preload 消费生成物），合并读取。
const preload = readPreloadContractSource()
const backend = read('src/core/db-backend.ts')
const dbService = read('electron/db-service.js')
const connection = read('electron/db/connection.js')
const schema = read('electron/db/schema.js')
const util = read('electron/db/util.js')
const repository = read('electron/db/repository.js')
const documents = read('electron/db/documents.js')
const attachments = read('electron/db/attachments.js')
const migrate = read('scripts/legacy/migrate-legacy.js')
const unifiedTree = read('electron/db/unified-tree.js')
const pkg = JSON.parse(read('package.json'))

const channels = (text, re) => Array.from(text.matchAll(re)).map((m) => m[1])
const mainChannels = channels(main, /ipcMain\.handle\('(db:[^']+)'/g)
const preloadChannels = channels(preload, /'(db:[^']+)'/g)
const backendChannels = channels(backend, /_call\('(db:[^']+)'/g)

check('70 个 db:* 能力在 main / preload / db-backend 三处一一对应', () => {
  assert.equal(mainChannels.length, 70, `main.js handler 数: ${mainChannels.length}`)
  assert.equal(new Set(mainChannels).size, 70)
  assert.equal(new Set(preloadChannels).size, 70)
  assert.equal(new Set(backendChannels).size, 70)
  for (const channel of mainChannels) {
    assert.ok(preloadChannels.includes(channel), `preload 白名单缺少 ${channel}`)
    assert.ok(backendChannels.includes(channel), `db-backend 缺少 ${channel}`)
  }
})

check('运行时主进程不再装配 file-service / fs:* 通道', () => {
  assert.ok(!/from ['"][^'"]*file-service\.js['"]/.test(main))
  assert.ok(/from\s+['"]\.\.?\/db-service\.js['"]/.test(main))
  const electronFiles = []
  const walkElectron = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name)
      if (entry.isDirectory()) walkElectron(p)
      else if (entry.name.endsWith('.js')) electronFiles.push(p)
    }
  }
  walkElectron(path.join(ROOT, 'electron'))
  for (const file of electronFiles) {
    assert.ok(!/from ['"][^'"]*file-service\.js['"]/.test(fs.readFileSync(file, 'utf8')),
      `${path.relative(ROOT, file)} 仍装配旧目录服务`)
  }
  assert.ok(!main.includes("ipcMain.handle('fs:"))
  assert.ok(!preload.includes("'fs:"))
  assert.ok(!backend.includes("'fs:"))
})

check('渲染层不再有 fs-backend / storage/file.ts', () => {
  assert.ok(!fs.existsSync(path.join(ROOT, 'src/core/fs-backend.ts')))
  assert.ok(!fs.existsSync(path.join(ROOT, 'src/core/storage/file.ts')))
  assert.ok(fs.existsSync(path.join(ROOT, 'src/core/db-backend.ts')))
  assert.ok(fs.existsSync(path.join(ROOT, 'src/core/storage/db.ts')))
  const srcFiles = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(p)
      else if (/\.(ts|tsx)$/.test(entry.name)) srcFiles.push(p)
    }
  }
  walk(path.join(ROOT, 'src'))
  for (const file of srcFiles) {
    const source = fs.readFileSync(file, 'utf8')
    assert.ok(!/from ['"][^'"]*fs-backend/.test(source), `${file} 仍引用 fs-backend`)
    assert.ok(!/from ['"][^'"]*storage\/file['"]/.test(source), `${file} 仍引用 storage/file`)
  }
})

check('node:sqlite 是唯一数据库驱动，无 native sqlite 依赖', () => {
  assert.ok(connection.includes("from 'node:sqlite'"))
  for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
    assert.ok(!/^(better-sqlite3|sqlite3|libsql|sql\.js|@libsql)/.test(dep), `不允许 native/wasm sqlite 依赖: ${dep}`)
  }
})

check('连接：WAL / 事务 / checkpoint / schema 版本 / 备份', () => {
  assert.ok(connection.includes('PRAGMA journal_mode = WAL'))
  assert.ok(connection.includes('PRAGMA foreign_keys = ON'))
  assert.ok(connection.includes('BEGIN IMMEDIATE'))
  assert.ok(connection.includes('wal_checkpoint(TRUNCATE)'))
  assert.ok(connection.includes('VACUUM INTO'))
  assert.ok(schema.includes('SCHEMA_VERSION'))
  assert.ok(schema.includes('USING fts5'))
  assert.ok(schema.includes('workspace_id'))
})

check('schema 覆盖全部知识库实体，附件字节不入库', () => {
  for (const table of ['app_config', 'kbs', 'rooms', 'nodes', 'edges', 'documents', 'attachment_refs', 'trash_items', 'doc_links', 'learning_stats', 'doc_fts']) {
    assert.ok(schema.includes(table), `缺少表 ${table}`)
  }
  assert.ok(schema.includes('content_bytes BLOB'), '导入型文档原样字节须入库')
  assert.ok(!/CREATE TABLE IF NOT EXISTS blobs/.test(schema), '附件二进制不入库（仍在 COS）')
  assert.ok(attachments.includes('storage.upload('), '附件字节写入 COS')
})

check('assetScope 冻结：写图复用已有 scope，path-v1 规则不漂移', () => {
  assert.ok(util.includes('assetScope 冻结'))
  assert.ok(util.includes('existing?.scope') || util.includes('existing.scope'))
  assert.ok(dbService.includes('cardAssetKey'))
  assert.ok(attachments.includes('storageKeyFor'))
  assert.ok(read('electron/services/storage/storage-key.js').includes("ASSET_SCOPE_PATH_V1 = 'path-v1'"))
  assert.ok(read('electron/services/storage/storage-key.js').includes("ROOT_ASSET_SCOPE = '__ROOT__'"))
})

check('旧目录语义只保留在离线迁移工具，electron 运行时彻底无目录语义', () => {
  const runtime = [dbService, connection, schema, util, repository, documents, attachments]
  for (const [index, source] of runtime.entries()) {
    assert.ok(!/readdirSync\([^)]*'kbs'|_graph\.json|tree\.json/.test(source.replace(/\*[^*]*\*\//g, '')),
      `运行时 DB 模块 ${index} 仍含目录语义`)
  }
  assert.ok(migrate.includes('唯一'), '归档迁移器必须显式声明离线专用')
  assert.ok(!fs.existsSync(path.join(ROOT, 'electron/db/migrate-legacy.js')),
    '旧目录导入器必须归档在 scripts/legacy/，不得留在 electron/')
})

check('旧档升级引导与导入旧格式 KB 已从运行时下线', () => {
  assert.ok(!fs.existsSync(path.join(ROOT, 'electron/db/legacy-bootstrap.js')))
  assert.ok(!fs.existsSync(path.join(ROOT, 'src/features/kb/model/useHomeImportKB.ts')))
  assert.ok(!main.includes("ipcMain.handle('db:importKB'"))
  assert.ok(!preload.includes("'db:importKB'"))
  assert.ok(!backend.includes("'db:importKB'"))
  const runtime = [dbService, connection, schema, util, repository, documents, attachments]
  for (const [index, source] of runtime.entries()) {
    assert.ok(!/importLegacyWorkspace\(|legacy_migrated_at|ensureLegacy/.test(source),
      `运行时 DB 模块 ${index} 不得再触发旧档迁移`)
  }
})

check('能力门面按 SQLite 仓储装配，AI/pi/日志仍走既有通道', () => {
  assert.ok(dbService.includes('createRepository'))
  assert.ok(dbService.includes('createDocumentRepository'))
  assert.ok(dbService.includes('createAttachmentRepository'))
  assert.ok(main.includes("ipcMain.handle('pi:sessions:list'"))
  assert.ok(main.includes("ipcMain.handle('log:write'"))
  assert.ok(main.includes("ipcMain.handle('ai:config:get'"))
  assert.ok(main.includes("ipcMain.handle('storage:config:get'"))
  assert.ok(main.includes("protocol.handle('local-file'"))
  assert.ok(main.includes("parsedUrl.hostname === 'tm-db'"), '导入型文档字节须由 SQLite 协议流出')
})

check('AI 倒排索引由 SQLite 派生视图供源，不再按业务目录建索引', () => {
  assert.ok(main.includes('createAiIndexVirtualFs'), 'main 必须给 AI 索引服务注入 SQLite 视图')
  assert.ok(main.includes('fs: createAiIndexVirtualFs(currentAiWorkDir)'))
  const aiView = read('electron/db/ai-index-view.js')
  assert.ok(aiView.includes('readGraphMeta') && aiView.includes('rowToDocItem'))
  assert.ok(aiView.includes('getActiveDatabase') && aiView.includes('openDatabase'))
  assert.ok(!/writeFileSync\(|mkdirSync\(|rmSync\(/.test(aiView), '业务派生视图只读，不得写回目录')
})

check('统一文档树与双链保持渲染层契约，且只经 SQL 视图运行', () => {
  assert.ok(unifiedTree.includes('createUnifiedDocumentTreeService'))
  assert.ok(unifiedTree.includes('virtualFs') && unifiedTree.includes('INSERT OR REPLACE INTO meta'))
  assert.ok(!unifiedTree.includes('readdirSync(path.join(root'), '不得按真实目录树扫描')
  assert.ok(repository.includes('unifiedTree(workDir).listTreeLevel'))
  assert.ok(repository.includes('searchDocuments(workDir, q'))
  assert.ok(repository.includes('countDocumentLinks'), '反向链接必须给出引用次数')
  assert.ok(repository.includes('incoming, outgoing,') && repository.includes('status:'), '双链返回形状须与 DocumentRelations 对齐')
})

check('GUI 夹具经只读 SQLite 视图读旧档，绝不写回目录', () => {
  const shim = read('scripts/lib/db-gui-fs.mjs')
  assert.ok(shim.includes("from 'node:sqlite'") && shim.includes('readGraphMeta'))
  assert.ok(shim.includes('readOnly: true'), '适配层必须只读打开数据库做断言')
  assert.ok(!/mkdirSync|rmSync/.test(shim.replace(/\*[^*]*\*\//g, '')), '适配层不得建/删目录')
  assert.ok(shim.includes('UPDATE documents SET content_json'), '夹具直接改盘须翻译成 SQL，不得写回目录')
  const guiScripts = fs.readdirSync(path.join(ROOT, 'scripts')).filter((f) => f.includes('gui') && f.endsWith('.mjs'))
  // verify-db-gui 是纯 SQLite 夹具，必须能用真实 fs 断言「没有 kbs/ 目录」。
  const legacyReaders = guiScripts.filter((f) => {
    if (f === 'verify-db-gui.mjs') return false
    const source = fs.readFileSync(path.join(ROOT, 'scripts', f), 'utf8')
    return /_graph\.json|tree\.json|\.trash/.test(source)
  })
  assert.ok(legacyReaders.length > 10, `应覆盖历史 GUI 夹具，实际 ${legacyReaders.length}`)
  for (const file of legacyReaders) {
    const source = fs.readFileSync(path.join(ROOT, 'scripts', file), 'utf8')
    assert.ok(source.includes("from './lib/db-gui-fs.mjs'"), `${file} 仍按目录真源断言`)
  }
})

check('工作区引导与退出都管理 DB 连接生命周期', () => {
  assert.ok(main.includes('openDatabase(normalizedWorkDir)'))
  assert.ok((main.match(/closeAllDatabases\(\)/g) || []).length >= 3)
  assert.ok(dbService.includes('requireValidWorkDir'))
})

check('门禁入口登记新 db 验证项', () => {
  const all = read('scripts/verify-all.mjs')
  assert.ok(all.includes('verify:db:core'))
  assert.ok(all.includes('verify:db:contracts'))
  assert.ok(pkg.scripts['verify:db:core'])
  assert.ok(pkg.scripts['verify:db:contracts'])
})

check('P0-7 学习统计落盘收敛为 db:flushLearningStats 单一事务通道', () => {
  assert.ok(mainChannels.includes('db:flushLearningStats'))
  assert.ok(preloadChannels.includes('db:flushLearningStats'))
  assert.ok(backendChannels.includes('db:flushLearningStats'))
  assert.ok(repository.includes('function flushLearningStats(workDir, request)'))
  const flushBody = repository.slice(
    repository.indexOf('function flushLearningStats(workDir, request)'),
    repository.indexOf('function writeLearningStatsData(workDir'),
  )
  const txBody = flushBody.slice(flushBody.indexOf('connection.transaction(() => {'), flushBody.indexOf('// 事务成功后才更新内存缓存'))
  assert.ok(txBody.includes("upsert.run(dateKey"), '日期写入必须在同一事务内')
  assert.ok(txBody.includes("upsert.run('meta'"), 'meta 写入必须在同一事务内')
  assert.ok(txBody.includes('compactExpiredLearningStats(database)'), '过期压缩必须在同一事务内')
  const trackerStore = read('src/features/learning-tracker/model/learningTrackerStore.ts')
  const doFlush = trackerStore.slice(trackerStore.indexOf('const doFlush ='), trackerStore.indexOf('const enqueueFlush ='))
  assert.ok(doFlush.includes('DB.flushLearningStats('), 'doFlush 必须走单一事务通道')
  assert.ok(!doFlush.includes('DB.writeLearningStatsData('), 'doFlush 不得再分步写库')
  assert.ok(!doFlush.includes('DB.readLearningStatsData('), 'doFlush 不得再分步读当日')
  assert.ok(!doFlush.includes('DB.readLearningStatsSummary('), 'doFlush 不得再单独读摘要')
})

const failed = results.filter((r) => !r.ok)
console.log(`\nDB_CONTRACTS: ${results.length - failed.length}/${results.length} passed`)
if (failed.length) process.exit(1)
